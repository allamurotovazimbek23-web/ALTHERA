// ALTHERA server: front office (/), back office (/admin), API, SMS, to'lovlar.
// Qo'shimcha paket kerak emas. Node.js 18+.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ENV = process.env;
const PORT = ENV.PORT || 3000;
const PUBLIC = path.join(__dirname, 'public');
const DB_FILE = path.join(__dirname, 'data.json');
const IS_PROD = ENV.NODE_ENV === 'production';
const SMS_PROVIDER = ENV.SMS_PROVIDER || 'log';          // 'log' | 'eskiz'
const PAYMENT_PROVIDER = ENV.PAYMENT_PROVIDER || 'mock'; // 'mock' | (ulanmagan provayderlar)
const WEBHOOK_SECRET = ENV.PAYMENT_WEBHOOK_SECRET || '';
const GEMINI_API_KEY = ENV.GEMINI_API_KEY || '';
const SESSION_TTL = 7 * 24 * 3600 * 1000;
const CODE_TTL = 5 * 60 * 1000;
const TOPUP_TYPES = ['topup'];
const DEBIT_TYPES = ['send', 'tax', 'communal'];

// ───── Ma'lumotlar bazasi ─────
function load() {
  try { return JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); }
  catch { return { users: [], sessions: {}, services: [], requests: [], payments: [], codes: {} }; }
}
let db = load();
let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => fs.writeFile(DB_FILE, JSON.stringify(db, null, 2), () => {}), 100);
}
const uid = (p) => p + crypto.randomBytes(6).toString('hex');

function seed() {
  if (!db.users.some((u) => u.role === 'admin')) {
    db.users.push({
      id: uid('u_'), name: 'Admin', phone: ENV.ADMIN_PHONE || 'admin',
      pass: hashPass(ENV.ADMIN_PASSWORD || 'admin123'), role: 'admin',
      verified: true, blocked: false, balance: 0, createdAt: Date.now(),
    });
    console.warn('[seed] Admin yaratildi. ADMIN_PASSWORD ni o\'zgartiring.');
  }
  save();
}
seed();

// ───── Yordamchilar ─────
function normalizePhone(p) {
  const s = String(p || '').trim();
  const d = s.replace(/\D/g, '');
  if (/^\d{9}$/.test(d)) return '998' + d;
  if (/^\d{12}$/.test(d) && d.startsWith('998')) return d;
  return s; // admin kabi telefon bo'lmagan login
}
function hashPass(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  return salt + ':' + crypto.scryptSync(pw, salt, 64).toString('hex');
}
function checkPass(pw, stored) {
  const [salt, h] = String(stored).split(':');
  if (!salt || !h) return false;
  const t = crypto.scryptSync(String(pw), salt, 64);
  const b = Buffer.from(h, 'hex');
  return b.length === t.length && crypto.timingSafeEqual(t, b);
}
function publicUser(u) {
  return { id: u.id, name: u.name, phone: u.phone, role: u.role, balance: u.balance, blocked: !!u.blocked };
}
function tokenOf(req) {
  const auth = req.headers.authorization || '';
  if (auth.startsWith('Bearer ')) return auth.slice(7);
  const m = (req.headers.cookie || '').match(/(?:^|;\s*)sid=([0-9a-f]{64})/);
  return m ? m[1] : '';
}
function getUser(req) {
  const token = tokenOf(req);
  const s = db.sessions[token];
  if (!s || s.exp < Date.now()) return null;
  const u = db.users.find((x) => x.id === s.uid);
  if (!u || u.blocked) return null;
  return u;
}
function send(res, code, data) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}
// Body bir marta o'qiladi va keshlanadi (handler'lar ham, asosiy handler ham chaqiradi)
function readBody(req) {
  if (req._body) return req._body;
  req._body = new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (c) => {
      raw += c;
      if (raw.length > 1e6) { reject(new Error('Juda katta so\'rov')); req.destroy(); }
    });
    req.on('end', () => {
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch { reject(new Error('JSON xato')); }
    });
    req.on('error', reject);
  });
  return req._body;
}
const fail = (code, msg) => Object.assign(new Error(msg), { status: code });
const toInt = (v) => Math.floor(Number(v));
const fmt = (n) => Number(n).toLocaleString('en-US');

function requireUser(req) {
  const u = getUser(req);
  if (!u) throw fail(401, 'Avval tizimga kiring');
  return u;
}
function requireAdmin(req) {
  const u = requireUser(req);
  if (u.role !== 'admin') throw fail(403, 'Ruxsat yo\'q');
  return u;
}

// ───── SMS ─────
async function sendSms(phone, text) {
  if (SMS_PROVIDER === 'eskiz') {
    // Eskiz (notify.eskiz.uz). Endpointlarni provayder hujjati bilan tekshiring.
    const lr = await fetch('https://notify.eskiz.uz/api/auth/login', {
      method: 'POST',
      body: new URLSearchParams({ email: ENV.ESKIZ_EMAIL || '', password: ENV.ESKIZ_PASSWORD || '' }),
    });
    const lj = await lr.json().catch(() => ({}));
    const token = lj?.data?.token;
    if (!token) throw fail(502, 'SMS provayderiga kirib bo\'lmadi');
    const r = await fetch('https://notify.eskiz.uz/api/message/sms/send', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token },
      body: new URLSearchParams({ mobile_phone: phone.replace(/\D/g, ''), message: text, from: '4546' }),
    });
    if (!r.ok) throw fail(502, 'SMS yuborilmadi');
    return;
  }
  console.log(`[SMS] ${phone}: ${text}`);
}

// ───── Auth ─────
async function apiRegister(req) {
  const b = await readBody(req);
  const name = String(b.name || '').trim();
  const phone = normalizePhone(b.phone);
  const password = String(b.password || '');
  if (name.length < 2) throw fail(400, 'Ismingizni kiriting');
  if (!/^998\d{9}$/.test(phone)) throw fail(400, 'Telefon: +998 XX XXX XX XX');
  if (password.length < 6) throw fail(400, 'Parol kamida 6 belgi bo\'lsin');
  const existing = db.users.find((u) => u.phone === phone);
  if (existing && existing.verified) throw fail(409, 'Bu telefon allaqachon ro\'yxatdan o\'tgan');
  if (existing) Object.assign(existing, { name, pass: hashPass(password) });
  else db.users.push({ id: uid('u_'), name, phone, pass: hashPass(password), role: 'user', verified: false, blocked: false, balance: 0, createdAt: Date.now() });
  const code = String(crypto.randomInt(100000, 1000000));
  db.codes[phone] = { code, exp: Date.now() + CODE_TTL, tries: 0 };
  save();
  await sendSms(phone, `ALTHERA tasdiqlash kodi: ${code}`);
  const devCode = !IS_PROD && SMS_PROVIDER === 'log' ? code : undefined;
  return { ok: true, phone, devCode };
}

async function apiVerify(req, res) {
  const b = await readBody(req);
  const phone = normalizePhone(b.phone);
  const c = db.codes[phone];
  if (!c || c.exp < Date.now()) throw fail(400, 'Kod muddati tugagan. Qaytadan yuboring');
  if (c.tries >= 5) throw fail(429, 'Juda ko\'p urinish. Qaytadan ro\'yxatdan o\'ting');
  if (String(b.code || '') !== c.code) { c.tries++; save(); throw fail(400, 'Kod noto\'g\'ri'); }
  const u = db.users.find((x) => x.phone === phone);
  if (!u) throw fail(404, 'Foydalanuvchi topilmadi');
  u.verified = true;
  delete db.codes[phone];
  return startSession(u);
}

function startSession(u) {
  const token = crypto.randomBytes(32).toString('hex');
  db.sessions[token] = { uid: u.id, exp: Date.now() + SESSION_TTL };
  save();
  return { token, user: publicUser(u) };
}

async function apiLogin(req) {
  const b = await readBody(req);
  const phone = normalizePhone(b.phone);
  const u = db.users.find((x) => x.phone === phone);
  if (!u || !checkPass(b.password || '', u.pass)) throw fail(401, 'Telefon yoki parol noto\'g\'ri');
  if (!u.verified) throw fail(403, 'Telefon tasdiqlanmagan. Ro\'yxatdan o\'ting');
  if (u.blocked) throw fail(403, 'Hisob bloklangan');
  return startSession(u);
}

// ───── To'lovlar ─────
async function apiCreatePayment(req) {
  const u = requireUser(req);
  const b = await readBody(req);
  const type = String(b.type || '');
  const amount = toInt(b.amount);
  if (![...TOPUP_TYPES, ...DEBIT_TYPES].includes(type)) throw fail(400, 'Noto\'g\'ri to\'lov turi');
  if (!Number.isFinite(amount) || amount <= 0 || amount > 100000000) throw fail(400, 'Miqdor noto\'g\'ri');
  const p = {
    id: uid('p_'), userId: u.id, type, amount, description: String(b.description || type).slice(0, 120),
    status: 'pending', provider: PAYMENT_PROVIDER, createdAt: Date.now(), paidAt: null,
  };
  if (DEBIT_TYPES.includes(type)) {
    if (u.balance < amount) throw fail(400, 'Mablag\' yetarli emas');
    u.balance -= amount;
    p.status = 'paid'; p.paidAt = Date.now();
  } else if (PAYMENT_PROVIDER !== 'mock') {
    throw fail(501, 'To\'ldirish uchun to\'lov provayderi hali ulanmagan');
  }
  db.payments.push(p);
  save();
  return { id: p.id, status: p.status, balance: u.balance, mock: PAYMENT_PROVIDER === 'mock' };
}

// Faqat mock rejimda: to'ldirishni tasdiqlash (real provayderda webhook ishlatiladi)
async function apiConfirmMock(req, id) {
  const u = requireUser(req);
  if (PAYMENT_PROVIDER !== 'mock') throw fail(403, 'Ruxsat yo\'q');
  const p = db.payments.find((x) => x.id === id && x.userId === u.id);
  if (!p) throw fail(404, 'To\'lov topilmadi');
  markPaid(p);
  return { id: p.id, status: p.status, balance: u.balance };
}

function markPaid(p) {
  if (p.status === 'paid') return;
  p.status = 'paid'; p.paidAt = Date.now();
  const u = db.users.find((x) => x.id === p.userId);
  if (u && TOPUP_TYPES.includes(p.type)) u.balance += p.amount;
  save();
}

// Provayder callback'i: sarlavha x-webhook-secret bilan
async function apiWebhook(req) {
  if (!WEBHOOK_SECRET) throw fail(503, 'Webhook sozlanmagan');
  if (req.headers['x-webhook-secret'] !== WEBHOOK_SECRET) throw fail(401, 'Ruxsat yo\'q');
  const b = await readBody(req);
  const p = db.payments.find((x) => x.id === b.paymentId);
  if (!p) throw fail(404, 'To\'lov topilmadi');
  if (b.status === 'paid') markPaid(p);
  else if (b.status === 'failed' && p.status === 'pending') { p.status = 'failed'; save(); }
  return { ok: true, status: p.status };
}

function apiWallet(req) {
  const u = requireUser(req);
  const payments = db.payments.filter((p) => p.userId === u.id).sort((a, b) => b.createdAt - a.createdAt).slice(0, 20);
  return { balance: u.balance, payments };
}

// ───── Gemini proksi (kalit brauzerda emas, serverda) ─────
async function apiAi(req) {
  requireUser(req);
  if (!GEMINI_API_KEY) throw fail(503, 'AI kaliti sozlanmagan');
  const body = await readBody(req);
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${GEMINI_API_KEY}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const data = await r.json().catch(() => ({}));
  return { __raw: true, status: r.status, text: JSON.stringify(data) };
}

// ───── Xizmatlar va arizalar ─────
const SERVICE_FIELDS = (b) => ({
  name: String(b.name || '').trim().slice(0, 120),
  category: String(b.category || '').trim().slice(0, 60),
  price: toInt(b.price) || 0,
});
function apiCreateRequest(req, b) {
  const u = requireUser(req);
  const s = db.services.find((x) => x.id === b.serviceId);
  if (!s) throw fail(404, 'Xizmat topilmadi');
  const r = { id: uid('r_'), userId: u.id, userName: u.name, serviceId: s.id, serviceName: s.name, note: String(b.note || '').slice(0, 500), status: 'new', createdAt: Date.now() };
  db.requests.push(r); save();
  return r;
}

// ───── Back office ─────
function apiStats() {
  const paid = db.payments.filter((p) => p.status === 'paid');
  return {
    users: db.users.filter((u) => u.role === 'user').length,
    blocked: db.users.filter((u) => u.blocked).length,
    services: db.services.length,
    requests: db.requests.length,
    newRequests: db.requests.filter((r) => r.status === 'new').length,
    payments: paid.length,
    revenue: paid.filter((p) => TOPUP_TYPES.includes(p.type)).reduce((s, p) => s + p.amount, 0),
  };
}

// ───── Marshrutlar ─────
const ROUTES = [];
const route = (method, pattern, handler) => {
  const keys = [];
  const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
  ROUTES.push({ method, re, keys, handler });
};

route('POST', '/api/register', (req, res) => apiRegister(req));
route('POST', '/api/verify', (req, res) => apiVerify(req, res));
route('POST', '/api/login', (req) => apiLogin(req));
route('POST', '/api/logout', (req) => {
  const token = tokenOf(req);
  delete db.sessions[token]; save();
  return { ok: true };
});
route('GET', '/api/me', (req) => publicUser(requireUser(req)));
route('GET', '/api/wallet', (req) => apiWallet(req));
route('POST', '/api/payments', (req) => apiCreatePayment(req));
route('POST', '/api/payments/:id/confirm', (req, res, p) => apiConfirmMock(req, p.id));
route('POST', '/api/payments/webhook', (req) => apiWebhook(req));
route('POST', '/api/ai/generate', (req) => apiAi(req));
route('GET', '/api/services', () => db.services);
route('POST', '/api/requests', (req, res, p, b) => apiCreateRequest(req, b));
route('GET', '/api/my/requests', (req) => db.requests.filter((r) => r.userId === requireUser(req).id));

route('GET', '/api/admin/stats', (req) => { requireAdmin(req); return apiStats(); });
route('GET', '/api/admin/users', (req) => { requireAdmin(req); return db.users.map(publicUser); });
route('PUT', '/api/admin/users/:id', (req, res, p, b) => {
  requireAdmin(req);
  const u = db.users.find((x) => x.id === p.id);
  if (!u) throw fail(404, 'Topilmadi');
  if (u.role === 'admin') throw fail(400, 'Adminni bloklab bo\'lmaydi');
  u.blocked = !!b.blocked; save();
  return publicUser(u);
});
route('GET', '/api/admin/payments', (req) => { requireAdmin(req); return db.payments.slice().sort((a, b) => b.createdAt - a.createdAt).slice(0, 200); });
route('GET', '/api/admin/services', (req) => { requireAdmin(req); return db.services; });
route('POST', '/api/admin/services', (req, res, p, b) => {
  requireAdmin(req);
  const s = { id: uid('s_'), ...SERVICE_FIELDS(b), createdAt: Date.now() };
  if (!s.name) throw fail(400, 'Nomi kerak');
  db.services.push(s); save(); return s;
});
route('PUT', '/api/admin/services/:id', (req, res, p, b) => {
  requireAdmin(req);
  const s = db.services.find((x) => x.id === p.id);
  if (!s) throw fail(404, 'Topilmadi');
  Object.assign(s, SERVICE_FIELDS({ ...s, ...b })); save(); return s;
});
route('DELETE', '/api/admin/services/:id', (req, res, p) => {
  requireAdmin(req);
  db.services = db.services.filter((x) => x.id !== p.id); save(); return { ok: true };
});
route('GET', '/api/admin/requests', (req) => { requireAdmin(req); return db.requests.slice().sort((a, b) => b.createdAt - a.createdAt); });
route('PUT', '/api/admin/requests/:id', (req, res, p, b) => {
  requireAdmin(req);
  const r = db.requests.find((x) => x.id === p.id);
  if (!r) throw fail(404, 'Topilmadi');
  if (!['new', 'processing', 'done', 'rejected'].includes(b.status)) throw fail(400, 'Holat noto\'g\'ri');
  r.status = b.status; save(); return r;
});

// ───── Statik fayllar ─────
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml' };
function serveStatic(req, res, urlPath) {
  const map = { '/': 'index.html', '/admin': 'admin.html', '/admin/': 'admin.html' };
  const rel = map[urlPath] || urlPath.replace(/^\/+/, '');
  const file = path.normalize(path.join(PUBLIC, rel));
  if (!file.startsWith(PUBLIC + path.sep) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Topilmadi');
  }
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const pth = url.pathname.replace(/\/+$/, '') || '/';
  if (!pth.startsWith('/api/')) return serveStatic(req, res, pth);

  const hit = ROUTES.map((r) => ({ r, m: r.method === req.method ? pth.match(r.re) : null })).find((x) => x.m);
  if (!hit) {
    const other = ROUTES.some((r) => pth.match(r.re));
    return send(res, other ? 405 : 404, { error: other ? 'Usul ruxsat etilmagan' : 'Topilmadi' });
  }
  try {
    const params = {};
    hit.r.keys.forEach((k, i) => { params[k] = decodeURIComponent(hit.m[i + 1]); });
    const body = req.method === 'GET' ? {} : await readBody(req).catch(() => ({}));
    const out = await hit.r.handler(req, res, params, body);
    if (out && out.__raw) {
      res.writeHead(out.status, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(out.text);
    }
    const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
    if (out && out.token) headers['Set-Cookie'] = `sid=${out.token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_TTL / 1000}`;
    if (pth === '/api/logout') headers['Set-Cookie'] = 'sid=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0';
    res.writeHead(200, headers);
    res.end(JSON.stringify(out ?? { ok: true }));
  } catch (e) {
    const code = e.status || 500;
    if (code === 500) console.error(e);
    send(res, code, { error: code === 500 ? 'Server xatosi' : e.message });
  }
});

server.listen(PORT, () => console.log(`ALTHERA: http://localhost:${PORT}  (admin: /admin)`));
