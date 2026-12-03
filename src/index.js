#!/usr/bin/env node

/**
 * KEF LSX YouTube Music Cast Bridge
 * Bridges YouTube & YouTube Music "Cast to" directly to KEF LSX speakers via DLNA / UPnP.
 */

const os = require('os');
const fs = require('fs');
const net = require('net');
const path = require('path');
const dgram = require('dgram');
const { spawnSync } = require('child_process');
const YouTubeCastReceiver = require('yt-cast-receiver').default || require('yt-cast-receiver');
const { PlaylistRequestHandler, Constants } = require('yt-cast-receiver');
const StreamServer = require('./stream-server');
const KefPlayer = require('./kef-player');

function parseBool(val, defaultVal = true) {
  if (val === undefined || val === null || val === '') return defaultVal;
  if (typeof val === 'boolean') return val;
  const s = String(val).trim().toLowerCase();
  return s === 'true' || s === '1' || s === 'yes' || s === 'on';
}

// Custom PlaylistRequestHandler to bypass youtubei.js decipher errors
class SimplePlaylistRequestHandler extends PlaylistRequestHandler {
  async getPreviousNextVideos(target, playlist) {
    const videoIds = (playlist && Array.isArray(playlist.videoIds)) ? playlist.videoIds : [];
    let currentIndex = target?.context?.index;

    // Validate index against actual videoIds array to avoid jumping to wrong tracks
    // or prematurely hitting end-of-queue when playlist is windowed/reordered
    if (
      typeof currentIndex !== 'number' ||
      isNaN(currentIndex) ||
      currentIndex < 0 ||
      currentIndex >= videoIds.length ||
      videoIds[currentIndex] !== target.id
    ) {
      currentIndex = videoIds.indexOf(target.id);
    }

    const playlistId = playlist?.id || target?.context?.playlistId || null;
    const client = target?.client;
    const params = target?.context?.params;

    // Ensure target itself has a valid context object synced with videoIds
    if (!target.context) {
      target.context = {};
    }
    if (currentIndex >= 0) {
      target.context.index = currentIndex;
    } else if (typeof target.context.index !== 'number' || isNaN(target.context.index) || target.context.index < 0) {
      target.context.index = 0;
    }
    if (!target.context.playlistId && playlistId) {
      target.context.playlistId = playlistId;
    }

    let previous = null;
    let next = null;

    if (currentIndex > 0 && currentIndex < videoIds.length) {
      previous = {
        id: videoIds[currentIndex - 1],
        client,
        context: {
          playlistId,
          index: currentIndex - 1,
          ...(params ? { params } : {})
        }
      };
    }

    if (currentIndex >= 0 && currentIndex < videoIds.length - 1) {
      next = {
        id: videoIds[currentIndex + 1],
        client,
        context: {
          playlistId,
          index: currentIndex + 1,
          ...(params ? { params } : {})
        }
      };
    }

    console.log(`[Queue] Track: ${target.id} (Queue pos: ${currentIndex >= 0 ? currentIndex + 1 : '?'}/${videoIds.length || 1}) -> Next: ${next ? next.id : '(end of queue)'}`);

    return { previous, next };
  }
}

// 1. Load config file
const candidateConfigPaths = [
  process.env.CONFIG_PATH,
  path.join(process.cwd(), 'config.json'),
  path.join(__dirname, '..', 'config.json'),
  path.join(__dirname, 'config.json')
].filter(Boolean);

let configPath = candidateConfigPaths.find(p => fs.existsSync(p));

let config = {
  kef: { ip: process.env.KEF_IP || '', port: parseInt(process.env.KEF_PORT, 10) || 8080 },
  receiver: {
    deviceName: 'KEF LSX',
    dialPort: 8098,
    streamPort: 8099,
    hostIp: 'auto',
    autoStopOnSpeakerOff: true,
    autoStopOnDisconnect: true
  },
  audio: {
    ytdlpPath: 'yt-dlp',
    ffmpegPath: 'ffmpeg',
    pythonPath: 'python3',
    cookiesFile: ''
  }
};

if (configPath && fs.existsSync(configPath)) {
  try {
    const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    config = {
      ...config,
      ...parsed,
      kef: { ...config.kef, ...(parsed.kef || {}) },
      receiver: { ...config.receiver, ...(parsed.receiver || {}) },
      audio: { ...config.audio, ...(parsed.audio || {}) }
    };
  } catch (e) {
    console.warn('[Config] Failed to parse config.json, using defaults.');
  }
}

// 2. Override with Environment Variables if present (e.g. Docker / Synology)
if (process.env.KEF_IP) config.kef.ip = process.env.KEF_IP;
if (process.env.KEF_PORT) config.kef.port = parseInt(process.env.KEF_PORT, 10);
if (process.env.DEVICE_NAME) config.receiver.deviceName = process.env.DEVICE_NAME;
if (process.env.DIAL_PORT) config.receiver.dialPort = parseInt(process.env.DIAL_PORT, 10);
if (process.env.STREAM_PORT) config.receiver.streamPort = parseInt(process.env.STREAM_PORT, 10);
if (process.env.HOST_IP) config.receiver.hostIp = process.env.HOST_IP;
if (process.env.AUTO_STOP_ON_SPEAKER_OFF !== undefined) {
  config.receiver.autoStopOnSpeakerOff = parseBool(process.env.AUTO_STOP_ON_SPEAKER_OFF, true);
}
if (process.env.AUTO_STOP_ON_DISCONNECT !== undefined) {
  config.receiver.autoStopOnDisconnect = parseBool(process.env.AUTO_STOP_ON_DISCONNECT, true);
}
if (process.env.YTDLP_PATH) config.audio.ytdlpPath = process.env.YTDLP_PATH;
if (process.env.FFMPEG_PATH) config.audio.ffmpegPath = process.env.FFMPEG_PATH;
if (process.env.PYTHON_PATH) config.audio.pythonPath = process.env.PYTHON_PATH;
if (process.env.COOKIES_FILE) config.audio.cookiesFile = process.env.COOKIES_FILE;

// Auto-detect cookies.txt in DATA_DIR or ./data if not explicitly configured
if (!config.audio.cookiesFile) {
  const dataDir = process.env.DATA_DIR || path.join(process.cwd(), 'data');
  const defaultCookiesPath = path.join(dataDir, 'cookies.txt');
  if (fs.existsSync(defaultCookiesPath)) {
    config.audio.cookiesFile = defaultCookiesPath;
  }
}

// Check if speaker IP is set
if (!config.kef || !config.kef.ip) {
  console.error('Error: KEF speaker IP is not configured.');
  console.error('Please set the KEF_IP environment variable (e.g. KEF_IP=192.168.0.10) or configure "kef.ip" in config.json.');
  process.exit(1);
}

// Check if yt-dlp binary is accessible
try {
  const checkYtdlp = spawnSync(config.audio.ytdlpPath, ['--version'], { stdio: 'ignore' });
  if (checkYtdlp.error || checkYtdlp.status !== 0) {
    console.warn(`[Warning] yt-dlp binary "${config.audio.ytdlpPath}" was not found or failed to execute. Please ensure yt-dlp is installed and in PATH.`);
  }
} catch (e) { }

function getLocalIp(targetIp = config.kef.ip) {
  if (config.receiver && config.receiver.hostIp && config.receiver.hostIp !== 'auto') {
    return config.receiver.hostIp;
  }
  if (process.env.HOST_IP && process.env.HOST_IP !== 'auto') {
    return process.env.HOST_IP;
  }

  // 1. Query OS routing table for the local interface IP that routes to target speaker
  try {
    const socket = dgram.createSocket('udp4');
    socket.connect(80, targetIp);
    const addr = socket.address().address;
    socket.close();
    if (addr && addr !== '0.0.0.0' && addr !== '127.0.0.1') {
      return addr;
    }
  } catch (e) { }

  // 2. Scan network interfaces matching target subnet
  const targetSubnet = targetIp.split('.').slice(0, 3).join('.');
  const interfaces = os.networkInterfaces();
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name]) {
      if (iface.family === 'IPv4' && !iface.internal) {
        if (iface.address.startsWith(targetSubnet)) {
          return iface.address;
        }
      }
    }
  }

  // 3. Fallback to any physical LAN IPv4
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name]) {
      if (iface.family === 'IPv4' && !iface.internal && !iface.address.startsWith('172.17.') && !iface.address.startsWith('172.18.')) {
        return iface.address;
      }
    }
  }

  return '127.0.0.1';
}

function getNetworkFingerprint() {
  const interfaces = os.networkInterfaces();
  const entries = [];
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name]) {
      if (iface.family === 'IPv4' && !iface.internal) {
        entries.push(`${name}:${iface.address}`);
      }
    }
  }
  return entries.sort().join(',');
}

function checkTcpReachable(host, port, timeoutMs = 2500) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    const socket = net.createConnection({ host, port });
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

const localIp = getLocalIp(config.kef.ip);

async function bootstrap() {
  console.log('='.repeat(65));
  console.log('      KEF LSX YouTube Music Cast Bridge Server');
  console.log('='.repeat(65));
  console.log(` Speaker Target   : http://${config.kef.ip}:${config.kef.port}`);
  console.log(` Device Name      : "${config.receiver.deviceName}"`);
  console.log(` Local Stream IP  : ${localIp}:${config.receiver.streamPort}`);
  console.log(` DIAL Discovery   : Port ${config.receiver.dialPort}`);
  console.log(` Auto-Stop (Off)  : ${config.receiver.autoStopOnSpeakerOff ? 'Enabled' : 'Disabled'}`);
  console.log(` Auto-Stop (Disc) : ${config.receiver.autoStopOnDisconnect ? 'Enabled' : 'Disabled'}`);
  const cookiesActive = Boolean(config.audio.cookiesFile && fs.existsSync(config.audio.cookiesFile));
  console.log(` Audio Pipeline   : Lossless AAC/ADTS Remux (zero-reencode, 256k AAC fallback)`);
  console.log(` YouTube Cookies  : ${cookiesActive ? `${config.audio.cookiesFile} (Premium 256kbps AAC)` : 'None (mount data/cookies.txt for Premium 256kbps AAC)'}`);
  console.log('='.repeat(65));

  // 1. Start HTTP Audio Stream Server
  const streamServer = new StreamServer({
    port: config.receiver.streamPort,
    ytdlpPath: config.audio?.ytdlpPath || 'yt-dlp',
    ffmpegPath: config.audio?.ffmpegPath || 'ffmpeg',
    pythonPath: config.audio?.pythonPath || 'python3',
    cookiesFile: cookiesActive ? config.audio.cookiesFile : ''
  });
  await streamServer.start();
  console.log(`[Audio Streamer] Ready on port ${config.receiver.streamPort}`);

  // 2. Instantiate KefPlayer
  const player = new KefPlayer({
    kefIp: config.kef.ip,
    kefPort: config.kef.port,
    streamPort: config.receiver.streamPort,
    serverHost: localIp,
    streamServer,
    autoStopOnSpeakerOff: config.receiver.autoStopOnSpeakerOff
  });

  // 3. Receiver lifecycle management with automatic network/SSDP recovery
  let receiver = null;
  let pairingService = null;
  let isShuttingDown = false;
  let isRestarting = false;
  let restartTimer = null;
  let pairingRetryTimer = null;
  let restartAttempt = 0;
  let lastReceiverStartTime = 0;
  let lastNetworkFingerprint = getNetworkFingerprint();
  let lastSpeakerReachable = null;

  const clearTimers = () => {
    if (restartTimer) {
      clearTimeout(restartTimer);
      restartTimer = null;
    }
    if (pairingRetryTimer) {
      clearTimeout(pairingRetryTimer);
      pairingRetryTimer = null;
    }
  };

  const stopActiveReceiver = async () => {
    if (pairingRetryTimer) {
      clearTimeout(pairingRetryTimer);
      pairingRetryTimer = null;
    }
    if (pairingService) {
      try {
        pairingService.removeAllListeners();
        pairingService.stop();
      } catch (e) { }
      pairingService = null;
    }
    if (receiver) {
      const oldReceiver = receiver;
      receiver = null;
      try {
        oldReceiver.removeAllListeners();
        if (oldReceiver.status === Constants.STATUSES.RUNNING) {
          await oldReceiver.stop();
        }
      } catch (e) { }
    }
  };

  const scheduleReceiverRestart = (reason, immediate = false) => {
    if (isShuttingDown || restartTimer || isRestarting) return;
    const delayMs = immediate ? 1000 : Math.min(30000, 5000 * Math.pow(2, Math.min(restartAttempt, 3)));
    restartAttempt += 1;
    console.warn(`[Cast Receiver] Scheduling receiver restart in ${Math.round(delayMs / 1000)}s (reason: ${reason})...`);
    restartTimer = setTimeout(() => {
      restartTimer = null;
      restartReceiver(reason).catch((err) => {
        console.error('[Cast Receiver] Restart attempt failed:', err.message);
        scheduleReceiverRestart('retry after failed start');
      });
    }, delayMs);
  };

  const startReceiver = async (isRecovery = false) => {
    // Refresh local IP in case DHCP / interface changed during a network outage
    const currentLocalIp = getLocalIp(config.kef.ip);
    player.setServerHost(currentLocalIp);

    const newReceiver = new YouTubeCastReceiver(player, {
      app: {
        playlistRequestHandler: new SimplePlaylistRequestHandler()
      },
      dial: {
        port: config.receiver.dialPort,
        prefix: '/ytcr'
      },
      device: {
        name: config.receiver.deviceName,
        screenName: `YouTube on ${config.receiver.deviceName}`,
        brand: 'KEF',
        model: 'LSX'
      },
      logLevel: 'INFO'
    });

    if (Constants && Constants.RESET_PLAYER_ON_DISCONNECT_POLICIES) {
      newReceiver.setResetPlayerOnDisconnectPolicy(Constants.RESET_PLAYER_ON_DISCONNECT_POLICIES.ALL_DISCONNECTED);
    }

    // Sender Events
    newReceiver.on('senderConnect', (sender) => {
      console.log(`\n[Connected] Device connected: "${sender.name}"`);
    });

    newReceiver.on('senderDisconnect', async (sender, implicit) => {
      console.log(`\n[Disconnected] Device disconnected: "${sender.name}" (Implicit: ${implicit})`);
      if (config.receiver.autoStopOnDisconnect) {
        const connectedSenders = newReceiver.getConnectedSenders();
        if (!connectedSenders || connectedSenders.length === 0) {
          console.log('[Cast Receiver] All devices disconnected. Stopping speaker playback and stream...');
          await player.stop().catch(() => { });
        }
      }
    });

    newReceiver.on('error', (err) => {
      console.warn('[Cast Receiver] Error:', err?.message || err);
    });

    newReceiver.on('terminate', (err) => {
      if (isShuttingDown || receiver !== newReceiver) return;
      console.error('[Cast Receiver] Receiver terminated (likely network failure):', err?.message || err);
      scheduleReceiverRestart('receiver terminated');
    });

    // Pairing Code Service (Link with TV code)
    const newPairingService = newReceiver.getPairingCodeRequestService();
    newPairingService.on('response', (code) => {
      const formatted = code.replace(/(\d{3})(?=\d)/g, '$1 ');
      console.log('\n' + '-'.repeat(65));
      console.log(`  YOUTUBE TV LINK CODE : [ ${formatted} ]`);
      console.log('  In YouTube Music App: Tap Cast -> "Link with TV code"');
      console.log('  Enter this code to link your speakers permanently!');
      console.log('-'.repeat(65) + '\n');
    });

    newPairingService.on('error', (err) => {
      console.warn('[Pairing Code Service] Error:', err.message);
      if (!isShuttingDown && receiver === newReceiver && newReceiver.status === Constants.STATUSES.RUNNING) {
        if (pairingRetryTimer) clearTimeout(pairingRetryTimer);
        pairingRetryTimer = setTimeout(() => {
          pairingRetryTimer = null;
          if (!isShuttingDown && receiver === newReceiver && newReceiver.status === Constants.STATUSES.RUNNING) {
            console.log('[Pairing Code Service] Retrying pairing code service...');
            newPairingService.start();
          }
        }, 30000);
      }
    });

    receiver = newReceiver;
    pairingService = newPairingService;

    await newReceiver.start();
    newPairingService.start();
    restartAttempt = 0;
    lastReceiverStartTime = Date.now();
    lastNetworkFingerprint = getNetworkFingerprint();

    if (isRecovery) {
      console.log(`[Cast Receiver] Recovered and re-broadcasting "${config.receiver.deviceName}" on ${currentLocalIp} (DIAL port ${config.receiver.dialPort})!`);
    } else {
      console.log(`[Cast Receiver] Broadcasting "${config.receiver.deviceName}" on local network!`);
      console.log('   Open YouTube Music on your phone or PC and tap the Cast button.\n');
    }
  };

  const restartReceiver = async (reason) => {
    if (isShuttingDown || isRestarting) return;
    isRestarting = true;
    try {
      console.log(`[Cast Receiver] Restarting receiver (${reason})...`);
      await stopActiveReceiver();
      // Give OS a brief moment to release DIAL TCP/SSDP sockets cleanly
      await new Promise(resolve => setTimeout(resolve, 1000));
      await startReceiver(true);
    } catch (err) {
      console.error(`[Cast Receiver] Failed to restart receiver (${reason}):`, err.message);
      await stopActiveReceiver();
      throw err;
    } finally {
      isRestarting = false;
    }
  };

  // Initial start (retry automatically if network is not ready yet at container boot)
  try {
    await startReceiver(false);
  } catch (err) {
    console.error('[Receiver Error] Initial start failed, will keep retrying:', err.message);
    scheduleReceiverRestart('initial start failed');
  }

  // 4. Network & SSDP Discovery Watchdog
  // Handles two silent failure modes in peer-ssdp/peer-dial:
  // (a) Interface / IP changes or router/LAN drops that lose IGMP multicast membership (239.255.255.250)
  // (b) SSDP max-age=1800 expiry without periodic ssdp:alive re-announcements
  const SSDP_IDLE_REFRESH_MS = 20 * 60 * 1000; // 20 minutes (< 30 min SSDP max-age)
  const watchdogTimer = setInterval(async () => {
    if (isShuttingDown || isRestarting || restartTimer) return;

    // 1. If receiver is not running, recover it
    if (!receiver || receiver.status !== Constants.STATUSES.RUNNING) {
      scheduleReceiverRestart('receiver not running');
      return;
    }

    const connectedSenders = receiver.getConnectedSenders() || [];
    const isIdle = connectedSenders.length === 0 && !player.isPlaying;

    // 2. Detect network interface / IP changes
    const currentFingerprint = getNetworkFingerprint();
    if (currentFingerprint !== lastNetworkFingerprint) {
      console.warn(`[Network Watchdog] Network interfaces changed ("${lastNetworkFingerprint}" -> "${currentFingerprint}")`);
      lastNetworkFingerprint = currentFingerprint;
      if (currentFingerprint.length > 0) {
        scheduleReceiverRestart('network interface change', true);
        return;
      }
    }

    // 3. When idle, monitor LAN/speaker reachability and periodically refresh SSDP/DIAL
    if (isIdle) {
      const speakerReachable = await checkTcpReachable(config.kef.ip, config.kef.port, 2500);
      if (lastSpeakerReachable === false && speakerReachable === true) {
        lastSpeakerReachable = true;
        console.log('[Network Watchdog] LAN / KEF speaker connectivity restored. Refreshing DIAL/SSDP discovery...');
        scheduleReceiverRestart('LAN/speaker connectivity restored', true);
        return;
      }
      lastSpeakerReachable = speakerReachable;

      if (lastReceiverStartTime > 0 && Date.now() - lastReceiverStartTime >= SSDP_IDLE_REFRESH_MS) {
        console.log('[Network Watchdog] Periodic idle SSDP/DIAL refresh to maintain Cast discovery...');
        scheduleReceiverRestart('periodic SSDP refresh', true);
      }
    }
  }, 15000);

  // Graceful shutdown
  const shutdown = async () => {
    isShuttingDown = true;
    console.log('\nShutting down KEF Cast Bridge...');
    clearInterval(watchdogTimer);
    clearTimers();
    await stopActiveReceiver();
    streamServer.stop();
    await player.doStop().catch(() => { });
    if (player.kef && typeof player.kef.destroy === 'function') {
      player.kef.destroy();
    }
    console.log('Goodbye!');
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  process.on('uncaughtException', (err) => {
    if (err.code === 'EPIPE' || err.code === 'ECONNRESET') {
      // Ignore broken pipe or connection resets from aborted media streaming
      return;
    }
    console.error('Fatal uncaught exception:', err);
    process.exit(1);
  });

  process.on('unhandledRejection', (reason) => {
    console.warn('[Warning] Unhandled promise rejection:', reason);
  });
}

bootstrap().catch((err) => {
  console.error('Fatal initialization error:', err);
  process.exit(1);
});
