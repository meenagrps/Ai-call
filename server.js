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
const JOBS_DIR = path.join(TMP_BASE, 'jobs');

const MAX_TTS_CHARS = 15_000;
const MAX_UPLOAD_BYTES = 15 * 1024 * 1024; // 15 MB hard stream cap (zero RAM buffering)
const MAX_CONCURRENT_INCOMING = 1; // Prevent parallel WebRTC/ffmpeg decoding OOM on 512 MB RAM
const INCOMING_AUDIO_WARMUP_MS = 1_000; // Wait for WebRTC/SRTP audio path to stabilize after Active
const OUTGOING_AUDIO_WARMUP_MS = 750; // Prevent clipping the first word when receiver answers
const LAST_CALL_TTL_MS = 5 * 60 * 1000; // 5-minute retention for Last Called Contact Status
const RECONNECT_BASE_MS = 3_000;
const RECONNECT_MAX_MS = 30_000;
const DASHBOARD_PASSWORD = (process.env.DASHBOARD_PASSWORD || '').trim();
const DASHBOARD_PIN = (process.env.DASHBOARD_PIN || DASHBOARD_PASSWORD || '').trim();
const DASHBOARD_AUTH_TOKEN = DASHBOARD_PIN
  ? crypto
      .createHmac('sha256', DASHBOARD_PIN)
      .update('meena-voice-dashboard-pin-v1')
      .digest('hex')
  : '';
const PIN_MAX_ATTEMPTS = 5;
const PIN_LOCKOUT_MS = 60 * 1000; // 1-minute cooldown after 5 failed PIN attempts per IP
if (DASHBOARD_PIN && !/^\d{6}$/.test(DASHBOARD_PIN)) {
  console.warn('[Auth] Warning: DASHBOARD_PIN should be exactly 6 numeric digits (0-9) for the mobile PIN keypad.');
}
const API_KEY = (process.env.API_KEY || '').trim();
const PREWARM_STEP_DELAY_MS = 1_500; // Sequential low-RAM stagger between cached greetings

// Server-to-Server Voice Call API Limits (Render 512 MB RAM Safe)
const MAX_QUEUED_JOBS = Math.max(1, Math.min(100, Number(process.env.MAX_QUEUED_JOBS) || 30));
const MAX_JOB_HISTORY = 50;
const JOB_HISTORY_TTL_MS = 60 * 60 * 1000; // 1-hour retention for completed API job lookups
const DEFAULT_RING_TIMEOUT_SEC = 45;
const DEFAULT_MAX_CALL_SEC = 900;
const WEBHOOK_TIMEOUT_MS = 10_000;
const WEBHOOK_MAX_RETRIES = 2;
const AUDIO_URL_TIMEOUT_MS = 30_000;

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

const CONTENT_TYPE_EXT_MAP = {
  'audio/mpeg': '.mp3',
  'audio/mp3': '.mp3',
  'audio/mp4': '.m4a',
  'audio/x-m4a': '.m4a',
  'audio/m4a': '.m4a',
  'audio/wav': '.wav',
  'audio/x-wav': '.wav',
  'audio/wave': '.wav',
  'audio/ogg': '.ogg',
  'audio/opus': '.opus',
  'audio/aac': '.aac',
  'audio/webm': '.webm',
  'audio/flac': '.flac',
  'audio/amr': '.amr',
  'audio/3gpp': '.3gp',
  'audio/x-caf': '.caf',
};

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
// Pre-allocated Self-Hosted PWA Assets (Zero external links, <10 KB total RAM)
// ---------------------------------------------------------------------------
const PWA_ICON_192_BUF = Buffer.from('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', 'base64');
const PWA_ICON_512_BUF = Buffer.from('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', 'base64');

const PWA_ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  <defs>
    <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#16a34a"/>
      <stop offset="100%" stop-color="#15803d"/>
    </linearGradient>
  </defs>
  <rect width="512" height="512" rx="112" fill="url(#g)"/>
  <path d="M112 388V126h52l92 146 92-146h52v262h-50V212l-74 116h-40l-74-116v176z" fill="#ffffff"/>
  <circle cx="384" cy="384" r="82" fill="#0b0b0e" stroke="#ffffff" stroke-width="10"/>
  <path d="M352 356c0 38 30 68 68 68 6 0 12-4 14-10l4-14c1-5-1-10-6-12l-16-7c-4-2-9-1-12 3l-6 7c-13-6-23-16-29-29l7-6c4-3 5-8 3-12l-7-16c-2-5-7-7-12-6l-14 4c-6 2-10 8-10 14z" fill="#4ade80"/>
</svg>`;

const PWA_MANIFEST_JSON = JSON.stringify({
  name: 'Meena Marketing — WhatsApp Voice',
  short_name: 'Meena Voice',
  description: 'Meena Marketing WhatsApp Voice Console & Auto-Answer',
  start_url: '/',
  scope: '/',
  display: 'standalone',
  orientation: 'portrait',
  theme_color: '#0b0b0e',
  background_color: '#0b0b0e',
  icons: [
    { src: '/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any maskable' },
    { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any maskable' },
    { src: '/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' },
  ],
});

const PWA_SW_JS = `const CACHE_NAME = 'meena-voice-pwa-v1';
const STATIC_ASSETS = ['/manifest.webmanifest', '/icon-192.png', '/icon-512.png', '/icon.svg'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(STATIC_ASSETS)).catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  // Never cache live API calls or health checks
  if (url.pathname.startsWith('/api/') || url.pathname === '/health') return;

  if (STATIC_ASSETS.includes(url.pathname)) {
    event.respondWith(
      caches.match(req).then((cached) => cached || fetch(req))
    );
    return;
  }

  // Network-first for dashboard HTML so updates appear immediately
  event.respondWith(
    fetch(req).catch(() =>
      caches.match(req).then((cached) => cached || new Response('Offline — check your internet connection.', {
        status: 503,
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      }))
    )
  );
});
`;

const PUBLIC_PWA_PATHS = new Set([
  '/',
  '/health',
  '/manifest.webmanifest',
  '/sw.js',
  '/icon-192.png',
  '/icon-512.png',
  '/icon.svg',
]);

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

// Server-to-Server External API State & Unified Call Queue
let apiEnabled = true;
const callJobQueue = []; // FIFO queue shared by both Web UI and external API
let activeJob = null;
let isProcessingQueue = false;
const jobHistory = new Map(); // jobId -> sanitized snapshot (capped at MAX_JOB_HISTORY)
const idempotencyMap = new Map(); // idempotencyKey -> jobId
let activeCallAudioPath = null; // Live audio file path of currently running API job for UI preview
let activeCallAudioVersion = 0;

// Lightweight per-IP rate limiter for 6-digit PIN verification (capped to avoid RAM growth)
const pinAttemptsByIp = new Map();

let lastIncomingInfo = 'No incoming calls answered yet.';
let activeIncomingCalls = 0;
let lastIncomingMsgIndex = -1; // Prevents repeating the same greeting on consecutive calls
let isWarmingSingleIncoming = false; // Ensures at most 1 background TTS stream runs at a time
const incomingLog = []; // Capped at 5 entries (zero memory bloat)
const outgoingLog = []; // Capped at 15 entries (tracks both Manual UI and External API calls)

// Lightweight session counters (zero RAM overhead)
const sessionStats = {
  incomingAnswered: 0,
  outgoingAnswered: 0,
  outgoingMissed: 0,
  apiJobsCompleted: 0,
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
  source: null, // 'ui' | 'api' | null
  jobId: null,
  currentCall: 0,
  totalCalls: 0,
  queueLength: 0,
  nextCallAt: null,
  statusText: 'Idle — ready to generate or upload audio and call.',
  activeJobInfo: null, // Full live details of the currently running call (for Web Dashboard)
};

// ---------------------------------------------------------------------------
// Express App & PIN / API Security Middleware
// ---------------------------------------------------------------------------
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(express.json({ limit: '512kb' }));

// Timing-safe secret comparison helper
function timingSafeMatch(expected, provided) {
  const expectedBuf = Buffer.from(String(expected || ''));
  const providedBuf = Buffer.from(String(provided || ''));
  if (!expectedBuf.length || expectedBuf.length !== providedBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, providedBuf);
}

// Validate stateless HMAC dashboard token (from header or audio query param)
function isValidDashboardToken(req) {
  if (!DASHBOARD_PIN) return true;
  const headerToken = String(req.headers['x-dashboard-token'] || '').trim();
  const queryToken = String(req.query?.token || '').trim();
  const provided = headerToken || queryToken;
  return Boolean(provided && timingSafeMatch(DASHBOARD_AUTH_TOKEN, provided));
}

// Protect all dashboard /api/* routes with native 6-digit PIN token (no browser Basic Auth popup)
// Note: Public PWA routes, /api/auth/*, and /api/v1/* (which use API_KEY) bypass this middleware
app.use((req, res, next) => {
  if (
    !DASHBOARD_PIN ||
    PUBLIC_PWA_PATHS.has(req.path) ||
    req.path.startsWith('/api/auth/') ||
    req.path.startsWith('/api/v1/')
  ) {
    return next();
  }
  if (isValidDashboardToken(req)) {
    return next();
  }
  return res.status(401).json({
    ok: false,
    authRequired: true,
    error: 'PIN authentication required.',
  });
});

// Dedicated Server-to-Server API Authentication Middleware (/api/v1/*)
function requireApiAuth(req, res, next) {
  const effectiveSecret = API_KEY || DASHBOARD_PIN;
  if (!effectiveSecret) return next();

  const authHeader = String(req.headers.authorization || '');
  const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const apiKeyHeader = String(req.headers['x-api-key'] || '').trim();
  const provided = apiKeyHeader || bearerToken;

  if (provided && timingSafeMatch(effectiveSecret, provided)) {
    return next();
  }

  return res.status(401).json({
    ok: false,
    error: 'Unauthorized. Provide a valid X-API-Key or Authorization: Bearer <API_KEY> header.',
  });
}

// ---------------------------------------------------------------------------
// Dashboard 6-Digit PIN Auth Endpoints (Stateless HMAC + Brute-Force Guard)
// ---------------------------------------------------------------------------
function getClientIp(req) {
  return String(req.ip || req.socket?.remoteAddress || 'unknown').slice(0, 64);
}

function prunePinRateLimiter() {
  const now = Date.now();
  for (const [ip, rec] of pinAttemptsByIp.entries()) {
    if (now >= rec.resetAt) pinAttemptsByIp.delete(ip);
  }
  while (pinAttemptsByIp.size > 200) {
    const oldest = pinAttemptsByIp.keys().next().value;
    pinAttemptsByIp.delete(oldest);
  }
}

app.get('/api/auth/check', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    ok: true,
    pinRequired: Boolean(DASHBOARD_PIN),
    authenticated: isValidDashboardToken(req),
  });
});

app.post('/api/auth/verify-pin', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!DASHBOARD_PIN) {
    return res.json({ ok: true, pinRequired: false, token: '' });
  }

  prunePinRateLimiter();
  const ip = getClientIp(req);
  const now = Date.now();
  let rec = pinAttemptsByIp.get(ip);

  if (rec && rec.count >= PIN_MAX_ATTEMPTS && now < rec.resetAt) {
    const retryAfterSec = Math.max(1, Math.ceil((rec.resetAt - now) / 1000));
    return res.status(429).json({
      ok: false,
      error: `Too many wrong attempts. Try again in ${retryAfterSec}s.`,
      retryAfterSec,
    });
  }

  const providedPin = String(req.body?.pin || '').trim();
  if (providedPin && timingSafeMatch(DASHBOARD_PIN, providedPin)) {
    pinAttemptsByIp.delete(ip);
    return res.json({
      ok: true,
      pinRequired: true,
      token: DASHBOARD_AUTH_TOKEN,
    });
  }

  if (!rec || now >= rec.resetAt) {
    rec = { count: 1, resetAt: now + PIN_LOCKOUT_MS };
  } else {
    rec.count += 1;
    if (rec.count >= PIN_MAX_ATTEMPTS) {
      rec.resetAt = now + PIN_LOCKOUT_MS;
    }
  }
  pinAttemptsByIp.set(ip, rec);

  const attemptsLeft = Math.max(0, PIN_MAX_ATTEMPTS - rec.count);
  const retryAfterSec =
    attemptsLeft === 0 ? Math.max(1, Math.ceil((rec.resetAt - now) / 1000)) : 0;

  return res.status(attemptsLeft === 0 ? 429 : 401).json({
    ok: false,
    error:
      attemptsLeft === 0
        ? `Too many wrong attempts. Try again in ${retryAfterSec}s.`
        : `Incorrect PIN (${attemptsLeft} attempt${attemptsLeft === 1 ? '' : 's'} left).`,
    attemptsLeft,
    retryAfterSec,
  });
});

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

function pushOutgoingLog(message) {
  const entry = `[${formatISTTime()}] ${message}`;
  outgoingLog.unshift(entry);
  if (outgoingLog.length > 15) outgoingLog.length = 15;
  console.log(`[Outgoing] ${message}`);
}

async function ensureTempDirs() {
  await fs.mkdir(TMP_BASE, { recursive: true });
  await fs.mkdir(INCOMING_CACHE_DIR, { recursive: true });
  await fs.mkdir(JOBS_DIR, { recursive: true });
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

function generateJobId(prefix = 'call') {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
}

function parseBool(val, fallback = false) {
  if (typeof val === 'boolean') return val;
  if (typeof val === 'number') return val !== 0;
  if (typeof val === 'string') {
    const s = val.trim().toLowerCase();
    if (['true', '1', 'yes', 'on'].includes(s)) return true;
    if (['false', '0', 'no', 'off', ''].includes(s)) return false;
  }
  return fallback;
}

function formatDelayLabel(delayMs) {
  const sec = Math.round(delayMs / 1000);
  if (sec >= 3600 && sec % 3600 === 0) return `${sec / 3600}h`;
  if (sec >= 60 && sec % 60 === 0) return `${sec / 60}m`;
  return `${sec}s`;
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

// Zero-Dependency Streaming multipart/form-data Parser (Zero RAM Buffering for Audio Files)
function parseMultipartAudioRequest(req, tempDir, jobId, maxBytes = MAX_UPLOAD_BYTES) {
  return new Promise((resolve, reject) => {
    const contentType = String(req.headers['content-type'] || '');
    const boundaryMatch = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType);
    if (!boundaryMatch) {
      const err = new Error('Invalid multipart/form-data request: missing boundary.');
      err.statusCode = 400;
      return reject(err);
    }

    const boundaryStr = boundaryMatch[1] || boundaryMatch[2];
    const firstBoundary = Buffer.from(`--${boundaryStr}`);
    const nextBoundary = Buffer.from(`\r\n--${boundaryStr}`);
    const headerSep = Buffer.from('\r\n\r\n');

    const fields = {};
    let fileInfo = null;
    let fileStream = null;
    let fileBytes = 0;
    let totalFieldBytes = 0;
    const MAX_TOTAL_FIELD_BYTES = 256 * 1024;

    let state = 'preamble'; // 'preamble' | 'headers' | 'field' | 'file' | 'done'
    let buffer = Buffer.alloc(0);
    let currentPart = null;
    let fieldChunks = [];
    let settled = false;

    const cleanupFile = () => {
      if (fileStream) {
        try {
          fileStream.destroy();
        } catch {}
        fileStream = null;
      }
      if (fileInfo?.tempPath) {
        fs.unlink(fileInfo.tempPath).catch(() => {});
      }
    };

    const fail = (err, statusCode = 400) => {
      if (settled) return;
      settled = true;
      req.pause();
      cleanupFile();
      err.statusCode = statusCode;
      reject(err);
    };

    const finishField = () => {
      if (!currentPart?.name) return;
      const val = Buffer.concat(fieldChunks).toString('utf8');
      fieldChunks = [];
      if (Object.prototype.hasOwnProperty.call(fields, currentPart.name)) {
        if (!Array.isArray(fields[currentPart.name])) {
          fields[currentPart.name] = [fields[currentPart.name]];
        }
        fields[currentPart.name].push(val);
      } else {
        fields[currentPart.name] = val;
      }
    };

    const closeCurrentFile = () => {
      if (!fileStream) return Promise.resolve();
      const s = fileStream;
      fileStream = null;
      return new Promise((res, rej) => {
        s.end((err) => (err ? rej(err) : res()));
      });
    };

    const processBuffer = () => {
      while (!settled && state !== 'done') {
        if (state === 'preamble') {
          const idx = buffer.indexOf(firstBoundary);
          if (idx === -1) {
            if (buffer.length > firstBoundary.length + 4) {
              buffer = buffer.subarray(buffer.length - (firstBoundary.length + 4));
            }
            return;
          }
          const afterIdx = idx + firstBoundary.length;
          if (buffer.length < afterIdx + 2) return;
          const tail = buffer.subarray(afterIdx, afterIdx + 2).toString('ascii');
          if (tail === '--') {
            state = 'done';
            return;
          }
          if (tail === '\r\n') {
            buffer = buffer.subarray(afterIdx + 2);
            state = 'headers';
            continue;
          }
          buffer = buffer.subarray(afterIdx);
          continue;
        }

        if (state === 'headers') {
          const sepIdx = buffer.indexOf(headerSep);
          if (sepIdx === -1) {
            if (buffer.length > 16 * 1024) {
              return fail(new Error('Multipart part headers too large.'), 400);
            }
            return;
          }
          const rawHeaders = buffer.subarray(0, sepIdx).toString('utf8');
          buffer = buffer.subarray(sepIdx + headerSep.length);

          const dispMatch = /content-disposition:\s*[^\r\n]*/i.exec(rawHeaders);
          const nameMatch = dispMatch && /name="([^"]+)"/i.exec(dispMatch[0]);
          const filenameMatch = dispMatch && /filename="([^"]*)"/i.exec(dispMatch[0]);
          const ctMatch = /content-type:\s*([^\r\n;]+)/i.exec(rawHeaders);

          currentPart = {
            name: nameMatch ? nameMatch[1] : '',
            filename: filenameMatch ? filenameMatch[1] : null,
            contentType: ctMatch ? ctMatch[1].trim().toLowerCase() : '',
          };

          if (currentPart.filename !== null) {
            if (fileInfo) {
              return fail(new Error('Only one audio file upload is allowed per request.'), 400);
            }
            const parsed = parseUploadFilename(currentPart.filename || 'audio.mp3');
            let ext = parsed.ext;
            if (!ALLOWED_AUDIO_EXTS.has(ext) && CONTENT_TYPE_EXT_MAP[currentPart.contentType]) {
              ext = CONTENT_TYPE_EXT_MAP[currentPart.contentType];
            }
            if (!ALLOWED_AUDIO_EXTS.has(ext)) {
              return fail(
                new Error(
                  `Unsupported audio format (${ext}). Use MP3, M4A, MP4, WAV, OGG, AAC, OPUS, CAF, or WEBM.`
                ),
                400
              );
            }
            const destPath = path.join(tempDir, `${jobId}_raw${ext}`);
            fileInfo = {
              fieldName: currentPart.name,
              filename: parsed.base,
              ext,
              contentType: currentPart.contentType,
              tempPath: destPath,
              bytes: 0,
            };
            fileStream = createWriteStream(destPath);
            fileStream.on('error', (err) => fail(err, 500));
            state = 'file';
          } else {
            fieldChunks = [];
            state = 'field';
          }
          continue;
        }

        if (state === 'field') {
          const bIdx = buffer.indexOf(nextBoundary);
          if (bIdx === -1) {
            const safeLen = Math.max(0, buffer.length - (nextBoundary.length + 4));
            if (safeLen > 0) {
              totalFieldBytes += safeLen;
              if (totalFieldBytes > MAX_TOTAL_FIELD_BYTES) {
                return fail(new Error('Form metadata fields exceed 256 KB limit.'), 413);
              }
              fieldChunks.push(Buffer.from(buffer.subarray(0, safeLen)));
              buffer = buffer.subarray(safeLen);
            }
            return;
          }
          if (bIdx > 0) {
            totalFieldBytes += bIdx;
            if (totalFieldBytes > MAX_TOTAL_FIELD_BYTES) {
              return fail(new Error('Form metadata fields exceed 256 KB limit.'), 413);
            }
            fieldChunks.push(Buffer.from(buffer.subarray(0, bIdx)));
          }
          const afterIdx = bIdx + nextBoundary.length;
          if (buffer.length < afterIdx + 2) return;
          finishField();
          const tail = buffer.subarray(afterIdx, afterIdx + 2).toString('ascii');
          buffer = buffer.subarray(afterIdx + 2);
          state = tail === '--' ? 'done' : 'headers';
          continue;
        }

        if (state === 'file') {
          const bIdx = buffer.indexOf(nextBoundary);
          if (bIdx === -1) {
            const safeLen = Math.max(0, buffer.length - (nextBoundary.length + 4));
            if (safeLen > 0) {
              fileBytes += safeLen;
              if (fileBytes > maxBytes) {
                return fail(
                  new Error(`Audio file too large. Maximum allowed size is ${formatBytes(maxBytes)}.`),
                  413
                );
              }
              const chunkToWrite = buffer.subarray(0, safeLen);
              buffer = buffer.subarray(safeLen);
              if (!fileStream.write(chunkToWrite)) {
                req.pause();
                fileStream.once('drain', () => {
                  if (!settled) req.resume();
                });
                return;
              }
            }
            return;
          }
          if (bIdx > 0) {
            fileBytes += bIdx;
            if (fileBytes > maxBytes) {
              return fail(
                new Error(`Audio file too large. Maximum allowed size is ${formatBytes(maxBytes)}.`),
                413
              );
            }
            fileStream.write(buffer.subarray(0, bIdx));
          }
          const afterIdx = bIdx + nextBoundary.length;
          if (buffer.length < afterIdx + 2) return;
          fileInfo.bytes = fileBytes;
          const tail = buffer.subarray(afterIdx, afterIdx + 2).toString('ascii');
          buffer = buffer.subarray(afterIdx + 2);
          const closingStream = fileStream;
          fileStream = null;
          if (closingStream) {
            closingStream.end();
          }
          state = tail === '--' ? 'done' : 'headers';
          continue;
        }
      }
    };

    req.on('data', (chunk) => {
      if (settled) return;
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
      processBuffer();
    });

    req.on('end', async () => {
      if (settled) return;
      try {
        processBuffer();
        await closeCurrentFile();
        if (fileInfo && fileInfo.bytes < 100) {
          return fail(new Error('Uploaded audio file is empty or invalid.'), 400);
        }
        settled = true;
        resolve({ fields, file: fileInfo });
      } catch (err) {
        fail(err, 500);
      }
    });

    req.on('aborted', () => fail(new Error('Upload aborted by client.'), 499));
    req.on('close', () => {
      if (!req.complete && !settled) {
        fail(new Error('Upload connection closed before completing.'), 499);
      }
    });
    req.on('error', (err) => fail(err, 500));
  });
}

// Stream remote audio URL directly to disk (Zero RAM Buffering, Render 512 MB safe)
async function downloadAudioUrlToFile(rawUrl, destDir, jobId, maxBytes = MAX_UPLOAD_BYTES) {
  let parsedUrl;
  try {
    parsedUrl = new URL(String(rawUrl || '').trim());
  } catch {
    throw new Error('Invalid audioUrl provided.');
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new Error('audioUrl must use http:// or https://.');
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), AUDIO_URL_TIMEOUT_MS);

  let response;
  try {
    response = await fetch(parsedUrl.toString(), {
      method: 'GET',
      redirect: 'follow',
      signal: controller.signal,
    });
  } catch (err) {
    clearTimeout(timeout);
    throw new Error(`Failed to fetch audioUrl: ${err?.message || err}`);
  }

  if (!response.ok || !response.body) {
    clearTimeout(timeout);
    throw new Error(`audioUrl returned HTTP ${response.status}.`);
  }

  const contentType = String(response.headers.get('content-type') || '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  const urlBase = path.basename(parsedUrl.pathname || '') || 'remote_audio.mp3';
  const parsedName = parseUploadFilename(urlBase);
  let ext = parsedName.ext;
  if (!ALLOWED_AUDIO_EXTS.has(ext) && CONTENT_TYPE_EXT_MAP[contentType]) {
    ext = CONTENT_TYPE_EXT_MAP[contentType];
  }
  if (!ALLOWED_AUDIO_EXTS.has(ext)) {
    ext = '.mp3';
  }

  const rawPath = path.join(destDir, `${jobId}_url${ext}`);
  const out = createWriteStream(rawPath);
  const reader = response.body.getReader();
  let receivedBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      receivedBytes += value.byteLength;
      if (receivedBytes > maxBytes) {
        throw new Error(`Remote audio exceeds maximum size of ${formatBytes(maxBytes)}.`);
      }
      if (!out.write(Buffer.from(value))) {
        await new Promise((resolve) => out.once('drain', resolve));
      }
    }
    await new Promise((resolve, reject) => {
      out.end((err) => (err ? reject(err) : resolve()));
    });
    if (receivedBytes < 100) {
      throw new Error('Downloaded audio file from audioUrl is empty or invalid.');
    }
    return {
      rawPath,
      ext,
      filename: parsedName.base,
      bytes: receivedBytes,
    };
  } catch (err) {
    out.destroy();
    await fs.unlink(rawPath).catch(() => {});
    throw err;
  } finally {
    clearTimeout(timeout);
  }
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
  const flatInput = Array.isArray(rawInput) ? rawInput.join(',') : String(rawInput || '');
  const tokens = flatInput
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
      return {
        filePath: cacheFile,
        voiceLabel: `${voiceObj.label} #${msgIndex + 1}`,
        msgIndex,
        voiceIndex,
      };
    }
  } catch {
    // Cache miss — generate once and store in /tmp
  }

  const tempWrite = `${cacheFile}.${Date.now()}.tmp`;
  let usedVoiceLabel = `${voiceObj.label} #${msgIndex + 1}`;

  try {
    await generateEdgeTTSToFile(msg, voiceObj.voice, tempWrite);
  } catch {
    await generateGoogleTTSToFile(msg, 'ta', tempWrite);
    usedVoiceLabel = `Google Tamil #${msgIndex + 1}`;
  }

  await fs.rename(tempWrite, cacheFile);
  return { filePath: cacheFile, voiceLabel: usedVoiceLabel, msgIndex, voiceIndex };
}

// Pre-warm all 10 Tamil greetings strictly ONE AT A TIME on disk (~400 KB /tmp, 0 MB RAM spike)
async function prewarmIncomingCache() {
  let warmedCount = 0;
  for (let mIdx = 0; mIdx < INCOMING_TAMIL_MESSAGES.length; mIdx++) {
    if (isShuttingDown) break;
    const vIdx = mIdx % INCOMING_TAMIL_VOICES.length;
    try {
      await getOrCreateIncomingAudio(mIdx, vIdx);
      warmedCount += 1;
    } catch (err) {
      console.error(`[Cache Pre-warm #${mIdx + 1} Warning]`, err?.message || err);
    }
    if (mIdx + 1 < INCOMING_TAMIL_MESSAGES.length && !isShuttingDown) {
      await new Promise((r) => setTimeout(r, PREWARM_STEP_DELAY_MS));
    }
  }
  console.log(`[Cache] Pre-warmed ${warmedCount}/${INCOMING_TAMIL_MESSAGES.length} Tamil incoming greetings in /tmp.`);
}

// Scan /tmp/meena-voice/incoming_cache for ready MP3 files without holding audio in RAM
async function listCachedIncomingFiles() {
  const ready = [];
  try {
    const entries = await fs.readdir(INCOMING_CACHE_DIR);
    for (const name of entries) {
      const match = /^msg_(\d+)_v_(\d+)\.mp3$/.exec(name);
      if (!match) continue;
      const mIdx = Number(match[1]);
      const vIdx = Number(match[2]);
      if (mIdx < 0 || mIdx >= INCOMING_TAMIL_MESSAGES.length) continue;
      if (vIdx < 0 || vIdx >= INCOMING_TAMIL_VOICES.length) continue;
      const fullPath = path.join(INCOMING_CACHE_DIR, name);
      try {
        const stat = await fs.stat(fullPath);
        if (stat.size > 100) {
          ready.push({
            filePath: fullPath,
            msgIndex: mIdx,
            voiceIndex: vIdx,
            voiceLabel: `${INCOMING_TAMIL_VOICES[vIdx].label} #${mIdx + 1}`,
          });
        }
      } catch {}
    }
  } catch {}
  return ready;
}

// Background-warm one random uncached variant at a time (strict single-stream RAM guard)
function warmOneVariantInBackground(msgIndex, voiceIndex) {
  if (isWarmingSingleIncoming || isShuttingDown) return;
  isWarmingSingleIncoming = true;
  getOrCreateIncomingAudio(msgIndex, voiceIndex)
    .catch(() => {})
    .finally(() => {
      isWarmingSingleIncoming = false;
    });
}

// Pick a true random cached incoming greeting (never repeating the last message twice in a row)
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

  const cachedList = await listCachedIncomingFiles();
  if (cachedList.length > 0) {
    // Exclude the immediately previous message index when other messages are ready
    const distinctPool = cachedList.filter((item) => item.msgIndex !== lastIncomingMsgIndex);
    const pool = distinctPool.length > 0 ? distinctPool : cachedList;
    const picked = pool[Math.floor(Math.random() * pool.length)];
    lastIncomingMsgIndex = picked.msgIndex;

    // Lazily diversify voice variants on disk (at most 1 at a time in background)
    if (cachedList.length < INCOMING_TAMIL_MESSAGES.length * INCOMING_TAMIL_VOICES.length) {
      const altMsg = Math.floor(Math.random() * INCOMING_TAMIL_MESSAGES.length);
      const altVoice = Math.floor(Math.random() * INCOMING_TAMIL_VOICES.length);
      warmOneVariantInBackground(altMsg, altVoice);
    }

    return { filePath: picked.filePath, voiceLabel: picked.voiceLabel };
  }

  // Cold-start fallback if call arrives before first pre-warm file completes
  let msgIndex = Math.floor(Math.random() * INCOMING_TAMIL_MESSAGES.length);
  if (msgIndex === lastIncomingMsgIndex && INCOMING_TAMIL_MESSAGES.length > 1) {
    msgIndex = (msgIndex + 1) % INCOMING_TAMIL_MESSAGES.length;
  }
  const voiceIndex = Math.floor(Math.random() * INCOMING_TAMIL_VOICES.length);
  const generated = await getOrCreateIncomingAudio(msgIndex, voiceIndex);
  lastIncomingMsgIndex = msgIndex;
  return generated;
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
function placeSingleCall(jid, audioPath, options = {}) {
  const ringTimeoutMs = Math.max(
    10_000,
    Math.min(90_000, Number(options.ringTimeoutMs) || DEFAULT_RING_TIMEOUT_SEC * 1000)
  );
  const maxCallTimeoutMs = Math.max(
    15_000,
    Math.min(900_000, Number(options.maxCallTimeoutMs) || DEFAULT_MAX_CALL_SEC * 1000)
  );
  const statusPrefix = options.statusPrefix || '';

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

      if (campaignState.cancelled || activeJob?.cancelled) {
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
        campaignState.statusText = `${statusPrefix}Call ${campaignState.currentCall}/${campaignState.totalCalls}: Answered — speaking...`;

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
          campaignState.statusText = `${statusPrefix}Call ${campaignState.currentCall}/${campaignState.totalCalls}: No answer (timed out).`;
          try {
            Promise.resolve(call.hangup()).catch(() => {});
          } catch {}
          cleanup('no_answer');
        }
      }, ringTimeoutMs);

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
      }, maxCallTimeoutMs);
    } catch (err) {
      cleanup(`error: ${err?.message || err}`);
    }
  });
}

// 10. Instant Cancel Helper (Cancels active job and optionally clears the entire queue)
function cancelActiveCampaign(clearQueue = true) {
  campaignState.cancelled = true;
  campaignState.nextCallAt = null;
  campaignState.statusText = 'Cancelled by user.';

  if (activeJob) {
    activeJob.cancelled = true;
  }

  if (clearQueue && callJobQueue.length > 0) {
    while (callJobQueue.length > 0) {
      const queued = callJobQueue.shift();
      queued.cancelled = true;
      queued.status = 'cancelled';
      queued.completedAt = new Date().toISOString();
      queued.error = 'Cancelled from dashboard.';
      cleanupJobTempFiles(queued).catch(() => {});
      saveJobHistory(queued);
      deliverWebhook(queued).catch(() => {});
    }
    campaignState.queueLength = 0;
  }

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
function recordLastCallSummary(fullNumber, result, source = 'ui', callerTag = '') {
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
    source: source === 'api' ? 'api' : 'ui',
    callerTag: String(callerTag || '').trim().slice(0, 60),
    answered: result.answered,
    listenedSec: result.listenedSec,
    completedAudio: result.completedAudio,
    statusLabel,
    statusType,
    timestamp: formatISTTime(new Date(now)),
    expiresAt: now + LAST_CALL_TTL_MS,
  };

  const tagPrefix =
    source === 'api'
      ? callerTag
        ? `[API:${callerTag}]`
        : '[API]'
      : '[Manual]';
  const listenPart = result.answered ? ` (${result.listenedSec}s)` : '';
  pushOutgoingLog(`${tagPrefix} +${fullNumber} — ${statusLabel}${listenPart}`);
}

// ---------------------------------------------------------------------------
// Unified Call Queue Engine (Shared by Web UI & Server-to-Server API)
// ---------------------------------------------------------------------------
function pruneJobHistory() {
  const now = Date.now();
  for (const [id, entry] of jobHistory.entries()) {
    if (entry.expiresAt && now >= entry.expiresAt) {
      jobHistory.delete(id);
    }
  }
  while (jobHistory.size > MAX_JOB_HISTORY) {
    const oldestKey = jobHistory.keys().next().value;
    jobHistory.delete(oldestKey);
  }
  for (const [idemKey, jobId] of idempotencyMap.entries()) {
    const stillActive = activeJob?.id === jobId;
    const stillQueued = callJobQueue.some((j) => j.id === jobId);
    if (!stillActive && !stillQueued && !jobHistory.has(jobId)) {
      idempotencyMap.delete(idemKey);
    }
  }
}

function serializeJob(job, queuePosition = 0) {
  return {
    jobId: job.id,
    source: job.source,
    callerTag: job.callerTag || null,
    status: job.status,
    queuePosition,
    audioMode: job.audioMode,
    audioLabel: job.audioLabel,
    engine: job.audioMode === 'tts' ? job.engine : null,
    voice: job.audioMode === 'tts' ? job.voice : null,
    uniqueNumbers: job.phoneNumbers.length,
    repeatCount: job.repeatCount,
    delayMs: job.delayMs,
    ringTimeoutSec: Math.round(job.ringTimeoutMs / 1000),
    maxCallDurationSec: Math.round(job.maxCallTimeoutMs / 1000),
    followUpOnMissed: job.followUpOnMissed,
    followUpOnAnswered: job.followUpOnAnswered,
    totalCalls: job.callQueue.length,
    completedCalls: job.results.length,
    answeredCalls: job.results.filter((r) => r.answered).length,
    missedCalls: job.results.filter((r) => !r.answered && r.reason !== 'cancelled').length,
    createdAt: job.createdAt,
    startedAt: job.startedAt || null,
    completedAt: job.completedAt || null,
    error: job.error || null,
    webhookStatus: job.webhookStatus || null,
    metadata: job.metadata || null,
    results: job.results,
  };
}

function saveJobHistory(job) {
  pruneJobHistory();
  const snapshot = serializeJob(job, 0);
  snapshot.expiresAt = Date.now() + JOB_HISTORY_TTL_MS;
  jobHistory.set(job.id, snapshot);
}

function findJobSnapshot(jobId) {
  pruneJobHistory();
  if (activeJob && activeJob.id === jobId) {
    return serializeJob(activeJob, 0);
  }
  const qIdx = callJobQueue.findIndex((j) => j.id === jobId);
  if (qIdx >= 0) {
    return serializeJob(callJobQueue[qIdx], qIdx + 1);
  }
  const hist = jobHistory.get(jobId);
  if (hist) {
    const { expiresAt, ...clean } = hist;
    return clean;
  }
  return null;
}

async function cleanupJobTempFiles(job) {
  if (!job) return;
  if (job.rawAudioPath) {
    await fs.unlink(job.rawAudioPath).catch(() => {});
    job.rawAudioPath = null;
  }
  if (job.audioPath && job.audioPath !== AUDIO_PATH) {
    await fs.unlink(job.audioPath).catch(() => {});
  }
}

async function deliverWebhook(job) {
  if (!job?.webhookUrl) return;
  let targetUrl;
  try {
    targetUrl = new URL(job.webhookUrl);
    if (targetUrl.protocol !== 'http:' && targetUrl.protocol !== 'https:') return;
  } catch {
    job.webhookStatus = 'invalid_url';
    return;
  }

  const payload = JSON.stringify({
    event: 'call.completed',
    timestamp: new Date().toISOString(),
    job: serializeJob(job, 0),
  });

  const headers = {
    'Content-Type': 'application/json',
    'User-Agent': 'MeenaMarketing-VoiceAPI/1.0',
    'X-Meena-Event': 'call.completed',
    'X-Meena-Job-Id': job.id,
  };

  if (job.webhookSecret) {
    headers['X-Meena-Signature'] = crypto
      .createHmac('sha256', job.webhookSecret)
      .update(payload)
      .digest('hex');
  }

  for (let attempt = 0; attempt <= WEBHOOK_MAX_RETRIES; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), WEBHOOK_TIMEOUT_MS);
    try {
      const res = await fetch(targetUrl.toString(), {
        method: 'POST',
        headers,
        body: payload,
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (res.ok) {
        job.webhookStatus = `delivered (${res.status})`;
        saveJobHistory(job);
        return;
      }
      job.webhookStatus = `http_${res.status}`;
    } catch (err) {
      clearTimeout(timer);
      job.webhookStatus = `error: ${err?.message || err}`;
    }
    if (attempt < WEBHOOK_MAX_RETRIES && !isShuttingDown) {
      await new Promise((r) => setTimeout(r, (attempt + 1) * 2500));
    }
  }
  saveJobHistory(job);
}

async function prepareJobAudio(job) {
  await ensureTempDirs();

  if (job.audioMode === 'ui_ready') {
    if (job.audioPath && job.audioPath !== AUDIO_PATH) {
      await fs.access(job.audioPath);
      return job.audioPath;
    }
    await fs.access(AUDIO_PATH);
    return AUDIO_PATH;
  }

  const outPath = path.join(JOBS_DIR, `${job.id}.mp3`);
  const tmpOutPath = path.join(JOBS_DIR, `${job.id}.tmp.mp3`);

  if (job.audioMode === 'tts') {
    const useGoogle = job.engine === 'google';
    if (useGoogle) {
      const lang = job.voice.startsWith('en') ? 'en' : 'ta';
      await generateGoogleTTSToFile(job.text, lang, tmpOutPath);
    } else {
      try {
        await generateEdgeTTSToFile(job.text, job.voice, tmpOutPath);
      } catch (edgeErr) {
        if (!job.fallbackToGoogle) throw edgeErr;
        const lang = job.voice.startsWith('en') ? 'en' : 'ta';
        await generateGoogleTTSToFile(job.text, lang, tmpOutPath);
        job.engine = 'google (fallback)';
      }
    }
    await fs.rename(tmpOutPath, outPath);
    const stat = await fs.stat(outPath);
    job.audioPath = outPath;
    job.audioLabel = `TTS (${job.engine === 'google' ? 'Google' : job.engine}, ${job.voice}, ${formatBytes(stat.size)})`;
    return outPath;
  }

  if (job.audioMode === 'url') {
    const dl = await downloadAudioUrlToFile(job.audioUrl, JOBS_DIR, job.id, MAX_UPLOAD_BYTES);
    job.rawAudioPath = dl.rawPath;
    try {
      const { compressed } = await compressAudioForVoIP(dl.rawPath, tmpOutPath, dl.ext);
      await fs.rename(tmpOutPath, outPath);
      const stat = await fs.stat(outPath);
      job.audioPath = outPath;
      job.audioLabel = compressed
        ? `URL Audio: ${dl.filename} (${formatBytes(dl.bytes)} → ${formatBytes(stat.size)})`
        : `URL Audio: ${dl.filename} (${formatBytes(stat.size)})`;
      return outPath;
    } finally {
      await fs.unlink(dl.rawPath).catch(() => {});
      job.rawAudioPath = null;
    }
  }

  if (job.audioMode === 'upload') {
    if (!job.rawAudioPath) throw new Error('Uploaded audio file missing.');
    try {
      const { compressed } = await compressAudioForVoIP(
        job.rawAudioPath,
        tmpOutPath,
        job.rawAudioExt || '.mp3'
      );
      await fs.rename(tmpOutPath, outPath);
      const stat = await fs.stat(outPath);
      job.audioPath = outPath;
      job.audioLabel = compressed
        ? `Uploaded: ${job.rawFilename || 'audio'} (${formatBytes(job.rawAudioBytes || 0)} → ${formatBytes(stat.size)})`
        : `Uploaded: ${job.rawFilename || 'audio'} (${formatBytes(stat.size)})`;
      return outPath;
    } finally {
      await fs.unlink(job.rawAudioPath).catch(() => {});
      job.rawAudioPath = null;
    }
  }

  throw new Error(`Unsupported audio mode: ${job.audioMode}`);
}

function buildActiveJobInfo(job, currentPhone = null) {
  if (!job) return null;
  return {
    jobId: job.id,
    source: job.source,
    callerTag: job.callerTag || '',
    audioMode: job.audioMode,
    audioLabel: job.audioLabel || 'Preparing audio...',
    engine: job.audioMode === 'tts' ? job.engine : null,
    voice: job.audioMode === 'tts' ? job.voice : null,
    textPreview:
      job.audioMode === 'tts' && job.text
        ? job.text.length > 180
          ? `${job.text.slice(0, 180)}…`
          : job.text
        : '',
    currentPhone: currentPhone ? `+${currentPhone}` : '',
    uniqueNumbers: job.phoneNumbers.length,
    repeatCount: job.repeatCount,
    delayLabel: formatDelayLabel(job.delayMs),
    ringTimeoutSec: Math.round(job.ringTimeoutMs / 1000),
    followUpOnMissed: job.followUpOnMissed,
    followUpOnAnswered: job.followUpOnAnswered,
    audioReady: Boolean(activeCallAudioPath && job.source === 'api'),
    audioVersion: activeCallAudioVersion,
  };
}

function enqueueCallJob(job) {
  callJobQueue.push(job);
  campaignState.queueLength = callJobQueue.length;
  if (job.idempotencyKey) {
    idempotencyMap.set(job.idempotencyKey, job.id);
  }
  const pos = activeJob ? callJobQueue.length : 0;
  setImmediate(() => processCallQueue());
  return pos;
}

async function processCallQueue() {
  if (isProcessingQueue || isShuttingDown) return;
  isProcessingQueue = true;

  try {
    while (callJobQueue.length > 0 && !isShuttingDown) {
      const job = callJobQueue.shift();
      if (job.cancelled) continue;

      activeJob = job;
      activeCallAudioPath = null;
      activeCallAudioVersion = 0;
      const totalCalls = job.callQueue.length;
      const prefix =
        job.source === 'api'
          ? job.callerTag
            ? `[API • ${job.callerTag}] `
            : '[API] '
          : '';

      job.status = 'preparing_audio';
      job.startedAt = new Date().toISOString();

      campaignState = {
        running: true,
        cancelled: false,
        source: job.source,
        jobId: job.id,
        currentCall: 0,
        totalCalls,
        queueLength: callJobQueue.length,
        nextCallAt: null,
        statusText:
          job.audioMode === 'ui_ready'
            ? `${prefix}Initializing call sequence...`
            : `${prefix}Preparing ${job.audioMode === 'tts' ? 'TTS audio' : 'audio file'}...`,
        activeJobInfo: buildActiveJobInfo(job, job.callQueue[0]),
      };

      try {
        // Prepare isolated audio file for this job (TTS / URL download / ffmpeg compress)
        const resolvedAudioPath = await prepareJobAudio(job);

        if (job.cancelled || campaignState.cancelled || isShuttingDown) {
          job.status = 'cancelled';
          continue;
        }

        if (job.source === 'api') {
          activeCallAudioPath = resolvedAudioPath;
          activeCallAudioVersion = Date.now();
        }
        campaignState.activeJobInfo = buildActiveJobInfo(job, job.callQueue[0]);

        job.status = 'in_progress';

        for (let i = 0; i < totalCalls; i++) {
          if (job.cancelled || campaignState.cancelled || isShuttingDown) break;

          // Wait politely if an incoming auto-answer call is currently active on the line
          while (activeIncomingCalls > 0 && !job.cancelled && !campaignState.cancelled && !isShuttingDown) {
            campaignState.statusText = `${prefix}Waiting for active incoming call to finish...`;
            await cancellableDelay(1_000);
          }
          if (job.cancelled || campaignState.cancelled || isShuttingDown) break;

          if (connectionStatus !== 'connected') {
            job.error = `WhatsApp disconnected before call ${i + 1} of ${totalCalls}.`;
            campaignState.statusText = `${prefix}Paused/Stopped: ${job.error}`;
            break;
          }

          const fullNumber = job.callQueue[i];
          const jid = `${fullNumber}@s.whatsapp.net`;

          campaignState.currentCall = i + 1;
          campaignState.queueLength = callJobQueue.length;
          campaignState.nextCallAt = null;
          campaignState.statusText = `${prefix}Dialing call ${i + 1} of ${totalCalls} (+${fullNumber})...`;
          campaignState.activeJobInfo = buildActiveJobInfo(job, fullNumber);

          const result = await placeSingleCall(jid, resolvedAudioPath, {
            ringTimeoutMs: job.ringTimeoutMs,
            maxCallTimeoutMs: job.maxCallTimeoutMs,
            statusPrefix: prefix,
          });

          // Record into the 5-minute Last Called Contact card, top counters & Live Log
          recordLastCallSummary(fullNumber, result, job.source, job.callerTag);

          let followUpSent = false;
          const activeFollowUpText = job.followUpText || followUpText;

          // Optional WhatsApp text follow-up for unanswered outgoing calls
          if (
            job.followUpOnMissed &&
            !result.answered &&
            result.reason !== 'cancelled' &&
            connectionStatus === 'connected'
          ) {
            followUpSent = await sendFollowUpMessage(jid, activeFollowUpText);
          }

          // Optional WhatsApp text follow-up for answered outgoing calls (API feature)
          if (
            job.followUpOnAnswered &&
            result.answered &&
            connectionStatus === 'connected'
          ) {
            followUpSent = await sendFollowUpMessage(jid, activeFollowUpText);
          }

          job.results.push({
            attempt: i + 1,
            phone: `+${fullNumber}`,
            answered: result.answered,
            completedAudio: result.completedAudio,
            listenedSec: result.listenedSec,
            reason: result.reason,
            followUpSent,
            timestamp: new Date().toISOString(),
          });

          if (i + 1 < totalCalls && !job.cancelled && !campaignState.cancelled && !isShuttingDown) {
            campaignState.nextCallAt = Date.now() + job.delayMs;
            campaignState.queueLength = callJobQueue.length;
            campaignState.statusText = `${prefix}Call ${i + 1} ended. Waiting for call ${i + 2} of ${totalCalls}...`;
            await cancellableDelay(job.delayMs);
          }
        }

        campaignState.nextCallAt = null;
        if (job.cancelled || campaignState.cancelled) {
          job.status = 'cancelled';
          campaignState.statusText = `${prefix}Cancelled by user.`;
        } else if (job.error) {
          job.status = 'failed';
        } else {
          job.status = 'completed';
          if (job.source === 'api') sessionStats.apiJobsCompleted += 1;
          campaignState.statusText = `${prefix}Completed all ${totalCalls} call(s).`;
        }
      } catch (err) {
        job.status = 'failed';
        job.error = err?.message || 'Unexpected error during call job.';
        campaignState.statusText = `${prefix}Error: ${job.error}`;
        pushOutgoingLog(`${prefix}Job ${job.id} failed: ${job.error}`);
      } finally {
        job.completedAt = new Date().toISOString();
        activeCallAudioPath = null;
        activeCallAudioVersion = 0;
        await cleanupJobTempFiles(job).catch(() => {});
        saveJobHistory(job);
        deliverWebhook(job).catch(() => {});
        activeJob = null;
        campaignState.queueLength = callJobQueue.length;
      }
    }
  } finally {
    isProcessingQueue = false;
    campaignState.running = false;
    campaignState.cancelled = false;
    campaignState.source = null;
    campaignState.jobId = null;
    campaignState.nextCallAt = null;
    campaignState.queueLength = callJobQueue.length;
    campaignState.activeJobInfo = null;
  }
}

// Parse & validate detailed call settings shared across /api/v1/calls/* endpoints
function buildApiCallJob({
  rawSettings = {},
  audioMode,
  text = '',
  audioUrl = '',
  uploadFile = null,
  headerIdempotencyKey = '',
}) {
  const phoneInput =
    rawSettings.phones !== undefined
      ? rawSettings.phones
      : rawSettings.phone !== undefined
      ? rawSettings.phone
      : rawSettings.phoneNumber !== undefined
      ? rawSettings.phoneNumber
      : rawSettings.to;

  const phoneNumbers = normalizePhoneNumbers(phoneInput);
  if (phoneNumbers.length === 0) {
    const err = new Error('Provide at least one valid phone number in "phone" or "phones".');
    err.statusCode = 400;
    throw err;
  }

  const repeatCount = Math.max(
    1,
    Math.min(100, parseInt(rawSettings.repeatCount ?? rawSettings.repeat ?? 1, 10) || 1)
  );

  let delayMs;
  if (rawSettings.delaySeconds !== undefined && rawSettings.delaySeconds !== '') {
    delayMs = Math.max(3000, Math.round((parseFloat(rawSettings.delaySeconds) || 0) * 1000));
  } else {
    const delayValue = Math.max(0, parseFloat(rawSettings.delayValue ?? rawSettings.delay ?? 10) || 0);
    const delayUnit = String(rawSettings.delayUnit || 'seconds').toLowerCase();
    const unitMs =
      delayUnit === 'hours' ? 3_600_000 : delayUnit === 'minutes' ? 60_000 : 1_000;
    delayMs = Math.max(3000, Math.round(delayValue * unitMs));
  }

  const ringTimeoutSec = Math.max(
    10,
    Math.min(90, parseInt(rawSettings.ringTimeoutSec ?? DEFAULT_RING_TIMEOUT_SEC, 10) || DEFAULT_RING_TIMEOUT_SEC)
  );
  const maxCallDurationSec = Math.max(
    15,
    Math.min(900, parseInt(rawSettings.maxCallDurationSec ?? DEFAULT_MAX_CALL_SEC, 10) || DEFAULT_MAX_CALL_SEC)
  );

  const followUpOnMissed = parseBool(
    rawSettings.followUpOnMissed ?? rawSettings.sendFollowUpOnMissed,
    false
  );
  const followUpOnAnswered = parseBool(
    rawSettings.followUpOnAnswered ?? rawSettings.sendFollowUpOnAnswered,
    false
  );
  const customFollowUpText = String(rawSettings.followUpText || '').trim().slice(0, 1000);
  const webhookUrl = String(rawSettings.webhookUrl || '').trim().slice(0, 500);
  const webhookSecret = String(rawSettings.webhookSecret || '').trim().slice(0, 200);
  const callerTag = String(rawSettings.callerTag || rawSettings.label || '').trim().slice(0, 60);
  const idempotencyKey = String(
    rawSettings.idempotencyKey || headerIdempotencyKey || ''
  )
    .trim()
    .slice(0, 128);

  let metadata = null;
  if (rawSettings.metadata !== undefined && rawSettings.metadata !== null && rawSettings.metadata !== '') {
    if (typeof rawSettings.metadata === 'string') {
      try {
        metadata = JSON.parse(rawSettings.metadata);
      } catch {
        metadata = { raw: rawSettings.metadata.slice(0, 500) };
      }
    } else if (typeof rawSettings.metadata === 'object') {
      metadata = rawSettings.metadata;
    }
  }

  let cleanText = '';
  let engine = 'edge';
  let voice = 'ta-IN-PallaviNeural';
  let fallbackToGoogle = true;
  let audioLabel = 'API Audio';

  if (audioMode === 'tts') {
    cleanText = String(text || rawSettings.text || rawSettings.message || '').trim();
    if (!cleanText) {
      const err = new Error('Provide "text" for text-to-speech call.');
      err.statusCode = 400;
      throw err;
    }
    if (cleanText.length > MAX_TTS_CHARS) {
      const err = new Error(
        `Text is too long (${cleanText.length} chars). Maximum allowed is ${MAX_TTS_CHARS} characters.`
      );
      err.statusCode = 400;
      throw err;
    }
    engine = String(rawSettings.engine || 'edge').toLowerCase() === 'google' ? 'google' : 'edge';
    voice = String(rawSettings.voice || (engine === 'google' ? 'ta' : 'ta-IN-PallaviNeural')).trim();
    fallbackToGoogle = parseBool(rawSettings.fallbackToGoogle, true);
    audioLabel = `TTS (${engine === 'google' ? 'Google' : 'Edge'}, ${voice})`;
  } else if (audioMode === 'url') {
    const cleanUrl = String(audioUrl || rawSettings.audioUrl || '').trim();
    if (!cleanUrl) {
      const err = new Error('Provide "audioUrl" or upload an audio file.');
      err.statusCode = 400;
      throw err;
    }
    try {
      const u = new URL(cleanUrl);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error();
    } catch {
      const err = new Error('audioUrl must be a valid http:// or https:// URL.');
      err.statusCode = 400;
      throw err;
    }
    audioUrl = cleanUrl;
    audioLabel = `URL Audio (${path.basename(new URL(cleanUrl).pathname) || 'remote'})`;
  } else if (audioMode === 'upload') {
    if (!uploadFile?.tempPath) {
      const err = new Error('No audio file received.');
      err.statusCode = 400;
      throw err;
    }
    audioLabel = `Uploaded: ${uploadFile.filename} (${formatBytes(uploadFile.bytes)})`;
  }

  const callQueue = [];
  for (let r = 0; r < repeatCount; r++) {
    for (const num of phoneNumbers) {
      callQueue.push(num);
    }
  }

  const id = uploadFile?.jobId || generateJobId('api');

  return {
    id,
    source: 'api',
    callerTag,
    status: 'queued',
    cancelled: false,
    audioMode,
    audioLabel,
    text: cleanText,
    engine,
    voice,
    fallbackToGoogle,
    audioUrl,
    rawAudioPath: uploadFile?.tempPath || null,
    rawAudioExt: uploadFile?.ext || null,
    rawFilename: uploadFile?.filename || null,
    rawAudioBytes: uploadFile?.bytes || 0,
    audioPath: null,
    phoneNumbers,
    callQueue,
    repeatCount,
    delayMs,
    ringTimeoutMs: ringTimeoutSec * 1000,
    maxCallTimeoutMs: maxCallDurationSec * 1000,
    followUpOnMissed,
    followUpOnAnswered,
    followUpText: customFollowUpText,
    webhookUrl,
    webhookSecret,
    webhookStatus: webhookUrl ? 'pending' : null,
    idempotencyKey,
    metadata,
    results: [],
    createdAt: new Date().toISOString(),
    startedAt: null,
    completedAt: null,
    error: null,
  };
}

// ---------------------------------------------------------------------------
// PWA Static Endpoints (Zero disk I/O, <10 KB total RAM)
// ---------------------------------------------------------------------------
app.get('/manifest.webmanifest', (_req, res) => {
  res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.send(PWA_MANIFEST_JSON);
});

app.get('/sw.js', (_req, res) => {
  res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
  res.setHeader('Service-Worker-Allowed', '/');
  res.setHeader('Cache-Control', 'no-cache');
  res.send(PWA_SW_JS);
});

app.get('/icon-192.png', (_req, res) => {
  res.setHeader('Content-Type', 'image/png');
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.send(PWA_ICON_192_BUF);
});

app.get('/icon-512.png', (_req, res) => {
  res.setHeader('Content-Type', 'image/png');
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.send(PWA_ICON_512_BUF);
});

app.get('/icon.svg', (_req, res) => {
  res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.send(PWA_ICON_SVG);
});

// ---------------------------------------------------------------------------
// Server-to-Server External Voice Call API Endpoints (/api/v1/*)
// ---------------------------------------------------------------------------
app.get('/api/v1/health', requireApiAuth, (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    ok: true,
    connectionStatus,
    apiEnabled,
    uptimeSec: Math.round(process.uptime()),
    activeJob: activeJob ? serializeJob(activeJob, 0) : null,
    queueLength: callJobQueue.length,
    maxQueueLength: MAX_QUEUED_JOBS,
    sessionStats,
    memory: getMemoryStatsMB(),
  });
});

// Shared handler for TTS JSON call requests
async function handleApiTextCall(req, res) {
  if (!apiEnabled) {
    return res.status(503).json({
      ok: false,
      error: 'External API is currently paused from the dashboard.',
    });
  }
  if (connectionStatus !== 'connected') {
    return res.status(503).json({
      ok: false,
      error: `WhatsApp is not connected (status: ${connectionStatus}).`,
    });
  }

  const idemKey = String(
    req.body?.idempotencyKey || req.headers['idempotency-key'] || ''
  ).trim();
  if (idemKey && idempotencyMap.has(idemKey)) {
    const existing = findJobSnapshot(idempotencyMap.get(idemKey));
    if (existing) {
      return res.status(200).json({
        ok: true,
        duplicate: true,
        jobId: existing.jobId,
        status: existing.status,
        queuePosition: existing.queuePosition,
        totalCalls: existing.totalCalls,
        statusUrl: `/api/v1/calls/${existing.jobId}`,
      });
    }
  }

  if (callJobQueue.length >= MAX_QUEUED_JOBS) {
    return res.status(429).json({
      ok: false,
      error: `Call queue is full (${MAX_QUEUED_JOBS} jobs waiting). Retry later.`,
    });
  }

  try {
    const job = buildApiCallJob({
      rawSettings: req.body || {},
      audioMode: 'tts',
      headerIdempotencyKey: idemKey,
    });
    const queuePosition = enqueueCallJob(job);

    return res.status(202).json({
      ok: true,
      jobId: job.id,
      status: job.status,
      queuePosition,
      totalCalls: job.callQueue.length,
      uniqueNumbers: job.phoneNumbers.length,
      statusUrl: `/api/v1/calls/${job.id}`,
    });
  } catch (err) {
    return res.status(err.statusCode || 400).json({
      ok: false,
      error: err.message || 'Invalid TTS call request.',
    });
  }
}

// Shared handler for Audio call requests (multipart/form-data, raw binary stream, or JSON audioUrl)
async function handleApiAudioCall(req, res) {
  if (!apiEnabled) {
    return res.status(503).json({
      ok: false,
      error: 'External API is currently paused from the dashboard.',
    });
  }
  if (connectionStatus !== 'connected') {
    return res.status(503).json({
      ok: false,
      error: `WhatsApp is not connected (status: ${connectionStatus}).`,
    });
  }

  const headerIdem = String(req.headers['idempotency-key'] || '').trim();
  if (headerIdem && idempotencyMap.has(headerIdem)) {
    const existing = findJobSnapshot(idempotencyMap.get(headerIdem));
    if (existing) {
      return res.status(200).json({
        ok: true,
        duplicate: true,
        jobId: existing.jobId,
        status: existing.status,
        queuePosition: existing.queuePosition,
        totalCalls: existing.totalCalls,
        statusUrl: `/api/v1/calls/${existing.jobId}`,
      });
    }
  }

  if (callJobQueue.length >= MAX_QUEUED_JOBS) {
    return res.status(429).json({
      ok: false,
      error: `Call queue is full (${MAX_QUEUED_JOBS} jobs waiting). Retry later.`,
    });
  }

  const contentType = String(req.headers['content-type'] || '').toLowerCase();
  const jobId = generateJobId('api');
  let tempUploadPath = null;

  try {
    await ensureTempDirs();

    // Mode 1: JSON body with audioUrl
    if (contentType.includes('application/json')) {
      const body = req.body || {};
      const bodyIdem = String(body.idempotencyKey || headerIdem || '').trim();
      if (bodyIdem && idempotencyMap.has(bodyIdem)) {
        const existing = findJobSnapshot(idempotencyMap.get(bodyIdem));
        if (existing) {
          return res.status(200).json({
            ok: true,
            duplicate: true,
            jobId: existing.jobId,
            status: existing.status,
            queuePosition: existing.queuePosition,
            totalCalls: existing.totalCalls,
            statusUrl: `/api/v1/calls/${existing.jobId}`,
          });
        }
      }

      const job = buildApiCallJob({
        rawSettings: body,
        audioMode: 'url',
        audioUrl: body.audioUrl,
        headerIdempotencyKey: bodyIdem,
      });
      const queuePosition = enqueueCallJob(job);

      return res.status(202).json({
        ok: true,
        jobId: job.id,
        status: job.status,
        queuePosition,
        totalCalls: job.callQueue.length,
        uniqueNumbers: job.phoneNumbers.length,
        statusUrl: `/api/v1/calls/${job.id}`,
      });
    }

    // Mode 2: multipart/form-data (streamed straight to /tmp with zero RAM buffering)
    if (contentType.includes('multipart/form-data')) {
      const { fields, file } = await parseMultipartAudioRequest(
        req,
        JOBS_DIR,
        jobId,
        MAX_UPLOAD_BYTES
      );
      if (file?.tempPath) tempUploadPath = file.tempPath;

      let mergedSettings = { ...fields };
      if (typeof fields.settings === 'string' && fields.settings.trim()) {
        try {
          const parsed = JSON.parse(fields.settings);
          if (parsed && typeof parsed === 'object') {
            mergedSettings = { ...parsed, ...mergedSettings };
          }
        } catch {
          const err = new Error('Invalid JSON in multipart "settings" field.');
          err.statusCode = 400;
          throw err;
        }
      }

      const formIdem = String(mergedSettings.idempotencyKey || headerIdem || '').trim();
      if (formIdem && idempotencyMap.has(formIdem)) {
        if (tempUploadPath) await fs.unlink(tempUploadPath).catch(() => {});
        const existing = findJobSnapshot(idempotencyMap.get(formIdem));
        if (existing) {
          return res.status(200).json({
            ok: true,
            duplicate: true,
            jobId: existing.jobId,
            status: existing.status,
            queuePosition: existing.queuePosition,
            totalCalls: existing.totalCalls,
            statusUrl: `/api/v1/calls/${existing.jobId}`,
          });
        }
      }

      const audioMode = file ? 'upload' : mergedSettings.audioUrl ? 'url' : 'tts';
      const job = buildApiCallJob({
        rawSettings: mergedSettings,
        audioMode,
        uploadFile: file ? { ...file, jobId } : null,
        headerIdempotencyKey: formIdem,
      });
      tempUploadPath = null; // Ownership transferred to queued job
      const queuePosition = enqueueCallJob(job);

      return res.status(202).json({
        ok: true,
        jobId: job.id,
        status: job.status,
        queuePosition,
        totalCalls: job.callQueue.length,
        uniqueNumbers: job.phoneNumbers.length,
        statusUrl: `/api/v1/calls/${job.id}`,
      });
    }

    // Mode 3: Raw binary audio stream (settings in X-Call-Settings JSON header or query params)
    const { base, ext } = parseUploadFilename(req.headers['x-file-name'] || req.query.filename);
    let resolvedExt = ext;
    const baseCt = contentType.split(';')[0].trim();
    if (!ALLOWED_AUDIO_EXTS.has(resolvedExt) && CONTENT_TYPE_EXT_MAP[baseCt]) {
      resolvedExt = CONTENT_TYPE_EXT_MAP[baseCt];
    }
    if (!ALLOWED_AUDIO_EXTS.has(resolvedExt)) {
      return res.status(400).json({
        ok: false,
        error: `Unsupported audio format (${resolvedExt}). Use MP3, M4A, MP4, WAV, OGG, AAC, OPUS, CAF, or WEBM.`,
      });
    }

    let rawSettings = { ...req.query };
    if (req.headers['x-call-settings']) {
      try {
        const parsedHeader = JSON.parse(String(req.headers['x-call-settings']));
        if (parsedHeader && typeof parsedHeader === 'object') {
          rawSettings = { ...parsedHeader, ...rawSettings };
        }
      } catch {
        return res.status(400).json({
          ok: false,
          error: 'Invalid JSON in X-Call-Settings header.',
        });
      }
    }

    tempUploadPath = path.join(JOBS_DIR, `${jobId}_raw${resolvedExt}`);
    const uploadedBytes = await streamRequestToFile(req, tempUploadPath, MAX_UPLOAD_BYTES);

    const job = buildApiCallJob({
      rawSettings,
      audioMode: 'upload',
      uploadFile: {
        jobId,
        filename: base,
        ext: resolvedExt,
        tempPath: tempUploadPath,
        bytes: uploadedBytes,
      },
      headerIdempotencyKey: headerIdem,
    });
    tempUploadPath = null; // Ownership transferred to queued job
    const queuePosition = enqueueCallJob(job);

    return res.status(202).json({
      ok: true,
      jobId: job.id,
      status: job.status,
      queuePosition,
      totalCalls: job.callQueue.length,
      uniqueNumbers: job.phoneNumbers.length,
      statusUrl: `/api/v1/calls/${job.id}`,
    });
  } catch (err) {
    if (tempUploadPath) {
      await fs.unlink(tempUploadPath).catch(() => {});
    }
    return res.status(err.statusCode || 500).json({
      ok: false,
      error: err.message || 'Failed to queue audio call.',
    });
  }
}

app.post('/api/v1/calls/text', requireApiAuth, handleApiTextCall);
app.post('/api/v1/calls/audio', requireApiAuth, handleApiAudioCall);

// Unified endpoint: accepts JSON (text or audioUrl), multipart/form-data, or raw binary audio
app.post('/api/v1/calls', requireApiAuth, (req, res) => {
  const ct = String(req.headers['content-type'] || '').toLowerCase();
  if (ct.includes('application/json') && !req.body?.audioUrl) {
    return handleApiTextCall(req, res);
  }
  return handleApiAudioCall(req, res);
});

app.get('/api/v1/calls', requireApiAuth, (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  pruneJobHistory();
  const recent = Array.from(jobHistory.values())
    .reverse()
    .slice(0, 20)
    .map(({ expiresAt, ...clean }) => clean);

  res.json({
    ok: true,
    apiEnabled,
    connectionStatus,
    activeJob: activeJob ? serializeJob(activeJob, 0) : null,
    queuedJobs: callJobQueue.map((j, idx) => serializeJob(j, idx + 1)),
    recentJobs: recent,
  });
});

app.get('/api/v1/calls/:jobId', requireApiAuth, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const snapshot = findJobSnapshot(req.params.jobId);
  if (!snapshot) {
    return res.status(404).json({ ok: false, error: 'Call job not found or expired.' });
  }
  res.json({ ok: true, job: snapshot });
});

app.delete('/api/v1/calls/:jobId', requireApiAuth, async (req, res) => {
  const targetId = req.params.jobId;

  if (activeJob && activeJob.id === targetId) {
    activeJob.cancelled = true;
    cancelActiveCampaign(false);
    return res.json({ ok: true, jobId: targetId, status: 'cancelling' });
  }

  const qIdx = callJobQueue.findIndex((j) => j.id === targetId);
  if (qIdx >= 0) {
    const [removed] = callJobQueue.splice(qIdx, 1);
    campaignState.queueLength = callJobQueue.length;
    removed.cancelled = true;
    removed.status = 'cancelled';
    removed.completedAt = new Date().toISOString();
    removed.error = 'Cancelled via API.';
    await cleanupJobTempFiles(removed).catch(() => {});
    saveJobHistory(removed);
    deliverWebhook(removed).catch(() => {});
    return res.json({ ok: true, jobId: targetId, status: 'cancelled' });
  }

  return res.status(404).json({ ok: false, error: 'Active or queued job not found.' });
});

// ---------------------------------------------------------------------------
// Dashboard API Endpoints
// ---------------------------------------------------------------------------
// Lightweight health endpoint for Render Health Checks & uptime monitors
app.get('/health', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    ok: true,
    uptimeSec: Math.round(process.uptime()),
    connectionStatus,
    apiEnabled,
    queueLength: callJobQueue.length,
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
    apiEnabled,
    apiKeyConfigured: Boolean(API_KEY || DASHBOARD_PIN),
    pinEnabled: Boolean(DASHBOARD_PIN),
    incomingMode,
    customIncomingReady,
    customIncomingVersion,
    customIncomingLabel,
    lastIncomingInfo,
    incomingLog,
    outgoingLog,
    lastCallSummary,
    sessionStats,
    campaign: {
      ...campaignState,
      queueLength: callJobQueue.length,
    },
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
      apiEnabled,
    };
  }

  res.json(payload);
});

app.post('/api/toggle-auto-answer', (req, res) => {
  autoAnswerEnabled = Boolean(req.body.enabled);
  res.json({ ok: true, autoAnswerEnabled });
});

app.post('/api/toggle-api', (req, res) => {
  apiEnabled = Boolean(req.body.enabled);
  res.json({ ok: true, apiEnabled });
});

// Stream Active API Call Audio to the Web Dashboard Preview Player
app.get('/api/active-call-audio', async (_req, res) => {
  if (!activeCallAudioPath) return res.status(404).send('No active API call audio.');
  try {
    await fs.access(activeCallAudioPath);
  } catch {
    return res.status(404).send('Active API call audio is no longer available.');
  }
  res.setHeader('Content-Type', 'audio/mpeg');
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(activeCallAudioPath, (err) => {
    if (err && !res.headersSent) {
      res.status(500).send('Unable to stream active call audio.');
    }
  });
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
  if (campaignState.running && campaignState.source === 'ui') {
    return res.status(400).json({ error: 'Cannot upload audio while manual calls are running.' });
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
  cancelActiveCampaign(true);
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
  if (campaignState.running && campaignState.source === 'ui') {
    return res.status(400).json({ error: 'Cannot generate audio while manual calls are running.' });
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
  if (callJobQueue.length >= MAX_QUEUED_JOBS) {
    return res.status(429).json({ error: 'Call queue is full. Please wait for current calls.' });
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
  const jobId = generateJobId('ui');
  const jobAudioCopy = path.join(JOBS_DIR, `${jobId}.mp3`);

  try {
    await ensureTempDirs();
    await fs.copyFile(AUDIO_PATH, jobAudioCopy);
  } catch {
    audioReady = false;
    return res.status(400).json({ error: 'Audio file expired. Please generate or upload again.' });
  }

  const uiJob = {
    id: jobId,
    source: 'ui',
    callerTag: '',
    status: 'queued',
    cancelled: false,
    audioMode: 'ui_ready',
    audioLabel: audioSourceLabel,
    text: '',
    engine: null,
    voice: null,
    fallbackToGoogle: true,
    audioUrl: '',
    rawAudioPath: null,
    rawAudioExt: null,
    rawFilename: null,
    rawAudioBytes: 0,
    audioPath: jobAudioCopy,
    phoneNumbers,
    callQueue,
    repeatCount,
    delayMs,
    ringTimeoutMs: DEFAULT_RING_TIMEOUT_SEC * 1000,
    maxCallTimeoutMs: DEFAULT_MAX_CALL_SEC * 1000,
    followUpOnMissed: outgoingMissedFollowUpEnabled,
    followUpOnAnswered: false,
    followUpText: followUpText,
    webhookUrl: '',
    webhookSecret: '',
    webhookStatus: null,
    idempotencyKey: '',
    metadata: null,
    results: [],
    createdAt: new Date().toISOString(),
    startedAt: null,
    completedAt: null,
    error: null,
  };

  const queuePosition = enqueueCallJob(uiJob);
  res.json({
    ok: true,
    jobId,
    queued: queuePosition > 0,
    queuePosition,
    totalCalls,
    uniqueNumbers: phoneNumbers.length,
  });
});

app.post('/api/cancel-calls', (_req, res) => {
  cancelActiveCampaign(true);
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
  <meta name="theme-color" content="#0b0b0e" />
  <meta name="apple-mobile-web-app-capable" content="yes" />
  <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />
  <meta name="apple-mobile-web-app-title" content="Meena Voice" />
  <meta name="mobile-web-app-capable" content="yes" />
  <link rel="manifest" href="/manifest.webmanifest" />
  <link rel="icon" type="image/svg+xml" href="/icon.svg" />
  <link rel="icon" type="image/png" sizes="192x192" href="/icon-192.png" />
  <link rel="apple-touch-icon" href="/icon-192.png" />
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
      --blue-bg: rgba(56, 189, 248, 0.14);
      --blue-text: #38bdf8;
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

    /* Native Mobile 6-Digit PIN Lock Screen Overlay */
    .pin-overlay {
      position: fixed;
      inset: 0;
      z-index: 100;
      background: #0b0b0e;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      padding: calc(20px + env(safe-area-inset-top)) 22px calc(24px + env(safe-area-inset-bottom));
      user-select: none;
      -webkit-user-select: none;
    }
    .pin-panel {
      width: 100%;
      max-width: 340px;
      display: flex;
      flex-direction: column;
      align-items: center;
    }
    .pin-logo {
      width: 64px;
      height: 64px;
      border-radius: 18px;
      overflow: hidden;
      box-shadow: 0 10px 28px rgba(22, 163, 74, 0.3);
      margin-bottom: 16px;
    }
    .pin-logo svg { width: 100%; height: 100%; display: block; }
    .pin-title {
      font-size: 1.15rem;
      font-weight: 700;
      color: var(--text);
      letter-spacing: -0.015em;
    }
    .pin-sub {
      font-size: 0.82rem;
      color: var(--muted);
      margin-top: 4px;
      text-align: center;
    }
    .pin-dots {
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 14px;
      margin: 26px 0 10px;
      height: 22px;
    }
    .pin-dot {
      width: 14px;
      height: 14px;
      border-radius: 50%;
      border: 2px solid #3f3f4a;
      background: transparent;
      transition: transform 0.14s ease, background 0.14s ease, border-color 0.14s ease;
    }
    .pin-dot.filled {
      background: var(--green-text);
      border-color: var(--green-text);
      transform: scale(1.16);
      box-shadow: 0 0 12px rgba(74, 222, 128, 0.45);
    }
    .pin-dot.error {
      background: var(--red-text);
      border-color: var(--red-text);
      box-shadow: 0 0 12px rgba(248, 113, 113, 0.45);
    }
    .pin-dots.shake {
      animation: pinShake 0.36s cubic-bezier(.36,.07,.19,.97) both;
    }
    @keyframes pinShake {
      10%, 90% { transform: translateX(-4px); }
      20%, 80% { transform: translateX(6px); }
      30%, 50%, 70% { transform: translateX(-8px); }
      40%, 60% { transform: translateX(8px); }
    }
    .pin-msg {
      min-height: 20px;
      font-size: 0.8rem;
      font-weight: 500;
      color: var(--red-text);
      margin-bottom: 18px;
      text-align: center;
    }
    .pin-msg.info { color: var(--green-text); }
    .pin-keypad {
      display: grid;
      grid-template-columns: repeat(3, 1fr);
      gap: 14px 20px;
      width: 100%;
      max-width: 276px;
    }
    .pin-key {
      width: 72px;
      height: 72px;
      min-height: 72px;
      margin: 0 auto;
      padding: 0;
      border-radius: 50%;
      background: var(--surface);
      border: 1px solid var(--border);
      color: var(--text);
      font-size: 1.55rem;
      font-weight: 600;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      line-height: 1;
      transition: background 0.1s ease, transform 0.08s ease, border-color 0.1s ease;
      touch-action: manipulation;
    }
    .pin-key:active:not(:disabled) {
      transform: scale(0.92);
      background: var(--surface-3);
      border-color: rgba(74, 222, 128, 0.45);
    }
    .pin-key-sub {
      font-size: 0.54rem;
      letter-spacing: 0.14em;
      color: var(--muted);
      margin-top: 3px;
      font-weight: 600;
    }
    .pin-key.action-key {
      background: transparent;
      border-color: transparent;
      color: var(--muted);
      font-size: 0.82rem;
      font-weight: 600;
    }
    .pin-key.action-key:active:not(:disabled) {
      background: var(--surface-2);
      color: var(--text);
      border-color: var(--border);
    }
    .pin-key svg { width: 24px; height: 24px; display: block; }

    /* Sticky Native-Style Mobile App Top Bar (Unified #0b0b0e with Android status bar) */
    .app-header {
      position: sticky;
      top: 0;
      z-index: 30;
      background: #0b0b0e;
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
      width: 36px;
      height: 36px;
      border-radius: 10px;
      background: linear-gradient(135deg, #16a34a, #15803d);
      color: #fff;
      display: flex;
      align-items: center;
      justify-content: center;
      font-weight: 700;
      font-size: 0.95rem;
      flex-shrink: 0;
      position: relative;
      box-shadow: 0 4px 12px rgba(22, 163, 74, 0.28);
      overflow: hidden;
    }
    .brand-icon svg {
      width: 100%;
      height: 100%;
      display: block;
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
    .header-actions { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }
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
    .btn-install {
      width: auto;
      min-height: 30px;
      margin: 0;
      padding: 4px 10px;
      font-size: 0.73rem;
      font-weight: 600;
      background: var(--green-bg);
      color: var(--green-text);
      border: 1px solid rgba(74, 222, 128, 0.3);
      border-radius: 999px;
      display: inline-flex;
      align-items: center;
      gap: 4px;
    }
    .btn-install:hover { background: rgba(22, 163, 74, 0.24); }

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
    .badge-api { background: var(--blue-bg); color: var(--blue-text); border: 1px solid rgba(56,189,248,0.28); }
    .badge-warn { background: var(--amber-bg); color: var(--amber-text); border: 1px solid rgba(250,204,21,0.22); }
    .badge-err { background: var(--red-bg); color: var(--red-text); border: 1px solid rgba(248,113,113,0.25); }
    .badge-muted { background: #27272a; color: var(--muted); border: 1px solid var(--border); }
    .dot { width: 7px; height: 7px; border-radius: 50%; background: currentColor; }

    .conn-bar {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 12px;
      gap: 6px;
      flex-wrap: wrap;
    }
    .conn-bar-right {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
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
      max-height: 220px;
      overflow-y: auto;
      white-space: pre-wrap;
    }

    /* Live Active Call Details Card (Shows full live details for API & Manual calls) */
    .live-job-card {
      margin-top: 12px;
      padding: 13px 14px;
      background: #171c24;
      border: 1px solid rgba(56, 189, 248, 0.32);
      border-radius: 14px;
    }
    .live-job-card.manual {
      background: #141f18;
      border-color: rgba(74, 222, 128, 0.28);
    }
    .live-job-top {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
      margin-bottom: 8px;
    }
    .live-job-phone {
      font-size: 1rem;
      font-weight: 700;
      color: var(--text);
      font-variant-numeric: tabular-nums;
    }
    .live-job-meta {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      margin-top: 8px;
    }
    .meta-pill {
      font-size: 0.72rem;
      color: #d4d4d8;
      background: rgba(255, 255, 255, 0.06);
      border: 1px solid var(--border);
      padding: 3px 8px;
      border-radius: 999px;
    }
    .live-job-text {
      margin-top: 8px;
      padding: 8px 10px;
      background: rgba(0, 0, 0, 0.28);
      border: 1px solid var(--border);
      border-radius: 10px;
      font-size: 0.8rem;
      color: #d4d4d8;
      line-height: 1.4;
      word-break: break-word;
    }
    .endpoint-list {
      margin-top: 10px;
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .endpoint-row {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
      padding: 8px 10px;
      background: #111115;
      border: 1px solid var(--border);
      border-radius: 10px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 0.74rem;
      color: #d4d4d8;
    }
    .method-tag {
      font-weight: 700;
      color: var(--blue-text);
      margin-right: 6px;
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

    /* Professional Mobile Recipient Composer (Input + Plus + Contacts Icon Side-by-Side) */
    .recipients-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
      margin: 10px 0 8px;
    }
    .recipients-title-wrap {
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .recipients-label {
      font-size: 0.84rem;
      color: #d4d4d8;
      font-weight: 600;
    }
    .count-pill {
      font-size: 0.72rem;
      font-weight: 600;
      padding: 2px 8px;
      border-radius: 999px;
      background: var(--surface-2);
      color: var(--muted);
      border: 1px solid var(--border);
      font-variant-numeric: tabular-nums;
    }
    .count-pill.has-items {
      background: var(--green-bg);
      color: var(--green-text);
      border-color: rgba(74, 222, 128, 0.25);
    }
    .recipients-tools {
      display: flex;
      align-items: center;
      gap: 6px;
    }
    .mini-text-btn {
      width: auto;
      min-height: 28px;
      margin: 0;
      padding: 4px 8px;
      font-size: 0.74rem;
      font-weight: 600;
      background: transparent;
      color: var(--muted);
      border: 1px solid transparent;
      border-radius: 8px;
    }
    .mini-text-btn:hover { color: var(--text); background: var(--surface-2); }
    .mini-text-btn.danger { color: var(--red-text); }
    .mini-text-btn.danger:hover { background: var(--red-bg); }

    .recipient-bar {
      display: flex;
      align-items: center;
      gap: 6px;
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 5px 6px 5px 12px;
      transition: border-color 0.18s, box-shadow 0.18s;
    }
    .recipient-bar:focus-within {
      border-color: rgba(74, 222, 128, 0.55);
      box-shadow: 0 0 0 3px rgba(22, 163, 74, 0.14);
    }
    .recipient-bar input[type="tel"] {
      flex: 1;
      min-width: 0;
      background: transparent;
      border: none;
      padding: 8px 4px 8px 0;
      font-size: 16px;
      color: var(--text);
    }
    .recipient-bar input[type="tel"]:focus { border: none; }
    .bar-icon-btn {
      width: 40px;
      height: 40px;
      min-height: 40px;
      margin: 0;
      padding: 0;
      border-radius: 10px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
      transition: background 0.15s, transform 0.1s, color 0.15s;
    }
    .bar-icon-btn svg { width: 20px; height: 20px; display: block; }
    .bar-icon-btn.add-btn {
      background: var(--green);
      color: #ffffff;
      box-shadow: 0 3px 10px rgba(22, 163, 74, 0.28);
    }
    .bar-icon-btn.add-btn:hover:not(:disabled) { background: #15803d; }
    .bar-icon-btn.contact-btn {
      background: var(--surface-3);
      color: var(--green-text);
      border: 1px solid rgba(74, 222, 128, 0.24);
    }
    .bar-icon-btn.contact-btn:hover:not(:disabled) {
      background: rgba(22, 163, 74, 0.2);
      color: #ffffff;
    }

    .recipient-chips {
      display: flex;
      flex-wrap: wrap;
      gap: 7px;
      margin-top: 10px;
    }
    .contact-chip {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      background: #1c1c23;
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 6px 8px 6px 7px;
      max-width: 100%;
      animation: chipIn 0.16s ease-out;
    }
    @keyframes chipIn {
      from { opacity: 0; transform: scale(0.94); }
      to { opacity: 1; transform: scale(1); }
    }
    .chip-avatar {
      width: 28px;
      height: 28px;
      border-radius: 9px;
      background: var(--green-bg);
      color: var(--green-text);
      border: 1px solid rgba(74, 222, 128, 0.22);
      display: inline-flex;
      align-items: center;
      justify-content: center;
      font-size: 0.76rem;
      font-weight: 700;
      flex-shrink: 0;
    }
    .chip-info {
      display: flex;
      flex-direction: column;
      min-width: 0;
      line-height: 1.2;
    }
    .chip-name {
      font-size: 0.79rem;
      font-weight: 600;
      color: var(--text);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      max-width: 160px;
    }
    .chip-num {
      font-size: 0.73rem;
      color: var(--muted);
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
    }
    .chip-num.primary {
      font-size: 0.81rem;
      color: var(--text);
      font-weight: 500;
    }
    .chip-remove {
      width: 24px;
      height: 24px;
      min-height: 24px;
      margin: 0;
      padding: 0;
      border-radius: 7px;
      background: transparent;
      color: var(--muted);
      display: inline-flex;
      align-items: center;
      justify-content: center;
      font-size: 1rem;
      line-height: 1;
      flex-shrink: 0;
    }
    .chip-remove:hover { background: var(--red-bg); color: var(--red-text); }

    .bulk-drawer {
      margin-top: 10px;
      padding: 10px;
      background: #121217;
      border: 1px solid var(--border);
      border-radius: 12px;
    }
    .bulk-drawer-actions {
      display: flex;
      gap: 8px;
      margin-top: 8px;
    }
    .bulk-drawer-actions button {
      margin-top: 0;
      min-height: 38px;
      padding: 8px 10px;
      font-size: 0.82rem;
    }

    /* Native-Style Bottom Sheet for Multi-Number Contacts */
    .sheet-backdrop {
      position: fixed;
      inset: 0;
      z-index: 60;
      background: rgba(0, 0, 0, 0.65);
      backdrop-filter: blur(4px);
      -webkit-backdrop-filter: blur(4px);
      display: flex;
      align-items: flex-end;
      justify-content: center;
    }
    .bottom-sheet {
      width: 100%;
      max-width: 500px;
      background: #16161b;
      border-top: 1px solid var(--border);
      border-radius: 20px 20px 0 0;
      padding: 12px 16px calc(18px + env(safe-area-inset-bottom));
      box-shadow: 0 -12px 32px rgba(0, 0, 0, 0.55);
      animation: sheetUp 0.2s ease-out;
    }
    @keyframes sheetUp {
      from { transform: translateY(28px); opacity: 0.4; }
      to { transform: translateY(0); opacity: 1; }
    }
    .sheet-handle {
      width: 38px;
      height: 4px;
      border-radius: 999px;
      background: #3f3f4a;
      margin: 0 auto 12px;
    }
    .sheet-title { font-size: 0.96rem; font-weight: 700; color: var(--text); }
    .sheet-sub { font-size: 0.78rem; color: var(--muted); margin-top: 3px; margin-bottom: 12px; }
    .sheet-list { display: flex; flex-direction: column; gap: 8px; max-height: 45dvh; overflow-y: auto; }
    .sheet-option {
      margin: 0;
      min-height: 46px;
      padding: 10px 14px;
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 12px;
      color: var(--text);
      display: flex;
      justify-content: space-between;
      align-items: center;
      font-size: 0.9rem;
      font-weight: 500;
      text-align: left;
    }
    .sheet-option:hover { border-color: var(--green-text); background: rgba(22, 163, 74, 0.1); }
    .sheet-option span.add-tag { font-size: 0.75rem; color: var(--green-text); font-weight: 600; }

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
      width: auto; min-height: 30px; margin: 0; padding: 4px 10px; font-size: 0.74rem;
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
    .status-box.active-api { border-left-color: var(--blue-text); }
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
      display: inline-flex;
      align-items: center;
      gap: 6px;
    }
    .source-chip {
      font-size: 0.65rem;
      padding: 2px 6px;
      border-radius: 999px;
      font-weight: 700;
      letter-spacing: 0.03em;
    }
    .source-chip.api { background: var(--blue-bg); color: var(--blue-text); border: 1px solid rgba(56,189,248,0.28); }
    .source-chip.ui { background: var(--green-bg); color: var(--green-text); border: 1px solid rgba(74,222,128,0.25); }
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

    /* Native-Style Fixed Bottom Tab Bar (Unified #0b0b0e with Android gesture bar) */
    .bottom-nav {
      position: fixed;
      bottom: 0;
      left: 50%;
      transform: translateX(-50%);
      width: 100%;
      max-width: 500px;
      z-index: 40;
      background: #0b0b0e;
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
  <!-- Native Mobile 6-Digit PIN Lock Screen -->
  <div id="pinOverlay" class="pin-overlay hidden" role="dialog" aria-modal="true" aria-labelledby="pinTitle">
    <div class="pin-panel">
      <div class="pin-logo" aria-hidden="true">
        <svg viewBox="0 0 512 512" xmlns="http://www.w3.org/2000/svg">
          <defs>
            <linearGradient id="pinG" x1="0" y1="0" x2="1" y2="1">
              <stop offset="0%" stop-color="#16a34a"/>
              <stop offset="100%" stop-color="#15803d"/>
            </linearGradient>
          </defs>
          <rect width="512" height="512" fill="url(#pinG)"/>
          <path d="M112 388V126h52l92 146 92-146h52v262h-50V212l-74 116h-40l-74-116v176z" fill="#ffffff"/>
          <circle cx="384" cy="384" r="82" fill="#0b0b0e" stroke="#ffffff" stroke-width="14"/>
          <path d="M352 356c0 38 30 68 68 68 6 0 12-4 14-10l4-14c1-5-1-10-6-12l-16-7c-4-2-9-1-12 3l-6 7c-13-6-23-16-29-29l7-6c4-3 5-8 3-12l-7-16c-2-5-7-7-12-6l-14 4c-6 2-10 8-10 14z" fill="#4ade80"/>
        </svg>
      </div>
      <div id="pinTitle" class="pin-title">Meena Marketing</div>
      <div class="pin-sub">Enter 6-digit PIN to unlock</div>

      <div id="pinDots" class="pin-dots" aria-label="PIN progress">
        <span class="pin-dot"></span>
        <span class="pin-dot"></span>
        <span class="pin-dot"></span>
        <span class="pin-dot"></span>
        <span class="pin-dot"></span>
        <span class="pin-dot"></span>
      </div>
      <div id="pinMsg" class="pin-msg"></div>

      <div class="pin-keypad">
        <button type="button" class="pin-key" onclick="pinPress('1')">1<span class="pin-key-sub">&nbsp;</span></button>
        <button type="button" class="pin-key" onclick="pinPress('2')">2<span class="pin-key-sub">ABC</span></button>
        <button type="button" class="pin-key" onclick="pinPress('3')">3<span class="pin-key-sub">DEF</span></button>
        <button type="button" class="pin-key" onclick="pinPress('4')">4<span class="pin-key-sub">GHI</span></button>
        <button type="button" class="pin-key" onclick="pinPress('5')">5<span class="pin-key-sub">JKL</span></button>
        <button type="button" class="pin-key" onclick="pinPress('6')">6<span class="pin-key-sub">MNO</span></button>
        <button type="button" class="pin-key" onclick="pinPress('7')">7<span class="pin-key-sub">PQRS</span></button>
        <button type="button" class="pin-key" onclick="pinPress('8')">8<span class="pin-key-sub">TUV</span></button>
        <button type="button" class="pin-key" onclick="pinPress('9')">9<span class="pin-key-sub">WXYZ</span></button>
        <button type="button" class="pin-key action-key" onclick="pinClear()" aria-label="Clear PIN">Clear</button>
        <button type="button" class="pin-key" onclick="pinPress('0')">0</button>
        <button type="button" class="pin-key action-key" onclick="pinBackspace()" aria-label="Backspace">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M21 4H8l-7 8 7 8h13a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2z"/>
            <line x1="18" y1="9" x2="12" y2="15"/>
            <line x1="12" y1="9" x2="18" y2="15"/>
          </svg>
        </button>
      </div>
    </div>
  </div>
  <script>
    (function () {
      try {
        if (${Boolean(DASHBOARD_PIN)} && !localStorage.getItem('meena_voice_pin_token')) {
          document.getElementById('pinOverlay').classList.remove('hidden');
        }
      } catch {}
    })();
  </script>

  <div class="app-shell">
    <!-- Sticky Mobile App Header -->
    <header class="app-header">
      <div class="brand">
        <div class="brand-icon" aria-hidden="true">
          <svg viewBox="0 0 512 512" xmlns="http://www.w3.org/2000/svg">
            <defs>
              <linearGradient id="hdrG" x1="0" y1="0" x2="1" y2="1">
                <stop offset="0%" stop-color="#16a34a"/>
                <stop offset="100%" stop-color="#15803d"/>
              </linearGradient>
            </defs>
            <rect width="512" height="512" fill="url(#hdrG)"/>
            <path d="M112 388V126h52l92 146 92-146h52v262h-50V212l-74 116h-40l-74-116v176z" fill="#ffffff"/>
            <circle cx="384" cy="384" r="82" fill="#0b0b0e" stroke="#ffffff" stroke-width="14"/>
            <path d="M352 356c0 38 30 68 68 68 6 0 12-4 14-10l4-14c1-5-1-10-6-12l-16-7c-4-2-9-1-12 3l-6 7c-13-6-23-16-29-29l7-6c4-3 5-8 3-12l-7-16c-2-5-7-7-12-6l-14 4c-6 2-10 8-10 14z" fill="#4ade80"/>
          </svg>
        </div>
        <div class="brand-text">
          <h1>Meena Marketing</h1>
          <div class="brand-sub">WhatsApp Voice Console</div>
        </div>
      </div>
      <div class="header-actions">
        <button id="installBtn" type="button" class="btn-install hidden" onclick="installPWA()">Install</button>
        <span id="ramPill" class="ram-pill" title="Render 512 MB Free Tier RAM usage">RAM: -- MB</span>
        <button id="lockBtn" type="button" class="btn-link hidden" onclick="lockApp()" title="Lock dashboard with PIN">Lock</button>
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
          <div class="conn-bar-right">
            <span id="apiStatusBadge" class="badge badge-api"><span class="dot"></span>API ON</span>
            <span id="autoStatusBadge" class="badge badge-ok"><span class="dot"></span>Auto-Answer ON</span>
          </div>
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

            <!-- Professional Mobile Recipient Composer -->
            <div class="recipients-header">
              <div class="recipients-title-wrap">
                <span class="recipients-label">Recipients</span>
                <span id="phoneCountPill" class="count-pill"><span id="phoneCount">0</span> selected</span>
              </div>
              <div class="recipients-tools">
                <button type="button" id="bulkToggleBtn" class="mini-text-btn" onclick="toggleBulkPaste()">Bulk paste</button>
                <button type="button" id="clearRecipientsBtn" class="mini-text-btn danger hidden" onclick="clearAllRecipients()">Clear</button>
              </div>
            </div>

            <!-- Single-Line Mobile Input + Plus Button + Contacts Picker Button Side-by-Side -->
            <div class="recipient-bar">
              <input
                id="phoneInput"
                type="tel"
                inputmode="tel"
                autocomplete="tel"
                placeholder="Type 10-digit number (+91 auto)"
              />
              <button
                type="button"
                id="addPhoneBtn"
                class="bar-icon-btn add-btn"
                title="Add number"
                aria-label="Add phone number"
                onclick="addTypedRecipient()"
              >
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round">
                  <path d="M12 5v14M5 12h14"/>
                </svg>
              </button>
              <button
                type="button"
                id="pickContactBtn"
                class="bar-icon-btn contact-btn hidden"
                title="Pick from mobile contacts"
                aria-label="Pick from mobile contacts"
                onclick="pickMobileContacts()"
              >
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/>
                  <circle cx="9" cy="7" r="4"/>
                  <path d="M19 8v6M22 11h-6"/>
                </svg>
              </button>
            </div>

            <!-- Selected Recipient Chips -->
            <div id="recipientChips" class="recipient-chips hidden"></div>

            <!-- Optional Bulk Paste Drawer -->
            <div id="bulkDrawer" class="bulk-drawer hidden">
              <textarea id="phone" class="compact" placeholder="Paste multiple numbers (one per line, comma, or semicolon separated)"></textarea>
              <div class="bulk-drawer-actions">
                <button type="button" class="btn-secondary" onclick="importBulkNumbers()">Add Numbers to List</button>
                <button type="button" class="btn-link" onclick="toggleBulkPaste(false)" style="min-height:38px;padding:0 14px;">Done</button>
              </div>
            </div>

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

            <!-- Live Active Call Details Card (Shows full API or Manual call details in real time) -->
            <div id="liveJobCard" class="live-job-card hidden">
              <div class="live-job-top">
                <span id="liveJobSourceBadge" class="badge badge-api"><span class="dot"></span>API Call</span>
                <span id="liveJobQueueBadge" class="badge badge-muted hidden">0 waiting</span>
              </div>
              <div id="liveJobPhone" class="live-job-phone"></div>
              <div id="liveJobMeta" class="live-job-meta"></div>
              <div id="liveJobText" class="live-job-text hidden"></div>
              <div id="liveJobAudioWrap" class="preview-box hidden" style="margin-top:10px;padding:10px;">
                <div id="liveJobAudioLabel" class="preview-label" style="color:var(--blue-text);">API Call Audio</div>
                <audio id="liveJobAudioPlayer" controls></audio>
              </div>
            </div>

            <!-- 5-Minute Auto-Expiring Last Called Contact Status Card -->
            <div id="lastCallCard" class="last-call-card hidden">
              <div class="last-call-top">
                <span class="last-call-title">
                  Last Called Contact
                  <span id="lastCallSourceChip" class="source-chip ui">Manual</span>
                </span>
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

        <!-- TAB 3: LIVE ACTIVITY LOG & SERVER API CONTROL -->
        <section id="tabActivity" class="hidden">
          <div class="card">
            <div class="auto-top">
              <div>
                <div class="auto-title">Server-to-Server Voice API</div>
                <div class="auto-sub" id="apiAuthHint">Accept automated audio &amp; TTS call requests from external servers.</div>
              </div>
              <label class="switch">
                <input type="checkbox" id="apiEnabledToggle" checked onchange="toggleApiEnabled()" />
                <span class="slider"></span>
              </label>
            </div>
            <div class="endpoint-list">
              <div class="endpoint-row"><span><span class="method-tag">POST</span>/api/v1/calls/text</span><span style="color:var(--muted);">TTS JSON</span></div>
              <div class="endpoint-row"><span><span class="method-tag">POST</span>/api/v1/calls/audio</span><span style="color:var(--muted);">File / URL</span></div>
              <div class="endpoint-row"><span><span class="method-tag">GET</span>/api/v1/calls/:jobId</span><span style="color:var(--muted);">Live Status</span></div>
              <div class="endpoint-row"><span><span class="method-tag">DEL</span>/api/v1/calls/:jobId</span><span style="color:var(--muted);">Cancel Job</span></div>
            </div>
          </div>

          <div class="card">
            <div class="section-title">Outgoing &amp; API Call Log (Last 15 events)</div>
            <div id="outgoingLogBox" class="mini-log">Waiting for outgoing or API call events...</div>
          </div>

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

    <!-- Multi-Number Contact Selection Bottom Sheet -->
    <div id="multiNumSheet" class="sheet-backdrop hidden" onclick="if (event.target === this) closeMultiNumSheet()">
      <div class="bottom-sheet" role="dialog" aria-modal="true" aria-labelledby="sheetTitle">
        <div class="sheet-handle"></div>
        <div id="sheetTitle" class="sheet-title">Choose Number</div>
        <div id="sheetSub" class="sheet-sub">This contact has multiple phone numbers. Tap to add:</div>
        <div id="sheetList" class="sheet-list"></div>
        <button type="button" class="btn-secondary" onclick="closeMultiNumSheet()" style="margin-top:12px;">Done</button>
      </div>
    </div>
  </div>

  <script>
    const SERVER_PIN_REQUIRED = ${Boolean(DASHBOARD_PIN)};
    const PIN_STORAGE_KEY = 'meena_voice_pin_token';
    const PIN_LENGTH = 6;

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
    let lastActiveApiAudioVersion = 0;
    let lastCustomInVersion = 0;
    let lastQrVersion = 0;
    let lastCallExpiresAt = null;
    let toggleLockUntil = 0;
    let apiToggleLockUntil = 0;
    let settingsHydrated = false;
    let pollTimer = null;
    let toastTimer = null;
    let deferredInstallPrompt = null;
    let wasRunningCampaign = false;

    // 6-Digit PIN Lock Screen Runtime State
    let pinInputBuffer = '';
    let isVerifyingPin = false;
    let isDashboardUnlocked = !SERVER_PIN_REQUIRED;
    let pinCooldownTimer = null;
    let pinCooldownUntil = 0;

    // Selected outgoing recipients [{ number: '919876543210', name: 'Ravi' }]
    const selectedRecipients = [];
    let pendingMultiContacts = [];

    // Subtle Mobile Haptic Feedback Helper (Android Chrome; safe no-op on iOS/Desktop)
    function haptic(pattern = 10) {
      try {
        if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
          navigator.vibrate(pattern);
        }
      } catch {}
    }

    // LocalStorage PIN Token Helpers (Zero-friction seamless auto-login)
    function getStoredPinToken() {
      try {
        return localStorage.getItem(PIN_STORAGE_KEY) || '';
      } catch {
        return '';
      }
    }

    function setStoredPinToken(token) {
      try {
        if (token) localStorage.setItem(PIN_STORAGE_KEY, token);
        else localStorage.removeItem(PIN_STORAGE_KEY);
      } catch {}
    }

    function withAuthQuery(url) {
      const token = getStoredPinToken();
      if (!token) return url;
      return url + (url.includes('?') ? '&' : '?') + 'token=' + encodeURIComponent(token);
    }

    // Authenticated fetch wrapper — injects X-Dashboard-Token silently in the background
    async function authFetch(url, options = {}) {
      const token = getStoredPinToken();
      const headers = new Headers(options.headers || {});
      if (token) headers.set('X-Dashboard-Token', token);
      const res = await fetch(url, { ...options, headers });
      if (res.status === 401 && SERVER_PIN_REQUIRED) {
        handleAuthExpired();
      }
      return res;
    }

    function renderPinDots(isError = false) {
      const dots = document.querySelectorAll('#pinDots .pin-dot');
      dots.forEach((dot, idx) => {
        dot.classList.toggle('filled', !isError && idx < pinInputBuffer.length);
        dot.classList.toggle('error', isError);
      });
    }

    function setPinMessage(msg = '', isInfo = false) {
      const el = document.getElementById('pinMsg');
      if (!el) return;
      el.textContent = msg;
      el.className = 'pin-msg' + (isInfo ? ' info' : '');
    }

    function showPinOverlay(message = '') {
      isDashboardUnlocked = false;
      isVerifyingPin = false;
      if (pollTimer) {
        clearTimeout(pollTimer);
        pollTimer = null;
      }
      lastAudioVersion = 0;
      lastCustomInVersion = 0;
      lastActiveApiAudioVersion = 0;
      pinInputBuffer = '';
      renderPinDots(false);
      setPinMessage(message, false);
      document.getElementById('pinOverlay').classList.remove('hidden');
      document.getElementById('lockBtn').classList.add('hidden');
    }

    function hidePinOverlay() {
      isDashboardUnlocked = true;
      pinInputBuffer = '';
      renderPinDots(false);
      setPinMessage('', false);
      document.getElementById('pinOverlay').classList.add('hidden');
      if (SERVER_PIN_REQUIRED) {
        document.getElementById('lockBtn').classList.remove('hidden');
      }
    }

    function handleAuthExpired() {
      setStoredPinToken('');
      showPinOverlay('Session expired. Enter PIN to unlock.');
    }

    function lockApp() {
      if (!SERVER_PIN_REQUIRED) return;
      haptic([20, 35, 20]);
      setStoredPinToken('');
      showPinOverlay('');
    }

    function startPinCooldown(seconds) {
      if (pinCooldownTimer) clearInterval(pinCooldownTimer);
      pinCooldownUntil = Date.now() + seconds * 1000;
      let rem = seconds;
      setPinMessage(\`Too many wrong attempts. Try again in \${rem}s.\`, false);
      pinCooldownTimer = setInterval(() => {
        rem -= 1;
        if (rem <= 0) {
          clearInterval(pinCooldownTimer);
          pinCooldownTimer = null;
          pinCooldownUntil = 0;
          setPinMessage('', false);
        } else {
          setPinMessage(\`Too many wrong attempts. Try again in \${rem}s.\`, false);
        }
      }, 1000);
    }

    function pinPress(digit) {
      if (Date.now() < pinCooldownUntil) {
        haptic([25, 40, 25]);
        return;
      }
      if (isVerifyingPin || pinInputBuffer.length >= PIN_LENGTH) return;
      haptic(12);
      pinInputBuffer += String(digit);
      setPinMessage('', false);
      renderPinDots(false);
      if (pinInputBuffer.length === PIN_LENGTH) {
        submitPinBuffer();
      }
    }

    function pinBackspace() {
      if (isVerifyingPin || pinInputBuffer.length === 0) return;
      haptic(8);
      pinInputBuffer = pinInputBuffer.slice(0, -1);
      renderPinDots(false);
    }

    function pinClear() {
      if (isVerifyingPin || pinInputBuffer.length === 0) return;
      haptic(10);
      pinInputBuffer = '';
      setPinMessage('', false);
      renderPinDots(false);
    }

    async function submitPinBuffer() {
      if (isVerifyingPin) return;
      isVerifyingPin = true;
      const attempt = pinInputBuffer;
      setPinMessage('Verifying...', true);

      try {
        const res = await fetch('/api/auth/verify-pin', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ pin: attempt }),
        });
        const data = await res.json();

        if (res.ok && data.ok) {
          if (data.token) setStoredPinToken(data.token);
          isVerifyingPin = false;
          haptic([15, 35, 25]);
          hidePinOverlay();
          pollStatus();
          return;
        }

        // Wrong PIN or rate-limited: vibrate + red shake + auto-clear
        haptic([40, 50, 40, 50, 40]);
        renderPinDots(true);
        const dotsWrap = document.getElementById('pinDots');
        dotsWrap.classList.remove('shake');
        void dotsWrap.offsetWidth;
        dotsWrap.classList.add('shake');

        if (res.status === 429 && data.retryAfterSec) {
          startPinCooldown(data.retryAfterSec);
        } else {
          setPinMessage(data.error || 'Incorrect PIN.', false);
        }

        setTimeout(() => {
          pinInputBuffer = '';
          renderPinDots(false);
          dotsWrap.classList.remove('shake');
          isVerifyingPin = false;
        }, 420);
        return;
      } catch {
        haptic([35, 50, 35]);
        setPinMessage('Network error. Try again.', false);
        pinInputBuffer = '';
        renderPinDots(false);
      }
      isVerifyingPin = false;
    }

    // Physical keyboard support when PIN lock screen is active
    document.addEventListener('keydown', (e) => {
      const overlay = document.getElementById('pinOverlay');
      if (!overlay || overlay.classList.contains('hidden')) return;
      if (e.key >= '0' && e.key <= '9') {
        e.preventDefault();
        pinPress(e.key);
      } else if (e.key === 'Backspace') {
        e.preventDefault();
        pinBackspace();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        pinClear();
      }
    });

    // Seamless startup auth check: zero PIN flash when localStorage already has a valid token
    async function bootstrapDashboardAuth() {
      if (!SERVER_PIN_REQUIRED) {
        hidePinOverlay();
        pollStatus();
        return;
      }

      const savedToken = getStoredPinToken();
      if (!savedToken) {
        showPinOverlay('');
        return;
      }

      // Token exists in localStorage: stay unlocked seamlessly and verify silently in background
      hidePinOverlay();
      try {
        const res = await fetch('/api/auth/check', {
          headers: { 'X-Dashboard-Token': savedToken },
        });
        const data = await res.json();
        if (data && data.pinRequired && !data.authenticated) {
          setStoredPinToken('');
          showPinOverlay('PIN changed on server. Enter new PIN.');
          return;
        }
      } catch {}
      pollStatus();
    }

    // Register PWA Service Worker & Capture Install Prompt
    if ('serviceWorker' in navigator) {
      window.addEventListener('load', () => {
        navigator.serviceWorker.register('/sw.js').catch(() => {});
      });
    }

    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      deferredInstallPrompt = e;
      const btn = document.getElementById('installBtn');
      if (btn) btn.classList.remove('hidden');
    });

    window.addEventListener('appinstalled', () => {
      deferredInstallPrompt = null;
      const btn = document.getElementById('installBtn');
      if (btn) btn.classList.add('hidden');
      haptic([15, 40, 25]);
      showToast('Meena Voice installed on your home screen.', true);
    });

    async function installPWA() {
      if (!deferredInstallPrompt) return;
      haptic(12);
      deferredInstallPrompt.prompt();
      try {
        const choice = await deferredInstallPrompt.userChoice;
        if (choice && choice.outcome === 'accepted') {
          haptic([15, 40, 25]);
        }
      } catch {}
      deferredInstallPrompt = null;
      document.getElementById('installBtn').classList.add('hidden');
    }

    // Show Native Contact Picker button only when supported by the browser (Android Chrome/Edge)
    const supportsContactPicker = 'contacts' in navigator && 'ContactsManager' in window;
    if (supportsContactPicker) {
      document.getElementById('pickContactBtn').classList.remove('hidden');
    }

    function normalizeSinglePhone(raw) {
      let d = String(raw || '').replace(/\\D/g, '');
      if (d.length === 11 && d.startsWith('0')) d = d.slice(1);
      if (d.length === 10) return '91' + d;
      if (d.length === 12 && d.startsWith('91')) return d;
      if (d.length >= 11 && d.length <= 15) return d;
      return null;
    }

    function formatDisplayPhone(num) {
      const s = String(num || '');
      if (s.length === 12 && s.startsWith('91')) {
        return '+91 ' + s.slice(2, 7) + ' ' + s.slice(7);
      }
      return '+' + s;
    }

    function addRecipient(rawPhone, name = '') {
      const normalized = normalizeSinglePhone(rawPhone);
      if (!normalized) return false;
      const existing = selectedRecipients.find((r) => r.number === normalized);
      if (existing) {
        if (name && !existing.name) {
          existing.name = name.trim().slice(0, 40);
          renderRecipients();
        }
        return false;
      }
      selectedRecipients.push({
        number: normalized,
        name: String(name || '').trim().slice(0, 40),
      });
      return true;
    }

    function removeRecipient(number) {
      const idx = selectedRecipients.findIndex((r) => r.number === number);
      if (idx >= 0) {
        selectedRecipients.splice(idx, 1);
        haptic(10);
        renderRecipients();
      }
    }

    function clearAllRecipients() {
      if (selectedRecipients.length === 0) return;
      selectedRecipients.length = 0;
      document.getElementById('phoneInput').value = '';
      document.getElementById('phone').value = '';
      haptic([25, 40, 25]);
      renderRecipients();
    }

    function renderRecipients() {
      const container = document.getElementById('recipientChips');
      const countEl = document.getElementById('phoneCount');
      const pillEl = document.getElementById('phoneCountPill');
      const clearBtn = document.getElementById('clearRecipientsBtn');

      const typedCandidate = normalizeSinglePhone(document.getElementById('phoneInput').value);
      const extraTyped =
        typedCandidate && !selectedRecipients.some((r) => r.number === typedCandidate) ? 1 : 0;
      const totalCount = selectedRecipients.length + extraTyped;

      countEl.textContent = totalCount;
      pillEl.classList.toggle('has-items', totalCount > 0);
      clearBtn.classList.toggle('hidden', selectedRecipients.length === 0);

      container.innerHTML = '';
      if (selectedRecipients.length === 0) {
        container.classList.add('hidden');
        return;
      }

      container.classList.remove('hidden');
      for (const item of selectedRecipients) {
        const chip = document.createElement('div');
        chip.className = 'contact-chip';

        const avatar = document.createElement('div');
        avatar.className = 'chip-avatar';
        avatar.textContent = item.name ? item.name.charAt(0).toUpperCase() : '#';

        const info = document.createElement('div');
        info.className = 'chip-info';

        if (item.name) {
          const nameEl = document.createElement('span');
          nameEl.className = 'chip-name';
          nameEl.textContent = item.name;
          info.appendChild(nameEl);
        }

        const numEl = document.createElement('span');
        numEl.className = 'chip-num' + (item.name ? '' : ' primary');
        numEl.textContent = formatDisplayPhone(item.number);
        info.appendChild(numEl);

        const rmBtn = document.createElement('button');
        rmBtn.type = 'button';
        rmBtn.className = 'chip-remove';
        rmBtn.setAttribute('aria-label', 'Remove ' + (item.name || item.number));
        rmBtn.textContent = '×';
        rmBtn.onclick = () => removeRecipient(item.number);

        chip.appendChild(avatar);
        chip.appendChild(info);
        chip.appendChild(rmBtn);
        container.appendChild(chip);
      }
    }

    function addTypedRecipient() {
      const input = document.getElementById('phoneInput');
      const raw = input.value.trim();
      if (!raw) {
        input.focus();
        return;
      }

      // Support pasting multiple numbers directly into the single-line input
      const tokens = raw.split(/[\\n,;]+/).map((s) => s.trim()).filter(Boolean);
      let added = 0;
      for (const t of tokens) {
        if (addRecipient(t)) added += 1;
      }

      if (added > 0) {
        input.value = '';
        haptic(12);
        renderRecipients();
      } else {
        const alreadyExists = tokens.some((t) => {
          const n = normalizeSinglePhone(t);
          return n && selectedRecipients.some((r) => r.number === n);
        });
        haptic([30, 50, 30]);
        showToast(alreadyExists ? 'Number is already in your list.' : 'Enter a valid 10-digit phone number.');
      }
    }

    function toggleBulkPaste(forceState) {
      const drawer = document.getElementById('bulkDrawer');
      const open = typeof forceState === 'boolean' ? forceState : drawer.classList.contains('hidden');
      drawer.classList.toggle('hidden', !open);
      haptic(10);
      if (open) document.getElementById('phone').focus();
    }

    function importBulkNumbers() {
      const box = document.getElementById('phone');
      const raw = box.value.trim();
      if (!raw) return showToast('Paste at least one phone number first.');
      const tokens = raw.split(/[\\n,;]+/).map((s) => s.trim()).filter(Boolean);
      let added = 0;
      for (const t of tokens) {
        if (addRecipient(t)) added += 1;
      }
      if (added > 0) {
        box.value = '';
        toggleBulkPaste(false);
        haptic([15, 40, 25]);
        renderRecipients();
        showToast(\`Added \${added} recipient(s) to list.\`, true);
      } else {
        haptic([30, 50, 30]);
        showToast('No new valid phone numbers found.');
      }
    }

    function openNextMultiNumSheet() {
      const sheet = document.getElementById('multiNumSheet');
      if (pendingMultiContacts.length === 0) {
        sheet.classList.add('hidden');
        return;
      }
      const next = pendingMultiContacts.shift();
      document.getElementById('sheetTitle').textContent = next.name || 'Select Number';
      document.getElementById('sheetSub').textContent =
        'This contact has multiple numbers. Tap the one(s) you want to add:';

      const list = document.getElementById('sheetList');
      list.innerHTML = '';
      for (const num of next.numbers) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'sheet-option';
        const left = document.createElement('span');
        left.textContent = formatDisplayPhone(num);
        const tag = document.createElement('span');
        tag.className = 'add-tag';
        tag.textContent = selectedRecipients.some((r) => r.number === num) ? 'Added' : '+ Add';
        btn.appendChild(left);
        btn.appendChild(tag);
        btn.onclick = () => {
          if (addRecipient(num, next.name)) {
            haptic(12);
            tag.textContent = 'Added';
            renderRecipients();
          }
        };
        list.appendChild(btn);
      }
      sheet.classList.remove('hidden');
    }

    function closeMultiNumSheet() {
      haptic(10);
      if (pendingMultiContacts.length > 0) {
        openNextMultiNumSheet();
      } else {
        document.getElementById('multiNumSheet').classList.add('hidden');
      }
    }

    async function pickMobileContacts() {
      if (!supportsContactPicker) {
        return showToast('Contact Picker is only supported in Chrome/Edge on Android.');
      }
      haptic(10);
      try {
        const picked = await navigator.contacts.select(['name', 'tel'], { multiple: true });
        if (!Array.isArray(picked) || picked.length === 0) return;

        let addedCount = 0;
        pendingMultiContacts = [];

        for (const c of picked) {
          const contactName = Array.isArray(c.name) && c.name[0] ? String(c.name[0]).trim() : '';
          const rawTels = Array.isArray(c.tel) ? c.tel : [];
          const uniqueNums = [];
          for (const t of rawTels) {
            const norm = normalizeSinglePhone(t);
            if (norm && !uniqueNums.includes(norm)) uniqueNums.push(norm);
          }
          if (uniqueNums.length === 1) {
            if (addRecipient(uniqueNums[0], contactName)) addedCount += 1;
          } else if (uniqueNums.length > 1) {
            pendingMultiContacts.push({ name: contactName, numbers: uniqueNums });
          }
        }

        renderRecipients();
        if (addedCount > 0) {
          haptic([15, 40, 25]);
          showToast(\`Added \${addedCount} contact(s) from phonebook.\`, true);
        }
        if (pendingMultiContacts.length > 0) {
          openNextMultiNumSheet();
        }
      } catch (err) {
        if (err && err.name !== 'AbortError') {
          showToast('Could not open contacts: ' + err.message);
        }
      }
    }

    document.getElementById('phoneInput').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        addTypedRecipient();
      }
    });

    document.getElementById('phoneInput').addEventListener('input', () => {
      renderRecipients();
    });

    function switchAppTab(tab) {
      activeAppTab = tab;
      haptic(10);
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
      if (!isOk) haptic([30, 50, 30]);
      if (toastTimer) clearTimeout(toastTimer);
      toastTimer = setTimeout(() => box.classList.add('hidden'), 5000);
    }

    function switchOutgoingTab(mode) {
      outgoingMode = mode;
      haptic(10);
      document.getElementById('outTabTts').classList.toggle('active', mode === 'tts');
      document.getElementById('outTabUpload').classList.toggle('active', mode === 'upload');
      document.getElementById('outTtsPane').classList.toggle('hidden', mode !== 'tts');
      document.getElementById('outUploadPane').classList.toggle('hidden', mode !== 'upload');
    }

    function switchIncomingCustomTab(mode) {
      incomingCustomMode = mode;
      haptic(10);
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
      haptic(10);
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
      haptic(10);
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
      haptic(10);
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

    function updateAutoAnswerBadge(enabled) {
      const badge = document.getElementById('autoStatusBadge');
      if (!badge) return;
      badge.className = 'badge ' + (enabled ? 'badge-ok' : 'badge-muted');
      badge.innerHTML = '<span class="dot"></span>' + (enabled ? 'Auto-Answer ON' : 'Auto-Answer OFF');
    }

    function updateApiBadge(enabled) {
      const badge = document.getElementById('apiStatusBadge');
      if (!badge) return;
      badge.className = 'badge ' + (enabled ? 'badge-api' : 'badge-muted');
      badge.innerHTML = '<span class="dot"></span>' + (enabled ? 'API ON' : 'API PAUSED');
    }

    async function toggleAutoAnswer() {
      haptic(12);
      toggleLockUntil = Date.now() + 2500;
      const enabled = document.getElementById('autoAnswerToggle').checked;
      updateAutoAnswerBadge(enabled);
      await authFetch('/api/toggle-auto-answer', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled }),
      });
    }

    async function toggleApiEnabled() {
      haptic(12);
      apiToggleLockUntil = Date.now() + 2500;
      const enabled = document.getElementById('apiEnabledToggle').checked;
      updateApiBadge(enabled);
      await authFetch('/api/toggle-api', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled }),
      });
      showToast(enabled ? 'External Server API enabled.' : 'External Server API paused.', true);
    }

    async function uploadOutgoingAudio() {
      const input = document.getElementById('outAudioFile');
      const file = input.files && input.files[0];
      if (!file) return showToast('Please tap to select an audio file first.');
      if (file.size > 15 * 1024 * 1024) return showToast('File exceeds 15 MB limit.');

      haptic(10);
      const btn = document.getElementById('uploadOutBtn');
      btn.disabled = true;
      btn.textContent = 'Streaming & Compressing...';

      try {
        const res = await authFetch('/api/upload-audio', {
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
        player.src = withAuthQuery(data.audioUrl);
        player.load();
        document.getElementById('previewLabel').textContent = data.audioSourceLabel;
        document.getElementById('previewBox').classList.remove('hidden');
        haptic([15, 40, 25]);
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

      haptic(10);
      const btn = document.getElementById('inUploadBtn');
      btn.disabled = true;
      btn.textContent = 'Streaming & Compressing...';

      try {
        const res = await authFetch('/api/upload-custom-incoming', {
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
          inPlayer.src = withAuthQuery('/api/custom-incoming-audio?v=' + data.customIncomingVersion);
          inPlayer.load();
          document.getElementById('inPreviewLabel').textContent = data.customIncomingLabel || 'Custom Incoming Audio Ready';
          document.getElementById('inPreviewBox').classList.remove('hidden');
        }
        haptic([15, 40, 25]);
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
      haptic(10);
      const btn = document.getElementById('saveIncomingBtn');
      btn.disabled = true;
      btn.textContent = 'Saving...';
      try {
        const res = await authFetch('/api/incoming-settings', {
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
          inPlayer.src = withAuthQuery('/api/custom-incoming-audio?v=' + data.customIncomingVersion);
          inPlayer.load();
          document.getElementById('inPreviewLabel').textContent = data.customIncomingLabel || 'Custom Incoming Audio Ready';
          document.getElementById('inPreviewBox').classList.remove('hidden');
        }
        haptic([15, 40, 25]);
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

      haptic(10);
      const btn = document.getElementById('genBtn');
      btn.disabled = true;
      btn.textContent = 'Generating Audio...';

      try {
        const res = await authFetch('/api/generate-audio', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text, engine, voice }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Failed to generate audio');

        const player = document.getElementById('audioPlayer');
        player.src = withAuthQuery(data.audioUrl);
        player.load();
        document.getElementById('previewLabel').textContent = data.audioSourceLabel || 'Audio Ready — Preview before calling';
        document.getElementById('previewBox').classList.remove('hidden');
        haptic([15, 40, 25]);
        showToast('Audio generated and ready to preview.', true);
      } catch (err) {
        showToast(err.message);
      } finally {
        btn.disabled = false;
        btn.textContent = 'Generate Audio & Preview';
      }
    }

    async function startCalls() {
      // Auto-include any typed number in phoneInput or bulk textarea seamlessly
      const typedRaw = document.getElementById('phoneInput').value.trim();
      if (typedRaw) {
        for (const t of typedRaw.split(/[\\n,;]+/)) {
          addRecipient(t);
        }
        document.getElementById('phoneInput').value = '';
      }
      const bulkRaw = document.getElementById('phone').value.trim();
      if (bulkRaw) {
        for (const t of bulkRaw.split(/[\\n,;]+/)) {
          addRecipient(t);
        }
        document.getElementById('phone').value = '';
      }
      renderRecipients();

      const phone = selectedRecipients.map((r) => r.number).join(',');
      const repeatCount = document.getElementById('repeatCount').value;
      const delayValue = document.getElementById('delayValue').value;
      const delayUnit = document.getElementById('delayUnit').value;

      const res = await authFetch('/api/start-calls', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone, repeatCount, delayValue, delayUnit }),
      });
      const data = await res.json();
      if (!res.ok) {
        showToast(data.error || 'Could not start calls');
      } else {
        haptic([15, 40, 25]);
        if (data.queued) {
          showToast(\`Added to queue (position #\${data.queuePosition}). Will start automatically.\`, true);
        }
      }
      pollStatus();
    }

    async function cancelCalls() {
      haptic([30, 50, 30]);
      await authFetch('/api/cancel-calls', { method: 'POST' });
      pollStatus();
    }

    async function logoutWA() {
      if (!confirm('Disconnect WhatsApp and generate a new QR code?')) return;
      haptic([25, 40, 25]);
      await authFetch('/api/logout', { method: 'POST' });
      lastQrVersion = 0;
      document.getElementById('qrImg').classList.add('hidden');
      document.getElementById('qrMsg').textContent = 'Waiting for WhatsApp QR code...';
      pollStatus();
    }

    function renderLiveJobCard(campaign) {
      const card = document.getElementById('liveJobCard');
      const info = campaign && campaign.running ? campaign.activeJobInfo : null;
      if (!info) {
        card.classList.add('hidden');
        lastActiveApiAudioVersion = 0;
        return;
      }

      const isApi = info.source === 'api';
      card.className = 'live-job-card' + (isApi ? '' : ' manual');

      const srcBadge = document.getElementById('liveJobSourceBadge');
      srcBadge.className = 'badge ' + (isApi ? 'badge-api' : 'badge-ok');
      const labelText = isApi
        ? info.callerTag
          ? \`API • \${info.callerTag}\`
          : 'API Call'
        : 'Manual Call';
      srcBadge.innerHTML = '';
      const dot = document.createElement('span');
      dot.className = 'dot';
      srcBadge.appendChild(dot);
      srcBadge.appendChild(document.createTextNode(labelText));

      const qBadge = document.getElementById('liveJobQueueBadge');
      const qLen = Number(campaign.queueLength) || 0;
      if (qLen > 0) {
        qBadge.textContent = \`+\${qLen} in queue\`;
        qBadge.classList.remove('hidden');
      } else {
        qBadge.classList.add('hidden');
      }

      const phoneEl = document.getElementById('liveJobPhone');
      const progressStr = campaign.totalCalls
        ? \` (Call \${campaign.currentCall || 1} of \${campaign.totalCalls})\`
        : '';
      phoneEl.textContent = (info.currentPhone || 'Preparing...') + progressStr;

      const metaEl = document.getElementById('liveJobMeta');
      metaEl.innerHTML = '';
      const pills = [
        info.audioLabel,
        \`Repeat: \${info.repeatCount}x\`,
        \`Delay: \${info.delayLabel}\`,
        \`Ring: \${info.ringTimeoutSec}s\`,
      ];
      if (info.followUpOnMissed) pills.push('Missed Follow-Up');
      if (info.followUpOnAnswered) pills.push('Answered Follow-Up');

      for (const p of pills) {
        if (!p) continue;
        const span = document.createElement('span');
        span.className = 'meta-pill';
        span.textContent = p;
        metaEl.appendChild(span);
      }

      const textEl = document.getElementById('liveJobText');
      if (info.textPreview) {
        textEl.textContent = info.textPreview;
        textEl.classList.remove('hidden');
      } else {
        textEl.classList.add('hidden');
      }

      const audioWrap = document.getElementById('liveJobAudioWrap');
      if (isApi && info.audioReady && info.audioVersion) {
        if (info.audioVersion !== lastActiveApiAudioVersion) {
          lastActiveApiAudioVersion = info.audioVersion;
          const p = document.getElementById('liveJobAudioPlayer');
          p.src = withAuthQuery('/api/active-call-audio?v=' + info.audioVersion);
          p.load();
          document.getElementById('liveJobAudioLabel').textContent = 'API Call Audio — ' + info.audioLabel;
        }
        audioWrap.classList.remove('hidden');
      } else {
        audioWrap.classList.add('hidden');
      }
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
      if (document.hidden || !isDashboardUnlocked) return;
      pollTimer = setTimeout(pollStatus, isActive ? 2000 : 4500);
    }

    async function pollStatus() {
      if (!isDashboardUnlocked) return;
      let isActive = false;
      try {
        const url = '/api/status?qrv=' + lastQrVersion + (settingsHydrated ? '' : '&hydrate=1');
        const res = await authFetch(url);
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
          if (typeof s.apiEnabled === 'boolean') {
            document.getElementById('apiEnabledToggle').checked = s.apiEnabled;
            updateApiBadge(s.apiEnabled);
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
        if (Date.now() > apiToggleLockUntil && typeof data.apiEnabled === 'boolean') {
          document.getElementById('apiEnabledToggle').checked = data.apiEnabled;
          updateApiBadge(data.apiEnabled);
        }
        document.getElementById('apiAuthHint').textContent = data.apiKeyConfigured
          ? 'API Key protection is active (X-API-Key / Bearer token required).'
          : 'Set API_KEY in Render environment variables to require authentication.';

        document.getElementById('lastIncomingText').textContent = data.lastIncomingInfo;

        const logBox = document.getElementById('incomingLogBox');
        if (Array.isArray(data.incomingLog) && data.incomingLog.length > 0) {
          logBox.textContent = data.incomingLog.join('\\n');
        }

        const outLogBox = document.getElementById('outgoingLogBox');
        if (Array.isArray(data.outgoingLog) && data.outgoingLog.length > 0) {
          outLogBox.textContent = data.outgoingLog.join('\\n');
        }

        if (data.customIncomingReady && data.customIncomingVersion && data.customIncomingVersion !== lastCustomInVersion) {
          lastCustomInVersion = data.customIncomingVersion;
          const inPlayer = document.getElementById('inAudioPlayer');
          inPlayer.src = withAuthQuery('/api/custom-incoming-audio?v=' + data.customIncomingVersion);
          document.getElementById('inPreviewLabel').textContent = data.customIncomingLabel || 'Custom Incoming Audio Ready';
          document.getElementById('inPreviewBox').classList.remove('hidden');
        }

        if (data.audioReady && data.audioVersion !== lastAudioVersion) {
          lastAudioVersion = data.audioVersion;
          const player = document.getElementById('audioPlayer');
          player.src = withAuthQuery('/api/audio?v=' + data.audioVersion);
          document.getElementById('previewLabel').textContent = data.audioSourceLabel || 'Audio Ready — Preview before calling';
          document.getElementById('previewBox').classList.remove('hidden');
        }

        const running = data.campaign.running;
        const isApiRunning = running && data.campaign.source === 'api';
        if (wasRunningCampaign && !running && data.campaign.statusText && data.campaign.statusText.includes('Completed')) {
          haptic([15, 40, 25]);
        }
        wasRunningCampaign = running;
        if (running || (data.campaign.queueLength || 0) > 0) isActive = true;
        nextCallTimestamp = data.campaign.nextCallAt;
        document.getElementById('statusText').textContent = data.campaign.statusText;
        const statusBox = document.getElementById('statusBox');
        statusBox.className = 'status-box' + (isApiRunning ? ' active-api' : running ? ' active' : '');

        const callBtn = document.getElementById('callBtn');
        callBtn.disabled = false;
        callBtn.textContent = isApiRunning
          ? 'Add to Queue (API Call Active)'
          : running
          ? 'Add to Queue (Call Active)'
          : 'Start Calling';

        document.getElementById('genBtn').disabled = running && !isApiRunning;
        document.getElementById('uploadOutBtn').disabled = running && !isApiRunning;
        document.getElementById('cancelBtn').classList.toggle('hidden', !running);

        renderLiveJobCard(data.campaign);

        // Render 5-minute Last Called Contact Status Card
        const lc = data.lastCallSummary;
        const lcCard = document.getElementById('lastCallCard');
        if (lc && lc.expiresAt > Date.now()) {
          lastCallExpiresAt = lc.expiresAt;
          document.getElementById('lastCallPhone').textContent = lc.phone;
          const srcChip = document.getElementById('lastCallSourceChip');
          const isApiLast = lc.source === 'api';
          srcChip.className = 'source-chip ' + (isApiLast ? 'api' : 'ui');
          srcChip.textContent = isApiLast
            ? lc.callerTag
              ? \`API • \${lc.callerTag}\`
              : 'API'
            : 'Manual';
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
      if (!document.hidden && isDashboardUnlocked) pollStatus();
    });

    bootstrapDashboardAuth();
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

  cancelActiveCampaign(true);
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
  // Sequentially pre-warm all 10 Tamil incoming greetings in /tmp (zero RAM spike)
  prewarmIncomingCache();
  server = app.listen(PORT, HOST, () => {
    console.log(`Meena Marketing Voice running on http://${HOST}:${PORT}`);
    startWhatsApp();
  });
})();
