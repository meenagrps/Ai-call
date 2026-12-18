
import dns from 'node:dns';
import fs from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { spawn } from 'node:child_process';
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
  entersState,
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
const CUSTOM_INCOMING_PATH = path.join(TMP_BASE, 'custom_incoming.mp3');
const CUSTOM_INCOMING_TMP_PATH = path.join(TMP_BASE, 'custom_incoming.tmp.mp3');
const INCOMING_CACHE_DIR = path.join(TMP_BASE, 'incoming_cache');

const MAX_TTS_CHARS = 15_000;
const MAX_UPLOAD_BYTES = 15 * 1024 * 1024; // 15 MB hard stream cap (zero RAM buffering)
const MAX_CONCURRENT_INCOMING = 1; // Prevent parallel WebRTC/ffmpeg decoding OOM on 512 MB RAM
const INCOMING_AUDIO_WARMUP_MS = 1_000; // Wait for WebRTC/SRTP audio path to stabilize after Active
const OUTGOING_AUDIO_WARMUP_MS = 750; // Prevent clipping the first word when receiver answers
const LAST_CALL_TTL_MS = 5 * 60 * 1000; // 5-minute retention for Last Called Contact Status
const RECONNECT_BASE_MS = 3_000;
const RECONNECT_MAX_MS = 30_000;
const DASHBOARD_PASSWORD = (process.env.DASHBOARD_PASSWORD || '').trim();

const ALLOWED_AUDIO_EXTS = new Set([
  '.mp3',
  '.m4a',
  '.mp4',
  '.mpeg',
  '.wav',
  '.ogg',
  '.oga',
  '.opus',
  '.aac',
  '.webm',
  '.flac',
  '.amr',
  '.3gp',
  '.caf',
]);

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

// Default Auto WhatsApp Follow-Up Text
const DEFAULT_FOLLOWUP_TEXT =
  'வணக்கம்! மீனா மார்க்கெட்டிங்கிற்கு அழைத்தமைக்கு நன்றி. எங்களது குழுவினர் விரைவில் உங்களை தொடர்பு கொள்வார்கள்.';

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
let isLoggingOut = false;
let reconnectTimer = null;
let reconnectAttempts = 0;

// Incoming Auto-Answer & Advanced Incoming Settings State
let autoAnswerEnabled = true;
let incomingMode = 'random'; // 'random' | 'custom'
let customIncomingSource = 'tts'; // 'tts' | 'upload'
let customIncomingText = '';
let customIncomingVoice = 'ta-IN-PallaviNeural';
let customIncomingReady = false;
let customIncomingVersion = 0;
let customIncomingLabel = 'Custom Greeting';
let incomingFollowUpEnabled = false;
let outgoingMissedFollowUpEnabled = false;
let followUpText = DEFAULT_FOLLOWUP_TEXT;

let lastIncomingInfo = 'No incoming calls answered yet.';
let activeIncomingCalls = 0;
const incomingLog = []; // Capped at 5 entries (zero memory bloat)

// Lightweight session counters (zero RAM overhead)
const sessionStats = {
  incomingAnswered: 0,
  outgoingAnswered: 0,
  outgoingMissed: 0,
};

// Last Called Contact Status (Auto-expires after 5 minutes; overwritten on next call)
let lastCallSummary = null;

// Active runtime handles for outgoing call instant cancellation
let activeCall = null;
let activePlayer = null;
let activeDelayResolve = null;
let activeDelayTimer = null;

let audioReady = false;
let audioVersion = 0;
let audioSourceLabel = 'Audio Ready — Preview before calling';
let isGeneratingAudio = false;
let isGeneratingCustomIncoming = false;

let resolvedFfmpegBin = null;

let campaignState = {
  running: false,
  cancelled: false,
  currentCall: 0,
  totalCalls: 0,
  nextCallAt: null,
  statusText: 'Idle — ready to generate or upload audio and call.',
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
function formatISTTime(date = new Date()) {
  return date.toLocaleTimeString('en-IN', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1048576).toFixed(2)} MB`;
}

function pushIncomingLog(message) {
  const entry = `[${formatISTTime()}] ${message}`;
  incomingLog.unshift(entry);
  if (incomingLog.length > 5) incomingLog.length = 5;
  console.log(`[Incoming] ${message}`);
}

async function ensureTempDirs() {
  await fs.mkdir(TMP_BASE, { recursive: true });
  await fs.mkdir(INCOMING_CACHE_DIR, { recursive: true });
  await fs.unlink(AUDIO_TMP_PATH).catch(() => {});
  await fs.unlink(CUSTOM_INCOMING_TMP_PATH).catch(() => {});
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

// Auto-detect ffmpeg binary (process.env.FFMPEG_PATH -> ffmpeg-static -> system ffmpeg)
async function getFfmpegBinary() {
  if (resolvedFfmpegBin) return resolvedFfmpegBin;
  if (process.env.FFMPEG_PATH) {
    resolvedFfmpegBin = process.env.FFMPEG_PATH;
    return resolvedFfmpegBin;
  }
  try {
    const mod = await import('ffmpeg-static');
    if (mod?.default) {
      resolvedFfmpegBin = mod.default;
      return resolvedFfmpegBin;
    }
  } catch {}
  resolvedFfmpegBin = 'ffmpeg';
  return resolvedFfmpegBin;
}

// Zero-RAM-Buffer streaming upload directly from HTTP request to /tmp on disk
function streamRequestToFile(req, destPath, maxBytes = MAX_UPLOAD_BYTES) {
  return new Promise((resolve, reject) => {
    const out = createWriteStream(destPath);
    let receivedBytes = 0;
    let settled = false;

    const fail = (err, statusCode = 400) => {
      if (settled) return;
      settled = true;
      req.pause();
      out.destroy();
      fs.unlink(destPath).catch(() => {});
      err.statusCode = statusCode;
      reject(err);
    };

    req.on('data', (chunk) => {
      if (settled) return;
      receivedBytes += chunk.length;
      if (receivedBytes > maxBytes) {
        return fail(
          new Error(`File too large. Maximum allowed size is ${formatBytes(maxBytes)}.`),
          413
        );
      }
      if (!out.write(chunk)) {
        req.pause();
        out.once('drain', () => {
          if (!settled) req.resume();
        });
      }
    });

    req.on('end', () => {
      if (settled) return;
      out.end((err) => {
        if (err) return fail(err, 500);
        if (receivedBytes < 100) {
          return fail(new Error('Uploaded audio file is empty or invalid.'), 400);
        }
        settled = true;
        resolve(receivedBytes);
      });
    });

    req.on('aborted', () => fail(new Error('Upload aborted by client.'), 499));
    // Modern Node 18/20+ disconnects emit 'close' with !req.complete on dropped mobile networks
    req.on('close', () => {
      if (!req.complete && !settled) {
        fail(new Error('Upload connection closed before completing.'), 499);
      }
    });
    req.on('error', (err) => fail(err, 500));
    out.on('error', (err) => fail(err, 500));
  });
}

// Single-threaded ffmpeg compression & normalization (24 kHz mono 48 kbps MP3 — Render 512 MB safe)
async function compressAudioForVoIP(inputPath, outputPath, ext) {
  const ffmpegBin = await getFfmpegBinary();

  return new Promise((resolve, reject) => {
    const args = [
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      '-threads',
      '1',
      '-i',
      inputPath,
      '-vn',
      '-ac',
      '1',
      '-ar',
      '24000',
      '-b:a',
      '48k',
      '-f',
      'mp3',
      outputPath,
    ];

    const proc = spawn(ffmpegBin, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        proc.kill('SIGKILL');
      } catch {}
    }, 45_000);

    proc.stderr.on('data', (d) => {
      if (stderr.length < 1000) stderr += d.toString();
    });

    proc.on('error', async (err) => {
      clearTimeout(timer);
      // Graceful fallback if ffmpeg is missing on PATH and file is already MP3
      if (err.code === 'ENOENT' && ext === '.mp3') {
        try {
          await fs.rename(inputPath, outputPath);
          return resolve({ compressed: false });
        } catch (moveErr) {
          return reject(moveErr);
        }
      }
      reject(new Error(`Audio converter unavailable (${err.message}).`));
    });

    proc.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) {
        return reject(new Error('Audio compression timed out. Try a shorter clip.'));
      }
      if (code !== 0) {
        return reject(new Error(stderr.trim() || `Audio conversion failed (exit ${code}).`));
      }
      resolve({ compressed: true });
    });
  });
}

// Sanitize uploaded filename and check extension
function parseUploadFilename(rawHeader) {
  let decoded = 'audio.mp3';
  try {
    decoded = decodeURIComponent(String(rawHeader || 'audio.mp3'));
  } catch {
    decoded = String(rawHeader || 'audio.mp3');
  }
  const base = path.basename(decoded).replace(/[^\w.\-\s()]/g, '').trim() || 'audio.mp3';
  const ext = path.extname(base).toLowerCase() || '.mp3';
  return { base: base.slice(0, 80), ext };
}

// Normalize single or multi-number input safely (fixes 10-digit Indian numbers starting with "91")
function normalizePhoneNumbers(rawInput) {
  const tokens = String(rawInput || '')
    .split(/[\n,;]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const valid = [];
  const seen = new Set();

  for (const token of tokens) {
    let digits = token.replace(/\D/g, '');
    if (digits.length === 11 && digits.startsWith('0')) {
      digits = digits.slice(1);
    }
    let full = null;
    if (digits.length === 10) {
      full = `91${digits}`;
    } else if (digits.length === 12 && digits.startsWith('91')) {
      full = digits;
    } else if (digits.length >= 11 && digits.length <= 15) {
      full = digits;
    }
    if (full && !seen.has(full)) {
      seen.add(full);
      valid.push(full);
    }
  }
  return valid;
}

// Safely send optional WhatsApp text follow-up without throwing
async function sendFollowUpMessage(jid, text) {
  const cleanText = String(text || '').trim();
  if (!sock || connectionStatus !== 'connected' || !jid || !cleanText) return false;
  try {
    await sock.sendMessage(jid, { text: cleanText });
    return true;
  } catch (err) {
    console.error('[Follow-Up Text Error]', err?.message || err);
    return false;
  }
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

// 4. Write MP3 sequentially to disk via Google TTS (avoids 429 rate limits & RAM spikes)
async function generateGoogleTTSToFile(text, lang, outPath) {
  const batches = splitText(text, 900);
  const fileStream = createWriteStream(outPath);
  let totalBytes = 0;

  try {
    for (const batch of batches) {
      const results = await googleTTS.getAllAudioBase64(batch, {
        lang,
        slow: false,
        host: 'https://translate.google.com',
        timeout: 15_000,
      });

      for (const r of results) {
        const buf = Buffer.from(r.base64, 'base64');
        totalBytes += buf.length;
        if (!fileStream.write(buf)) {
          await new Promise((resolve) => fileStream.once('drain', resolve));
        }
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

// Pre-warm 2 incoming Tamil greetings at startup so incoming calls accept & speak immediately
async function prewarmIncomingCache() {
  try {
    await getOrCreateIncomingAudio(0, 0);
    await getOrCreateIncomingAudio(1, 1);
    console.log('[Cache] Pre-warmed 2 Tamil incoming greetings in /tmp.');
  } catch (err) {
    console.error('[Cache Pre-warm Warning]', err?.message || err);
  }
}

// Pick an already-cached incoming file instantly if available, otherwise generate on demand
async function resolveIncomingAudioFast() {
  if (incomingMode === 'custom' && customIncomingReady) {
    try {
      const stat = await fs.stat(CUSTOM_INCOMING_PATH);
      if (stat.size > 100) {
        return { filePath: CUSTOM_INCOMING_PATH, voiceLabel: customIncomingLabel };
      }
    } catch {
      customIncomingReady = false;
    }
  }

  const msgIndex = Math.floor(Math.random() * INCOMING_TAMIL_MESSAGES.length);
  const voiceIndex = Math.floor(Math.random() * INCOMING_TAMIL_VOICES.length);
  const targetCache = path.join(INCOMING_CACHE_DIR, `msg_${msgIndex}_v_${voiceIndex}.mp3`);

  try {
    const stat = await fs.stat(targetCache);
    if (stat.size > 100) {
      return { filePath: targetCache, voiceLabel: INCOMING_TAMIL_VOICES[voiceIndex].label };
    }
  } catch {
    // Not cached yet — warm requested one in background and use pre-warmed greeting immediately
    getOrCreateIncomingAudio(msgIndex, voiceIndex).catch(() => {});
    for (const [mIdx, vIdx] of [
      [0, 0],
      [1, 1],
    ]) {
      const fallbackPath = path.join(INCOMING_CACHE_DIR, `msg_${mIdx}_v_${vIdx}.mp3`);
      try {
        const stat = await fs.stat(fallbackPath);
        if (stat.size > 100) {
          return { filePath: fallbackPath, voiceLabel: INCOMING_TAMIL_VOICES[vIdx].label };
        }
      } catch {}
    }
  }

  return getOrCreateIncomingAudio(msgIndex, voiceIndex);
}

// 5. Handle Incoming Call (baileys-voip v7.2+ IncomingCall offer -> accept() -> Call)
async function handleIncomingCall(offer) {
  if (!autoAnswerEnabled || isShuttingDown) return;

  // Skip group calls automatically so auto-answer only handles 1:1 customer calls
  if (offer?.isGroup) {
    pushIncomingLog('Skipped incoming group call.');
    return;
  }

  // Enforce strict VoIP concurrency cap to stay safely under Render's 512 MB RAM ceiling
  if (activeIncomingCalls >= MAX_CONCURRENT_INCOMING || activeCall) {
    pushIncomingLog('Skipped incoming call (another call is currently active).');
    return;
  }

  activeIncomingCalls += 1;
  // IncomingCall exposes callerPn (phone number JID), caller (user JID), and from (device JID)
  const peerJid = offer.callerPn || offer.caller || offer.from || '';
  const callerRaw = (peerJid || 'Unknown').split('@')[0].split(':')[0];
  const caller = callerRaw || offer.name || 'Unknown';

  let acceptedCall = null;
  let player = null;
  let cleaned = false;
  let safetyTimer = null;
  let warmupTimer = null;
  let hasStartedPlayback = false;
  let enteredPlaying = false;
  let acceptedAt = null;
  let followUpSent = false;

  const safeHangup = () => {
    try {
      if (acceptedCall) {
        Promise.resolve(acceptedCall.hangup()).catch(() => {});
      } else if (typeof offer.reject === 'function') {
        Promise.resolve(offer.reject()).catch(() => {});
      }
    } catch {}
  };

  const cleanup = (reason = 'done') => {
    if (cleaned) return;
    cleaned = true;
    activeIncomingCalls = Math.max(0, activeIncomingCalls - 1);
    if (safetyTimer) {
      clearTimeout(safetyTimer);
      safetyTimer = null;
    }
    if (warmupTimer) {
      clearTimeout(warmupTimer);
      warmupTimer = null;
    }
    try {
      player?.stop();
      player?.removeAllListeners?.();
    } catch {}
    try {
      acceptedCall?.removeAllListeners?.();
    } catch {}
    player = null;
    acceptedCall = null;
    pushIncomingLog(`+${caller} ended (${reason}).`);

    if (incomingFollowUpEnabled && !followUpSent && peerJid) {
      followUpSent = true;
      sendFollowUpMessage(peerJid, followUpText).then((sent) => {
        if (sent) pushIncomingLog(`Sent WhatsApp follow-up text to +${caller}.`);
      });
    }
  };

  // Start safety cap BEFORE awaiting anything so activeIncomingCalls can never get stuck
  safetyTimer = setTimeout(() => {
    safeHangup();
    cleanup('safety_timeout');
  }, 45_000);

  try {
    pushIncomingLog(`Ringing from +${caller}${offer.isVideo ? ' (video)' : ''}...`);

    // Resolve cached audio and accept the incoming offer; accept() returns the live Call object
    const [{ filePath, voiceLabel }, call] = await Promise.all([
      resolveIncomingAudioFast(),
      offer.accept(),
    ]);

    if (cleaned) {
      Promise.resolve(call?.hangup?.()).catch(() => {});
      return;
    }

    acceptedCall = call;
    acceptedAt = Date.now();
    sessionStats.incomingAnswered += 1;
    lastIncomingInfo = `Answered +${caller} (${voiceLabel}) at ${formatISTTime()}`;
    pushIncomingLog(`Accepted +${caller} (${voiceLabel}).`);

    // Create & subscribe audio player on the RETURNED Call object
    player = createAudioPlayer();
    acceptedCall.subscribe(player);

    const triggerPlayback = (source) => {
      if (hasStartedPlayback || cleaned) return;
      hasStartedPlayback = true;

      // Give caller's handset ~1s to switch from ringtone to VoIP speaker
      warmupTimer = setTimeout(() => {
        if (cleaned || !player || !acceptedCall) return;
        try {
          pushIncomingLog(`Playing ${voiceLabel} to +${caller} (${source})...`);
          player.play(createAudioResource(filePath));
        } catch (err) {
          pushIncomingLog(`Playback error for +${caller}: ${err?.message || err}`);
          safeHangup();
          cleanup('play_error');
        }
      }, INCOMING_AUDIO_WARMUP_MS);
    };

    player.on(AudioPlayerStatus.Playing, () => {
      enteredPlaying = true;
      pushIncomingLog(`Audio live on +${caller}.`);
    });

    player.on('error', (err) => {
      pushIncomingLog(`AudioPlayer error on +${caller}: ${err?.message || err}`);
      safeHangup();
      cleanup('player_error');
    });

    // Hang up only AFTER playback actually entered Playing state and returned to Idle
    player.on(AudioPlayerStatus.Idle, () => {
      if (enteredPlaying) {
        const durSec = acceptedAt ? Math.max(1, Math.round((Date.now() - acceptedAt) / 1000)) : 0;
        lastIncomingInfo = `Answered +${caller} (${voiceLabel}, ~${durSec}s) at ${formatISTTime()}`;
        safeHangup();
        cleanup('finished_speaking');
      }
    });

    acceptedCall.on('error', (err) => {
      pushIncomingLog(`Call media error on +${caller}: ${err?.message || err}`);
      safeHangup();
      cleanup('media_error');
    });

    acceptedCall.on('stateChange', (_oldState, newState) => {
      const status = newState?.status;
      if (status === CallStatus.Active) {
        acceptedAt = acceptedAt || Date.now();
        triggerPlayback('state_active');
      }
      if (status === CallStatus.Ended) {
        const endReason = newState?.endReason ? `ended:${newState.endReason}` : 'caller_ended';
        cleanup(endReason);
      }
    });

    // Wait for media relay to transition Connecting -> Active
    const currentStatus = acceptedCall.state?.status ?? acceptedCall.status;
    if (currentStatus === CallStatus.Active) {
      triggerPlayback('immediate_active');
    } else if (currentStatus === CallStatus.Ended) {
      cleanup('ended_after_accept');
    } else {
      try {
        await entersState(acceptedCall, CallStatus.Active, 25_000);
        if (!cleaned) {
          triggerPlayback('enters_active');
        }
      } catch {
        if (!cleaned) {
          pushIncomingLog(`Media connect timeout for +${caller}.`);
          safeHangup();
          cleanup('media_timeout');
        }
      }
    }
  } catch (err) {
    pushIncomingLog(`Incoming error for +${caller}: ${err?.message || err}`);
    safeHangup();
    cleanup('exception');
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
  if (isShuttingDown || isLoggingOut || reconnectTimer) return;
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

    // Listen for incoming calls and auto-answer with Tamil message
    calls.on('incoming', (offer) => {
      handleIncomingCall(offer);
    });

    // Surface VoIP manager errors & call lifecycle diagnostics (not swallowed by silentLogger)
    calls.on('error', (err) => {
      console.error('[Calls Manager Error]', err?.message || err);
      pushIncomingLog(`VoIP manager error: ${err?.message || err}`);
    });

    calls.on('missed', (info) => {
      const who = (info?.callerPn || info?.caller || info?.from || 'Unknown').split('@')[0].split(':')[0];
      pushIncomingLog(`Missed call from +${who} (${info?.reason || 'missed'}).`);
    });

    calls.on('endedElsewhere', (info) => {
      const who = (info?.callerPn || info?.caller || info?.from || 'Unknown').split('@')[0].split(':')[0];
      pushIncomingLog(`Call from +${who} handled on another device (${info?.reason || 'elsewhere'}).`);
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
        latestQR = null;
        qrVersion = 0;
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

// 9. Place Single Outgoing Call — Starts Audio ONLY When Answered & Tracks Exact Listen Duration
function placeSingleCall(jid, audioPath) {
  return new Promise(async (resolve) => {
    let finished = false;
    let hasStartedPlayback = false;
    let enteredPlaying = false;
    let answeredAt = null;
    let ringTimeout = null;
    let warmupTimer = null;
    let maxCallTimeout = null;

    const cleanup = (reason) => {
      if (finished) return;
      finished = true;
      if (ringTimeout) {
        clearTimeout(ringTimeout);
        ringTimeout = null;
      }
      if (warmupTimer) {
        clearTimeout(warmupTimer);
        warmupTimer = null;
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

      const answered = Boolean(answeredAt);
      const listenedSec = answered
        ? Math.max(1, Math.round((Date.now() - answeredAt) / 1000))
        : 0;
      const completedAudio = reason === 'finished_speaking';

      resolve({ reason, answered, listenedSec, completedAudio });
    };

    try {
      if (!calls || connectionStatus !== 'connected') return cleanup('whatsapp_not_ready');
      const call = await calls.place(jid);
      activeCall = call;

      if (campaignState.cancelled) {
        try {
          Promise.resolve(call.hangup()).catch(() => {});
        } catch {}
        return cleanup('cancelled');
      }

      const player = createAudioPlayer();
      activePlayer = player;
      call.subscribe(player);

      const startOutgoingPlayback = () => {
        if (hasStartedPlayback || finished) return;
        hasStartedPlayback = true;
        answeredAt = Date.now();
        if (ringTimeout) {
          clearTimeout(ringTimeout);
          ringTimeout = null;
        }
        campaignState.statusText = `Call ${campaignState.currentCall}/${campaignState.totalCalls}: Answered — speaking...`;

        warmupTimer = setTimeout(() => {
          if (finished || !activePlayer) return;
          try {
            player.play(createAudioResource(audioPath));
          } catch (err) {
            console.error('[Outgoing Play Error]', err?.message || err);
            try {
              Promise.resolve(call.hangup()).catch(() => {});
            } catch {}
            cleanup(`play_error: ${err?.message || err}`);
          }
        }, OUTGOING_AUDIO_WARMUP_MS);
      };

      ringTimeout = setTimeout(() => {
        if (!hasStartedPlayback) {
          campaignState.statusText = `Call ${campaignState.currentCall}/${campaignState.totalCalls}: No answer (timed out).`;
          try {
            Promise.resolve(call.hangup()).catch(() => {});
          } catch {}
          cleanup('no_answer');
        }
      }, 45_000);

      player.on(AudioPlayerStatus.Playing, () => {
        enteredPlaying = true;
      });

      player.on('error', (err) => {
        console.error('[Outgoing AudioPlayer Error]', err?.message || err);
        try {
          Promise.resolve(call.hangup()).catch(() => {});
        } catch {}
        cleanup(`player_error: ${err?.message || err}`);
      });

      player.on(AudioPlayerStatus.Idle, () => {
        if (enteredPlaying) {
          try {
            Promise.resolve(call.hangup()).catch(() => {});
          } catch {}
          cleanup('finished_speaking');
        }
      });

      call.on('error', (err) => {
        console.error('[Outgoing Call Media Error]', err?.message || err);
        try {
          Promise.resolve(call.hangup()).catch(() => {});
        } catch {}
        cleanup(`media_error: ${err?.message || err}`);
      });

      call.on('stateChange', (_oldState, newState) => {
        if (newState?.status === CallStatus.Active && !hasStartedPlayback) {
          startOutgoingPlayback();
        }

        if (newState?.status === CallStatus.Ended) {
          cleanup(answeredAt ? 'ended_early' : 'rejected_or_unanswered');
        }
      });

      if ((call.state?.status ?? call.status) === CallStatus.Active && !hasStartedPlayback) {
        startOutgoingPlayback();
      }

      maxCallTimeout = setTimeout(() => {
        try {
          Promise.resolve(call.hangup()).catch(() => {});
        } catch {}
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

  try {
    activePlayer?.stop();
  } catch {}
  try {
    Promise.resolve(activeCall?.hangup?.()).catch(() => {});
  } catch {}

  if (activeDelayTimer) {
    clearTimeout(activeDelayTimer);
    activeDelayTimer = null;
  }
  if (activeDelayResolve) {
    activeDelayResolve();
    activeDelayResolve = null;
  }
}

// Helper to record the 5-minute Last Called Contact Summary (overwrites previous contact)
function recordLastCallSummary(fullNumber, result) {
  let statusLabel = 'Unanswered';
  let statusType = 'warn';

  if (result.answered) {
    sessionStats.outgoingAnswered += 1;
    statusLabel = result.completedAudio ? 'Answered (Full Message)' : 'Answered (Hung Up Early)';
    statusType = 'ok';
  } else if (result.reason === 'no_answer') {
    sessionStats.outgoingMissed += 1;
    statusLabel = 'No Answer (Timed Out)';
    statusType = 'warn';
  } else if (result.reason === 'rejected_or_unanswered') {
    sessionStats.outgoingMissed += 1;
    statusLabel = 'Rejected / Missed';
    statusType = 'warn';
  } else if (result.reason === 'cancelled') {
    statusLabel = 'Cancelled';
    statusType = 'muted';
  } else {
    sessionStats.outgoingMissed += 1;
    statusLabel = 'Failed';
    statusType = 'err';
  }

  const now = Date.now();
  lastCallSummary = {
    phone: `+${fullNumber}`,
    answered: result.answered,
    listenedSec: result.listenedSec,
    completedAudio: result.completedAudio,
    statusLabel,
    statusType,
    timestamp: formatISTTime(new Date(now)),
    expiresAt: now + LAST_CALL_TTL_MS,
  };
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
  const includeQr =
    connectionStatus === 'waiting_for_qr' && latestQR && qrVersion !== clientQrVersion;
  const includeSettings = req.query.hydrate === '1';

  // Auto-expire Last Called Contact Status after 5 minutes
  if (lastCallSummary && Date.now() >= lastCallSummary.expiresAt) {
    lastCallSummary = null;
  }

  const payload = {
    connectionStatus,
    qr: includeQr ? latestQR : null,
    qrVersion,
    audioReady,
    audioVersion,
    audioSourceLabel,
    autoAnswerEnabled,
    incomingMode,
    customIncomingReady,
    customIncomingVersion,
    customIncomingLabel,
    lastIncomingInfo,
    incomingLog,
    lastCallSummary,
    sessionStats,
    campaign: campaignState,
    memory: getMemoryStatsMB(),
  };

  // Hydrate full editable settings on initial page load so browser refresh never resets UI state
  if (includeSettings) {
    payload.settings = {
      incomingMode,
      customIncomingSource,
      customIncomingVoice,
      customIncomingText,
      incomingFollowUpEnabled,
      outgoingMissedFollowUpEnabled,
      followUpText,
    };
  }

  res.json(payload);
});

app.post('/api/toggle-auto-answer', (req, res) => {
  autoAnswerEnabled = Boolean(req.body.enabled);
  res.json({ ok: true, autoAnswerEnabled });
});

app.post('/api/incoming-settings', async (req, res) => {
  const mode = req.body.incomingMode === 'custom' ? 'custom' : 'random';
  const customSource = req.body.customSource === 'upload' ? 'upload' : 'tts';
  const nextFollowUpIn = Boolean(req.body.incomingFollowUpEnabled);
  const nextFollowUpOut = Boolean(req.body.outgoingMissedFollowUpEnabled);
  const nextFollowUpText = String(req.body.followUpText || DEFAULT_FOLLOWUP_TEXT).trim().slice(0, 1000);
  const nextCustomText = String(req.body.customIncomingText || '').trim();
  const nextCustomVoice = String(req.body.customIncomingVoice || 'ta-IN-PallaviNeural');

  incomingFollowUpEnabled = nextFollowUpIn;
  outgoingMissedFollowUpEnabled = nextFollowUpOut;
  if (nextFollowUpText) followUpText = nextFollowUpText;

  if (mode === 'custom') {
    if (customSource === 'upload') {
      if (!customIncomingReady) {
        return res.status(400).json({ error: 'Upload a custom incoming audio clip first.' });
      }
      customIncomingSource = 'upload';
      incomingMode = 'custom';
      return res.json({
        ok: true,
        incomingMode,
        customIncomingReady,
        customIncomingVersion,
        customIncomingLabel,
      });
    }

    if (!nextCustomText) {
      return res.status(400).json({ error: 'Enter a custom incoming greeting text first.' });
    }
    if (nextCustomText.length > 2000) {
      return res.status(400).json({ error: 'Custom incoming greeting must be under 2,000 characters.' });
    }
    if (isGeneratingCustomIncoming) {
      return res.status(429).json({ error: 'Custom incoming audio is already processing.' });
    }

    isGeneratingCustomIncoming = true;
    try {
      await ensureTempDirs();
      try {
        await generateEdgeTTSToFile(nextCustomText, nextCustomVoice, CUSTOM_INCOMING_TMP_PATH);
      } catch {
        const lang = nextCustomVoice.startsWith('en') ? 'en' : 'ta';
        await generateGoogleTTSToFile(nextCustomText, lang, CUSTOM_INCOMING_TMP_PATH);
      }
      await fs.rename(CUSTOM_INCOMING_TMP_PATH, CUSTOM_INCOMING_PATH);
      customIncomingText = nextCustomText;
      customIncomingVoice = nextCustomVoice;
      customIncomingSource = 'tts';
      customIncomingReady = true;
      customIncomingVersion = Date.now();
      customIncomingLabel = 'Custom TTS Greeting';
      incomingMode = 'custom';
      return res.json({
        ok: true,
        incomingMode,
        customIncomingReady,
        customIncomingVersion,
        customIncomingLabel,
      });
    } catch (err) {
      await fs.unlink(CUSTOM_INCOMING_TMP_PATH).catch(() => {});
      return res.status(500).json({ error: `Failed to generate custom greeting: ${err.message}` });
    } finally {
      isGeneratingCustomIncoming = false;
    }
  } else {
    incomingMode = 'random';
    return res.json({
      ok: true,
      incomingMode,
      customIncomingReady,
      customIncomingVersion,
      customIncomingLabel,
    });
  }
});

// Stream Custom Incoming Greeting Preview
app.get('/api/custom-incoming-audio', async (_req, res) => {
  if (!customIncomingReady) return res.status(404).send('No custom incoming audio ready.');
  try {
    await fs.access(CUSTOM_INCOMING_PATH);
  } catch {
    customIncomingReady = false;
    return res.status(404).send('Custom incoming audio expired. Please regenerate or upload again.');
  }
  res.setHeader('Content-Type', 'audio/mpeg');
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(CUSTOM_INCOMING_PATH, (err) => {
    if (err && !res.headersSent) {
      res.status(500).send('Unable to stream custom incoming audio.');
    }
  });
});

// Zero-RAM Streaming Upload for Custom Incoming Greeting Audio
app.post('/api/upload-custom-incoming', async (req, res) => {
  if (isGeneratingCustomIncoming) {
    return res.status(429).json({ error: 'Custom incoming audio is already processing.' });
  }

  const { base, ext } = parseUploadFilename(req.headers['x-file-name']);
  if (!ALLOWED_AUDIO_EXTS.has(ext)) {
    return res.status(400).json({
      error: `Unsupported audio format (${ext}). Use MP3, M4A, MP4, WAV, OGG, AAC, CAF, or WEBM.`,
    });
  }

  isGeneratingCustomIncoming = true;
  const rawUploadPath = path.join(TMP_BASE, `raw_in_${Date.now()}${ext}`);

  try {
    await ensureTempDirs();
    const originalBytes = await streamRequestToFile(req, rawUploadPath, MAX_UPLOAD_BYTES);
    const { compressed } = await compressAudioForVoIP(rawUploadPath, CUSTOM_INCOMING_TMP_PATH, ext);
    await fs.rename(CUSTOM_INCOMING_TMP_PATH, CUSTOM_INCOMING_PATH);

    const finalStat = await fs.stat(CUSTOM_INCOMING_PATH);
    customIncomingReady = true;
    customIncomingSource = 'upload';
    customIncomingVersion = Date.now();
    incomingMode = 'custom';
    customIncomingLabel = `Custom Audio (${base})`;

    return res.json({
      ok: true,
      filename: base,
      originalSize: formatBytes(originalBytes),
      finalSize: formatBytes(finalStat.size),
      compressed,
      customIncomingVersion,
      customIncomingLabel,
    });
  } catch (err) {
    console.error('[Custom Incoming Upload Error]', err?.message || err);
    await fs.unlink(CUSTOM_INCOMING_TMP_PATH).catch(() => {});
    return res.status(err.statusCode || 500).json({ error: err.message || 'Upload failed.' });
  } finally {
    await fs.unlink(rawUploadPath).catch(() => {});
    isGeneratingCustomIncoming = false;
  }
});

// Zero-RAM Streaming Upload for Outgoing Call Audio (Streams straight to /tmp -> compresses via ffmpeg)
app.post('/api/upload-audio', async (req, res) => {
  if (campaignState.running) {
    return res.status(400).json({ error: 'Cannot upload audio while calls are running.' });
  }
  if (isGeneratingAudio) {
    return res.status(429).json({ error: 'Audio processing is already in progress.' });
  }

  const { base, ext } = parseUploadFilename(req.headers['x-file-name']);
  if (!ALLOWED_AUDIO_EXTS.has(ext)) {
    return res.status(400).json({
      error: `Unsupported audio format (${ext}). Use MP3, M4A, MP4, WAV, OGG, AAC, CAF, or WEBM.`,
    });
  }

  isGeneratingAudio = true;
  const rawUploadPath = path.join(TMP_BASE, `raw_out_${Date.now()}${ext}`);

  try {
    await ensureTempDirs();
    const originalBytes = await streamRequestToFile(req, rawUploadPath, MAX_UPLOAD_BYTES);
    const { compressed } = await compressAudioForVoIP(rawUploadPath, AUDIO_TMP_PATH, ext);
    await fs.rename(AUDIO_TMP_PATH, AUDIO_PATH);

    const finalStat = await fs.stat(AUDIO_PATH);
    audioReady = true;
    audioVersion = Date.now();
    audioSourceLabel = compressed
      ? `Uploaded: ${base} (${formatBytes(originalBytes)} → ${formatBytes(finalStat.size)})`
      : `Uploaded: ${base} (${formatBytes(finalStat.size)})`;

    return res.json({
      ok: true,
      audioUrl: `/api/audio?v=${audioVersion}`,
      audioSourceLabel,
      originalSize: formatBytes(originalBytes),
      finalSize: formatBytes(finalStat.size),
      compressed,
    });
  } catch (err) {
    console.error('[Outgoing Audio Upload Error]', err?.message || err);
    await fs.unlink(AUDIO_TMP_PATH).catch(() => {});
    return res.status(err.statusCode || 500).json({ error: err.message || 'Upload failed.' });
  } finally {
    await fs.unlink(rawUploadPath).catch(() => {});
    isGeneratingAudio = false;
  }
});

app.get('/api/audio', async (_req, res) => {
  if (!audioReady) return res.status(404).send('No audio generated yet.');
  try {
    await fs.access(AUDIO_PATH);
  } catch {
    audioReady = false;
    return res.status(404).send('Audio file expired. Please regenerate or upload again.');
  }
  res.setHeader('Content-Type', 'audio/mpeg');
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(AUDIO_PATH, (err) => {
    if (err && !res.headersSent) {
      res.status(500).send('Unable to stream audio.');
    }
  });
});

app.post('/api/logout', async (_req, res) => {
  isLoggingOut = true;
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
  setTimeout(() => {
    isLoggingOut = false;
    startWhatsApp();
  }, 1500);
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
    const stat = await fs.stat(AUDIO_PATH);
    audioReady = true;
    audioVersion = Date.now();
    audioSourceLabel = `TTS Ready (${engine === 'google' ? 'Google' : 'Edge'}, ${formatBytes(stat.size)})`;

    res.json({ ok: true, audioUrl: `/api/audio?v=${audioVersion}`, audioSourceLabel });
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
    return res.status(400).json({ error: 'Generate or upload your audio first.' });
  }
  if (campaignState.running) {
    return res.status(400).json({ error: 'A call sequence is already running.' });
  }

  const phoneNumbers = normalizePhoneNumbers(req.body.phone);
  const repeatCount = Math.max(1, Math.min(100, parseInt(req.body.repeatCount, 10) || 1));
  const delayValue = Math.max(0, parseFloat(req.body.delayValue) || 0);
  const delayUnit = req.body.delayUnit || 'seconds';

  if (phoneNumbers.length === 0) {
    return res.status(400).json({ error: 'Enter at least one valid 10-digit phone number.' });
  }

  const unitMs =
    delayUnit === 'hours' ? 3_600_000 : delayUnit === 'minutes' ? 60_000 : 1_000;
  const delayMs = Math.max(3000, Math.round(delayValue * unitMs));

  // Build full call sequence (supports both single-number repeat and multi-number queue)
  const callQueue = [];
  for (let r = 0; r < repeatCount; r++) {
    for (const num of phoneNumbers) {
      callQueue.push(num);
    }
  }

  const totalCalls = callQueue.length;

  campaignState = {
    running: true,
    cancelled: false,
    currentCall: 0,
    totalCalls,
    nextCallAt: null,
    statusText: 'Initializing call sequence...',
  };

  res.json({ ok: true, totalCalls, uniqueNumbers: phoneNumbers.length });

  try {
    for (let i = 0; i < totalCalls; i++) {
      if (campaignState.cancelled || isShuttingDown) break;

      if (connectionStatus !== 'connected') {
        campaignState.statusText = `Paused/Stopped: WhatsApp disconnected before call ${i + 1} of ${totalCalls}.`;
        break;
      }

      const fullNumber = callQueue[i];
      const jid = `${fullNumber}@s.whatsapp.net`;

      campaignState.currentCall = i + 1;
      campaignState.nextCallAt = null;
      campaignState.statusText = `Dialing call ${i + 1} of ${totalCalls} (+${fullNumber})...`;

      const result = await placeSingleCall(jid, AUDIO_PATH);

      // Update the 5-minute Last Called Contact Status (overwrites previous contact)
      recordLastCallSummary(fullNumber, result);

      // Optional WhatsApp text follow-up for unanswered outgoing calls
      if (
        outgoingMissedFollowUpEnabled &&
        !result.answered &&
        result.reason !== 'cancelled' &&
        connectionStatus === 'connected'
      ) {
        await sendFollowUpMessage(jid, followUpText);
      }

      if (i + 1 < totalCalls && !campaignState.cancelled && !isShuttingDown) {
        campaignState.nextCallAt = Date.now() + delayMs;
        campaignState.statusText = `Call ${i + 1} ended. Waiting for call ${i + 2} of ${totalCalls}...`;
        await cancellableDelay(delayMs);
      }
    }

    campaignState.nextCallAt = null;
    if (campaignState.cancelled) {
      campaignState.statusText = 'Cancelled by user.';
    } else if (connectionStatus === 'connected') {
      campaignState.statusText = `Completed all ${totalCalls} call(s).`;
    }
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
// Pre-allocated Mobile-App-Style Dark Gray Web Dashboard (Zero per-request alloc)
// ---------------------------------------------------------------------------
const DASHBOARD_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no, viewport-fit=cover" />
  <meta name="theme-color" content="#0f0f12" />
  <meta name="apple-mobile-web-app-capable" content="yes" />
  <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />
  <meta name="mobile-web-app-capable" content="yes" />
  <title>Meena Marketing — WhatsApp Voice</title>
  <style>
    :root {
      --bg: #0b0b0e;
      --surface: #16161a;
      --surface-2: #202026;
      --surface-3: #2a2a32;
      --border: #2c2c35;
      --text: #f4f4f5;
      --muted: #9ca3af;
      --green: #16a34a;
      --green-bg: rgba(22, 163, 74, 0.14);
      --green-text: #4ade80;
      --amber-bg: rgba(234, 179, 8, 0.14);
      --amber-text: #facc15;
      --red: #dc2626;
      --red-hover: #b91c1c;
      --red-bg: rgba(220, 38, 38, 0.15);
      --red-text: #f87171;
      --nav-h: 66px;
    }
    * { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
    html, body {
      margin: 0;
      padding: 0;
      background: var(--bg);
      color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif;
      min-height: 100dvh;
      overscroll-behavior-y: none;
    }
    body {
      display: flex;
      justify-content: center;
    }
    .app-shell {
      width: 100%;
      max-width: 500px;
      min-height: 100dvh;
      display: flex;
      flex-direction: column;
      background: var(--bg);
      position: relative;
    }

    /* Sticky Native-Style Mobile App Top Bar */
    .app-header {
      position: sticky;
      top: 0;
      z-index: 30;
      background: rgba(11, 11, 14, 0.88);
      backdrop-filter: blur(14px);
      -webkit-backdrop-filter: blur(14px);
      border-bottom: 1px solid var(--border);
      padding: calc(12px + env(safe-area-inset-top)) 16px 12px;
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 10px;
    }
    .brand {
      display: flex;
      align-items: center;
      gap: 10px;
      min-width: 0;
    }
    .brand-icon {
      width: 34px;
      height: 34px;
      border-radius: 10px;
      background: linear-gradient(135deg, #16a34a, #15803d);
      color: #fff;
      display: flex;
      align-items: center;
      justify-content: center;
      font-weight: 700;
      font-size: 0.95rem;
      flex-shrink: 0;
      box-shadow: 0 4px 12px rgba(22, 163, 74, 0.28);
    }
    .brand-text { min-width: 0; }
    .brand-text h1 {
      margin: 0;
      font-size: 0.98rem;
      font-weight: 700;
      letter-spacing: -0.015em;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .brand-sub {
      font-size: 0.7rem;
      color: var(--muted);
      margin-top: 1px;
    }
    .header-actions { display: flex; align-items: center; gap: 8px; flex-shrink: 0; }
    .ram-pill {
      font-size: 0.7rem;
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

    /* Main Scrollable Content Area */
    .app-main {
      flex: 1;
      padding: 14px 14px calc(var(--nav-h) + 24px + env(safe-area-inset-bottom));
    }
    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 16px;
      padding: 16px;
      margin-bottom: 12px;
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.32);
    }

    .badge {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 4px 10px;
      border-radius: 999px;
      font-size: 0.75rem;
      font-weight: 600;
    }
    .badge-ok { background: var(--green-bg); color: var(--green-text); border: 1px solid rgba(74,222,128,0.22); }
    .badge-warn { background: var(--amber-bg); color: var(--amber-text); border: 1px solid rgba(250,204,21,0.22); }
    .badge-err { background: var(--red-bg); color: var(--red-text); border: 1px solid rgba(248,113,113,0.25); }
    .badge-muted { background: #27272a; color: var(--muted); border: 1px solid var(--border); }
    .dot { width: 7px; height: 7px; border-radius: 50%; background: currentColor; }

    .conn-bar {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 12px;
      gap: 8px;
    }

    .stats-strip {
      display: grid;
      grid-template-columns: repeat(3, 1fr);
      gap: 8px;
      margin-bottom: 12px;
    }
    .stat-tile {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 10px 8px;
      text-align: center;
    }
    .stat-val { font-size: 1.12rem; font-weight: 700; color: var(--text); font-variant-numeric: tabular-nums; }
    .stat-lbl { font-size: 0.66rem; color: var(--muted); margin-top: 2px; text-transform: uppercase; letter-spacing: 0.04em; }

    .toast {
      position: sticky;
      top: calc(62px + env(safe-area-inset-top));
      z-index: 25;
      margin-bottom: 12px;
      padding: 11px 14px;
      border-radius: 12px;
      font-size: 0.84rem;
      font-weight: 500;
      border: 1px solid rgba(248, 113, 113, 0.32);
      background: #2b1416;
      color: var(--red-text);
      box-shadow: 0 8px 20px rgba(0, 0, 0, 0.45);
    }
    .toast.ok {
      background: #12261a;
      color: var(--green-text);
      border-color: rgba(74, 222, 128, 0.28);
    }

    .qr-box { text-align: center; padding: 24px 10px; }
    .qr-box p { color: var(--muted); font-size: 0.9rem; margin: 0 0 16px; }
    .qr-box img { background: #ffffff; padding: 12px; border-radius: 16px; max-width: 240px; width: 100%; }

    .auto-top { display: flex; justify-content: space-between; align-items: center; gap: 12px; }
    .auto-title { font-size: 0.94rem; font-weight: 650; color: var(--text); }
    .auto-sub { font-size: 0.78rem; color: var(--muted); margin-top: 4px; line-height: 1.35; }

    .mini-log {
      margin-top: 8px;
      padding: 10px 12px;
      background: #111114;
      border: 1px solid var(--border);
      border-radius: 10px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 0.74rem;
      color: #b4b4bd;
      line-height: 1.55;
      max-height: 180px;
      overflow-y: auto;
      white-space: pre-wrap;
    }

    /* Mobile-App Segmented Control */
    .segmented {
      display: grid;
      grid-template-columns: 1fr 1fr;
      background: #111115;
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 4px;
      gap: 4px;
      margin-top: 8px;
      margin-bottom: 12px;
    }
    .seg-btn {
      margin: 0;
      padding: 10px;
      min-height: 40px;
      border-radius: 9px;
      font-size: 0.84rem;
      font-weight: 600;
      background: transparent;
      color: var(--muted);
      border: none;
      transition: background 0.18s, color 0.18s, box-shadow 0.18s;
    }
    .seg-btn.active {
      background: var(--surface-3);
      color: #ffffff;
      box-shadow: 0 2px 8px rgba(0, 0, 0, 0.35);
    }

    /* Mobile Upload Dropzone */
    .upload-zone {
      position: relative;
      border: 1.5px dashed #3f3f4a;
      background: #1a1a20;
      border-radius: 14px;
      padding: 22px 14px;
      text-align: center;
      cursor: pointer;
      transition: border-color 0.18s, background 0.18s;
    }
    .upload-zone:hover, .upload-zone.dragover {
      border-color: var(--green-text);
      background: rgba(22, 163, 74, 0.08);
    }
    .upload-zone input[type="file"] {
      position: absolute;
      inset: 0;
      opacity: 0;
      cursor: pointer;
      width: 100%;
      height: 100%;
    }
    .upload-icon {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 44px;
      height: 44px;
      border-radius: 12px;
      background: var(--surface-2);
      border: 1px solid var(--border);
      color: var(--green-text);
      font-size: 1.25rem;
      margin-bottom: 8px;
    }
    .upload-title { font-size: 0.9rem; font-weight: 600; color: var(--text); }
    .upload-sub { font-size: 0.76rem; color: var(--muted); margin-top: 4px; }
    .upload-file-pill {
      margin-top: 10px;
      padding: 10px 12px;
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 10px;
      font-size: 0.82rem;
      color: #e4e4e7;
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
    }

    .switch { position: relative; display: inline-block; width: 46px; height: 26px; flex-shrink: 0; }
    .switch input { opacity: 0; width: 0; height: 0; }
    .slider {
      position: absolute; cursor: pointer; inset: 0;
      background: #3f3f46; border-radius: 26px; transition: 0.2s;
    }
    .slider:before {
      position: absolute; content: ""; height: 20px; width: 20px;
      left: 3px; bottom: 3px; background: #fff; border-radius: 50%; transition: 0.2s;
    }
    .switch input:checked + .slider { background: var(--green); }
    .switch input:checked + .slider:before { transform: translateX(20px); }

    .section-title {
      font-size: 0.74rem;
      text-transform: uppercase;
      letter-spacing: 0.06em;
      color: var(--muted);
      margin: 0 0 8px;
      font-weight: 700;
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

    .preset-row {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      margin-top: 6px;
      margin-bottom: 6px;
    }
    .preset-btn {
      width: auto;
      margin: 0;
      padding: 7px 11px;
      font-size: 0.76rem;
      font-weight: 500;
      background: var(--surface-2);
      color: #e4e4e7;
      border: 1px solid var(--border);
      border-radius: 999px;
      min-height: 34px;
    }
    .preset-btn:active { transform: scale(0.97); }
    .preset-btn:hover { background: var(--surface-3); color: #fff; }

    input[type="text"], input[type="tel"], input[type="number"], textarea, select {
      width: 100%;
      background: var(--surface-2);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 11px 12px;
      font-size: 16px;
      font-family: inherit;
      outline: none;
    }
    input:focus, textarea:focus, select:focus { border-color: #52525b; }
    textarea { min-height: 112px; resize: vertical; line-height: 1.45; }
    textarea.compact { min-height: 70px; font-size: 15px; }

    .meta { font-size: 0.76rem; color: var(--muted); text-align: right; margin-top: 4px; }

    .check-row {
      display: flex;
      align-items: center;
      gap: 10px;
      margin-top: 12px;
      font-size: 0.85rem;
      color: #e4e4e7;
      cursor: pointer;
      min-height: 28px;
    }
    .check-row input { width: 18px; height: 18px; accent-color: var(--green); flex-shrink: 0; }

    button {
      width: 100%;
      min-height: 46px;
      padding: 12px 14px;
      border: none;
      border-radius: 12px;
      font-size: 0.94rem;
      font-weight: 600;
      cursor: pointer;
      margin-top: 12px;
      transition: background 0.15s, opacity 0.15s, transform 0.1s;
    }
    button:active:not(:disabled) { transform: scale(0.985); }
    button:disabled { opacity: 0.5; cursor: not-allowed; }
    .btn-secondary { background: #27272a; color: #f4f4f5; border: 1px solid #3f3f46; }
    .btn-secondary:hover:not(:disabled) { background: #3f3f46; }
    .btn-primary { background: var(--green); color: #ffffff; box-shadow: 0 6px 16px rgba(22, 163, 74, 0.25); }
    .btn-primary:hover:not(:disabled) { background: #15803d; }
    .btn-danger { background: var(--red); color: #ffffff; }
    .btn-danger:hover:not(:disabled) { background: var(--red-hover); }
    .btn-link {
      width: auto; min-height: 32px; margin: 0; padding: 5px 10px; font-size: 0.75rem;
      background: transparent; color: var(--muted); border: 1px solid var(--border); border-radius: 9px;
    }
    .btn-link:hover { color: var(--text); border-color: #52525b; }

    .preview-box {
      margin-top: 12px;
      padding: 12px;
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 12px;
    }
    .preview-label { font-size: 0.8rem; color: var(--green-text); font-weight: 600; margin-bottom: 8px; }
    audio { width: 100%; height: 40px; filter: invert(0.9) hue-rotate(180deg); }

    .status-box {
      margin-top: 14px;
      padding: 12px 14px;
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-left: 3px solid #71717a;
      border-radius: 12px;
      font-size: 0.88rem;
      color: #e4e4e7;
    }
    .status-box.active { border-left-color: var(--green-text); }
    .countdown { margin-top: 5px; font-weight: 600; color: var(--amber-text); font-size: 0.85rem; }

    .last-call-card {
      margin-top: 12px;
      padding: 12px 14px;
      background: #1c1c22;
      border: 1px solid var(--border);
      border-radius: 12px;
    }
    .last-call-top {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
      margin-bottom: 8px;
    }
    .last-call-title {
      font-size: 0.74rem;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: var(--muted);
      font-weight: 600;
    }
    .last-call-ttl {
      font-size: 0.72rem;
      color: var(--muted);
      font-variant-numeric: tabular-nums;
    }
    .last-call-grid {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
    }
    .last-call-phone { font-size: 0.98rem; font-weight: 650; color: var(--text); }
    .last-call-meta { font-size: 0.78rem; color: var(--muted); margin-top: 4px; }

    /* Native-Style Fixed Bottom Tab Bar */
    .bottom-nav {
      position: fixed;
      bottom: 0;
      left: 50%;
      transform: translateX(-50%);
      width: 100%;
      max-width: 500px;
      z-index: 40;
      background: rgba(18, 18, 22, 0.94);
      backdrop-filter: blur(16px);
      -webkit-backdrop-filter: blur(16px);
      border-top: 1px solid var(--border);
      display: grid;
      grid-template-columns: repeat(3, 1fr);
      padding: 6px 8px calc(6px + env(safe-area-inset-bottom));
      gap: 4px;
    }
    .nav-item {
      margin: 0;
      min-height: 50px;
      padding: 6px 4px;
      background: transparent;
      border: none;
      border-radius: 12px;
      color: var(--muted);
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      gap: 3px;
      font-size: 0.72rem;
      font-weight: 600;
    }
    .nav-item .nav-icon { font-size: 1.15rem; line-height: 1; }
    .nav-item.active {
      color: var(--green-text);
      background: rgba(22, 163, 74, 0.12);
    }

    .hidden { display: none !important; }
  </style>
</head>
<body>
  <div class="app-shell">
    <!-- Sticky Mobile App Header -->
    <header class="app-header">
      <div class="brand">
        <div class="brand-icon">M</div>
        <div class="brand-text">
          <h1>Meena Marketing</h1>
          <div class="brand-sub">WhatsApp Voice Console</div>
        </div>
      </div>
      <div class="header-actions">
        <span id="ramPill" class="ram-pill" title="Render 512 MB Free Tier RAM usage">RAM: -- MB</span>
        <button id="logoutBtn" class="btn-link hidden" onclick="logoutWA()">Logout</button>
      </div>
    </header>

    <main class="app-main">
      <div id="toastBox" class="toast hidden"></div>

      <!-- QR Section -->
      <div id="qrSection" class="card">
        <span class="badge badge-warn"><span class="dot"></span><span id="connBadge">Connecting...</span></span>
        <div class="qr-box">
          <p id="qrMsg">Waiting for WhatsApp QR code...</p>
          <img id="qrImg" class="hidden" alt="WhatsApp QR Code" />
        </div>
      </div>

      <!-- Dashboard Section -->
      <div id="dashSection" class="hidden">
        <div class="conn-bar">
          <span class="badge badge-ok"><span class="dot"></span>Connected Successfully</span>
          <span id="autoStatusBadge" class="badge badge-ok"><span class="dot"></span>Auto-Answer ON</span>
        </div>

        <!-- Live Session Counters -->
        <div class="stats-strip">
          <div class="stat-tile">
            <div class="stat-val" id="statInAns">0</div>
            <div class="stat-lbl">In Answered</div>
          </div>
          <div class="stat-tile">
            <div class="stat-val" id="statOutAns">0</div>
            <div class="stat-lbl">Out Answered</div>
          </div>
          <div class="stat-tile">
            <div class="stat-val" id="statOutMiss">0</div>
            <div class="stat-lbl">Out Missed</div>
          </div>
        </div>

        <!-- TAB 1: DIALER (Outgoing Voice & Calling) -->
        <section id="tabDialer">
          <div class="card">
            <div class="section-title">1. Outgoing Voice &amp; Audio</div>
            <div class="segmented">
              <button type="button" id="outTabTts" class="seg-btn active" onclick="switchOutgoingTab('tts')">Text to Speech</button>
              <button type="button" id="outTabUpload" class="seg-btn" onclick="switchOutgoingTab('upload')">Upload Audio</button>
            </div>

            <!-- Outgoing TTS Pane -->
            <div id="outTtsPane">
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

              <label class="field-label">Quick Presets</label>
              <div class="preset-row">
                <button type="button" class="preset-btn" onclick="applyPreset('promo')">Meena Promo (Tamil)</button>
                <button type="button" class="preset-btn" onclick="applyPreset('callback')">Callback Notice</button>
                <button type="button" class="preset-btn" onclick="applyPreset('reminder')">Payment / Order Reminder</button>
              </div>

              <label class="field-label">Message Text (Up to 15,000 chars)</label>
              <textarea id="scriptText" maxlength="15000" placeholder="Paste your Tamil or English message here..."></textarea>
              <div class="meta"><span id="charCount">0</span> / 15,000 characters</div>

              <button id="genBtn" class="btn-secondary" onclick="generateAudio()">Generate Audio &amp; Preview</button>
            </div>

            <!-- Outgoing Upload Audio Pane -->
            <div id="outUploadPane" class="hidden">
              <div class="upload-zone" id="outUploadZone">
                <input type="file" id="outAudioFile" accept="audio/*,.mp3,.m4a,.mp4,.mpeg,.wav,.ogg,.oga,.aac,.webm,.opus,.caf" onchange="onOutFileSelected(this)" />
                <div class="upload-icon">&#127908;</div>
                <div class="upload-title">Tap to choose an audio file from your phone</div>
                <div class="upload-sub">MP3, M4A, MP4, WAV, OGG, AAC, CAF • Auto-compressed (max 15 MB)</div>
              </div>
              <div id="outFilePill" class="upload-file-pill hidden">
                <span id="outFileName"></span>
                <span id="outFileSize" style="color:var(--muted);"></span>
              </div>
              <button id="uploadOutBtn" class="btn-secondary" onclick="uploadOutgoingAudio()">Upload, Compress &amp; Preview</button>
            </div>

            <div id="previewBox" class="preview-box hidden">
              <div id="previewLabel" class="preview-label">Audio Ready — Preview before calling</div>
              <audio id="audioPlayer" controls></audio>
            </div>
          </div>

          <div class="card">
            <div class="section-title">2. Outgoing Call Settings</div>
            <label class="field-label">Phone Number(s) — +91 auto-added for 10-digit numbers</label>
            <textarea id="phone" class="compact" placeholder="9876543210&#10;Or paste multiple numbers (one per line or comma separated)"></textarea>
            <div class="meta"><span id="phoneCount">0</span> valid number(s) detected</div>

            <div class="row">
              <div>
                <label class="field-label">Repeat Per Number</label>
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

            <!-- 5-Minute Auto-Expiring Last Called Contact Status Card -->
            <div id="lastCallCard" class="last-call-card hidden">
              <div class="last-call-top">
                <span class="last-call-title">Last Called Contact</span>
                <span id="lastCallTtl" class="last-call-ttl"></span>
              </div>
              <div class="last-call-grid">
                <span id="lastCallPhone" class="last-call-phone"></span>
                <span id="lastCallBadge" class="badge badge-ok"></span>
              </div>
              <div id="lastCallMeta" class="last-call-meta"></div>
            </div>
          </div>
        </section>

        <!-- TAB 2: INCOMING AUTO-ANSWER & FOLLOW-UP SETTINGS -->
        <section id="tabIncoming" class="hidden">
          <div class="card">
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

          <div class="card">
            <div class="section-title">Incoming Greeting &amp; Follow-Up</div>

            <label class="field-label">Incoming Greeting Mode</label>
            <select id="incomingModeSelect" onchange="onIncomingModeChange()">
              <option value="random">10 Random Meena Marketing Tamil Greetings</option>
              <option value="custom">Custom Incoming Greeting (TTS or Uploaded Audio)</option>
            </select>

            <div id="customIncomingBox" class="hidden">
              <div class="segmented" style="margin-top:10px;">
                <button type="button" id="inTabTts" class="seg-btn active" onclick="switchIncomingCustomTab('tts')">Text to Speech</button>
                <button type="button" id="inTabUpload" class="seg-btn" onclick="switchIncomingCustomTab('upload')">Upload Audio</button>
              </div>

              <div id="inCustomTtsPane">
                <label class="field-label">Custom Incoming Voice</label>
                <select id="customIncomingVoice">
                  <option value="ta-IN-PallaviNeural">Tamil — Female (Pallavi)</option>
                  <option value="ta-IN-ValluvarNeural">Tamil — Male (Valluvar)</option>
                  <option value="en-IN-NeerjaNeural">Indian English — Female (Neerja)</option>
                  <option value="en-IN-PrabhatNeural">Indian English — Male (Prabhat)</option>
                </select>
                <label class="field-label">Custom Greeting Message</label>
                <textarea id="customIncomingText" class="compact" maxlength="2000" placeholder="Enter your custom Tamil or English auto-answer message..."></textarea>
              </div>

              <div id="inCustomUploadPane" class="hidden">
                <div class="upload-zone" id="inUploadZone">
                  <input type="file" id="inAudioFile" accept="audio/*,.mp3,.m4a,.mp4,.mpeg,.wav,.ogg,.oga,.aac,.webm,.opus,.caf" onchange="onInFileSelected(this)" />
                  <div class="upload-icon">&#9835;</div>
                  <div class="upload-title">Tap to select incoming greeting audio</div>
                  <div class="upload-sub">MP3, M4A, MP4, WAV, OGG, AAC, CAF • Auto-compressed (max 15 MB)</div>
                </div>
                <div id="inFilePill" class="upload-file-pill hidden">
                  <span id="inFileName"></span>
                  <span id="inFileSize" style="color:var(--muted);"></span>
                </div>
                <button type="button" id="inUploadBtn" class="btn-secondary" onclick="uploadCustomIncomingAudio()">Upload &amp; Activate Incoming Audio</button>
              </div>

              <div id="inPreviewBox" class="preview-box hidden" style="margin-top:10px;">
                <div id="inPreviewLabel" class="preview-label">Custom Incoming Audio Ready</div>
                <audio id="inAudioPlayer" controls></audio>
              </div>
            </div>

            <label class="check-row">
              <input type="checkbox" id="incomingFollowUpCheck" />
              Auto-send WhatsApp text after incoming call
            </label>
            <label class="check-row">
              <input type="checkbox" id="outgoingMissedFollowUpCheck" />
              Auto-send WhatsApp text if outgoing call is missed
            </label>

            <label class="field-label">Follow-Up WhatsApp Text</label>
            <textarea id="followUpText" class="compact" maxlength="1000">${DEFAULT_FOLLOWUP_TEXT}</textarea>

            <button id="saveIncomingBtn" class="btn-primary" onclick="saveIncomingSettings()">Save Incoming Settings</button>
          </div>
        </section>

        <!-- TAB 3: LIVE ACTIVITY LOG -->
        <section id="tabActivity" class="hidden">
          <div class="card">
            <div class="section-title">Live Incoming Call Log (Last 5 events)</div>
            <div id="incomingLogBox" class="mini-log">Waiting for incoming call events...</div>
          </div>
        </section>
      </div>
    </main>

    <!-- Native-Style Bottom Navigation Bar -->
    <nav id="bottomNav" class="bottom-nav hidden" aria-label="App Navigation">
      <button type="button" id="navDialer" class="nav-item active" onclick="switchAppTab('dialer')">
        <span class="nav-icon">&#128222;</span>
        <span>Dialer</span>
      </button>
      <button type="button" id="navIncoming" class="nav-item" onclick="switchAppTab('incoming')">
        <span class="nav-icon">&#127911;</span>
        <span>Incoming</span>
      </button>
      <button type="button" id="navActivity" class="nav-item" onclick="switchAppTab('activity')">
        <span class="nav-icon">&#128203;</span>
        <span>Live Log</span>
      </button>
    </nav>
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

    const SCRIPT_PRESETS = {
      promo: 'வணக்கம்! இது மீனா மார்க்கெட்டிங். உங்களை தொடர்பு கொண்டதில் மிக்க மகிழ்ச்சி. சிறந்த தரம் மற்றும் நியாயமான விலையில் உங்களுக்குத் தேவையான அனைத்துப் பொருட்களையும் எங்களிடம் நீங்கள் நம்பிக்கையுடன் வாங்கலாம். எங்கள் வாடிக்கையாளர்களுக்கு எப்போதும் சிறப்புச் சலுகைகளும், உடனடி சேவையும் வழங்கப்பட்டு வருகின்றன. கூடுதல் விவரங்களுக்கும், உங்கள் ஆர்டர்களைப் பதிவு செய்வதற்கும் இந்த எண்ணை வாட்ஸ்அப்பில் தொடர்பு கொள்ளவும். மீனா மார்க்கெட்டிங்கிற்கு ஆதரவு அளிப்பதற்கு மிக்க நன்றி!',
      callback: 'வணக்கம். இது மீனா மார்க்கெட்டிங். உங்கள் அழைப்பிற்கு மிக்க நன்றி. எங்களது பிரதிநிதி உங்களிடம் பேசுவதற்காக தொடர்பு கொள்கிறார். கூடுதல் விவரங்களுக்கு இந்த எண்ணில் எங்களை வாட்ஸ்அப்பில் தொடர்பு கொள்ளவும். நன்றி!',
      reminder: 'வணக்கம். இது மீனா மார்க்கெட்டிங். உங்கள் ஆர்டர் மற்றும் கணக்கு விவரங்களை நினைவூட்டுவதற்காக இந்த அழைப்பு மேற்கொள்ளப்படுகிறது. ஏதேனும் சந்தேகங்கள் அல்லது விவரங்களுக்கு எங்களது அலுவலக எண்ணை தொடர்பு கொள்ளவும். மிக்க நன்றி!',
    };

    let activeAppTab = 'dialer'; // 'dialer' | 'incoming' | 'activity'
    let outgoingMode = 'tts'; // 'tts' | 'upload'
    let incomingCustomMode = 'tts'; // 'tts' | 'upload'
    let nextCallTimestamp = null;
    let lastAudioVersion = 0;
    let lastCustomInVersion = 0;
    let lastQrVersion = 0;
    let lastCallExpiresAt = null;
    let toggleLockUntil = 0;
    let settingsHydrated = false;
    let pollTimer = null;
    let toastTimer = null;

    function switchAppTab(tab) {
      activeAppTab = tab;
      document.getElementById('tabDialer').classList.toggle('hidden', tab !== 'dialer');
      document.getElementById('tabIncoming').classList.toggle('hidden', tab !== 'incoming');
      document.getElementById('tabActivity').classList.toggle('hidden', tab !== 'activity');
      document.getElementById('navDialer').classList.toggle('active', tab === 'dialer');
      document.getElementById('navIncoming').classList.toggle('active', tab === 'incoming');
      document.getElementById('navActivity').classList.toggle('active', tab === 'activity');
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }

    function formatSize(bytes) {
      if (!bytes) return '0 B';
      if (bytes < 1024) return bytes + ' B';
      if (bytes < 1048576) return (bytes / 1024).toFixed(1) + ' KB';
      return (bytes / 1048576).toFixed(2) + ' MB';
    }

    function showToast(msg, isOk = false) {
      const box = document.getElementById('toastBox');
      box.textContent = msg;
      box.className = 'toast' + (isOk ? ' ok' : '');
      if (toastTimer) clearTimeout(toastTimer);
      toastTimer = setTimeout(() => box.classList.add('hidden'), 5000);
    }

    function switchOutgoingTab(mode) {
      outgoingMode = mode;
      document.getElementById('outTabTts').classList.toggle('active', mode === 'tts');
      document.getElementById('outTabUpload').classList.toggle('active', mode === 'upload');
      document.getElementById('outTtsPane').classList.toggle('hidden', mode !== 'tts');
      document.getElementById('outUploadPane').classList.toggle('hidden', mode !== 'upload');
    }

    function switchIncomingCustomTab(mode) {
      incomingCustomMode = mode;
      document.getElementById('inTabTts').classList.toggle('active', mode === 'tts');
      document.getElementById('inTabUpload').classList.toggle('active', mode === 'upload');
      document.getElementById('inCustomTtsPane').classList.toggle('hidden', mode !== 'tts');
      document.getElementById('inCustomUploadPane').classList.toggle('hidden', mode !== 'upload');
    }

    function bindDropZone(zoneId, inputId, onSelect) {
      const zone = document.getElementById(zoneId);
      const input = document.getElementById(inputId);
      if (!zone || !input) return;
      zone.addEventListener('dragover', (e) => {
        e.preventDefault();
        zone.classList.add('dragover');
      });
      zone.addEventListener('dragleave', () => zone.classList.remove('dragover'));
      zone.addEventListener('drop', (e) => {
        e.preventDefault();
        zone.classList.remove('dragover');
        if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length > 0) {
          input.files = e.dataTransfer.files;
          onSelect(input);
        }
      });
    }

    function onOutFileSelected(input) {
      const file = input.files && input.files[0];
      const pill = document.getElementById('outFilePill');
      if (!file) {
        pill.classList.add('hidden');
        return;
      }
      document.getElementById('outFileName').textContent = file.name;
      document.getElementById('outFileSize').textContent = formatSize(file.size);
      pill.classList.remove('hidden');
    }

    function onInFileSelected(input) {
      const file = input.files && input.files[0];
      const pill = document.getElementById('inFilePill');
      if (!file) {
        pill.classList.add('hidden');
        return;
      }
      document.getElementById('inFileName').textContent = file.name;
      document.getElementById('inFileSize').textContent = formatSize(file.size);
      pill.classList.remove('hidden');
    }

    bindDropZone('outUploadZone', 'outAudioFile', onOutFileSelected);
    bindDropZone('inUploadZone', 'inAudioFile', onInFileSelected);

    function updateVoices() {
      const engine = document.getElementById('engine').value;
      const list = engine === 'edge' ? edgeVoices : googleVoices;
      const select = document.getElementById('voice');
      select.innerHTML = list.map(v => \`<option value="\${v.value}">\${v.label}</option>\`).join('');
    }
    updateVoices();

    function applyPreset(key) {
      const text = SCRIPT_PRESETS[key];
      if (!text) return;
      const el = document.getElementById('scriptText');
      el.value = text;
      document.getElementById('charCount').textContent = text.length;
    }

    function onIncomingModeChange() {
      const mode = document.getElementById('incomingModeSelect').value;
      document.getElementById('customIncomingBox').classList.toggle('hidden', mode !== 'custom');
    }

    function countValidPhones(raw) {
      const tokens = String(raw || '').split(/[\\n,;]+/).map(s => s.trim()).filter(Boolean);
      const set = new Set();
      for (const t of tokens) {
        let d = t.replace(/\\D/g, '');
        if (d.length === 11 && d.startsWith('0')) d = d.slice(1);
        if (d.length === 10) set.add('91' + d);
        else if (d.length >= 11 && d.length <= 15) set.add(d);
      }
      return set.size;
    }

    document.getElementById('scriptText').addEventListener('input', (e) => {
      document.getElementById('charCount').textContent = e.target.value.length;
    });

    document.getElementById('phone').addEventListener('input', (e) => {
      document.getElementById('phoneCount').textContent = countValidPhones(e.target.value);
    });

    function updateAutoAnswerBadge(enabled) {
      const badge = document.getElementById('autoStatusBadge');
      if (!badge) return;
      badge.className = 'badge ' + (enabled ? 'badge-ok' : 'badge-muted');
      badge.innerHTML = '<span class="dot"></span>' + (enabled ? 'Auto-Answer ON' : 'Auto-Answer OFF');
    }

    async function toggleAutoAnswer() {
      toggleLockUntil = Date.now() + 2500;
      const enabled = document.getElementById('autoAnswerToggle').checked;
      updateAutoAnswerBadge(enabled);
      await fetch('/api/toggle-auto-answer', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled }),
      });
    }

    async function uploadOutgoingAudio() {
      const input = document.getElementById('outAudioFile');
      const file = input.files && input.files[0];
      if (!file) return showToast('Please tap to select an audio file first.');
      if (file.size > 15 * 1024 * 1024) return showToast('File exceeds 15 MB limit.');

      const btn = document.getElementById('uploadOutBtn');
      btn.disabled = true;
      btn.textContent = 'Streaming & Compressing...';

      try {
        const res = await fetch('/api/upload-audio', {
          method: 'POST',
          headers: {
            'Content-Type': file.type || 'application/octet-stream',
            'X-File-Name': encodeURIComponent(file.name),
          },
          body: file,
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Upload failed');

        const player = document.getElementById('audioPlayer');
        player.src = data.audioUrl;
        player.load();
        document.getElementById('previewLabel').textContent = data.audioSourceLabel;
        document.getElementById('previewBox').classList.remove('hidden');
        showToast(
          data.compressed
            ? \`Audio ready! Compressed \${data.originalSize} → \${data.finalSize}\`
            : \`Audio uploaded (\${data.finalSize}) and ready.\`,
          true
        );
      } catch (err) {
        showToast(err.message);
      } finally {
        btn.disabled = false;
        btn.textContent = 'Upload, Compress & Preview';
      }
    }

    async function uploadCustomIncomingAudio() {
      const input = document.getElementById('inAudioFile');
      const file = input.files && input.files[0];
      if (!file) return showToast('Please select an incoming greeting audio file first.');
      if (file.size > 15 * 1024 * 1024) return showToast('File exceeds 15 MB limit.');

      const btn = document.getElementById('inUploadBtn');
      btn.disabled = true;
      btn.textContent = 'Streaming & Compressing...';

      try {
        const res = await fetch('/api/upload-custom-incoming', {
          method: 'POST',
          headers: {
            'Content-Type': file.type || 'application/octet-stream',
            'X-File-Name': encodeURIComponent(file.name),
          },
          body: file,
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Upload failed');

        if (data.customIncomingVersion) {
          lastCustomInVersion = data.customIncomingVersion;
          const inPlayer = document.getElementById('inAudioPlayer');
          inPlayer.src = '/api/custom-incoming-audio?v=' + data.customIncomingVersion;
          inPlayer.load();
          document.getElementById('inPreviewLabel').textContent = data.customIncomingLabel || 'Custom Incoming Audio Ready';
          document.getElementById('inPreviewBox').classList.remove('hidden');
        }
        showToast(
          data.compressed
            ? \`Incoming audio active! (\${data.originalSize} → \${data.finalSize})\`
            : \`Incoming audio active (\${data.finalSize}).\`,
          true
        );
      } catch (err) {
        showToast(err.message);
      } finally {
        btn.disabled = false;
        btn.textContent = 'Upload & Activate Incoming Audio';
      }
    }

    async function saveIncomingSettings() {
      const btn = document.getElementById('saveIncomingBtn');
      btn.disabled = true;
      btn.textContent = 'Saving...';
      try {
        const res = await fetch('/api/incoming-settings', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            incomingMode: document.getElementById('incomingModeSelect').value,
            customSource: incomingCustomMode,
            customIncomingVoice: document.getElementById('customIncomingVoice').value,
            customIncomingText: document.getElementById('customIncomingText').value,
            incomingFollowUpEnabled: document.getElementById('incomingFollowUpCheck').checked,
            outgoingMissedFollowUpEnabled: document.getElementById('outgoingMissedFollowUpCheck').checked,
            followUpText: document.getElementById('followUpText').value,
          }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Could not save settings');

        if (data.customIncomingReady && data.customIncomingVersion) {
          lastCustomInVersion = data.customIncomingVersion;
          const inPlayer = document.getElementById('inAudioPlayer');
          inPlayer.src = '/api/custom-incoming-audio?v=' + data.customIncomingVersion;
          inPlayer.load();
          document.getElementById('inPreviewLabel').textContent = data.customIncomingLabel || 'Custom Incoming Audio Ready';
          document.getElementById('inPreviewBox').classList.remove('hidden');
        }
        showToast('Incoming & follow-up settings saved.', true);
      } catch (err) {
        showToast(err.message);
      } finally {
        btn.disabled = false;
        btn.textContent = 'Save Incoming Settings';
      }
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
        document.getElementById('previewLabel').textContent = data.audioSourceLabel || 'Audio Ready — Preview before calling';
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
      document.getElementById('qrImg').classList.add('hidden');
      document.getElementById('qrMsg').textContent = 'Waiting for WhatsApp QR code...';
      pollStatus();
    }

    function updateTimers() {
      const el = document.getElementById('countdownText');
      if (!nextCallTimestamp) {
        el.classList.add('hidden');
      } else {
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

      const card = document.getElementById('lastCallCard');
      const ttlEl = document.getElementById('lastCallTtl');
      if (lastCallExpiresAt) {
        const rem = Math.floor((lastCallExpiresAt - Date.now()) / 1000);
        if (rem <= 0) {
          lastCallExpiresAt = null;
          card.classList.add('hidden');
        } else {
          const m = Math.floor(rem / 60);
          const s = rem % 60;
          ttlEl.textContent = \`Clears in \${m}m \${String(s).padStart(2, '0')}s\`;
        }
      }
    }
    setInterval(updateTimers, 1000);

    function scheduleNextPoll(isActive) {
      if (pollTimer) clearTimeout(pollTimer);
      if (document.hidden) return;
      pollTimer = setTimeout(pollStatus, isActive ? 2000 : 4500);
    }

    async function pollStatus() {
      let isActive = false;
      try {
        const url = '/api/status?qrv=' + lastQrVersion + (settingsHydrated ? '' : '&hydrate=1');
        const res = await fetch(url);
        if (!res.ok) throw new Error('status error');
        const data = await res.json();

        // Hydrate server-saved settings once on page load so refresh never resets UI state
        if (!settingsHydrated && data.settings) {
          settingsHydrated = true;
          const s = data.settings;
          document.getElementById('incomingModeSelect').value = s.incomingMode || 'random';
          onIncomingModeChange();
          switchIncomingCustomTab(s.customIncomingSource === 'upload' ? 'upload' : 'tts');
          if (s.customIncomingVoice) {
            document.getElementById('customIncomingVoice').value = s.customIncomingVoice;
          }
          if (typeof s.customIncomingText === 'string') {
            document.getElementById('customIncomingText').value = s.customIncomingText;
          }
          document.getElementById('incomingFollowUpCheck').checked = Boolean(s.incomingFollowUpEnabled);
          document.getElementById('outgoingMissedFollowUpCheck').checked = Boolean(s.outgoingMissedFollowUpEnabled);
          if (s.followUpText) {
            document.getElementById('followUpText').value = s.followUpText;
          }
        }

        if (data.memory) {
          const pill = document.getElementById('ramPill');
          const rss = data.memory.rssMB;
          pill.textContent = \`RAM: \${rss} / \${data.memory.limitMB} MB\`;
          pill.className = 'ram-pill' + (rss >= 420 ? ' high' : rss >= 340 ? ' warn' : '');
        }

        if (data.sessionStats) {
          document.getElementById('statInAns').textContent = data.sessionStats.incomingAnswered || 0;
          document.getElementById('statOutAns').textContent = data.sessionStats.outgoingAnswered || 0;
          document.getElementById('statOutMiss').textContent = data.sessionStats.outgoingMissed || 0;
        }

        const connected = data.connectionStatus === 'connected';
        document.getElementById('qrSection').classList.toggle('hidden', connected);
        document.getElementById('dashSection').classList.toggle('hidden', !connected);
        document.getElementById('bottomNav').classList.toggle('hidden', !connected);
        document.getElementById('logoutBtn').classList.toggle('hidden', !connected);

        if (!connected) {
          isActive = true;
          document.getElementById('connBadge').textContent = data.connectionStatus.replace(/_/g, ' ');
          if (data.connectionStatus === 'waiting_for_qr') {
            if (data.qr) {
              lastQrVersion = data.qrVersion || Date.now();
              document.getElementById('qrImg').src = data.qr;
              document.getElementById('qrImg').classList.remove('hidden');
              document.getElementById('qrMsg').textContent = 'Open WhatsApp → Linked Devices → Link a Device';
            }
          } else {
            lastQrVersion = 0;
            document.getElementById('qrImg').classList.add('hidden');
            document.getElementById('qrMsg').textContent = 'Waiting for WhatsApp QR code...';
          }
        }

        if (Date.now() > toggleLockUntil) {
          document.getElementById('autoAnswerToggle').checked = data.autoAnswerEnabled;
          updateAutoAnswerBadge(data.autoAnswerEnabled);
        }
        document.getElementById('lastIncomingText').textContent = data.lastIncomingInfo;

        const logBox = document.getElementById('incomingLogBox');
        if (Array.isArray(data.incomingLog) && data.incomingLog.length > 0) {
          logBox.textContent = data.incomingLog.join('\\n');
        }

        if (data.customIncomingReady && data.customIncomingVersion && data.customIncomingVersion !== lastCustomInVersion) {
          lastCustomInVersion = data.customIncomingVersion;
          const inPlayer = document.getElementById('inAudioPlayer');
          inPlayer.src = '/api/custom-incoming-audio?v=' + data.customIncomingVersion;
          document.getElementById('inPreviewLabel').textContent = data.customIncomingLabel || 'Custom Incoming Audio Ready';
          document.getElementById('inPreviewBox').classList.remove('hidden');
        }

        if (data.audioReady && data.audioVersion !== lastAudioVersion) {
          lastAudioVersion = data.audioVersion;
          const player = document.getElementById('audioPlayer');
          player.src = '/api/audio?v=' + data.audioVersion;
          document.getElementById('previewLabel').textContent = data.audioSourceLabel || 'Audio Ready — Preview before calling';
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
        document.getElementById('uploadOutBtn').disabled = running;
        document.getElementById('cancelBtn').classList.toggle('hidden', !running);

        // Render 5-minute Last Called Contact Status Card
        const lc = data.lastCallSummary;
        const lcCard = document.getElementById('lastCallCard');
        if (lc && lc.expiresAt > Date.now()) {
          lastCallExpiresAt = lc.expiresAt;
          document.getElementById('lastCallPhone').textContent = lc.phone;
          const badge = document.getElementById('lastCallBadge');
          badge.className = 'badge badge-' + (lc.statusType || 'muted');
          badge.innerHTML = '';
          const dot = document.createElement('span');
          dot.className = 'dot';
          badge.appendChild(dot);
          badge.appendChild(document.createTextNode(lc.statusLabel));
          const listenText = lc.answered
            ? \`Listened: \${lc.listenedSec}s\`
            : 'Listened: 0s';
          document.getElementById('lastCallMeta').textContent = \`\${listenText} • \${lc.timestamp} IST\`;
          lcCard.classList.remove('hidden');
        } else {
          lastCallExpiresAt = null;
          lcCard.classList.add('hidden');
        }

        updateTimers();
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
  // Pre-warm 2 Tamil incoming greetings in the background without delaying server startup
  prewarmIncomingCache();
  server = app.listen(PORT, HOST, () => {
    console.log(`Meena Marketing Voice running on http://${HOST}:${PORT}`);
    startWhatsApp();
  });
})();
