/**
 * Local HTTP Audio Streaming Server
 * Streams YouTube audio directly to DLNA renderers via zero-transcode M4A passthrough
 * with a fast AAC/ADTS FFmpeg fallback for non-M4A sources or server-side seeks.
 */

const fs = require('fs');
const http = require('http');
const https = require('https');
const path = require('path');
const readline = require('readline');
const EventEmitter = require('events');
const { spawn, execFile } = require('child_process');

const META_CACHE_TTL_MS = 2 * 3600 * 1000;
const META_CACHE_MAX_SIZE = 200;
const WORKER_REQ_TIMEOUT_MS = 25000;
const FORMAT_SELECTOR = 'bestaudio[acodec^=mp4a][ext=m4a]/bestaudio[ext=m4a]/bestaudio/best';

class StreamServer extends EventEmitter {
  constructor(options = {}) {
    super();
    this.port = options.port || 8099;
    this.ytdlpPath = options.ytdlpPath || 'yt-dlp';
    this.ffmpegPath = options.ffmpegPath || 'ffmpeg';
    this.pythonPath = options.pythonPath || 'python3';
    this.cookiesFile = options.cookiesFile || '';
    this.server = null;

    // Active stream handles
    this.currentFfmpegProc = null;
    this.currentYtdlpProc = null;
    this.currentUpstreamReq = null;
    this.currentResponse = null;
    this.isCurrentlyStreaming = false;
    this.streamCompleted = false;
    this.streamCompletedVideoId = null;

    // Metadata cache (bounded LRU) & in-flight deduplication
    this.metaCache = new Map();
    this.metaInFlight = new Map();

    // Persistent Python yt-dlp worker state
    this.workerProc = null;
    this.workerRl = null;
    this.workerReady = false;
    this.workerDisabled = false;
    this.workerNextReqId = 1;
    this.workerPending = new Map();
    this.workerRestartTimer = null;
    this.isStopping = false;

    // Keep-alive agents for upstream YouTube CDN requests
    this.httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 8 });
    this.httpAgent = new http.Agent({ keepAlive: true, maxSockets: 8 });
  }

  hasCookiesFile() {
    return Boolean(this.cookiesFile && fs.existsSync(this.cookiesFile));
  }

  isM4aStream(meta) {
    if (!meta || !meta.streamUrl) return false;
    const ext = String(meta.ext || '').toLowerCase();
    const acodec = String(meta.acodec || '').toLowerCase();
    return ext === 'm4a' || acodec.startsWith('mp4a');
  }

  getStreamInfo(meta, startPos = 0) {
    // YouTube's M4A streams (itag 140/141) use DASH-fragmented MP4 (ftyp dash) which
    // KEF LSX's DLNA renderer rejects. Remuxing via `ffmpeg -c:a copy -f adts` strips
    // the DASH wrapper with zero audio re-encoding and ~0.5% CPU.
    return {
      mode: this.isM4aStream(meta) ? 'aac-remux' : 'aac-transcode',
      ext: 'aac',
      mimeType: 'audio/aac',
      supportsRange: false
    };
  }

  hasStreamEnded(videoId = null) {
    if (!this.streamCompleted) return false;
    if (videoId && this.streamCompletedVideoId && this.streamCompletedVideoId !== videoId) {
      return false;
    }
    return true;
  }

  resetStreamEnded() {
    this.streamCompleted = false;
    this.streamCompletedVideoId = null;
  }

  getCachedMeta(videoId) {
    if (!videoId || !this.metaCache.has(videoId)) return null;
    const cached = this.metaCache.get(videoId);
    if (cached && Date.now() - cached.timestamp < META_CACHE_TTL_MS) {
      // Refresh LRU position
      this.metaCache.delete(videoId);
      this.metaCache.set(videoId, cached);
      return cached.meta;
    }
    this.metaCache.delete(videoId);
    return null;
  }

  setCachedMeta(videoId, meta) {
    if (!videoId || !meta) return;
    if (this.metaCache.has(videoId)) {
      this.metaCache.delete(videoId);
    }
    this.metaCache.set(videoId, { meta, timestamp: Date.now() });
    while (this.metaCache.size > META_CACHE_MAX_SIZE) {
      const oldestKey = this.metaCache.keys().next().value;
      this.metaCache.delete(oldestKey);
    }
  }

  invalidateMeta(videoId) {
    if (videoId) {
      this.metaCache.delete(videoId);
    }
  }

  startWorker() {
    if (this.isStopping || this.workerDisabled || this.workerProc) return;

    const workerScript = path.join(__dirname, 'ytdlp-worker.py');
    if (!fs.existsSync(workerScript)) {
      this.workerDisabled = true;
      return;
    }

    const env = { ...process.env };
    if (this.hasCookiesFile()) {
      env.COOKIES_FILE = this.cookiesFile;
    } else {
      delete env.COOKIES_FILE;
    }

    let proc;
    try {
      proc = spawn(this.pythonPath, ['-u', workerScript], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env
      });
    } catch (err) {
      console.warn(`[StreamServer] Could not spawn yt-dlp worker (${err.message}); using one-shot yt-dlp fallback.`);
      this.workerDisabled = true;
      return;
    }

    this.workerProc = proc;
    this.workerReady = false;

    const rl = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });
    this.workerRl = rl;

    rl.on('line', (line) => {
      if (!line.trim()) return;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch (e) {
        return;
      }

      if (msg.ready) {
        this.workerReady = true;
        console.log(
          `[StreamServer] Persistent yt-dlp worker ready (v${msg.version}, cookies: ${msg.cookiesLoaded ? 'enabled' : 'none'})`
        );
        return;
      }

      const pending = this.workerPending.get(msg.reqId);
      if (!pending) return;
      this.workerPending.delete(msg.reqId);
      clearTimeout(pending.timer);

      if (msg.ok && msg.meta) {
        pending.resolve(this.normalizeMeta(msg.meta));
      } else {
        pending.reject(new Error(msg.error || 'yt-dlp worker extraction failed'));
      }
    });

    proc.stderr.on('data', (chunk) => {
      const text = chunk.toString().trim();
      if (text) {
        console.warn(`[yt-dlp worker] ${text}`);
      }
    });

    proc.on('error', (err) => {
      console.warn(`[StreamServer] yt-dlp worker error (${err.message}); falling back to one-shot yt-dlp.`);
      this.workerDisabled = true;
      this.cleanupWorker(proc, err);
    });

    proc.on('exit', (code, signal) => {
      const err = new Error(`yt-dlp worker exited (code=${code}, signal=${signal})`);
      this.cleanupWorker(proc, err);
      if (code === 2) {
        // yt_dlp Python module is not importable in this environment
        console.warn('[StreamServer] Python yt_dlp module not found; using one-shot yt-dlp CLI fallback.');
        this.workerDisabled = true;
        return;
      }
      if (!this.isStopping && !this.workerDisabled) {
        this.workerRestartTimer = setTimeout(() => {
          this.workerRestartTimer = null;
          this.startWorker();
        }, 2000);
      }
    });
  }

  cleanupWorker(proc, err) {
    if (this.workerProc === proc) {
      this.workerProc = null;
      this.workerReady = false;
      if (this.workerRl) {
        try { this.workerRl.close(); } catch (e) { }
        this.workerRl = null;
      }
    }
    for (const [reqId, pending] of this.workerPending.entries()) {
      clearTimeout(pending.timer);
      pending.reject(err || new Error('yt-dlp worker closed'));
      this.workerPending.delete(reqId);
    }
  }

  stopWorker() {
    if (this.workerRestartTimer) {
      clearTimeout(this.workerRestartTimer);
      this.workerRestartTimer = null;
    }
    const proc = this.workerProc;
    this.cleanupWorker(proc, new Error('StreamServer stopping'));
    if (proc) {
      try { proc.kill('SIGTERM'); } catch (e) { }
    }
  }

  extractWithWorker(videoId) {
    return new Promise((resolve, reject) => {
      if (!this.workerProc || !this.workerProc.stdin || !this.workerProc.stdin.writable) {
        return reject(new Error('yt-dlp worker unavailable'));
      }
      const reqId = this.workerNextReqId++;
      const timer = setTimeout(() => {
        this.workerPending.delete(reqId);
        reject(new Error(`yt-dlp worker timed out for ${videoId}`));
      }, WORKER_REQ_TIMEOUT_MS);

      this.workerPending.set(reqId, { resolve, reject, timer });
      try {
        this.workerProc.stdin.write(JSON.stringify({ reqId, videoId }) + '\n');
      } catch (err) {
        clearTimeout(timer);
        this.workerPending.delete(reqId);
        reject(err);
      }
    });
  }

  normalizeMeta(raw) {
    const headersObj = raw.httpHeadersObj || raw.http_headers || {};
    const httpHeaders = Object.entries(headersObj)
      .map(([k, v]) => `${k}: ${v}\r\n`)
      .join('');

    return {
      id: raw.id,
      title: raw.title || 'Unknown Title',
      artist: raw.artist || raw.uploader || raw.channel || 'Unknown Artist',
      album: raw.album || '',
      duration: Number(raw.duration) || 0,
      thumbnail: raw.thumbnail || '',
      streamUrl: raw.streamUrl || raw.url || '',
      httpHeadersObj: headersObj,
      httpHeaders,
      ext: raw.ext || '',
      acodec: raw.acodec || '',
      abr: Number(raw.abr) || 0,
      filesize: Number(raw.filesize || raw.filesize_approx) || 0,
      formatId: String(raw.formatId || raw.format_id || '')
    };
  }

  extractWithCli(videoId) {
    return new Promise((resolve, reject) => {
      const args = ['-j', '--no-playlist', '--js-runtimes', 'node'];
      if (this.hasCookiesFile()) {
        args.push('--cookies', this.cookiesFile);
        args.push('--extractor-args', 'youtube:player_client=web_music');
      } else {
        args.push('--extractor-args', 'youtube:player_client=android');
      }
      args.push('-f', FORMAT_SELECTOR, `https://www.youtube.com/watch?v=${videoId}`);

      execFile(this.ytdlpPath, args, { timeout: 25000, maxBuffer: 10 * 1024 * 1024 }, (err, stdout) => {
        if (err) return reject(err);
        try {
          const data = JSON.parse(stdout);
          resolve(this.normalizeMeta(data));
        } catch (e) {
          reject(e);
        }
      });
    });
  }

  start() {
    this.isStopping = false;
    this.startWorker();
    return new Promise((resolve, reject) => {
      this.server = http.createServer(this.handleRequest.bind(this));
      this.server.on('error', reject);
      this.server.listen(this.port, '0.0.0.0', () => {
        resolve(this.port);
      });
    });
  }

  stopStream() {
    const upstreamReq = this.currentUpstreamReq;
    const ytdlp = this.currentYtdlpProc;
    const ffmpeg = this.currentFfmpegProc;
    const res = this.currentResponse;

    this.currentUpstreamReq = null;
    this.currentYtdlpProc = null;
    this.currentFfmpegProc = null;
    this.currentResponse = null;
    this.isCurrentlyStreaming = false;

    if (upstreamReq) {
      try { upstreamReq.destroy(); } catch (e) { }
    }

    if (ytdlp) {
      try {
        if (ytdlp.stdout) {
          ytdlp.stdout.unpipe();
          ytdlp.stdout.destroy();
        }
        ytdlp.kill('SIGTERM');
      } catch (e) { }
    }

    if (ffmpeg) {
      try {
        if (ffmpeg.stdin) ffmpeg.stdin.destroy();
        if (ffmpeg.stdout) {
          ffmpeg.stdout.unpipe();
          ffmpeg.stdout.destroy();
        }
        ffmpeg.kill('SIGTERM');
      } catch (e) { }
    }

    if (res && !res.writableEnded) {
      try { res.end(); } catch (e) { }
    }
  }

  waitForStreaming(timeoutMs = 6000) {
    if (this.isCurrentlyStreaming) {
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.removeListener('streaming', onStreaming);
        resolve(false);
      }, timeoutMs);

      const onStreaming = () => {
        clearTimeout(timer);
        resolve(true);
      };

      this.once('streaming', onStreaming);
    });
  }

  stop() {
    this.isStopping = true;
    this.stopStream();
    this.stopWorker();
    this.streamCompleted = false;
    if (this.server) {
      this.server.close();
    }
    this.httpsAgent.destroy();
    this.httpAgent.destroy();
  }

  async fetchVideoMeta(videoId, { forceRefresh = false } = {}) {
    if (!forceRefresh) {
      const cachedMeta = this.getCachedMeta(videoId);
      if (cachedMeta) {
        return cachedMeta;
      }
      if (this.metaInFlight.has(videoId)) {
        return this.metaInFlight.get(videoId);
      }
    }

    const startTime = Date.now();
    const promise = (async () => {
      let meta;
      let source = 'worker';
      if (!this.workerDisabled && this.workerProc) {
        try {
          meta = await this.extractWithWorker(videoId);
        } catch (workerErr) {
          source = 'cli-fallback';
          console.warn(`[StreamServer] Worker failed for ${videoId} (${workerErr.message}), retrying via CLI...`);
          meta = await this.extractWithCli(videoId);
        }
      } else {
        source = 'cli';
        meta = await this.extractWithCli(videoId);
      }

      const elapsedMs = Date.now() - startTime;
      console.log(
        `[StreamServer] Meta for ${videoId} in ${elapsedMs}ms (${source}): ` +
        `${meta.ext || '?'}/${meta.acodec || '?'} ${meta.abr ? `${meta.abr}kbps` : ''} [itag=${meta.formatId || '?'}]`
      );

      this.setCachedMeta(videoId, meta);
      this.emit('metadata', { videoId, meta });
      return meta;
    })().finally(() => {
      if (this.metaInFlight.get(videoId) === promise) {
        this.metaInFlight.delete(videoId);
      }
    });

    this.metaInFlight.set(videoId, promise);
    return promise;
  }

  prefetchVideoMeta(videoId) {
    if (!videoId || this.getCachedMeta(videoId) || this.metaInFlight.has(videoId)) {
      return;
    }
    console.log(`[StreamServer] Prefetching next track metadata: ${videoId}`);
    this.fetchVideoMeta(videoId).catch((err) => {
      console.warn(`[StreamServer] Prefetch failed for ${videoId}: ${err.message}`);
    });
  }

  buildUpstreamHeaders(meta, rangeHeader = null) {
    const headers = {};
    if (meta && meta.httpHeadersObj) {
      for (const [k, v] of Object.entries(meta.httpHeadersObj)) {
        const lower = k.toLowerCase();
        if (lower === 'host' || lower === 'connection' || lower === 'accept-encoding') continue;
        headers[k] = v;
      }
    }
    if (rangeHeader) {
      headers['Range'] = rangeHeader;
    }
    return headers;
  }

  parseContentRangeIsEof(contentRange) {
    if (!contentRange) return false;
    // Example: "bytes 0-1048575/3456789"
    const match = contentRange.match(/bytes\s+(\d+)-(\d+)\/(\d+)/i);
    if (!match) return false;
    const end = parseInt(match[2], 10);
    const total = parseInt(match[3], 10);
    return total > 0 && end + 1 >= total;
  }

  streamPassthrough(req, res, videoId, meta, { retried = false, redirectDepth = 0, targetUrl = null, requestStart = Date.now() } = {}) {
    const streamUrl = targetUrl || meta.streamUrl;
    const parsedUrl = new URL(streamUrl);
    const client = parsedUrl.protocol === 'https:' ? https : http;
    const agent = parsedUrl.protocol === 'https:' ? this.httpsAgent : this.httpAgent;
    const rangeHeader = req.headers.range || null;

    const upstreamReq = client.request({
      protocol: parsedUrl.protocol,
      hostname: parsedUrl.hostname,
      port: parsedUrl.port || undefined,
      path: parsedUrl.pathname + parsedUrl.search,
      method: 'GET',
      headers: this.buildUpstreamHeaders(meta, rangeHeader),
      agent,
      timeout: 15000
    }, (upstreamRes) => {
      const status = upstreamRes.statusCode || 500;

      // Follow redirects if YouTube CDN returns one
      if ([301, 302, 303, 307, 308].includes(status) && upstreamRes.headers.location && redirectDepth < 3) {
        upstreamRes.resume();
        const nextUrl = new URL(upstreamRes.headers.location, streamUrl).toString();
        this.streamPassthrough(req, res, videoId, meta, {
          retried,
          redirectDepth: redirectDepth + 1,
          targetUrl: nextUrl,
          requestStart
        });
        return;
      }

      // Expired CDN URL in cache: invalidate, refresh metadata once, and retry transparently
      if ((status === 403 || status === 410) && !retried) {
        upstreamRes.resume();
        console.warn(`[StreamServer] Upstream HTTP ${status} for ${videoId}; refreshing expired CDN URL...`);
        this.invalidateMeta(videoId);
        this.fetchVideoMeta(videoId, { forceRefresh: true })
          .then((freshMeta) => {
            if (res.writableEnded || req.destroyed) return;
            if (this.isM4aStream(freshMeta)) {
              this.streamPassthrough(req, res, videoId, freshMeta, { retried: true, requestStart });
            } else {
              this.streamWithFfmpeg(req, res, videoId, freshMeta, 0, requestStart);
            }
          })
          .catch((err) => {
            console.error(`[StreamServer] Failed to refresh CDN URL for ${videoId}:`, err.message);
            if (!res.headersSent) {
              res.writeHead(502, { 'Content-Type': 'text/plain' });
            }
            if (!res.writableEnded) res.end('Upstream stream unavailable');
          });
        return;
      }

      if (status < 200 || status >= 300) {
        upstreamRes.resume();
        console.error(`[StreamServer] Upstream HTTP ${status} for ${videoId}`);
        if (!res.headersSent) {
          res.writeHead(502, { 'Content-Type': 'text/plain' });
        }
        if (!res.writableEnded) res.end(`Upstream error ${status}`);
        return;
      }

      const respHeaders = {
        'Content-Type': 'audio/mp4',
        'Accept-Ranges': 'bytes',
        'Server': 'KefYtStreamServer/2.0',
        'Connection': 'close',
        'icy-name': `${meta.artist} - ${meta.title}`
      };

      if (upstreamRes.headers['content-length']) {
        respHeaders['Content-Length'] = upstreamRes.headers['content-length'];
        // Learn exact filesize if yt-dlp didn't report one
        if (!meta.filesize && status === 200) {
          meta.filesize = parseInt(upstreamRes.headers['content-length'], 10) || 0;
        }
      }
      if (upstreamRes.headers['content-range']) {
        respHeaders['Content-Range'] = upstreamRes.headers['content-range'];
      }

      res.writeHead(status, respHeaders);

      const isFinalSegment = status === 200 || this.parseContentRangeIsEof(upstreamRes.headers['content-range']);
      let streamNotified = false;
      let aborted = false;

      upstreamRes.on('data', () => {
        if (!streamNotified) {
          streamNotified = true;
          this.isCurrentlyStreaming = true;
          const ttfb = Date.now() - requestStart;
          console.log(
            `[StreamServer] Streaming "${meta.title}" (${meta.artist}) via m4a-passthrough ` +
            `(${meta.abr || '?'}kbps, HTTP ${status}, TTFB: ${ttfb}ms)`
          );
          this.emit('streaming', { videoId, startPos: 0, mode: 'm4a-passthrough' });
        }
      });

      upstreamRes.on('error', (err) => {
        aborted = true;
        if (err.code !== 'EPIPE' && err.code !== 'ECONNRESET') {
          console.warn(`[StreamServer] Upstream stream error for ${videoId}:`, err.message);
        }
        if (!res.writableEnded) {
          try { res.end(); } catch (e) { }
        }
      });

      upstreamRes.on('end', () => {
        if (!aborted && isFinalSegment && this.currentResponse === res && !req.destroyed) {
          this.streamCompleted = true;
          this.streamCompletedVideoId = videoId;
          console.log(`[StreamServer] Stream for "${meta.title}" finished sending to speaker (EOF).`);
          this.emit('streamEnded', { videoId });
        }
      });

      req.on('close', () => {
        aborted = true;
        if (this.currentUpstreamReq === upstreamReq) {
          try { upstreamReq.destroy(); } catch (e) { }
          this.currentUpstreamReq = null;
        }
        if (this.currentResponse === res) {
          this.currentResponse = null;
          this.isCurrentlyStreaming = false;
        }
      });

      upstreamRes.pipe(res);
    });

    this.currentUpstreamReq = upstreamReq;

    upstreamReq.on('timeout', () => {
      upstreamReq.destroy(new Error('Upstream CDN request timed out'));
    });

    upstreamReq.on('error', (err) => {
      if (this.currentUpstreamReq !== upstreamReq) return;
      if (err.code !== 'EPIPE' && err.code !== 'ECONNRESET' && err.message !== 'socket hang up') {
        console.warn(`[StreamServer] Upstream request error for ${videoId}:`, err.message);
      }
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'text/plain' });
      }
      if (!res.writableEnded) {
        try { res.end(); } catch (e) { }
      }
    });

    upstreamReq.end();
  }

  streamWithFfmpeg(req, res, videoId, meta, startPos = 0, requestStart = Date.now()) {
    const isAacCopy = this.isM4aStream(meta);
    const modeLabel = isAacCopy ? 'aac-remux' : 'aac-transcode';

    res.writeHead(200, {
      'Content-Type': 'audio/aac',
      'Accept-Ranges': 'none',
      'Server': 'KefYtStreamServer/2.0',
      'Connection': 'close',
      'icy-name': `${meta.artist} - ${meta.title}`
    });

    const ffmpegArgs = [];
    const useDirectUrl = Boolean(meta.streamUrl);
    let ytdlp = null;

    if (useDirectUrl) {
      if (meta.httpHeaders) {
        ffmpegArgs.push('-headers', meta.httpHeaders);
      }
      if (startPos > 0) {
        ffmpegArgs.push('-ss', String(startPos));
      }
      ffmpegArgs.push(
        '-probesize', '32768',
        '-analyzeduration', '500000',
        '-fflags', '+nobuffer',
        '-reconnect', '1',
        '-reconnect_streamed', '1',
        '-reconnect_delay_max', '5',
        '-i', meta.streamUrl,
        '-vn'
      );
    } else {
      const ytdlpArgs = ['-o', '-', '-q', '--no-playlist', '--js-runtimes', 'node'];
      if (this.hasCookiesFile()) {
        ytdlpArgs.push('--cookies', this.cookiesFile);
        ytdlpArgs.push('--extractor-args', 'youtube:player_client=web_music');
      } else {
        ytdlpArgs.push('--extractor-args', 'youtube:player_client=android');
      }
      ytdlpArgs.push('-f', FORMAT_SELECTOR, `https://www.youtube.com/watch?v=${videoId}`);

      ytdlp = spawn(this.ytdlpPath, ytdlpArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
      this.currentYtdlpProc = ytdlp;

      ytdlp.on('error', (err) => {
        if (err.code !== 'EPIPE') console.warn('[StreamServer] yt-dlp error:', err.message);
      });
      if (ytdlp.stdout) ytdlp.stdout.on('error', () => { });
      ytdlp.stderr.on('data', (d) => {
        const msg = d.toString();
        if (msg.includes('ERROR')) console.error('[yt-dlp]', msg.trim());
      });

      if (startPos > 0) {
        ffmpegArgs.push('-ss', String(startPos));
      }
      ffmpegArgs.push(
        '-probesize', '32768',
        '-analyzeduration', '500000',
        '-fflags', '+nobuffer',
        '-i', 'pipe:0',
        '-vn'
      );
    }

    if (isAacCopy) {
      // Zero-reencode lossless AAC copy into ADTS framing
      ffmpegArgs.push('-c:a', 'copy', '-f', 'adts', 'pipe:1');
    } else {
      // Fallback for non-AAC sources (e.g. Opus-only tracks)
      ffmpegArgs.push('-c:a', 'aac', '-b:a', '256k', '-ar', '44100', '-ac', '2', '-f', 'adts', 'pipe:1');
    }

    const ffmpeg = spawn(this.ffmpegPath, ffmpegArgs, {
      stdio: [useDirectUrl ? 'ignore' : 'pipe', 'pipe', 'ignore']
    });
    this.currentFfmpegProc = ffmpeg;

    ffmpeg.on('error', (err) => {
      if (err.code !== 'EPIPE') console.warn('[StreamServer] ffmpeg error:', err.message);
    });
    if (ffmpeg.stdin) ffmpeg.stdin.on('error', () => { });
    if (ffmpeg.stdout) ffmpeg.stdout.on('error', () => { });

    let streamNotified = false;
    ffmpeg.stdout.on('data', () => {
      if (!streamNotified) {
        streamNotified = true;
        this.isCurrentlyStreaming = true;
        const ttfb = Date.now() - requestStart;
        console.log(
          `[StreamServer] Streaming "${meta.title}" (${meta.artist}) via ${modeLabel} ` +
          `(startPos=${startPos}s, TTFB: ${ttfb}ms)`
        );
        this.emit('streaming', { videoId, startPos, mode: modeLabel });
      }
    });

    if (!useDirectUrl && this.currentYtdlpProc) {
      this.currentYtdlpProc.stdout.pipe(ffmpeg.stdin);
      this.currentYtdlpProc.on('close', () => {
        try {
          if (ffmpeg.stdin && !ffmpeg.stdin.destroyed && ffmpeg.stdin.writable) {
            ffmpeg.stdin.end();
          }
        } catch (e) { }
      });
    }

    ffmpeg.stdout.pipe(res);

    const cleanup = () => {
      if ((ytdlp && this.currentYtdlpProc === ytdlp) || this.currentFfmpegProc === ffmpeg || this.currentResponse === res) {
        this.stopStream();
      }
    };

    req.on('close', cleanup);
    ffmpeg.on('close', (code, signal) => {
      if (this.currentFfmpegProc === ffmpeg && code === 0 && !signal) {
        this.streamCompleted = true;
        this.streamCompletedVideoId = videoId;
        console.log(`[StreamServer] Stream for "${meta.title}" finished sending to speaker (EOF).`);
        this.emit('streamEnded', { videoId });
      }
      cleanup();
    });
  }

  async handleRequest(req, res) {
    const requestStart = Date.now();
    const rangeInfo = req.headers.range ? ` [Range: ${req.headers.range}]` : '';
    console.log(`[StreamServer] HTTP ${req.method} ${req.url}${rangeInfo} from ${req.socket.remoteAddress}`);

    res.on('error', (err) => {
      if (err.code !== 'EPIPE' && err.code !== 'ECONNRESET') {
        console.warn('[StreamServer] Response socket error:', err.message);
      }
    });
    req.on('error', () => { });
    if (req.socket) req.socket.on('error', () => { });

    const urlParts = req.url.split('?')[0].split('/');
    if (urlParts[1] !== 'stream' || !urlParts[2]) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not Found');
      return;
    }

    const videoId = urlParts[2].replace(/\.(m4a|aac|mp3|wav)$/i, '');
    const urlParams = new URL(req.url, `http://localhost:${this.port}`).searchParams;
    const startPos = parseInt(urlParams.get('pos') || '0', 10);

    try {
      const meta = await this.fetchVideoMeta(videoId);
      const streamInfo = this.getStreamInfo(meta, startPos);

      if (req.method === 'HEAD') {
        const headHeaders = {
          'Content-Type': streamInfo.mimeType,
          'Accept-Ranges': streamInfo.supportsRange ? 'bytes' : 'none',
          'Server': 'KefYtStreamServer/2.0',
          'Connection': 'close'
        };
        if (streamInfo.supportsRange && meta.filesize > 0) {
          headHeaders['Content-Length'] = String(meta.filesize);
        }
        res.writeHead(200, headHeaders);
        res.end();
        return;
      }

      // Terminate any previous active stream cleanly
      this.stopStream();
      this.resetStreamEnded();
      this.currentResponse = res;

      if (streamInfo.mode === 'm4a-passthrough') {
        this.streamPassthrough(req, res, videoId, meta, { requestStart });
      } else {
        this.streamWithFfmpeg(req, res, videoId, meta, startPos, requestStart);
      }
    } catch (err) {
      console.error(`[StreamServer] Error streaming video ${videoId}:`, err.message);
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'text/plain' });
      }
      if (!res.writableEnded) {
        res.end('Error streaming audio');
      }
    }
  }
}

module.exports = StreamServer;
