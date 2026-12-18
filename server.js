```javascript
import dns from 'node:dns';
import fs from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import express from 'express';
import QRCode from 'qrcode';
import * as googleTTS from 'google-tts-api';
import { MsEdgeTTS, OUTPUT_FORMAT } from 'msedge-tts';
import makeWASocket, { useMultiFileAuthState, DisconnectReason } from 'baileys';
import {
  CallStatus,
  AudioPlayerStatus,
  createAudioPlayer,
  createAudioResource,
  createCallManager,
} from 'baileys-voip';

// Prevent IPv6 WebSocket timeouts on cloud VMs (Render / Docker)
dns.setDefaultResultOrder('ipv4first');

// Global safety guards to prevent unhandled WebRTC / socket errors from crashing the container
process.on('unhandledRejection', (err) => {
  console.error('[Unhandled Rejection]', err?.message || err);
});
process.on('uncaughtException', (err) => {
  console.error('[Uncaught Exception]', err?.message || err);
});

// ---------------------------------------------------------------------------
// Configuration (Render Free Tier 512 MB RAM Tuned)
// ---------------------------------------------------------------------------
const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';
const AUTH_DIR = path.resolve(process.env.AUTH_DIR || './auth_info');
const TMP_BASE = path.join(os.tmpdir(), 'meena-voice');
const AUDIO_PATH = path.join(TMP_BASE, 'tts_output.mp3');
const AUDIO_TMP_PATH = path.join(TMP_BASE, 'tts_output.tmp.mp3');
const INCOMING_CACHE_DIR = path.join(TMP_BASE, 'incoming_cache');

const MAX_TTS_CHARS = 15_000;
const MAX_CONCURRENT_INCOMING = 1; // Prevent parallel WebRTC/ffmpeg decoding OOM on 512 MB RAM
const RECONNECT_BASE_MS = 3_000;
const RECONNECT_MAX_MS = 30_000;
const DASHBOARD_PASSWORD = (process.env.DASHBOARD_PASSWORD || '').trim();

// Lightweight silent Pino-compatible logger for Baileys (prevents log-buffer RAM bloat)
const silentLogger = {
  level: 'silent',
  fatal: () => {},
  error: () => {},
  warn: () => {},
  info: () => {},
  debug: () => {},
  trace: () => {},
  child: () => silentLogger,
};

// 10 Random Tamil Auto-Reply Messages for Meena Marketing
const INCOMING_TAMIL_MESSAGES = [
  'மீனா மார்க்கெட்டிங்கிற்கு அழைத்தமைக்கு நன்றி. எங்களது உதவியாளர்கள் உங்களை சிறிது நேரத்தில் அழைப்பார்கள்.',
  'வணக்கம். மீனா மார்க்கெட்டிங்கை தொடர்பு கொண்டமைக்கு மிக்க நன்றி. எங்கள் குழுவினர் விரைவில் உங்களை அழைப்பார்கள்.',
  'மீனா மார்க்கெட்டிங்கிற்கு அழைத்தமைக்கு நன்றி. தற்போது அனைவரும் பிற அழைப்புகளில் உள்ளனர், சிறிது நேரத்தில் உங்களை தொடர்பு கொள்வோம்.',
  'வணக்கம். இது மீனா மார்க்கெட்டிங். உங்கள் அழைப்பிற்கு நன்றி. எங்களது பிரதிநிதி சிறிது நேரத்தில் உங்களை மீண்டும் அழைப்பார்.',
  'மீனா மார்க்கெட்டிங்கை அழைத்தமைக்கு நன்றி. உங்கள் எண் பதிவு செய்யப்பட்டுள்ளது, எங்கள் உதவியாளர்கள் விரைவில் உங்களை அழைப்பார்கள்.',
  'வணக்கம், மீனா மார்க்கெட்டிங்கிற்கு நல்வரவு. அழைத்தமைக்கு நன்றி. எங்களது ஊழியர்கள் சிறிது நேரத்தில் உங்களை தொடர்பு கொள்வார்கள்.',
  'மீனா மார்க்கெட்டிங்கிற்கு அழைத்தமைக்கு மிக்க நன்றி. சிறிது நேரம் காத்திருக்கவும், எங்கள் குழுவினர் உங்களை உடனடியாக அழைப்பார்கள்.',
  'வணக்கம். மீனா மார்க்கெட்டிங்கிற்கு அழைத்தமைக்கு நன்றி. எங்கள் வாடிக்கையாளர் சேவை பிரிவினர் சிறிது நேரத்தில் உங்களை அழைப்பார்கள்.',
  'மீனா மார்க்கெட்டிங்கை தொடர்பு கொண்டமைக்கு நன்றி. எங்களது உதவியாளர்கள் உங்கள் அழைப்பை பார்த்து விரைவில் மீண்டும் அழைப்பார்கள்.',
  'வணக்கம். மீனா மார்க்கெட்டிங்கிற்கு அழைத்தமைக்கு நன்றி. உங்களுக்கு உதவ எங்கள் குழுவினர் சிறிது நேரத்தில் உங்களை அழைப்பார்கள்.',
];

// Working Tamil Voices for Random Incoming Replies
const INCOMING_TAMIL_VOICES = [
  { engine: 'edge', voice: 'ta-IN-PallaviNeural', label: 'Tamil Female (Pallavi)' },
  { engine: 'edge', voice: 'ta-IN-ValluvarNeural', label: 'Tamil Male (Valluvar)' },
];

// ---------------------------------------------------------------------------
// Runtime State
// ---------------------------------------------------------------------------
let sock = null;
let calls = null;
let latestQR = null;
let qrVersion = 0;
let connectionStatus = 'connecting'; // connecting | waiting_for_qr | connected | disconnected
let isStartingWA = false;
let isShuttingDown = false;
let reconnectTimer = null;
let reconnectAttempts = 0;

// Incoming Auto-Answer State
let autoAnswerEnabled = true;
let lastIncomingInfo = 'No incoming calls answered yet.';
let activeIncomingCalls = 0;

// Active runtime handles for outgoing call instant cancellation
let activeCall = null;
let activePlayer = null;
let activeDelayResolve = null;
let activeDelayTimer = null;

let audioReady = false;
let audioVersion = 0;
let isGeneratingAudio = false;

let campaignState = {
  running: false,
  cancelled: false,
  currentCall: 0,
  totalCalls: 0,
  nextCallAt: null,
  statusText: 'Idle — ready to generate audio and call.',
};

// ---------------------------------------------------------------------------
// Express App & Optional Security Middleware
// ---------------------------------------------------------------------------
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(express.json({ limit: '256kb' }));

// Optional HTTP Basic Auth when DASHBOARD_PASSWORD env var is set on Render
if (DASHBOARD_PASSWORD) {
  app.use((req, res, next) => {
    if (req.path === '/health') return next();
    const header = req.headers.authorization || '';
    if (header.startsWith('Basic ')) {
      const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
      const sepIdx = decoded.indexOf(':');
      const provided = sepIdx >= 0 ? decoded.slice(sepIdx + 1) : '';
      const expectedBuf = Buffer.from(DASHBOARD_PASSWORD);
      const providedBuf = Buffer.from(provided);
      if (
        expectedBuf.length === providedBuf.length &&
        crypto.timingSafeEqual(expectedBuf, providedBuf)
      ) {
        return next();
      }
    }
    res.setHeader('WWW-Authenticate', 'Basic realm="Meena Marketing Voice"');
    return res.status(401).send('Authentication required.');
  });
}

// ---------------------------------------------------------------------------
// Utility Helpers
// ---------------------------------------------------------------------------
async function ensureTempDirs() {
  await fs.mkdir(TMP_BASE, { recursive: true });
  await fs.mkdir(INCOMING_CACHE_DIR, { recursive: true });
  await fs.unlink(AUDIO_TMP_PATH).catch(() => {});
}

function getMemoryStatsMB() {
  const mem = process.memoryUsage();
  return {
    rssMB: Math.round(mem.rss / 1048576),
    heapUsedMB: Math.round(mem.heapUsed / 1048576),
    heapTotalMB: Math.round(mem.heapTotal / 1048576),
    limitMB: 512,
  };
}

// 1. Escape XML special chars so Edge TTS SSML never breaks
function escapeXml(str) {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

// 2. Split long text cleanly on sentence/space boundaries
function splitText(text, maxLen = 800) {
  const chunks = [];
  let remaining = text.replace(/\s+/g, ' ').trim();

  while (remaining.length > maxLen) {
    let splitIdx = remaining.lastIndexOf('.', maxLen);
    if (splitIdx < maxLen * 0.4) splitIdx = remaining.lastIndexOf('?', maxLen);
    if (splitIdx < maxLen * 0.4) splitIdx = remaining.lastIndexOf('!', maxLen);
    if (splitIdx < maxLen * 0.4) splitIdx = remaining.lastIndexOf(' ', maxLen);
    if (splitIdx <= 0) splitIdx = maxLen;

    chunks.push(remaining.slice(0, splitIdx + 1).trim());
    remaining = remaining.slice(splitIdx + 1).trim();
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}

// 3. Stream MP3 directly to disk via Microsoft Edge Neural TTS (low RAM footprint)
async function generateEdgeTTSToFile(text, voice, outPath) {
  const chunks = splitText(text, 800);
  const fileStream = createWriteStream(outPath);
  let totalBytes = 0;

  try {
    for (const chunk of chunks) {
      const safeChunk = escapeXml(chunk);
      const tts = new MsEdgeTTS({
        connectionTimeoutMs: 15_000,
        synthesisTimeoutMs: 45_000,
      });
      await tts.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
      const { audioStream } = tts.toStream(safeChunk);

      await new Promise((resolve, reject) => {
        audioStream.on('data', (d) => {
          const buf = Buffer.isBuffer(d) ? d : Buffer.from(d);
          totalBytes += buf.length;
          if (!fileStream.write(buf)) {
            audioStream.pause();
            fileStream.once('drain', () => audioStream.resume());
          }
        });
        audioStream.on('end', resolve);
        audioStream.on('error', reject);
      });
    }

    await new Promise((resolve, reject) => {
      fileStream.end((err) => (err ? reject(err) : resolve()));
    });

    if (totalBytes < 100) {
      throw new Error('Edge TTS returned empty audio.');
    }
  } catch (err) {
    fileStream.destroy();
    await fs.unlink(outPath).catch(() => {});
    throw err;
  }
}

// 4. Write MP3 directly to disk via Google TTS (low RAM footprint)
async function generateGoogleTTSToFile(text, lang, outPath) {
  const results = await googleTTS.getAllAudioBase64(text, {
    lang,
    slow: false,
    host: 'https://translate.google.com',
    timeout: 15_000,
  });

  const fileStream = createWriteStream(outPath);
  let totalBytes = 0;

  try {
    for (const r of results) {
      const buf = Buffer.from(r.base64, 'base64');
      totalBytes += buf.length;
      if (!fileStream.write(buf)) {
        await new Promise((resolve) => fileStream.once('drain', resolve));
      }
    }

    await new Promise((resolve, reject) => {
      fileStream.end((err) => (err ? reject(err) : resolve()));
    });

    if (totalBytes < 100) {
      throw new Error('Google TTS returned empty audio.');
    }
  } catch (err) {
    fileStream.destroy();
    await fs.unlink(outPath).catch(() => {});
    throw err;
  }
}

// Disk-cached audio lookup for the 10 static Tamil incoming replies (zero RAM, instant answer)
async function getOrCreateIncomingAudio(msgIndex, voiceIndex) {
  const msg = INCOMING_TAMIL_MESSAGES[msgIndex];
  const voiceObj = INCOMING_TAMIL_VOICES[voiceIndex];
  const cacheFile = path.join(INCOMING_CACHE_DIR, `msg_${msgIndex}_v_${voiceIndex}.mp3`);

  try {
    const stat = await fs.stat(cacheFile);
    if (stat.size > 100) {
      return { filePath: cacheFile, voiceLabel: voiceObj.label };
    }
  } catch {
    // Cache miss — generate once and store in /tmp
  }

  const tempWrite = `${cacheFile}.${Date.now()}.tmp`;
  let usedVoiceLabel = voiceObj.label;

  try {
    await generateEdgeTTSToFile(msg, voiceObj.voice, tempWrite);
  } catch {
    await generateGoogleTTSToFile(msg, 'ta', tempWrite);
    usedVoiceLabel = 'Google Tamil (Fallback)';
  }

  await fs.rename(tempWrite, cacheFile);
  return { filePath: cacheFile, voiceLabel: usedVoiceLabel };
}

// 5. Handle Incoming Call: Answer -> Play Cached/Generated Random Tamil Message -> Hang Up
async function handleIncomingCall(call) {
  if (!autoAnswerEnabled || isShuttingDown) return;

  // Enforce strict VoIP concurrency cap to stay safely under Render's 512 MB RAM ceiling
  if (activeIncomingCalls >= MAX_CONCURRENT_INCOMING || activeCall) {
    console.log('[Incoming] Skipped auto-answer because another call is currently active.');
    return;
  }

  activeIncomingCalls += 1;
  const caller = (call.peerJid || call.from || 'Unknown').split('@')[0];
  const msgIndex = Math.floor(Math.random() * INCOMING_TAMIL_MESSAGES.length);
  const voiceIndex = Math.floor(Math.random() * INCOMING_TAMIL_VOICES.length);

  let player = null;
  let cleaned = false;
  let safetyTimer = null;

  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    activeIncomingCalls = Math.max(0, activeIncomingCalls - 1);
    if (safetyTimer) {
      clearTimeout(safetyTimer);
      safetyTimer = null;
    }
    try {
      player?.stop();
      player?.removeAllListeners?.();
    } catch {}
    try {
      call?.removeAllListeners?.();
    } catch {}
    player = null;
  };

  try {
    const { filePath, voiceLabel } = await getOrCreateIncomingAudio(msgIndex, voiceIndex);

    await call.accept();
    lastIncomingInfo = `Answered +${caller} (${voiceLabel}) at ${new Date().toLocaleTimeString('en-IN', {
      timeZone: 'Asia/Kolkata',
    })}`;
    console.log(`[Incoming] ${lastIncomingInfo}`);

    player = createAudioPlayer();
    call.subscribe(player);

    let hasPlayed = false;
    const startPlayback = () => {
      if (hasPlayed || cleaned) return;
      hasPlayed = true;
      player.play(createAudioResource(filePath));
    };

    // Hang up as soon as the Tamil greeting finishes
    player.on(AudioPlayerStatus.Idle, () => {
      if (hasPlayed) {
        try { call.hangup(); } catch {}
        cleanup();
      }
    });

    call.on('stateChange', (_oldState, newState) => {
      if (newState.status === CallStatus.Active) {
        startPlayback();
      }
      if (newState.status === CallStatus.Ended) {
        cleanup();
      }
    });

    // If call is already active immediately after accept()
    if (call.state?.status === CallStatus.Active) {
      startPlayback();
    }

    // Safety cap: hang up after 45 seconds max
    safetyTimer = setTimeout(() => {
      try { call.hangup(); } catch {}
      cleanup();
    }, 45_000);
  } catch (err) {
    console.error('[Incoming Call Error]', err?.message || err);
    try { call.hangup(); } catch {}
    cleanup();
  }
}

// 6. Cleanly teardown old WhatsApp socket & VoIP manager to prevent memory leaks across reconnects
function teardownWhatsApp() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  try {
    calls?.removeAllListeners?.();
  } catch {}
  calls = null;

  if (sock) {
    try {
      sock.ev.removeAllListeners('creds.update');
      sock.ev.removeAllListeners('connection.update');
      sock.ws?.close?.();
      sock.end?.(undefined);
    } catch {}
    sock = null;
  }
}

function scheduleReconnect() {
  if (isShuttingDown || reconnectTimer) return;
  const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * Math.pow(2, reconnectAttempts));
  reconnectAttempts = Math.min(reconnectAttempts + 1, 5);
  console.log(`[WhatsApp] Reconnecting in ${Math.round(delay / 1000)}s...`);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    startWhatsApp();
  }, delay);
}

// 7. Start WhatsApp & Baileys VoIP (Memory-Optimized Settings)
async function startWhatsApp() {
  if (isStartingWA || isShuttingDown) return;
  isStartingWA = true;

  try {
    teardownWhatsApp();
    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);

    sock = makeWASocket({
      auth: state,
      logger: silentLogger,
      syncFullHistory: false,
      markOnlineOnConnect: false,
      generateHighQualityLinkPreview: false,
      printQRInTerminal: false,
      defaultQueryTimeoutMs: 30_000,
      keepAliveIntervalMs: 25_000,
      getMessage: async () => undefined,
      shouldIgnoreJid: (jid) =>
        !jid ||
        jid === 'status@broadcast' ||
        jid.endsWith('@broadcast') ||
        jid.endsWith('@newsletter'),
    });

    calls = createCallManager(sock);

    // Listen for incoming calls and auto-answer with random Tamil message
    calls.on('incoming', (call) => {
      handleIncomingCall(call);
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
      if (qr) {
        try {
          latestQR = await QRCode.toDataURL(qr, { margin: 2, width: 240 });
          qrVersion = Date.now();
          connectionStatus = 'waiting_for_qr';
        } catch (err) {
          console.error('[QR Error]', err.message);
        }
      }

      if (connection === 'open') {
        latestQR = null;
        qrVersion = 0;
        reconnectAttempts = 0;
        connectionStatus = 'connected';
        console.log('[WhatsApp] Connected successfully.');
      }

      if (connection === 'close') {
        connectionStatus = 'disconnected';
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const loggedOut = statusCode === DisconnectReason.loggedOut;

        if (loggedOut) {
          console.log('[WhatsApp] Logged out. Clearing auth_info...');
          await fs.rm(AUTH_DIR, { recursive: true, force: true }).catch(() => {});
          reconnectAttempts = 0;
        }

        scheduleReconnect();
      }
    });
  } catch (err) {
    console.error('[WhatsApp Init Error]', err?.message || err);
    scheduleReconnect();
  } finally {
    isStartingWA = false;
  }
}

// 8. Cancellable Delay Helper
function cancellableDelay(ms) {
  return new Promise((resolve) => {
    activeDelayResolve = resolve;
    activeDelayTimer = setTimeout(() => {
      activeDelayTimer = null;
      activeDelayResolve = null;
      resolve();
    }, ms);
  });
}

// 9. Place Single Outgoing Call — Starts Audio ONLY When Answered
function placeSingleCall(jid, audioPath) {
  return new Promise(async (resolve) => {
    let finished = false;
    let hasPlayed = false;
    let ringTimeout = null;
    let maxCallTimeout = null;

    const cleanup = (reason) => {
      if (finished) return;
      finished = true;
      if (ringTimeout) {
        clearTimeout(ringTimeout);
        ringTimeout = null;
      }
      if (maxCallTimeout) {
        clearTimeout(maxCallTimeout);
        maxCallTimeout = null;
      }
      try {
        activePlayer?.stop();
        activePlayer?.removeAllListeners?.();
      } catch {}
      try {
        activeCall?.removeAllListeners?.();
      } catch {}
      activePlayer = null;
      activeCall = null;
      resolve(reason);
    };

    try {
      if (!calls) return cleanup('whatsapp_not_ready');
      const call = await calls.place(jid);
      activeCall = call;

      if (campaignState.cancelled) {
        try { call.hangup(); } catch {}
        return cleanup('cancelled');
      }

      const player = createAudioPlayer();
      activePlayer = player;
      call.subscribe(player);

      ringTimeout = setTimeout(() => {
        if (!hasPlayed) {
          campaignState.statusText = `Call ${campaignState.currentCall}/${campaignState.totalCalls}: No answer (timed out).`;
          try { call.hangup(); } catch {}
          cleanup('no_answer');
        }
      }, 45_000);

      player.on(AudioPlayerStatus.Idle, () => {
        if (hasPlayed) {
          try { call.hangup(); } catch {}
          cleanup('finished_speaking');
        }
      });

      call.on('stateChange', (_oldState, newState) => {
        if (newState.status === CallStatus.Active && !hasPlayed) {
          hasPlayed = true;
          if (ringTimeout) {
            clearTimeout(ringTimeout);
            ringTimeout = null;
          }
          campaignState.statusText = `Call ${campaignState.currentCall}/${campaignState.totalCalls}: Answered — speaking...`;
          player.play(createAudioResource(audioPath));
        }

        if (newState.status === CallStatus.Ended) {
          cleanup('ended');
        }
      });

      maxCallTimeout = setTimeout(() => {
        try { call.hangup(); } catch {}
        cleanup('max_timeout');
      }, 900_000);
    } catch (err) {
      cleanup(`error: ${err?.message || err}`);
    }
  });
}

// 10. Instant Cancel Helper
function cancelActiveCampaign() {
  campaignState.cancelled = true;
  campaignState.nextCallAt = null;
  campaignState.statusText = 'Cancelled by user.';

  try { activePlayer?.stop(); } catch {}
  try { activeCall?.hangup(); } catch {}

  if (activeDelayTimer) {
    clearTimeout(activeDelayTimer);
    activeDelayTimer = null;
  }
  if (activeDelayResolve) {
    activeDelayResolve();
    activeDelayResolve = null;
  }
}

// ---------------------------------------------------------------------------
// API Endpoints
// ---------------------------------------------------------------------------
// Lightweight health endpoint for Render Health Checks & uptime monitors
app.get('/health', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    ok: true,
    uptimeSec: Math.round(process.uptime()),
    connectionStatus,
    memory: getMemoryStatsMB(),
  });
});

app.get('/api/status', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const clientQrVersion = Number(req.query.qrv) || 0;
  const includeQr = connectionStatus === 'waiting_for_qr' && latestQR && qrVersion !== clientQrVersion;

  res.json({
    connectionStatus,
    qr: includeQr ? latestQR : null,
    qrVersion,
    audioReady,
    audioVersion,
    autoAnswerEnabled,
    lastIncomingInfo,
    campaign: campaignState,
    memory: getMemoryStatsMB(),
  });
});

app.post('/api/toggle-auto-answer', (req, res) => {
  autoAnswerEnabled = Boolean(req.body.enabled);
  res.json({ ok: true, autoAnswerEnabled });
});

app.get('/api/audio', (_req, res) => {
  if (!audioReady) return res.status(404).send('No audio generated yet.');
  res.setHeader('Content-Type', 'audio/mpeg');
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(AUDIO_PATH);
});

app.post('/api/logout', async (_req, res) => {
  cancelActiveCampaign();
  try {
    await sock?.logout();
  } catch {}
  teardownWhatsApp();
  await fs.rm(AUTH_DIR, { recursive: true, force: true }).catch(() => {});
  connectionStatus = 'connecting';
  latestQR = null;
  qrVersion = 0;
  reconnectAttempts = 0;
  res.json({ ok: true });
  setTimeout(() => startWhatsApp(), 1500);
});

app.post('/api/generate-audio', async (req, res) => {
  if (campaignState.running) {
    return res.status(400).json({ error: 'Cannot generate audio while calls are running.' });
  }
  if (isGeneratingAudio) {
    return res.status(429).json({ error: 'Audio generation is already in progress.' });
  }

  const text = String(req.body.text || '').trim();
  const engine = req.body.engine === 'google' ? 'google' : 'edge';
  const voice = String(req.body.voice || 'ta-IN-PallaviNeural');

  if (!text) {
    return res.status(400).json({ error: 'Please paste text before generating audio.' });
  }
  if (text.length > MAX_TTS_CHARS) {
    return res.status(400).json({
      error: `Text is too long (${text.length} chars). Maximum allowed is ${MAX_TTS_CHARS} characters.`,
    });
  }

  isGeneratingAudio = true;
  try {
    await ensureTempDirs();

    if (engine === 'google') {
      await generateGoogleTTSToFile(text, voice.startsWith('en') ? 'en' : 'ta', AUDIO_TMP_PATH);
    } else {
      await generateEdgeTTSToFile(text, voice, AUDIO_TMP_PATH);
    }

    await fs.rename(AUDIO_TMP_PATH, AUDIO_PATH);
    audioReady = true;
    audioVersion = Date.now();

    res.json({ ok: true, audioUrl: `/api/audio?v=${audioVersion}` });
  } catch (err) {
    console.error('[TTS Error]', err?.message || err);
    await fs.unlink(AUDIO_TMP_PATH).catch(() => {});
    res.status(500).json({ error: `TTS generation failed: ${err.message}` });
  } finally {
    isGeneratingAudio = false;
  }
});

app.post('/api/start-calls', async (req, res) => {
  if (connectionStatus !== 'connected') {
    return res.status(400).json({ error: 'WhatsApp is not connected.' });
  }
  if (!audioReady) {
    return res.status(400).json({ error: 'Generate and preview your audio first.' });
  }
  if (campaignState.running) {
    return res.status(400).json({ error: 'A call sequence is already running.' });
  }

  const rawPhone = String(req.body.phone || '').replace(/\D/g, '');
  const repeatCount = Math.max(1, Math.min(100, parseInt(req.body.repeatCount, 10) || 1));
  const delayValue = Math.max(0, parseFloat(req.body.delayValue) || 0);
  const delayUnit = req.body.delayUnit || 'seconds';

  if (rawPhone.length < 10) {
    return res.status(400).json({ error: 'Enter a valid 10-digit phone number.' });
  }

  const unitMs =
    delayUnit === 'hours' ? 3_600_000 : delayUnit === 'minutes' ? 60_000 : 1_000;
  const delayMs = Math.max(3000, Math.round(delayValue * unitMs));

  const fullNumber = rawPhone.startsWith('91') ? rawPhone : `91${rawPhone}`;
  const jid = `${fullNumber}@s.whatsapp.net`;

  campaignState = {
    running: true,
    cancelled: false,
    currentCall: 0,
    totalCalls: repeatCount,
    nextCallAt: null,
    statusText: 'Initializing call sequence...',
  };

  res.json({ ok: true });

  try {
    for (let i = 1; i <= repeatCount; i++) {
      if (campaignState.cancelled || isShuttingDown) break;

      campaignState.currentCall = i;
      campaignState.nextCallAt = null;
      campaignState.statusText = `Dialing call ${i} of ${repeatCount} (+${fullNumber})...`;

      await placeSingleCall(jid, AUDIO_PATH);

      if (i < repeatCount && !campaignState.cancelled && !isShuttingDown) {
        campaignState.nextCallAt = Date.now() + delayMs;
        campaignState.statusText = `Call ${i} ended. Waiting for call ${i + 1} of ${repeatCount}...`;
        await cancellableDelay(delayMs);
      }
    }

    campaignState.nextCallAt = null;
    campaignState.statusText = campaignState.cancelled
      ? 'Cancelled by user.'
      : `Completed all ${repeatCount} call(s).`;
  } catch (err) {
    campaignState.statusText = `Error: ${err.message}`;
  } finally {
    campaignState.running = false;
    campaignState.cancelled = false;
    campaignState.nextCallAt = null;
  }
});

app.post('/api/cancel-calls', (_req, res) => {
  cancelActiveCampaign();
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// Pre-allocated Professional Dark Gray Web Dashboard (Zero per-request alloc)
// ---------------------------------------------------------------------------
const DASHBOARD_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Meena Marketing — WhatsApp Voice</title>
  <style>
    :root {
      --bg: #111113;
      --surface: #18181b;
      --surface-2: #222226;
      --border: #2e2e34;
      --text: #f4f4f5;
      --muted: #a1a1aa;
      --green: #16a34a;
      --green-bg: rgba(22, 163, 74, 0.14);
      --green-text: #4ade80;
      --amber-bg: rgba(234, 179, 8, 0.14);
      --amber-text: #facc15;
      --red: #dc2626;
      --red-hover: #b91c1c;
      --red-bg: rgba(220, 38, 38, 0.15);
      --red-text: #f87171;
    }
    * { box-sizing: border-box; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif;
      background: var(--bg);
      color: var(--text);
      margin: 0;
      padding: 20px 14px;
      display: flex;
      justify-content: center;
      min-height: 100vh;
    }
    .container { width: 100%; max-width: 500px; }
    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 22px;
      box-shadow: 0 12px 32px rgba(0, 0, 0, 0.45);
    }
    .header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 16px;
      padding-bottom: 14px;
      border-bottom: 1px solid var(--border);
      gap: 10px;
    }
    .header h1 { margin: 0; font-size: 1.15rem; font-weight: 600; letter-spacing: -0.01em; }
    .header-actions { display: flex; align-items: center; gap: 8px; }
    .ram-pill {
      font-size: 0.72rem;
      color: var(--muted);
      background: var(--surface-2);
      border: 1px solid var(--border);
      padding: 4px 8px;
      border-radius: 999px;
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
    }
    .ram-pill.warn { color: var(--amber-text); border-color: rgba(250, 204, 21, 0.35); }
    .ram-pill.high { color: var(--red-text); border-color: rgba(248, 113, 113, 0.4); }

    .badge {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 4px 10px;
      border-radius: 999px;
      font-size: 0.76rem;
      font-weight: 600;
    }
    .badge-ok { background: var(--green-bg); color: var(--green-text); border: 1px solid rgba(74,222,128,0.2); }
    .badge-warn { background: var(--amber-bg); color: var(--amber-text); border: 1px solid rgba(250,204,21,0.2); }
    .dot { width: 7px; height: 7px; border-radius: 50%; background: currentColor; }

    .toast {
      margin-top: 12px;
      padding: 10px 12px;
      border-radius: 8px;
      font-size: 0.84rem;
      border: 1px solid var(--border);
      background: var(--red-bg);
      color: var(--red-text);
      border-color: rgba(248, 113, 113, 0.28);
    }
    .toast.ok {
      background: var(--green-bg);
      color: var(--green-text);
      border-color: rgba(74, 222, 128, 0.25);
    }

    .qr-box { text-align: center; padding: 24px 10px; }
    .qr-box p { color: var(--muted); font-size: 0.9rem; margin: 0 0 16px; }
    .qr-box img { background: #ffffff; padding: 12px; border-radius: 12px; max-width: 240px; width: 100%; }

    .auto-box {
      margin-top: 14px;
      padding: 12px 14px;
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 10px;
    }
    .auto-top { display: flex; justify-content: space-between; align-items: center; gap: 10px; }
    .auto-title { font-size: 0.88rem; font-weight: 600; color: var(--text); }
    .auto-sub { font-size: 0.76rem; color: var(--muted); margin-top: 4px; }

    .switch { position: relative; display: inline-block; width: 42px; height: 24px; flex-shrink: 0; }
    .switch input { opacity: 0; width: 0; height: 0; }
    .slider {
      position: absolute; cursor: pointer; inset: 0;
      background: #3f3f46; border-radius: 24px; transition: 0.2s;
    }
    .slider:before {
      position: absolute; content: ""; height: 18px; width: 18px;
      left: 3px; bottom: 3px; background: #fff; border-radius: 50%; transition: 0.2s;
    }
    .switch input:checked + .slider { background: var(--green); }
    .switch input:checked + .slider:before { transform: translateX(18px); }

    .section-title {
      font-size: 0.75rem;
      text-transform: uppercase;
      letter-spacing: 0.06em;
      color: var(--muted);
      margin: 18px 0 8px;
      font-weight: 600;
    }
    label.field-label {
      display: block;
      font-size: 0.84rem;
      color: #d4d4d8;
      margin: 12px 0 6px;
      font-weight: 500;
    }
    .row { display: flex; gap: 10px; }
    .row > * { flex: 1; }

    input[type="text"], input[type="tel"], input[type="number"], textarea, select {
      width: 100%;
      background: var(--surface-2);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 10px 12px;
      font-size: 0.94rem;
      font-family: inherit;
      outline: none;
    }
    input:focus, textarea:focus, select:focus { border-color: #52525b; }
    textarea { min-height: 125px; resize: vertical; line-height: 1.45; }

    .phone-row {
      display: flex;
      align-items: center;
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 8px;
      overflow: hidden;
    }
    .phone-row:focus-within { border-color: #52525b; }
    .prefix {
      padding: 10px 13px;
      background: #27272a;
      color: #e4e4e7;
      font-weight: 600;
      font-size: 0.94rem;
      border-right: 1px solid var(--border);
    }
    .phone-row input { border: none; background: transparent; }

    .meta { font-size: 0.76rem; color: var(--muted); text-align: right; margin-top: 4px; }

    button {
      width: 100%;
      padding: 11px 14px;
      border: none;
      border-radius: 8px;
      font-size: 0.94rem;
      font-weight: 600;
      cursor: pointer;
      margin-top: 12px;
      transition: background 0.15s, opacity 0.15s;
    }
    button:disabled { opacity: 0.5; cursor: not-allowed; }
    .btn-secondary { background: #27272a; color: #f4f4f5; border: 1px solid #3f3f46; }
    .btn-secondary:hover:not(:disabled) { background: #3f3f46; }
    .btn-primary { background: var(--green); color: #ffffff; }
    .btn-primary:hover:not(:disabled) { background: #15803d; }
    .btn-danger { background: var(--red); color: #ffffff; }
    .btn-danger:hover:not(:disabled) { background: var(--red-hover); }
    .btn-link {
      width: auto; margin: 0; padding: 5px 10px; font-size: 0.76rem;
      background: transparent; color: var(--muted); border: 1px solid var(--border);
    }
    .btn-link:hover { color: var(--text); border-color: #52525b; }

    .preview-box {
      margin-top: 12px;
      padding: 12px;
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 8px;
    }
    .preview-label { font-size: 0.8rem; color: var(--green-text); font-weight: 600; margin-bottom: 8px; }
    audio { width: 100%; height: 38px; filter: invert(0.9) hue-rotate(180deg); }

    .status-box {
      margin-top: 16px;
      padding: 12px 14px;
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-left: 3px solid #71717a;
      border-radius: 8px;
      font-size: 0.88rem;
      color: #e4e4e7;
    }
    .status-box.active { border-left-color: var(--green-text); }
    .countdown { margin-top: 5px; font-weight: 600; color: var(--amber-text); font-size: 0.85rem; }

    .divider { border: 0; border-top: 1px solid var(--border); margin: 18px 0 4px; }
    .hidden { display: none !important; }
  </style>
</head>
<body>
  <div class="container">
    <div class="card">
      <div class="header">
        <h1>Meena Marketing Voice</h1>
        <div class="header-actions">
          <span id="ramPill" class="ram-pill" title="Render 512 MB Free Tier RAM usage">RAM: -- MB</span>
          <button id="logoutBtn" class="btn-link hidden" onclick="logoutWA()">Logout</button>
        </div>
      </div>

      <div id="toastBox" class="toast hidden"></div>

      <!-- QR Section -->
      <div id="qrSection">
        <span class="badge badge-warn"><span class="dot"></span><span id="connBadge">Connecting...</span></span>
        <div class="qr-box">
          <p id="qrMsg">Waiting for WhatsApp QR code...</p>
          <img id="qrImg" class="hidden" alt="WhatsApp QR Code" />
        </div>
      </div>

      <!-- Dashboard Section -->
      <div id="dashSection" class="hidden">
        <span class="badge badge-ok"><span class="dot"></span>Connected Successfully</span>

        <!-- Incoming Auto-Answer Box -->
        <div class="auto-box">
          <div class="auto-top">
            <div>
              <div class="auto-title">Auto-Answer Incoming Calls (Tamil)</div>
              <div class="auto-sub" id="lastIncomingText">No incoming calls answered yet.</div>
            </div>
            <label class="switch">
              <input type="checkbox" id="autoAnswerToggle" checked onchange="toggleAutoAnswer()" />
              <span class="slider"></span>
            </label>
          </div>
        </div>

        <div class="section-title">1. Outgoing Voice &amp; Script</div>
        <div class="row">
          <div>
            <label class="field-label">TTS Engine</label>
            <select id="engine" onchange="updateVoices()">
              <option value="edge">Microsoft Edge (Natural)</option>
              <option value="google">Google TTS</option>
            </select>
          </div>
          <div>
            <label class="field-label">Voice</label>
            <select id="voice"></select>
          </div>
        </div>

        <label class="field-label">Message Text (Up to 15,000 chars)</label>
        <textarea id="scriptText" maxlength="15000" placeholder="Paste your Tamil or English message here..."></textarea>
        <div class="meta"><span id="charCount">0</span> / 15,000 characters</div>

        <button id="genBtn" class="btn-secondary" onclick="generateAudio()">Generate Audio &amp; Preview</button>

        <div id="previewBox" class="preview-box hidden">
          <div class="preview-label">Audio Ready — Preview before calling</div>
          <audio id="audioPlayer" controls></audio>
        </div>

        <hr class="divider" />

        <div class="section-title">2. Outgoing Call Settings</div>
        <label class="field-label">Phone Number</label>
        <div class="phone-row">
          <span class="prefix">+91</span>
          <input id="phone" type="tel" placeholder="9876543210" maxlength="10" />
        </div>

        <div class="row">
          <div>
            <label class="field-label">Number of Calls</label>
            <input id="repeatCount" type="number" min="1" max="100" value="1" />
          </div>
          <div>
            <label class="field-label">Delay Between Calls</label>
            <div class="row" style="gap: 6px;">
              <input id="delayValue" type="number" min="0" value="10" style="flex: 0.75;" />
              <select id="delayUnit" style="flex: 1.25;">
                <option value="seconds">Seconds</option>
                <option value="minutes">Minutes</option>
                <option value="hours">Hours</option>
              </select>
            </div>
          </div>
        </div>

        <button id="callBtn" class="btn-primary" onclick="startCalls()">Start Calling</button>
        <button id="cancelBtn" class="btn-danger hidden" onclick="cancelCalls()">Cancel Everything</button>

        <div id="statusBox" class="status-box">
          <div id="statusText">Idle</div>
          <div id="countdownText" class="countdown hidden"></div>
        </div>
      </div>
    </div>
  </div>

  <script>
    const edgeVoices = [
      { value: 'ta-IN-PallaviNeural', label: 'Tamil — Female (Pallavi)' },
      { value: 'ta-IN-ValluvarNeural', label: 'Tamil — Male (Valluvar)' },
      { value: 'en-IN-NeerjaNeural', label: 'Indian English — Female (Neerja)' },
      { value: 'en-IN-PrabhatNeural', label: 'Indian English — Male (Prabhat)' },
    ];
    const googleVoices = [
      { value: 'ta', label: 'Tamil (Default)' },
      { value: 'en', label: 'English (Default)' },
    ];

    let nextCallTimestamp = null;
    let lastAudioVersion = 0;
    let lastQrVersion = 0;
    let pollTimer = null;
    let toastTimer = null;

    function showToast(msg, isOk = false) {
      const box = document.getElementById('toastBox');
      box.textContent = msg;
      box.className = 'toast' + (isOk ? ' ok' : '');
      if (toastTimer) clearTimeout(toastTimer);
      toastTimer = setTimeout(() => box.classList.add('hidden'), 5000);
    }

    function updateVoices() {
      const engine = document.getElementById('engine').value;
      const list = engine === 'edge' ? edgeVoices : googleVoices;
      const select = document.getElementById('voice');
      select.innerHTML = list.map(v => \`<option value="\${v.value}">\${v.label}</option>\`).join('');
    }
    updateVoices();

    document.getElementById('scriptText').addEventListener('input', (e) => {
      document.getElementById('charCount').textContent = e.target.value.length;
    });

    async function toggleAutoAnswer() {
      const enabled = document.getElementById('autoAnswerToggle').checked;
      await fetch('/api/toggle-auto-answer', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled }),
      });
    }

    async function generateAudio() {
      const text = document.getElementById('scriptText').value.trim();
      const engine = document.getElementById('engine').value;
      const voice = document.getElementById('voice').value;
      if (!text) return showToast('Please paste your text first.');

      const btn = document.getElementById('genBtn');
      btn.disabled = true;
      btn.textContent = 'Generating Audio...';

      try {
        const res = await fetch('/api/generate-audio', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text, engine, voice }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Failed to generate audio');

        const player = document.getElementById('audioPlayer');
        player.src = data.audioUrl;
        player.load();
        document.getElementById('previewBox').classList.remove('hidden');
        showToast('Audio generated and ready to preview.', true);
      } catch (err) {
        showToast(err.message);
      } finally {
        btn.disabled = false;
        btn.textContent = 'Generate Audio & Preview';
      }
    }

    async function startCalls() {
      const phone = document.getElementById('phone').value.trim();
      const repeatCount = document.getElementById('repeatCount').value;
      const delayValue = document.getElementById('delayValue').value;
      const delayUnit = document.getElementById('delayUnit').value;

      const res = await fetch('/api/start-calls', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone, repeatCount, delayValue, delayUnit }),
      });
      const data = await res.json();
      if (!res.ok) showToast(data.error || 'Could not start calls');
      pollStatus();
    }

    async function cancelCalls() {
      await fetch('/api/cancel-calls', { method: 'POST' });
      pollStatus();
    }

    async function logoutWA() {
      if (!confirm('Disconnect WhatsApp and generate a new QR code?')) return;
      await fetch('/api/logout', { method: 'POST' });
      lastQrVersion = 0;
      pollStatus();
    }

    function updateCountdown() {
      const el = document.getElementById('countdownText');
      if (!nextCallTimestamp) {
        el.classList.add('hidden');
        return;
      }
      const diff = Math.max(0, Math.floor((nextCallTimestamp - Date.now()) / 1000));
      const h = Math.floor(diff / 3600);
      const m = Math.floor((diff % 3600) / 60);
      const s = diff % 60;
      const parts = [];
      if (h > 0) parts.push(h + 'h');
      if (m > 0 || h > 0) parts.push(m + 'm');
      parts.push(s + 's');
      el.textContent = 'Next call in: ' + parts.join(' ');
      el.classList.remove('hidden');
    }
    setInterval(updateCountdown, 1000);

    function scheduleNextPoll(isActive) {
      if (pollTimer) clearTimeout(pollTimer);
      if (document.hidden) return;
      pollTimer = setTimeout(pollStatus, isActive ? 2000 : 4500);
    }

    async function pollStatus() {
      let isActive = false;
      try {
        const res = await fetch('/api/status?qrv=' + lastQrVersion);
        if (!res.ok) throw new Error('status error');
        const data = await res.json();

        if (data.memory) {
          const pill = document.getElementById('ramPill');
          const rss = data.memory.rssMB;
          pill.textContent = \`RAM: \${rss} / \${data.memory.limitMB} MB\`;
          pill.className = 'ram-pill' + (rss >= 420 ? ' high' : rss >= 340 ? ' warn' : '');
        }

        const connected = data.connectionStatus === 'connected';
        document.getElementById('qrSection').classList.toggle('hidden', connected);
        document.getElementById('dashSection').classList.toggle('hidden', !connected);
        document.getElementById('logoutBtn').classList.toggle('hidden', !connected);

        if (!connected) {
          isActive = true;
          document.getElementById('connBadge').textContent = data.connectionStatus.replace(/_/g, ' ');
          if (data.qr) {
            lastQrVersion = data.qrVersion || Date.now();
            document.getElementById('qrImg').src = data.qr;
            document.getElementById('qrImg').classList.remove('hidden');
            document.getElementById('qrMsg').textContent = 'Open WhatsApp → Linked Devices → Link a Device';
          }
        }

        document.getElementById('autoAnswerToggle').checked = data.autoAnswerEnabled;
        document.getElementById('lastIncomingText').textContent = data.lastIncomingInfo;

        if (data.audioReady && data.audioVersion !== lastAudioVersion) {
          lastAudioVersion = data.audioVersion;
          const player = document.getElementById('audioPlayer');
          player.src = '/api/audio?v=' + data.audioVersion;
          document.getElementById('previewBox').classList.remove('hidden');
        }

        const running = data.campaign.running;
        if (running) isActive = true;
        nextCallTimestamp = data.campaign.nextCallAt;
        document.getElementById('statusText').textContent = data.campaign.statusText;
        document.getElementById('statusBox').classList.toggle('active', running);

        const callBtn = document.getElementById('callBtn');
        callBtn.disabled = running;
        callBtn.textContent = running ? 'Currently Calling...' : 'Start Calling';

        document.getElementById('genBtn').disabled = running;
        document.getElementById('cancelBtn').classList.toggle('hidden', !running);
        updateCountdown();
      } catch {}
      scheduleNextPoll(isActive);
    }

    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) pollStatus();
    });

    pollStatus();
  </script>
</body>
</html>`;

app.get('/', (_req, res) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.send(DASHBOARD_HTML);
});

// ---------------------------------------------------------------------------
// Server Boot & Graceful Shutdown (Render SIGTERM Support)
// ---------------------------------------------------------------------------
let server = null;

async function shutdown(signal) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log(`[Shutdown] Received ${signal}. Cleaning up...`);

  cancelActiveCampaign();
  teardownWhatsApp();

  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
  await fs.rm(TMP_BASE, { recursive: true, force: true }).catch(() => {});
  process.exit(0);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

(async () => {
  await ensureTempDirs();
  server = app.listen(PORT, HOST, () => {
    console.log(`Meena Marketing Voice running on http://${HOST}:${PORT}`);
    startWhatsApp();
  });
})();
```
