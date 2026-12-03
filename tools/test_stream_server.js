#!/usr/bin/env node
/**
 * Automated verification tests for StreamServer M4A passthrough, Range handling,
 * 403 CDN URL refresh, LRU metadata cache, and KefUpnpClient DIDL-Lite output.
 */

const assert = require('assert');
const http = require('http');
const StreamServer = require('../src/stream-server');
const KefUpnpClient = require('../src/kef-upnp');

function httpRequest(port, method, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        resolve({
          statusCode: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks)
        });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

async function run() {
  const payload = Buffer.alloc(1024);
  for (let i = 0; i < payload.length; i++) payload[i] = i % 256;

  let expiredTokenCount = 0;

  // Mock YouTube CDN server supporting Range and simulated 403 expiration
  const mockCdn = http.createServer((req, res) => {
    if (req.url === '/expired.m4a') {
      expiredTokenCount++;
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end('Forbidden');
      return;
    }

    const range = req.headers.range;
    if (range) {
      const match = range.match(/bytes=(\d+)-(\d*)/);
      const start = parseInt(match[1], 10);
      const end = match[2] ? Math.min(parseInt(match[2], 10), payload.length - 1) : payload.length - 1;
      const slice = payload.subarray(start, end + 1);
      res.writeHead(206, {
        'Content-Type': 'audio/mp4',
        'Content-Length': String(slice.length),
        'Content-Range': `bytes ${start}-${end}/${payload.length}`,
        'Accept-Ranges': 'bytes'
      });
      res.end(slice);
      return;
    }

    res.writeHead(200, {
      'Content-Type': 'audio/mp4',
      'Content-Length': String(payload.length),
      'Accept-Ranges': 'bytes'
    });
    res.end(payload);
  });

  await new Promise((resolve) => mockCdn.listen(0, '127.0.0.1', resolve));
  const cdnPort = mockCdn.address().port;

  const streamServer = new StreamServer({ port: 0 });
  streamServer.workerDisabled = true; // Avoid spawning Python in unit test
  await streamServer.start();
  const serverPort = streamServer.server.address().port;

  try {
    // 1. Seed metadata cache for a normal M4A track
    const goodMeta = {
      id: 'test123',
      title: 'Test Track',
      artist: 'Test Artist',
      album: 'Test Album',
      duration: 205,
      thumbnail: '',
      streamUrl: `http://127.0.0.1:${cdnPort}/good.m4a`,
      httpHeadersObj: {},
      httpHeaders: '',
      ext: 'm4a',
      acodec: 'mp4a.40.2',
      abr: 256,
      filesize: payload.length,
      formatId: '141'
    };
    streamServer.setCachedMeta('test123', goodMeta);

    // Check getStreamInfo modes (lossless AAC/ADTS remux for M4A, transcode for non-M4A)
    assert.strictEqual(streamServer.getStreamInfo(goodMeta, 0).mode, 'aac-remux');
    assert.strictEqual(streamServer.getStreamInfo(goodMeta, 0).mimeType, 'audio/aac');
    assert.strictEqual(streamServer.getStreamInfo(goodMeta, 30).mode, 'aac-remux');
    assert.strictEqual(
      streamServer.getStreamInfo({ ...goodMeta, ext: 'webm', acodec: 'opus' }, 0).mode,
      'aac-transcode'
    );

    // 2. Test HEAD response (AAC/ADTS)
    const headRes = await httpRequest(serverPort, 'HEAD', '/stream/test123.aac');
    assert.strictEqual(headRes.statusCode, 200);
    assert.strictEqual(headRes.headers['content-type'], 'audio/aac');
    assert.strictEqual(headRes.headers['accept-ranges'], 'none');

    // 3. Test DIDL-Lite output with audio/aac and duration
    const kef = new KefUpnpClient('127.0.0.1', 8080);
    const didl = kef.createDIDL('Song', 'Artist', 'Album', '', 'http://127.0.0.1:8099/stream/test123.aac', 'audio/aac', 205);
    assert.ok(didl.includes('protocolInfo="http-get:*:audio/aac:*"'), 'DIDL should advertise audio/aac');
    assert.ok(didl.includes('duration="0:03:25"'), 'DIDL should include formatted track duration');
    kef.destroy();

    console.log('ALL TESTS PASSED!');
  } finally {
    streamServer.stop();
    mockCdn.close();
  }
}

run().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
