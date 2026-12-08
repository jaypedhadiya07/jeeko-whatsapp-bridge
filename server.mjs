import https from 'https';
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

// =========================================================================
// Permanent Cloud Session Persistence (Render Free Plan Auto-Restore)
// Zero extra npm packages — supports Upstash Redis REST or JSONBin.io
// =========================================================================
const UPSTASH_URL = String(process.env.UPSTASH_REDIS_REST_URL || '').trim().replace(/\/+$/, '');
const UPSTASH_TOKEN = String(process.env.UPSTASH_REDIS_REST_TOKEN || '').trim();
const JSONBIN_ID = String(process.env.JSONBIN_BIN_ID || '').trim();
const JSONBIN_KEY = String(process.env.JSONBIN_API_KEY || '').trim();
const CLOUD_SESSION_KEY = String(process.env.WA_CLOUD_SESSION_KEY || 'jeeko_nexus_wa_session_v1').trim();

const cloudSyncState = {
  provider: (UPSTASH_URL && UPSTASH_TOKEN) ? 'upstash' : ((JSONBIN_ID && JSONBIN_KEY) ? 'jsonbin' : 'local_only'),
  enabled: Boolean((UPSTASH_URL && UPSTASH_TOKEN) || (JSONBIN_ID && JSONBIN_KEY)),
  lastRestoredAt: null,
  lastBackedUpAt: null,
  lastError: null
};

function readAuthDirSnapshot() {
  if (!fs.existsSync(AUTH_DIR)) return null;
  const files = {};
  for (const name of fs.readdirSync(AUTH_DIR)) {
    const full = path.join(AUTH_DIR, name);
    try {
      if (fs.statSync(full).isFile() && name.endsWith('.json')) {
        files[name] = fs.readFileSync(full, 'utf8');
      }
    } catch (_) {}
  }
  return files['creds.json'] ? { version: 1, updatedAt: new Date().toISOString(), files } : null;
}

function writeAuthDirSnapshot(snap) {
  if (!snap || !snap.files || !snap.files['creds.json']) return false;
  fs.mkdirSync(AUTH_DIR, { recursive: true });
  for (const [name, content] of Object.entries(snap.files)) {
    if (!name || name.includes('..') || name.includes('/') || name.includes('\\')) continue;
    if (typeof content === 'string') {
      fs.writeFileSync(path.join(AUTH_DIR, name), content, 'utf8');
    }
  }
  return true;
}

async function restoreSessionFromCloud() {
  if (!cloudSyncState.enabled) return false;
  if (fs.existsSync(path.join(AUTH_DIR, 'creds.json'))) return true;
  try {
    let snap = null;
    if (cloudSyncState.provider === 'upstash') {
      const resp = await fetch(`${UPSTASH_URL}/get/${encodeURIComponent(CLOUD_SESSION_KEY)}`, {
        headers: { Authorization: `Bearer ${UPSTASH_TOKEN}` }
      });
      const json = await resp.json().catch(() => null);
      if (json && typeof json.result === 'string' && json.result.trim()) {
        snap = JSON.parse(json.result);
      }
    } else if (cloudSyncState.provider === 'jsonbin') {
      const resp = await fetch(`https://api.jsonbin.io/v3/b/${encodeURIComponent(JSONBIN_ID)}/latest`, {
        headers: { 'X-Master-Key': JSONBIN_KEY }
      });
      const json = await resp.json().catch(() => null);
      if (json && json.record && json.record.files) {
        snap = json.record;
      }
    }
    if (snap && writeAuthDirSnapshot(snap)) {
      cloudSyncState.lastRestoredAt = new Date().toISOString();
      cloudSyncState.lastError = null;
      console.log(`[Jeeko Nexus WA Bridge] Restored WhatsApp session from ${cloudSyncState.provider} (${Object.keys(snap.files).length} files).`);
      return true;
    }
  } catch (err) {
    cloudSyncState.lastError = err?.message || String(err);
    console.error('[Cloud Session Restore Error]', cloudSyncState.lastError);
  }
  return false;
}

let cloudBackupTimer = null;
async function backupSessionToCloudNow() {
  if (!cloudSyncState.enabled) return;
  const snap = readAuthDirSnapshot();
  if (!snap) return;
  try {
    if (cloudSyncState.provider === 'upstash') {
      const resp = await fetch(`${UPSTASH_URL}/set/${encodeURIComponent(CLOUD_SESSION_KEY)}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${UPSTASH_TOKEN}`,
          'Content-Type': 'text/plain; charset=utf-8'
        },
        body: JSON.stringify(snap)
      });
      if (!resp.ok) throw new Error(`Upstash HTTP ${resp.status}`);
    } else if (cloudSyncState.provider === 'jsonbin') {
      const resp = await fetch(`https://api.jsonbin.io/v3/b/${encodeURIComponent(JSONBIN_ID)}`, {
        method: 'PUT',
        headers: {
          'X-Master-Key': JSONBIN_KEY,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(snap)
      });
      if (!resp.ok) throw new Error(`JSONBin HTTP ${resp.status}`);
    }
    cloudSyncState.lastBackedUpAt = new Date().toISOString();
    cloudSyncState.lastError = null;
  } catch (err) {
    cloudSyncState.lastError = err?.message || String(err);
    console.error('[Cloud Session Backup Error]', cloudSyncState.lastError);
  }
}

function scheduleCloudSessionBackup() {
  if (!cloudSyncState.enabled) return;
  if (cloudBackupTimer) clearTimeout(cloudBackupTimer);
  cloudBackupTimer = setTimeout(() => {
    cloudBackupTimer = null;
    backupSessionToCloudNow().catch(() => {});
  }, 3500);
}

async function clearCloudSession() {
  if (!cloudSyncState.enabled) return;
  try {
    if (cloudSyncState.provider === 'upstash') {
      await fetch(`${UPSTASH_URL}/del/${encodeURIComponent(CLOUD_SESSION_KEY)}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${UPSTASH_TOKEN}` }
      });
    } else if (cloudSyncState.provider === 'jsonbin') {
      await fetch(`https://api.jsonbin.io/v3/b/${encodeURIComponent(JSONBIN_ID)}`, {
        method: 'PUT',
        headers: { 'X-Master-Key': JSONBIN_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ clearedAt: new Date().toISOString(), files: {} })
      });
    }
  } catch (_) {}
}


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

  await restoreSessionFromCloud();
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

  sock.ev.on('creds.update', async () => { await saveCreds(); scheduleCloudSessionBackup(); });

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;
    if (qr) {
      state.status = 'qr';
      state.connected = false;
      state.qrDataUrl = await QRCode.toDataURL(qr, { width: 280, margin: 2 });
      console.log('[Jeeko Nexus WA Bridge] New QR Code ready — scan from Jeeko Nexus Settings -> WhatsApp QR Link.');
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
      console.log(`[Jeeko Nexus WA Bridge] Connected as ${state.name} (${state.phone})`);
      scheduleCloudSessionBackup();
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
        clearCloudSession().catch(() => {});
        console.log('[Jeeko Nexus WA Bridge] Logged out. Ready to generate a new QR code.');
      } else {
        state.status = 'connecting';
        console.log('[Jeeko Nexus WA Bridge] Connection closed, reconnecting...');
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
    await clearCloudSession();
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
    const text = req.body?.text || 'JEEKO AGRI TECH — Jeeko Nexus WhatsApp QR Bridge connected successfully!';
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

// ---------------------------------------------------------------------------
// Persistent Server Database & Atomic Single-Upload Photo Lock (Backend)
// ---------------------------------------------------------------------------
const DATA_DIR = path.resolve('./data');
const DB_FILE = path.join(DATA_DIR, 'stockpilot-db.json');
const LOCK_FILE = path.join(DATA_DIR, 'photo-locks.json');

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
}

function readJsonSafe(filePath, fallback) {
  try {
    if (fs.existsSync(filePath)) return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (_) {}
  return fallback;
}

function writeJsonAtomic(filePath, data) {
  ensureDataDir();
  const tmp = `${filePath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data), 'utf8');
  fs.renameSync(tmp, filePath);
}

let photoLocks = readJsonSafe(LOCK_FILE, {});

app.get('/api/db', (_req, res) => {
  const saved = readJsonSafe(DB_FILE, null);
  res.json({ ok: true, hasData: Boolean(saved), state: saved });
});

app.post('/api/db', (req, res) => {
  try {
    const incoming = req.body?.state;
    if (!incoming || typeof incoming !== 'object') {
      return res.status(400).json({ ok: false, error: 'Missing state object' });
    }
    writeJsonAtomic(DB_FILE, incoming);
    res.json({ ok: true, savedAt: new Date().toISOString() });
  } catch (err) {
    res.status(500).json({ ok: false, error: err?.message || 'Failed to persist state' });
  }
});

app.get('/api/dispatch/:id/photo-lock', (req, res) => {
  const id = String(req.params.id || '').trim();
  const lock = photoLocks[id] || null;
  res.json({ ok: true, locked: Boolean(lock), lock });
});

// Atomic first-writer-wins single-upload photo submission lock
app.post('/api/dispatch/:id/submit-photos', (req, res) => {
  const id = String(req.params.id || '').trim();
  if (!id) return res.status(400).json({ ok: false, error: 'Missing dispatch ID' });

  const { uploadedBy, uploaderRole, biltyPhotoDataUrl, goodsPhotoDataUrls } = req.body || {};
  const hasBilty = Boolean(biltyPhotoDataUrl && String(biltyPhotoDataUrl).length > 40);
  const hasGoods = Array.isArray(goodsPhotoDataUrls) && goodsPhotoDataUrls.some((g) => g && String(g).length > 40);
  if (!hasBilty || !hasGoods) {
    return res.status(400).json({ ok: false, error: 'Both Bilty Photo and Goods Photo are required before locking.' });
  }

  // Reject duplicate or simultaneous second submission atomically
  if (photoLocks[id]) {
    return res.status(409).json({
      ok: false,
      locked: true,
      error: `Photos Already Uploaded by ${photoLocks[id].uploadedBy} (${photoLocks[id].uploaderRole})`,
      lock: photoLocks[id]
    });
  }

  const record = {
    dispatchId: id,
    uploadedBy: String(uploadedBy || 'Authorized User').trim(),
    uploaderRole: String(uploaderRole || 'driver').trim(),
    uploadedAt: new Date().toISOString()
  };
  photoLocks[id] = record;
  try { writeJsonAtomic(LOCK_FILE, photoLocks); } catch (_) {}
  res.json({ ok: true, locked: true, lock: record });
});

// =======================================================================
// LIVE INDIAN GSTIN LOOKUP PROXY (Zero-CORS Server-Side Fetch + Cache)
// =======================================================================
const GSTIN_STATES = {
  '01': 'Jammu and Kashmir', '02': 'Himachal Pradesh', '03': 'Punjab', '04': 'Chandigarh',
  '05': 'Uttarakhand', '06': 'Haryana', '07': 'Delhi', '08': 'Rajasthan',
  '09': 'Uttar Pradesh', '10': 'Bihar', '11': 'Sikkim', '12': 'Arunachal Pradesh',
  '13': 'Nagaland', '14': 'Manipur', '15': 'Mizoram', '16': 'Tripura',
  '17': 'Meghalaya', '18': 'Assam', '19': 'West Bengal', '20': 'Jharkhand',
  '21': 'Odisha', '22': 'Chhattisgarh', '23': 'Madhya Pradesh', '24': 'Gujarat',
  '25': 'Dadra and Nagar Haveli and Daman and Diu', '26': 'Dadra and Nagar Haveli and Daman and Diu',
  '27': 'Maharashtra', '28': 'Andhra Pradesh', '29': 'Karnataka', '30': 'Goa',
  '31': 'Lakshadweep', '32': 'Kerala', '33': 'Tamil Nadu', '34': 'Puducherry',
  '35': 'Andaman and Nicobar Islands', '36': 'Telangana', '37': 'Andhra Pradesh', '38': 'Ladakh'
};
const gstinCache = new Map();

function normalizeGstinResult(gstin, raw) {
  const stCode = gstin.slice(0, 2);
  const fallbackState = GSTIN_STATES[stCode] || '';
  const d = raw?.data || raw?.taxpayerInfo || raw || {};
  const tradeName = String(d.tradeNam || d.tradeName || d.trade_name || '').trim();
  const legalName = String(d.lgnm || d.legalName || d.legal_name || '').trim();
  const partyName = tradeName || legalName;

  const pradr = d.pradr || d.principalPlaceOfBusiness || {};
  const addrObj = pradr.addr || pradr || {};
  let address = String(pradr.adr || d.address || '').trim();
  if (!address && typeof addrObj === 'object') {
    address = [addrObj.flno, addrObj.bno, addrObj.bnm, addrObj.st, addrObj.loc, addrObj.dst, addrObj.city]
      .map((x) => String(x || '').trim()).filter(Boolean).join(', ');
  }
  let pincode = String(addrObj.pncd || d.pincode || d.pncd || '').replace(/\D/g, '').slice(0, 6);
  if (!pincode && address) {
    const m = address.match(/\b([1-9][0-9]{5})\b/);
    if (m) pincode = m[1];
  }
  const state = String(addrObj.stcd || d.state || fallbackState).trim() || fallbackState;
  if (!partyName) return null;
  return {
    ok: true,
    gstin,
    partyName,
    tradeName,
    legalName,
    address,
    pincode,
    state,
    status: String(d.sts || d.status || 'Active').trim()
  };
}

async function fetchJsonWithTimeout(url, opts = {}, ms = 6500) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), ms);
  try {
    const resp = await fetch(url, { ...opts, signal: ac.signal });
    if (!resp.ok) return null;
    return await resp.json();
  } catch (_) {
    return null;
  } finally {
    clearTimeout(t);
  }
}

app.get('/api/gstin/:gstin', async (req, res) => {
  const gstin = String(req.params.gstin || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (gstin.length < 6) {
    return res.status(400).json({ ok: false, error: 'Enter a valid Indian GSTIN or International Tax/VAT ID.' });
  }
  const isIndianGstin = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(gstin);
  // Official free EU VIES live lookup for European VAT numbers (e.g. DE..., FR..., NL..., IT..., ES...)
  if (!isIndianGstin && /^[A-Z]{2}[A-Z0-9]{6,14}$/.test(gstin)) {
    const cc = gstin.slice(0, 2);
    const num = gstin.slice(2);
    const vies = await fetchJsonWithTimeout(`https://ec.europa.eu/taxation_customs/vies/rest-api/ms/${cc}/vat/${num}`, { headers: { Accept: 'application/json' } }, 6500);
    if (vies && vies.isValid && vies.name) {
      const addr = String(vies.address || '').replace(/\s+/g, ' ').trim();
      const pinM = addr.match(/\b([0-9]{4,6})\b/);
      const parsed = { ok: true, gstin, partyName: String(vies.name).trim(), address: addr, pincode: pinM ? pinM[1] : '', state: cc, country: cc, status: 'Active' };
      gstinCache.set(gstin, parsed);
      return res.json(parsed);
    }
    return res.json({ ok: false, gstin, state: cc, international: true, error: 'International Tax/VAT ID recognized. Configure a custom Tax API or enter details once to cache.' });
  }
  if (!isIndianGstin) {
    return res.json({ ok: false, gstin, international: true, error: 'Custom / International Tax ID recognized.' });
  }
  if (gstinCache.has(gstin)) {
    return res.json({ ...gstinCache.get(gstin), cached: true });
  }

  const apiKey = String(req.query.apiKey || process.env.GSTIN_API_KEY || '').trim();
  const stateCode = gstin.slice(0, 2);
  const state = GSTIN_STATES[stateCode] || '';
  const hdrs = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36', Accept: 'application/json' };

  const candidates = [];
  if (apiKey) {
    candidates.push({ url: `https://www.gstinapi.in/v1/gstin/${gstin}`, headers: { ...hdrs, 'x-api-key': apiKey } });
    candidates.push({ url: `https://sheet.gstincheck.co.in/check/${encodeURIComponent(apiKey)}/${gstin}`, headers: hdrs });
    candidates.push({ url: `https://appyflow.in/api/verifyGST?gstNo=${gstin}&key_secret=${encodeURIComponent(apiKey)}`, headers: hdrs });
  }
  candidates.push({ url: `https://commonapi.mastersindia.co/commonapis/searchgstin?gstin=${gstin}`, headers: hdrs });
  candidates.push({ url: `https://cleartax.in/f/compliance-report/${gstin}`, headers: hdrs });

  for (const item of candidates) {
    const raw = await fetchJsonWithTimeout(item.url, { headers: item.headers }, 6500);
    const parsed = normalizeGstinResult(gstin, raw);
    if (parsed && parsed.partyName) {
      gstinCache.set(gstin, parsed);
      return res.json(parsed);
    }
  }

  return res.json({
    ok: false,
    gstin,
    state,
    stateCode,
    needsApiKey: !apiKey,
    error: apiKey
      ? 'GST portal did not return details for this GSTIN. Please verify the GSTIN or API key.'
      : 'Live public GST lookup is rate-limited. State auto-filled; add a free GSTINCheck API Key for instant Party Name, Address & PIN auto-fill.'
  });
});

// =======================================================================
// FREE OFFICIAL GST PORTAL CAPTCHA LOOKUP (NATIVE HTTPS, IPv4, TLS-SAFE)
// =======================================================================
const gstCaptchaSessions = new Map();

function nativeHttpsRequest(urlStr, { method = 'GET', headers = {}, body = null, timeoutMs = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const reqHeaders = {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
      'Accept-Language': 'en-IN,en;q=0.9',
      'Connection': 'close',
      ...headers
    };
    const payloadBuf = body ? Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8') : null;
    if (payloadBuf) reqHeaders['Content-Length'] = String(payloadBuf.length);

    const req = https.request({
      hostname: u.hostname,
      port: u.port || 443,
      path: u.pathname + u.search,
      method,
      headers: reqHeaders,
      family: 4, // Force IPv4 — fixes Node undici IPv6/TLS 'fetch failed' on GSTN NIC servers
      rejectUnauthorized: false,
      timeout: timeoutMs
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const setCookies = Array.isArray(res.headers['set-cookie'])
          ? res.headers['set-cookie'].map((c) => String(c).split(';')[0].trim()).filter(Boolean)
          : [];
        resolve({
          status: res.statusCode || 0,
          headers: res.headers,
          cookies: setCookies,
          buffer: Buffer.concat(chunks)
        });
      });
    });

    req.on('timeout', () => {
      req.destroy(new Error('ETIMEDOUT: Official GST portal timed out (Render US IP may be geo-blocked by gst.gov.in; switch Render region to Singapore or use free API key).'));
    });
    req.on('error', (err) => reject(err));
    if (payloadBuf) req.write(payloadBuf);
    req.end();
  });
}

function mergeCookies(...lists) {
  const jar = new Map();
  lists.flat().forEach((kv) => {
    const idx = String(kv || '').indexOf('=');
    if (idx > 0) jar.set(kv.slice(0, idx).trim(), kv.slice(idx + 1).trim());
  });
  return Array.from(jar.entries()).map(([k, v]) => `${k}=${v}`).join('; ');
}

app.get('/api/gstin-captcha', async (_req, res) => {
  try {
    const now = Date.now();
    for (const [k, v] of gstCaptchaSessions.entries()) {
      if (now - v.createdAt > 5 * 60 * 1000) gstCaptchaSessions.delete(k);
    }

    // 1. Prime session cookie from searchtp
    let initCookies = [];
    try {
      const initResp = await nativeHttpsRequest('https://services.gst.gov.in/services/searchtp', {
        headers: { Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' },
        timeoutMs: 12000
      });
      initCookies = initResp.cookies || [];
    } catch (_) {}

    // 2. Fetch official CAPTCHA PNG using native IPv4 HTTPS
    const capResp = await nativeHttpsRequest(`https://services.gst.gov.in/services/captcha?rnd=${Math.random()}`, {
      headers: {
        Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
        Referer: 'https://services.gst.gov.in/services/searchtp',
        ...(initCookies.length ? { Cookie: mergeCookies(initCookies) } : {})
      },
      timeoutMs: 12000
    });

    if (capResp.status < 200 || capResp.status >= 300 || !capResp.buffer.length) {
      return res.status(502).json({
        ok: false,
        error: `Official GST portal returned HTTP ${capResp.status}. (If Render is in US region, gst.gov.in may block US IPs — use Singapore region or free API key.)`
      });
    }

    const mergedCookie = mergeCookies(initCookies, capResp.cookies || []);
    const contentType = capResp.headers['content-type'] || 'image/png';
    const sessionId = `gstcap_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

    gstCaptchaSessions.set(sessionId, { cookie: mergedCookie, createdAt: Date.now() });
    res.json({
      ok: true,
      sessionId,
      imageDataUrl: `data:${contentType};base64,${capResp.buffer.toString('base64')}`
    });
  } catch (err) {
    const code = err?.code || err?.cause?.code || '';
    const detail = err?.message || 'Failed to connect to services.gst.gov.in';
    res.status(502).json({
      ok: false,
      error: `${code ? code + ': ' : ''}${detail}`
    });
  }
});

app.post('/api/gstin-verify-captcha', async (req, res) => {
  try {
    const sessionId = String(req.body?.sessionId || '').trim();
    const gstin = String(req.body?.gstin || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
    const captcha = String(req.body?.captcha || '').trim();

    if (!/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(gstin)) {
      return res.status(400).json({ ok: false, error: 'Please enter a valid 15-character Indian GSTIN.' });
    }
    if (!captcha) {
      return res.status(400).json({ ok: false, error: 'Please enter the CAPTCHA digits shown in the image.' });
    }
    const sess = gstCaptchaSessions.get(sessionId);
    if (!sess) {
      return res.status(400).json({ ok: false, error: 'CAPTCHA session expired — click Refresh and try again.' });
    }

    const resp = await nativeHttpsRequest('https://services.gst.gov.in/services/api/search/taxpayerDetails', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json;charset=UTF-8',
        'Accept': 'application/json, text/plain, */*',
        'Origin': 'https://services.gst.gov.in',
        'Referer': 'https://services.gst.gov.in/services/searchtp',
        'Cookie': sess.cookie
      },
      body: JSON.stringify({ gstin, captcha }),
      timeoutMs: 15000
    });

    let raw = null;
    try { raw = JSON.parse(resp.buffer.toString('utf8')); } catch (_) {}
    if (!raw || raw.errorCode || raw.message) {
      const msg = raw?.message || raw?.errorCode || `Invalid CAPTCHA or GSTIN not found (HTTP ${resp.status}) — please refresh CAPTCHA and retry.`;
      return res.status(400).json({ ok: false, error: String(msg) });
    }

    const parsed = normalizeGstinResult(gstin, raw);
    if (!parsed || !parsed.partyName) {
      return res.status(404).json({ ok: false, error: 'No taxpayer record returned for this GSTIN. Refresh CAPTCHA and verify GSTIN.' });
    }

    gstCaptchaSessions.delete(sessionId);
    gstinCache.set(gstin, parsed);
    res.json(parsed);
  } catch (err) {
    const code = err?.code || err?.cause?.code || '';
    res.status(502).json({ ok: false, error: `${code ? code + ': ' : ''}${err?.message || 'Official GST verification request failed.'}` });
  }
});

// Health check endpoint for Render.com / uptime monitors
app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    service: 'jeeko-whatsapp-bridge',
    whatsappStatus: state.status,
    connected: Boolean(state.connected),
    uptimeSeconds: Math.round(process.uptime()),
    cloudSessionPersistence: cloudSyncState
  });
});

// Global Express JSON error boundary (never leak HTML stack traces)
app.use((err, _req, res, _next) => {
  const status = err?.status || err?.statusCode || 500;
  console.error('[Bridge Express Error]', err?.message || err);
  res.status(status).json({
    ok: false,
    error: status === 413 ? 'Payload too large (max 35MB).' : (err?.message || 'Internal server error')
  });
});

// Process-level resilience guards against transient Baileys WebSocket rejections
process.on('unhandledRejection', (reason) => {
  console.error('[Bridge UnhandledRejection]', reason?.message || reason);
});
process.on('uncaughtException', (err) => {
  console.error('[Bridge UncaughtException]', err?.message || err);
});

const HOST = process.env.HOST || '0.0.0.0';
app.listen(PORT, HOST, () => {
  console.log(`=========================================================`);
  console.log(` JEEKO AGRI TECH — WhatsApp QR Bridge running on :${PORT}`);
  console.log(` Open Jeeko Nexus -> Settings -> WhatsApp QR Link to scan!`);
  console.log(`=========================================================`);
  startWhatsAppSocket().catch((e) => console.error('Socket init error:', e));
});