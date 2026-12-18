import dns from 'node:dns';
import fs from 'node:fs/promises';
import path from 'node:path';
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

// Prevent IPv6 WebSocket timeouts on cloud VMs
dns.setDefaultResultOrder('ipv4first');

// Prevent unhandled WebRTC / network errors from crashing PM2
process.on('unhandledRejection', (err) => {
  console.error('[Unhandled Rejection]', err?.message || err);
});
process.on('uncaughtException', (err) => {
  console.error('[Uncaught Exception]', err?.message || err);
});

const app = express();
app.use(express.json({ limit: '5mb' }));

const PORT = process.env.PORT || 3000;
const AUTH_DIR = path.resolve('./auth_info');
const AUDIO_PATH = path.resolve('./tts_output.mp3');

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

let sock = null;
let calls = null;
let latestQR = null;
let connectionStatus = 'connecting'; // connecting | waiting_for_qr | connected | disconnected
let isStartingWA = false;

// Incoming Auto-Answer State
let autoAnswerEnabled = true;
let lastIncomingInfo = 'No incoming calls answered yet.';

// Active runtime handles for outgoing call instant cancellation
let activeCall = null;
let activePlayer = null;
let activeDelayResolve = null;
let activeDelayTimer = null;

let audioReady = false;
let audioVersion = 0;

let campaignState = {
  running: false,
  cancelled: false,
  currentCall: 0,
  totalCalls: 0,
  nextCallAt: null,
  statusText: 'Idle — ready to generate audio and call.',
};

// 1. Escape XML special chars so Edge TTS SSML never breaks
function escapeXml(str) {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

// 2. Split long text (any length) cleanly on sentence/space boundaries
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

// 3. Generate MP3 via Microsoft Edge Neural TTS
async function generateEdgeTTS(text, voice) {
  const chunks = splitText(text, 800);
  const buffers = [];

  for (const chunk of chunks) {
    const safeChunk = escapeXml(chunk);
    const tts = new MsEdgeTTS({
      connectionTimeoutMs: 15000,
      synthesisTimeoutMs: 60000,
    });
    await tts.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
    const { audioStream } = tts.toStream(safeChunk);

    const chunkBuf = await new Promise((resolve, reject) => {
      const parts = [];
      audioStream.on('data', (d) => parts.push(Buffer.isBuffer(d) ? d : Buffer.from(d)));
      audioStream.on('end', () => resolve(Buffer.concat(parts)));
      audioStream.on('error', reject);
    });
    buffers.push(chunkBuf);
  }

  return Buffer.concat(buffers);
}

// 4. Generate MP3 via Google TTS
async function generateGoogleTTS(text, lang) {
  const results = await googleTTS.getAllAudioBase64(text, {
    lang,
    slow: false,
    host: 'https://translate.google.com',
    timeout: 15000,
  });
  return Buffer.concat(results.map((r) => Buffer.from(r.base64, 'base64')));
}

// 5. Handle Incoming Call: Answer -> Play Random Tamil Message & Voice -> Hang Up
async function handleIncomingCall(call) {
  if (!autoAnswerEnabled) return;

  const caller = (call.peerJid || call.from || 'Unknown').split('@')[0];
  const randomMsg =
    INCOMING_TAMIL_MESSAGES[Math.floor(Math.random() * INCOMING_TAMIL_MESSAGES.length)];
  const randomVoice =
    INCOMING_TAMIL_VOICES[Math.floor(Math.random() * INCOMING_TAMIL_VOICES.length)];

  const tempFile = path.resolve(`./incoming_${Date.now()}_${Math.floor(Math.random() * 1000)}.mp3`);
  let player = null;
  let cleaned = false;
  let safetyTimer = null;

  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    if (safetyTimer) clearTimeout(safetyTimer);
    try { player?.stop(); } catch {}
    await fs.unlink(tempFile).catch(() => {});
  };

  try {
    // Generate audio first (with Google Tamil fallback if Edge TTS fails)
    let mp3Buffer;
    let usedVoiceLabel = randomVoice.label;
    try {
      mp3Buffer = await generateEdgeTTS(randomMsg, randomVoice.voice);
    } catch {
      mp3Buffer = await generateGoogleTTS(randomMsg, 'ta');
      usedVoiceLabel = 'Google Tamil (Fallback)';
    }

    await fs.writeFile(tempFile, mp3Buffer);

    // Accept the incoming call
    await call.accept();
    lastIncomingInfo = `Answered +${caller} (${usedVoiceLabel}) at ${new Date().toLocaleTimeString('en-IN')}`;
    console.log(`[Incoming] ${lastIncomingInfo}`);

    player = createAudioPlayer();
    call.subscribe(player);

    let hasPlayed = false;
    const startPlayback = () => {
      if (hasPlayed || cleaned) return;
      hasPlayed = true;
      player.play(createAudioResource(tempFile));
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
    await cleanup();
  }
}

// 6. Start WhatsApp & Baileys VoIP
async function startWhatsApp() {
  if (isStartingWA) return;
  isStartingWA = true;

  try {
    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);

    sock = makeWASocket({
      auth: state,
      syncFullHistory: false,
      printQRInTerminal: false,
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
          latestQR = await QRCode.toDataURL(qr, { margin: 2, width: 260 });
          connectionStatus = 'waiting_for_qr';
        } catch (err) {
          console.error('[QR Error]', err.message);
        }
      }

      if (connection === 'open') {
        latestQR = null;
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
        }

        setTimeout(() => startWhatsApp(), 3000);
      }
    });
  } catch (err) {
    console.error('[WhatsApp Init Error]', err.message);
    setTimeout(() => startWhatsApp(), 5000);
  } finally {
    isStartingWA = false;
  }
}

// 7. Cancellable Delay Helper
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

// 8. Place Single Outgoing Call — Starts Audio ONLY When Answered
function placeSingleCall(jid, audioPath) {
  return new Promise(async (resolve) => {
    let finished = false;
    let hasPlayed = false;
    let ringTimeout = null;
    let maxCallTimeout = null;

    const cleanup = (reason) => {
      if (finished) return;
      finished = true;
      if (ringTimeout) clearTimeout(ringTimeout);
      if (maxCallTimeout) clearTimeout(maxCallTimeout);
      try { activePlayer?.stop(); } catch {}
      activePlayer = null;
      activeCall = null;
      resolve(reason);
    };

    try {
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
      cleanup(`error: ${err.message}`);
    }
  });
}

// 9. Instant Cancel Helper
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

// 10. API Endpoints
app.get('/api/status', (req, res) => {
  res.json({
    connectionStatus,
    qr: latestQR,
    audioReady,
    audioVersion,
    autoAnswerEnabled,
    lastIncomingInfo,
    campaign: campaignState,
  });
});

app.post('/api/toggle-auto-answer', (req, res) => {
  autoAnswerEnabled = Boolean(req.body.enabled);
  res.json({ ok: true, autoAnswerEnabled });
});

app.get('/api/audio', (req, res) => {
  if (!audioReady) return res.status(404).send('No audio generated yet.');
  res.setHeader('Content-Type', 'audio/mpeg');
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(AUDIO_PATH);
});

app.post('/api/logout', async (req, res) => {
  cancelActiveCampaign();
  try {
    await sock?.logout();
  } catch {}
  await fs.rm(AUTH_DIR, { recursive: true, force: true }).catch(() => {});
  connectionStatus = 'connecting';
  latestQR = null;
  res.json({ ok: true });
  setTimeout(() => startWhatsApp(), 1500);
});

app.post('/api/generate-audio', async (req, res) => {
  if (campaignState.running) {
    return res.status(400).json({ error: 'Cannot generate audio while calls are running.' });
  }

  const text = String(req.body.text || '').trim();
  const engine = req.body.engine || 'edge';
  const voice = req.body.voice || 'ta-IN-PallaviNeural';

  if (!text) {
    return res.status(400).json({ error: 'Please paste text before generating audio.' });
  }

  try {
    const mp3Buffer =
      engine === 'google'
        ? await generateGoogleTTS(text, voice.startsWith('en') ? 'en' : 'ta')
        : await generateEdgeTTS(text, voice);

    if (!mp3Buffer || mp3Buffer.length < 100) {
      throw new Error('TTS returned empty audio.');
    }

    await fs.writeFile(AUDIO_PATH, mp3Buffer);
    audioReady = true;
    audioVersion = Date.now();

    res.json({ ok: true, audioUrl: `/api/audio?v=${audioVersion}` });
  } catch (err) {
    console.error('[TTS Error]', err);
    res.status(500).json({ error: `TTS generation failed: ${err.message}` });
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
      if (campaignState.cancelled) break;

      campaignState.currentCall = i;
      campaignState.nextCallAt = null;
      campaignState.statusText = `Dialing call ${i} of ${repeatCount} (+${fullNumber})...`;

      await placeSingleCall(jid, AUDIO_PATH);

      if (i < repeatCount && !campaignState.cancelled) {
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

app.post('/api/cancel-calls', (req, res) => {
  cancelActiveCampaign();
  res.json({ ok: true });
});

// 11. Professional Dark Gray Web Dashboard
app.get('/', (req, res) => {
  res.send(`<!DOCTYPE html>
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
    }
    .header h1 { margin: 0; font-size: 1.15rem; font-weight: 600; letter-spacing: -0.01em; }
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
        <button id="logoutBtn" class="btn-link hidden" onclick="logoutWA()">Logout</button>
      </div>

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

        <div class="section-title">1. Outgoing Voice & Script</div>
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

        <label class="field-label">Message Text (Any length)</label>
        <textarea id="scriptText" placeholder="Paste your Tamil or English message here..."></textarea>
        <div class="meta"><span id="charCount">0</span> characters</div>

        <button id="genBtn" class="btn-secondary" onclick="generateAudio()">Generate Audio & Preview</button>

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
      if (!text) return alert('Please paste your text first.');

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
      } catch (err) {
        alert(err.message);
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
      if (!res.ok) alert(data.error || 'Could not start calls');
      pollStatus();
    }

    async function cancelCalls() {
      await fetch('/api/cancel-calls', { method: 'POST' });
      pollStatus();
    }

    async function logoutWA() {
      if (!confirm('Disconnect WhatsApp and generate a new QR code?')) return;
      await fetch('/api/logout', { method: 'POST' });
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

    async function pollStatus() {
      try {
        const res = await fetch('/api/status');
        const data = await res.json();

        const connected = data.connectionStatus === 'connected';
        document.getElementById('qrSection').classList.toggle('hidden', connected);
        document.getElementById('dashSection').classList.toggle('hidden', !connected);
        document.getElementById('logoutBtn').classList.toggle('hidden', !connected);

        if (!connected) {
          document.getElementById('connBadge').textContent = data.connectionStatus.replace(/_/g, ' ');
          if (data.qr) {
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
    }

    pollStatus();
    setInterval(pollStatus, 2000);
  </script>
</body>
</html>`);
});

app.listen(PORT, () => {
  console.log(`Dashboard running on port ${PORT}`);
  startWhatsApp();
});
