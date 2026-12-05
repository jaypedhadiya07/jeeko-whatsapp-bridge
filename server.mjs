import express from 'express';
import cors from 'cors';
import QRCode from 'qrcode';
import pino from 'pino';
import fs from 'fs';
import path from 'path';
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  Browsers
} from '@whiskeysockets/baileys';

const PORT = Number(process.env.PORT || 3131);
const AUTH_DIR = path.resolve('./auth_session');

const app = express();
app.use(cors({ origin: true }));
app.use(express.json({ limit: '35mb' }));

let sock = null;
let state = {
  status: 'disconnected', // disconnected | connecting | qr | connected
  connected: false,
  qrDataUrl: null,
  phone: '',
  name: '',
  lastError: null
};

function normalizeJid(rawPhone) {
  const digits = String(rawPhone || '').replace(/\D/g, '');
  if (digits.length < 10) return null;
  const full = digits.length === 10 ? `91${digits}` : digits;
  return `${full}@s.whatsapp.net`;
}

function dataUrlToBuffer(dataUrl) {
  const parts = String(dataUrl || '').split(',');
  if (parts.length < 2) return null;
  return Buffer.from(parts[1], 'base64');
}

async function startWhatsAppSocket() {
  if (sock) {
    try { sock.ev.removeAllListeners(); } catch (_) {}
  }
  state.status = 'connecting';
  state.connected = false;
  state.lastError = null;

  const { state: authState, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const { version } = await fetchLatestBaileysVersion();

  sock = makeWASocket({
    version,
    auth: authState,
    logger: pino({ level: 'silent' }),
    printQRInTerminal: false,
    browser: Browsers.ubuntu('Chrome'),
    syncFullHistory: false,
    markOnlineOnConnect: false
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;
    if (qr) {
      state.status = 'qr';
      state.connected = false;
      state.qrDataUrl = await QRCode.toDataURL(qr, { width: 280, margin: 2 });
      console.log('[StockPilot WA Bridge] New QR Code ready — scan from StockPilot Settings -> WhatsApp QR Link.');
    }
    if (connection === 'open') {
      state.status = 'connected';
      state.connected = true;
      state.qrDataUrl = null;
      const rawId = sock.user?.id || '';
      const num = rawId.split(':')[0].split('@')[0];
      state.phone = num ? `+${num}` : '';
      state.name = sock.user?.name || 'Admin WhatsApp';
      state.lastError = null;
      console.log(`[StockPilot WA Bridge] Connected as ${state.name} (${state.phone})`);
    }
    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode;
      state.connected = false;
      if (code === DisconnectReason.loggedOut) {
        state.status = 'disconnected';
        state.phone = '';
        state.name = '';
        state.qrDataUrl = null;
        fs.rmSync(AUTH_DIR, { recursive: true, force: true });
        console.log('[StockPilot WA Bridge] Logged out. Ready to generate a new QR code.');
      } else {
        state.status = 'connecting';
        console.log('[StockPilot WA Bridge] Connection closed, reconnecting...');
        setTimeout(() => startWhatsAppSocket().catch(() => {}), 2500);
      }
    }
  });
}

app.get('/', (_req, res) => {
  res.sendFile(path.resolve('./stockpilot-app.html'));
});

app.get('/api/status', (_req, res) => {
  res.json({ ok: true, ...state });
});

app.post('/api/connect', async (_req, res) => {
  try {
    await startWhatsAppSocket();
    res.json({ ok: true, ...state });
  } catch (err) {
    state.lastError = err?.message || 'Failed to start WhatsApp socket';
    res.status(500).json({ ok: false, error: state.lastError });
  }
});

app.post('/api/logout', async (_req, res) => {
  try {
    if (sock) {
      try { await sock.logout(); } catch (_) {}
      try { sock.end(); } catch (_) {}
      sock = null;
    }
    fs.rmSync(AUTH_DIR, { recursive: true, force: true });
    state = { status: 'disconnected', connected: false, qrDataUrl: null, phone: '', name: '', lastError: null };
    res.json({ ok: true, ...state });
  } catch (err) {
    res.status(500).json({ ok: false, error: err?.message || 'Logout failed' });
  }
});

app.post('/api/send-test', async (req, res) => {
  if (!sock || !state.connected) {
    return res.status(400).json({ ok: false, error: 'WhatsApp is not linked yet. Scan the QR code first.' });
  }
  const jid = normalizeJid(req.body?.to);
  if (!jid) return res.status(400).json({ ok: false, error: 'Invalid recipient phone number.' });
  try {
    const text = req.body?.text || 'JEEKO AGRI TECH — StockPilot WhatsApp QR Bridge connected successfully!';
    const sent = await sock.sendMessage(jid, { text });
    res.json({ ok: true, messageId: sent?.key?.id || 'sent', from: state.phone });
  } catch (err) {
    res.status(500).json({ ok: false, error: err?.message || 'Failed to send test message' });
  }
});

app.post('/api/send-delivery', async (req, res) => {
  if (!sock || !state.connected) {
    return res.status(400).json({ ok: false, error: 'Admin WhatsApp is not linked. Open Settings -> WhatsApp QR Link and scan QR.' });
  }
  const jid = normalizeJid(req.body?.to);
  if (!jid) return res.status(400).json({ ok: false, error: 'Invalid recipient phone number.' });

  try {
    const { caption, pdfBase64, pdfFilename, biltyPhotoDataUrl, goodsPhotoDataUrls } = req.body || {};
    let lastMsgId = null;

    if (biltyPhotoDataUrl) {
      const buf = dataUrlToBuffer(biltyPhotoDataUrl);
      if (buf) {
        const r = await sock.sendMessage(jid, { image: buf, caption: 'Bilty / LR Transport Receipt — JEEKO AGRI TECH' });
        lastMsgId = r?.key?.id || lastMsgId;
      }
    }

    if (Array.isArray(goodsPhotoDataUrls)) {
      for (let i = 0; i < goodsPhotoDataUrls.length; i++) {
        const buf = dataUrlToBuffer(goodsPhotoDataUrls[i]);
        if (buf) {
          const r = await sock.sendMessage(jid, { image: buf, caption: `Delivered Goods Photo #${i + 1} — JEEKO AGRI TECH` });
          lastMsgId = r?.key?.id || lastMsgId;
        }
      }
    }

    if (pdfBase64) {
      const pdfBuf = Buffer.from(String(pdfBase64), 'base64');
      const r = await sock.sendMessage(jid, {
        document: pdfBuf,
        mimetype: 'application/pdf',
        fileName: pdfFilename || 'JEEKO_AGRI_TECH_Bill.pdf',
        caption: caption || 'Official Bill PDF — JEEKO AGRI TECH'
      });
      lastMsgId = r?.key?.id || lastMsgId;
    } else if (caption) {
      const r = await sock.sendMessage(jid, { text: caption });
      lastMsgId = r?.key?.id || lastMsgId;
    }

    res.json({ ok: true, messageId: lastMsgId || 'sent', from: state.phone });
  } catch (err) {
    res.status(500).json({ ok: false, error: err?.message || 'WhatsApp send failed' });
  }
});

const HOST = process.env.HOST || '0.0.0.0';
app.listen(PORT, HOST, () => {
  console.log(`=========================================================`);
  console.log(` JEEKO AGRI TECH — WhatsApp QR Bridge running on :${PORT}`);
  console.log(` Open StockPilot -> Settings -> WhatsApp QR Link to scan!`);
  console.log(`=========================================================`);
  startWhatsAppSocket().catch((e) => console.error('Socket init error:', e));
});
