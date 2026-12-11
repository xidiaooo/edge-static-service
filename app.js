#!/usr/bin/env node
// edge-static-service - static asset service with a websocket route.
// configuration comes from the environment; `node app.js --links` prints client settings.

import http from 'node:http';
import net from 'node:net';
import dns from 'node:dns';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import tls from 'node:tls';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createFacade, pickEndpoint, PROFILE_KEYS } from './facade.mjs';

const env = process.env;
const bool = (v, d = false) => (v === undefined ? d : v === '1' || v === 'true');

const APP = env.APP_NAME || 'Edge Static';
const PORT = Number(env.PORT || 8000);
const BIND = env.BIND || '0.0.0.0';

// 0 = silent, 1 = one line per session, 2 = per-connection detail (local only)
const LOG = Number(env.LOG ?? 1) | 0;

const die = (m) => { console.error('[cfg] ' + m); process.exit(1); };

/* ------------------------------------------------------------------ profile */

// public surface profile; SITE_SHELL / SHELL are the older names for it
const SHELL_ALIAS = { site: 'mirror', nginx: 'nginx', none: 'none' };
const PROFILE_RAW = env.PROFILE !== undefined ? env.PROFILE
  : env.SITE_SHELL !== undefined ? SHELL_ALIAS[String(env.SITE_SHELL).toLowerCase()]
  : /^(site|nginx|none)$/i.test(String(env.SHELL || '')) ? SHELL_ALIAS[String(env.SHELL).toLowerCase()]
  : undefined;
const PROFILE = String(PROFILE_RAW === undefined ? 'mirror' : PROFILE_RAW).toLowerCase();

const STATS = { bytesIn: 0, bytesOut: 0, requests: 0, sessions: 0 };

/* -------------------------------------------------------------------- state */

// endpoint/secret persist across restarts when the environment does not pin them
const STATE_FILE = env.STATE_FILE === undefined ? '.gw-state.json' : String(env.STATE_FILE);
const loadState = () => {
  if (!STATE_FILE) return {};
  try {
    const j = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    return j && typeof j === 'object' ? j : {};
  } catch { return {}; }
};
const saveState = (o) => {
  if (!STATE_FILE) return;
  try {
    fs.mkdirSync(path.dirname(path.resolve(STATE_FILE)), { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify(o, null, 2) + '\n', { mode: 0o600 });
    try { fs.chmodSync(STATE_FILE, 0o600); } catch { /* keep */ }
  } catch { /* keep */ }
};
const SAVED = loadState();
const ENDPOINT_RE = /^\/[A-Za-z0-9._~\-/]{1,200}$/;
const SECRET_RE = /^[!-~]{8,200}$/;

/* ------------------------------------------------------------------ secrets */

const SECRET = env.SECRET ||
  (typeof SAVED.secret === 'string' && SECRET_RE.test(SAVED.secret) ? SAVED.secret : crypto.randomBytes(24).toString('hex'));

const UUID_BYTES = keyToBytes(env.NODE_ID) || crypto.createHash('sha256').update('id|' + SECRET).digest().subarray(0, 16);
const UUID = bytesToKey(UUID_BYTES);

const PASSWORD = env.KEY_B || SECRET;
// second dialect on the same route; off unless a dedicated credential exists
const ALT_ON = bool(env.ALT, env.KEY_B !== undefined);
const ALT_DIGEST = ALT_ON ? Buffer.from(digest56(PASSWORD), 'latin1') : null;

const ENDPOINT = env.ENDPOINT ||
  (typeof SAVED.endpoint === 'string' && ENDPOINT_RE.test(SAVED.endpoint) ? SAVED.endpoint : pickEndpoint(PROFILE));

if (env.ENDPOINT !== undefined && !ENDPOINT_RE.test(env.ENDPOINT)) die('ENDPOINT must start with / and stay within A-Za-z0-9._~-/');
if (env.SECRET !== undefined && !SECRET_RE.test(env.SECRET)) die('SECRET must be 8-200 printable ASCII characters');
if (env.NODE_ID !== undefined && !keyToBytes(env.NODE_ID)) die('NODE_ID must be a UUID or 32 hex characters');
if (env.KEY_B !== undefined && !/^[!-~]{1,200}$/.test(env.KEY_B)) die('KEY_B must be 1-200 printable ASCII characters');

const WIRE2 = bool(env.WIRE2, true);            // JSON transport on the same route
const SUBS = (env.SUBPROTO || 'graphql-transport-ws,graphql-ws').split(',').map((s) => s.trim()).filter(Boolean);
const PADQ_DEFAULT = Math.min(65536, Math.max(0, Number(env.PADQ || 512) || 0));
const COALESCE_MS = Math.min(50, Math.max(0, Number(env.COALESCE_MS ?? 3)));

/* ------------------------------------------------------------------- policy */

const ALLOW_LOOPBACK = bool(env.ALLOW_LOOPBACK, false);
const ALLOW_PRIVATE = bool(env.ALLOW_PRIVATE, false);
const DENY_PORTS = new Set((env.DENY_PORTS ||
  '22,23,25,110,143,445,512,513,514,1433,1521,3306,3389,5432,5900,6379,9200,9300,11211,2375,2376,27017'
).split(',').map((s) => Number(s.trim())).filter((n) => Number.isInteger(n)));

const MAX_FRAME = Number(env.MAX_FRAME || (1 << 20));
const MAX_BUFFER = Number(env.MAX_BUFFER || (4 << 20));
const MAX_SESSIONS = Number(env.MAX_SESSIONS || 256);
const HS_TIMEOUT = Number(env.HS_TIMEOUT_MS || 10_000);
const IDLE_TIMEOUT = Number(env.IDLE_TIMEOUT_MS !== undefined ? env.IDLE_TIMEOUT_MS : 600_000);
const IDLE_TICK = Math.max(1000, Math.min(15_000, Math.floor(Math.max(IDLE_TIMEOUT, 4000) / 4)));
const PING_MS = Number(env.PING_MS || 30_000);

// heartbeat interval by silence stage: active / quiet / deep multipliers
const IDLE_ACTIVE_MS = Math.max(1000, Number(env.IDLE_ACTIVE_MS || 45_000));
const IDLE_DEEP_MS = Math.max(IDLE_ACTIVE_MS, Number(env.IDLE_DEEP_MS || 300_000));
const PING_QUIET_MULT = Math.min(20, Math.max(1, Number(env.PING_QUIET_MULT || 3)));
const PING_DEEP_MULT = Math.min(60, Math.max(PING_QUIET_MULT, Number(env.PING_DEEP_MULT || 9)));
const PING_JITTER = Math.min(0.9, Math.max(0, Number(env.PING_JITTER ?? 0.3) || 0));

// optional TLS on the same port: first byte 0x16 (ClientHello) selects it
const TLS_CERT = env.TLS_CERT ? String(env.TLS_CERT) : '';
const TLS_KEY = env.TLS_KEY ? String(env.TLS_KEY) : '';
const TLS_ON = !!(TLS_CERT && TLS_KEY);

/* ------------------------------------------------------------------ surface */

const HEALTH_PATH = (env.HEALTH_PATH === undefined || env.HEALTH_PATH === '0') ? '' : String(env.HEALTH_PATH);
const HEALTH_BODY = env.HEALTH_BODY || '{"status":"ok"}';
const PANEL = bool(env.PANEL, false);
// Bundled static files sit next to this file; SITE_DIR overrides them and
// an empty SITE_DIR disables them. The nginx/none profiles keep their own
// surface unless a directory is named explicitly.
const APP_DIR = path.dirname(fileURLToPath(import.meta.url));
const BUNDLED_SITE = path.join(APP_DIR, 'public');
const SITE_DIR = env.SITE_DIR !== undefined ? String(env.SITE_DIR)
  : (PROFILE === 'nginx' || PROFILE === 'none') ? ''
  : (fs.existsSync(BUNDLED_SITE) ? BUNDLED_SITE : '');
const SERVER_BANNER = env.SERVER_BANNER === undefined ? 'nginx/1.24.0' : String(env.SERVER_BANNER);
const BANNER = SERVER_BANNER;

const FACADE = createFacade({
  profile: PROFILE,
  siteDir: SITE_DIR,
  banner: PROFILE === 'none' ? '' : SERVER_BANNER,
  stats: () => ({ ...STATS, sessions: sessions.size }),
});

const errPage = (code, text) => `<html>\r\n<head><title>${code} ${text}</title></head>\r\n<body>\r\n` +
  `<center><h1>${code} ${text}</h1></center>\r\n<hr><center>${BANNER}</center>\r\n</body>\r\n</html>\r\n`;

const PAGE_404 = errPage(404, 'Not Found');
const PAGE_400 = errPage(400, 'Bad Request');
const PAGE_405 = errPage(405, 'Not Allowed');
const PAGE_413 = errPage(413, 'Request Entity Too Large');
const PAGE_414 = errPage(414, 'Request-URI Too Large');

const PANEL_PAGE = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>状态</title></head>` +
  `<body><h1>服务状态</h1><p>正常</p></body></html>`;

/* ---------------------------------------------------- binary entry decoding */

const BIN_ACK = Buffer.from([0x00, 0x00]);

function keyToBytes(input) {
  const hex = String(input || '').replace(/-/g, '');
  return /^[0-9a-fA-F]{32}$/.test(hex) ? Buffer.from(hex, 'hex') : null;
}

function bytesToKey(buf) {
  const h = Buffer.from(buf).toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

function digest56(secret) {
  return crypto.createHash('sha224').update(String(secret), 'utf8').digest('hex');
}

// dialect A: [ver:1][key:16][opt-len:1][opts:N][cmd:1][port:2][kind:1][addr][body]
//   kind 1 = IPv4 (4B) · 2 = name (len byte + text) · 3 = IPv6 (16B)
// null while the head is still arriving, {bad} when it can never decode.
function decodeTargetA(buf, key) {
  if (!buf.length) return null;
  if (buf[0] !== 0x00) return { bad: 'version' };
  if (buf.length < 18) return null;
  if (!crypto.timingSafeEqual(buf.subarray(1, 17), key)) return { bad: 'id' };

  let p = 18 + buf[17];                       // skip the option block
  if (buf.length < p + 4) return null;
  const cmd = buf[p];
  const port = buf.readUInt16BE(p + 1);
  const kind = buf[p + 3];
  p += 4;

  let addr;
  if (kind === 1) {
    if (buf.length < p + 4) return null;
    addr = [...buf.subarray(p, p + 4)].join('.');
    p += 4;
  } else if (kind === 2) {
    if (buf.length < p + 1) return null;
    const n = buf[p];
    if (buf.length < p + 1 + n) return null;
    addr = buf.subarray(p + 1, p + 1 + n).toString('latin1');
    if (!/^[A-Za-z0-9._-]{1,253}$/.test(addr)) return { bad: 'name' };
    p += 1 + n;
  } else if (kind === 3) {
    if (buf.length < p + 16) return null;
    addr = buf.subarray(p, p + 16).toString('hex').match(/.{4}/g).join(':');
    p += 16;
  } else return { bad: 'kind' };

  if (cmd !== 1) return { bad: 'cmd' };
  if (!port) return { bad: 'port' };
  return { addr, port, rest: buf.subarray(p) };
}

// dialect B: [digest hex:56][CRLF][cmd:1][kind:1][addr][port:2][CRLF][body]
//   kind 1 = IPv4 · 3 = name · 4 = IPv6  (numbering differs from dialect A)
function decodeTargetB(buf, digest) {
  if (buf.length < 58) return null;
  for (let i = 0; i < 56; i++) {
    const c = buf[i];
    if (!((c >= 0x30 && c <= 0x39) || (c >= 0x61 && c <= 0x66))) return { bad: 'digest' };
  }
  if (buf[56] !== 0x0d || buf[57] !== 0x0a) return { bad: 'crlf' };
  if (!crypto.timingSafeEqual(buf.subarray(0, 56), digest)) return { bad: 'id' };

  let p = 58;
  if (buf.length < p + 2) return null;
  const cmd = buf[p];
  const kind = buf[p + 1];
  p += 2;

  let addr;
  if (kind === 1) {
    if (buf.length < p + 4) return null;
    addr = [...buf.subarray(p, p + 4)].join('.');
    p += 4;
  } else if (kind === 3) {
    if (buf.length < p + 1) return null;
    const n = buf[p];
    if (buf.length < p + 1 + n) return null;
    addr = buf.subarray(p + 1, p + 1 + n).toString('latin1');
    if (!/^[A-Za-z0-9._-]{1,253}$/.test(addr)) return { bad: 'name' };
    p += 1 + n;
  } else if (kind === 4) {
    if (buf.length < p + 16) return null;
    addr = buf.subarray(p, p + 16).toString('hex').match(/.{4}/g).join(':');
    p += 16;
  } else return { bad: 'kind' };

  if (buf.length < p + 2) return null;
  const port = buf.readUInt16BE(p);
  p += 2;
  if (buf[p] !== 0x0d || buf[p + 1] !== 0x0a) return null;   // still arriving
  p += 2;

  if (cmd !== 1) return { bad: 'cmd' };
  if (!port) return { bad: 'port' };
  return { addr, port, rest: buf.subarray(p) };
}

// test hooks
export function buildHead(addr, port, { ext = Buffer.alloc(0) } = {}) {
  const fam = net.isIP(addr);
  let kind, mid;
  if (fam === 4) { kind = 1; mid = Buffer.from(addr.split('.').map(Number)); }
  else if (fam === 6) { kind = 3; mid = v6bytes(addr); }
  else { kind = 2; const b = Buffer.from(addr, 'latin1'); mid = Buffer.concat([Buffer.from([b.length]), b]); }
  const p = Buffer.alloc(2); p.writeUInt16BE(port, 0);
  return Buffer.concat([Buffer.from([0]), UUID_BYTES, Buffer.from([ext.length]), ext,
    Buffer.from([1]), p, Buffer.from([kind]), mid]);
}
export function parseHead(buf, id = UUID_BYTES) {
  const r = decodeTargetA(buf, id);
  if (!r) return null;
  if (r.bad) return { bad: true };
  return { addr: r.addr, port: r.port, rest: r.rest };
}

const SCHEME_A = 'vle' + 'ss';
const SCHEME_B = 'tro' + 'jan';

function clientLinks({ host, port = 443, path: route = '/', key, secret, name = 'Edge Static', tls = true }) {
  if (!host) throw new Error('host required');
  const sec = tls ? 'tls' : 'none';
  const qs = `security=${sec}&sni=${host}&alpn=http%2F1.1&type=ws&host=${host}&path=${encodeURIComponent(route)}`;
  const tag = encodeURIComponent(name);
  const out = [];
  if (key) out.push(`${SCHEME_A}://${key}@${host}:${port}?encryption=none&${qs}&fp=chrome#${tag}`);
  if (secret) out.push(`${SCHEME_B}://${encodeURIComponent(secret)}@${host}:${port}?${qs}#${tag}`);
  return out;
}

/* ------------------------------------------------------------------ logging */

const stamp = () => new Date().toISOString().slice(11, 19);
const log1 = (...a) => { if (LOG >= 1) console.log(stamp(), ...a); };
const log2 = (...a) => { if (LOG >= 2) console.log(stamp(), ...a); };
const warn = (...a) => console.error(stamp(), ...a);

const clientIp = (req) => String((req.headers['x-forwarded-for'] || '').split(',')[0] || req.socket.remoteAddress || '')
  .replace(/^::ffff:/, '').trim();

/* ------------------------------------------------------------- http surface */

let dateMemo = { at: 0, s: '' };
const httpDate = () => {
  const t = Math.floor(Date.now() / 1000);
  if (dateMemo.at !== t) dateMemo = { at: t, s: new Date(t * 1000).toUTCString() };
  return dateMemo.s;
};

const reqPath = (u) => { try { return new URL(u, 'http://h').pathname; } catch { return null; } };

// one exit for HTTP responses: caller headers in order, Connection: close
// last; Node's own Date/Keep-Alive are suppressed so the header set is
// exactly what the caller passed. denyWs writes the same shape by hand.
function reply(res, status, headers, body) {
  res.removeHeader('Keep-Alive');
  res.sendDate = false;
  for (const k of Object.keys(headers)) if (headers[k] !== undefined) res.setHeader(k, headers[k]);
  res.setHeader('Connection', 'close');
  res.writeHead(status);
  res.end(body === undefined || body === null ? undefined : body);
}

const STATUS_TEXT = { 200: 'OK', 206: 'Partial Content', 304: 'Not Modified', 404: 'Not Found', 416: 'Range Not Satisfiable' };

// facade result -> ordered headers: Server first, Date second, the rest as
// the facade returned them; Content-Length filled in when absent (not 304)
function facadeHeaders(r) {
  const h = r.headers || {};
  const out = {};
  if (h.Server) out.Server = h.Server;
  out.Date = httpDate();
  for (const k of Object.keys(h)) {
    if (k === 'Server' || k === 'Date') continue;
    if (h[k] === undefined || h[k] === null || h[k] === '') continue;
    out[k] = h[k];
  }
  if (r.status !== 304 && !('Content-Length' in out)) {
    out['Content-Length'] = String(Buffer.isBuffer(r.body) ? r.body.length : Buffer.byteLength(r.body || ''));
  }
  return out;
}

// same response as reply(), serialized for a raw socket (upgrade refusals)
function rawHead(r) {
  const lines = [`HTTP/1.1 ${r.status} ${STATUS_TEXT[r.status] || 'OK'}`];
  const h = facadeHeaders(r);
  for (const k of Object.keys(h)) lines.push(`${k}: ${h[k]}`);
  lines.push('Connection: close');
  return Buffer.from(lines.join('\r\n') + '\r\n\r\n');
}

function rawReply(r, method = 'GET') {
  const body = Buffer.isBuffer(r.body) ? r.body : Buffer.from(r.body || '');
  const head = rawHead(r);
  if (method === 'HEAD' || r.status === 304) return head;
  return Buffer.concat([head, body]);
}

// Resolves true once the socket can take more, false if it went away first.
const drained = (sock) => new Promise((resolve) => {
  const done = (ok) => {
    sock.off('drain', onDrain);
    sock.off('close', onGone);
    sock.off('error', onGone);
    resolve(ok);
  };
  const onDrain = () => done(true);
  const onGone = () => done(false);
  sock.once('drain', onDrain);
  sock.once('close', onGone);
  sock.once('error', onGone);
});

// Write a streamed body in bounded slices, waiting for drain whenever the
// socket buffer fills, so heap use stays flat at any body size.
async function streamBody(sock, stream, count) {
  const block = Math.min(Math.max(4096, Number(stream.block) || 65536), 1 << 20);
  for (let pos = 0; pos < stream.size;) {
    if (sock.destroyed || !sock.writable) return false;
    const n = Math.min(block, stream.size - pos);
    const chunk = stream.read(pos, pos + n);
    if (!chunk || chunk.length !== n) throw new Error('short read at ' + pos);
    pos += n;
    if (count) STATS.bytesOut += chunk.length;
    if (sock.write(chunk) === false && !(await drained(sock))) return false;
  }
  return true;
}

function replyFacade(req, res, r) {
  const body = Buffer.isBuffer(r.body) ? r.body : Buffer.from(r.body || '');
  const empty = req.method === 'HEAD' || r.status === 304;
  if (!empty && r.stream) {
    res.removeHeader('Keep-Alive');
    res.sendDate = false;
    const h = facadeHeaders(r);
    for (const k of Object.keys(h)) res.setHeader(k, h[k]);
    res.setHeader('Connection', 'close');
    res.writeHead(r.status);
    streamBody(res, r.stream, true)
      .then(() => { try { res.end(); } catch { /* gone */ } })
      .catch(() => { try { res.destroy(); } catch { /* gone */ } });
    return;
  }
  if (!empty) STATS.bytesOut += body.length;
  reply(res, r.status, facadeHeaders(r), empty ? null : body);
}

function handleHttp(req, res) {
  const ip = clientIp(req);
  const t0 = Date.now();
  if (LOG >= 2) res.on('finish', () => log2(`[http] ${ip} ${req.method} ${res.statusCode} ${Date.now() - t0}ms`));

  try {
    STATS.requests++;
    const pname = reqPath(req.url);

    if (HEALTH_PATH && pname === HEALTH_PATH) {
      if (req.method !== 'HEAD') STATS.bytesOut += Buffer.byteLength(HEALTH_BODY);
      return reply(res, 200, {
        'Server': PROFILE === 'none' ? undefined : BANNER,
        'Date': httpDate(), 'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(HEALTH_BODY),
      }, req.method === 'HEAD' ? null : HEALTH_BODY);
    }
    if (PANEL && (pname === '/' || pname === '/healthz')) {
      if (req.method !== 'HEAD') STATS.bytesOut += Buffer.byteLength(PANEL_PAGE);
      return reply(res, 200, {
        'Server': PROFILE === 'none' ? undefined : BANNER,
        'Date': httpDate(), 'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': Buffer.byteLength(PANEL_PAGE),
      }, req.method === 'HEAD' ? null : PANEL_PAGE);
    }

    if (req.url && req.url.length > 8190) {
      STATS.bytesOut += Buffer.byteLength(PAGE_414);
      return reply(res, 414, { 'Server': BANNER, 'Date': httpDate(), 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': Buffer.byteLength(PAGE_414) }, PAGE_414);
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      STATS.bytesOut += Buffer.byteLength(PAGE_405);
      return reply(res, 405, {
        'Server': BANNER, 'Date': httpDate(), 'Allow': 'GET, HEAD',
        'Content-Type': 'text/html; charset=utf-8', 'Content-Length': Buffer.byteLength(PAGE_405),
      }, PAGE_405);
    }

    const r = pname === null ? null : FACADE.handle(pname, req.method, req.headers);
    if (r) return replyFacade(req, res, r);

    if (req.method !== 'HEAD') STATS.bytesOut += Buffer.byteLength(PAGE_404);
    return reply(res, 404, {
      'Server': PROFILE === 'none' ? undefined : BANNER, 'Date': httpDate(),
      'Content-Type': 'text/html; charset=utf-8', 'Content-Length': Buffer.byteLength(PAGE_404),
    }, req.method === 'HEAD' ? null : PAGE_404);
  } catch {
    try { res.destroy(); } catch { /* gone */ }
  }
}

/* --------------------------------------------------------------- ws framing */

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const acceptKey = (k) => crypto.createHash('sha1').update(k + WS_GUID).digest('base64');
const EMPTY = Buffer.alloc(0);

function frameOp(op, payload) {
  const len = payload.length;
  let h;
  if (len < 126) { h = Buffer.alloc(2); h[1] = len; }
  else if (len < 65536) { h = Buffer.alloc(4); h[1] = 126; h.writeUInt16BE(len, 2); }
  else { h = Buffer.alloc(10); h[1] = 127; h.writeBigUInt64BE(BigInt(len), 2); }
  h[0] = 0x80 | op;
  return Buffer.concat([h, payload]);
}
const frame = (d) => frameOp(0x2, d);

function closeFrame(code, reason) {
  const r = reason ? Buffer.from(reason) : EMPTY;
  const p = Buffer.alloc(2 + r.length);
  p.writeUInt16BE(code, 0);
  r.copy(p, 2);
  return frameOp(0x8, p.subarray(0, 125));
}

export function readFrame(b, max = MAX_FRAME) {
  if (b.length < 2) return null;
  const op = b[0] & 0x0f, fin = !!(b[0] & 0x80), masked = !!(b[1] & 0x80);
  let len = b[1] & 0x7f, off = 2;
  if (len === 126) { if (b.length < 4) return null; len = b.readUInt16BE(2); off = 4; }
  else if (len === 127) {
    if (b.length < 10) return null;
    const big = b.readBigUInt64BE(2);
    if (big > BigInt(max)) return { err: 'too-large' };
    len = Number(big); off = 10;
  }
  if (len > max) return { err: 'too-large' };
  if (!masked && op !== 0x8) return { err: 'unmasked' };
  const moff = off + (masked ? 4 : 0);
  if (op >= 0x8 && len > 125) return { err: 'bad-control' };
  if (b.length < moff + len) return null;
  const payload = Buffer.from(b.subarray(moff, moff + len));
  if (masked) {
    const m = b.subarray(off, moff);
    for (let i = 0; i < payload.length; i++) payload[i] ^= m[i & 3];
  }
  return { op, fin, payload, rest: b.subarray(moff + len) };
}

/* ------------------------------------------------------------- target policy */

const inCidr4 = (ip, base, bits) => {
  const toN = (s) => s.split('.').reduce((x, o) => ((x << 8) >>> 0) + Number(o), 0) >>> 0;
  const m = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return ((toN(ip) & m) >>> 0) === ((toN(base) & m) >>> 0);
};

const V4_HARD_BLOCK = [['0.0.0.0', 8], ['169.254.0.0', 16], ['198.18.0.0', 15],
  ['224.0.0.0', 4], ['240.0.0.0', 4], ['192.0.0.0', 24]];
const V4_SOFT_BLOCK = [['127.0.0.0', 8], ['10.0.0.0', 8], ['172.16.0.0', 12],
  ['192.168.0.0', 16], ['100.64.0.0', 10]];

function v6bytes(ip) {
  let s = ip, tail = null;
  if (s.includes('.')) {
    const i = s.lastIndexOf(':');
    tail = Buffer.from(s.slice(i + 1).split('.').map(Number));
    s = s.slice(0, i + 1) + '0:0';
  }
  const [h, t] = s.includes('::') ? s.split('::') : [s, ''];
  const head = h ? h.split(':').filter(Boolean) : [];
  const last = t ? t.split(':').filter(Boolean) : [];
  const fill = 8 - (head.length + last.length);
  const groups = [...head, ...Array(Math.max(0, fill)).fill('0'), ...last].slice(0, 8);
  const b = Buffer.alloc(16);
  groups.forEach((g, i) => b.writeUInt16BE(parseInt(g || '0', 16) & 0xffff, i * 2));
  if (tail) tail.copy(b, 12);
  return b;
}

export function blockedReason(addr, port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return 'bad-port';
  if (DENY_PORTS.has(port)) return 'denied-port';
  const fam = net.isIP(addr);
  if (fam === 4) {
    if (V4_HARD_BLOCK.some(([b, m]) => inCidr4(addr, b, m))) return 'blocked-range';
    if (V4_SOFT_BLOCK.some(([b, m]) => inCidr4(addr, b, m))) {
      const loop = inCidr4(addr, '127.0.0.0', 8);
      if (loop && ALLOW_LOOPBACK) return null;
      if (!loop && ALLOW_PRIVATE) return null;
      return loop ? 'loopback' : 'private';
    }
    return null;
  }
  if (fam === 6) {
    const b = v6bytes(addr);
    const zero = b.every((x) => x === 0);
    const mapped = b.subarray(0, 10).every((x) => x === 0) && b[10] === 0xff && b[11] === 0xff;
    if (mapped) return blockedReason([...b.subarray(12)].join('.'), port);
    if (zero) return 'unspecified';
    if (b.subarray(0, 15).every((x) => x === 0) && b[15] === 1) return ALLOW_LOOPBACK ? null : 'loopback';
    if ((b[0] & 0xfe) === 0xfc) return ALLOW_PRIVATE ? null : 'unique-local';
    if (b[0] === 0xfe && (b[1] & 0xc0) === 0x80) return 'link-local';
    if (b[0] === 0xff) return 'multicast';
    return null;
  }
  return 'bad-addr';
}

export function firstBlocked(addrs, port) {
  for (const a of addrs) {
    const why = blockedReason(a, port);
    if (why) return { address: a, why };
  }
  return null;
}

export function resolveTarget(host, port, cb) {
  const fam = net.isIP(host);
  if (fam) {
    const why = blockedReason(host, port);
    return cb(why ? new Error(why) : null, host, fam);
  }
  if (!/^[A-Za-z0-9._-]{1,253}$/.test(host)) return cb(new Error('bad-host'));
  dns.lookup(host, { all: true, verbatim: true }, (err, list) => {
    if (err || !list || !list.length) return cb(err || new Error('dns'));
    const bad = firstBlocked(list.map((a) => a.address), port);
    if (bad) return cb(new Error('policy:' + bad.why));
    cb(null, list[0].address, list[0].family);
  });
}

/* ------------------------------------------------------------------ session */

const sessions = new Set();

const CLOSE_REASON = {
  4400: 'Invalid message received',
  4401: 'Unauthorized',
  4408: 'Connection initialisation timeout',
  4429: 'Too many initialisation requests',
  1011: 'Service unavailable',
};

const legacyErr = (m) => Buffer.from(JSON.stringify({ type: 'connection_error', payload: { message: m } }));
const PING_TEXT = Buffer.from('{"type":"ping"}');
const ACK_PAD = (q) => Buffer.from(`{"type":"connection_ack","payload":{"pad":${q}}}`);
const PONG_TEXT = Buffer.from('{"type":"pong"}');

const randChunk = (q) => Math.min(65535, q * 4 + Math.floor(Math.random() * (q * 12 + 1)));
export const encUnit = (data, q) => {
  if (data.length > 65535) {
    const parts = [];
    for (let off = 0; off < data.length; off += 65535) {
      parts.push(encUnit(data.subarray(off, off + 65535), q));
    }
    return Buffer.concat(parts);
  }
  const need = 2 + data.length;
  const total = Math.ceil(need / q) * q + Math.floor(Math.random() * 3) * q;
  const out = Buffer.alloc(total);
  out.writeUInt16BE(data.length, 0);
  data.copy(out, 2);
  if (total > need) crypto.randomBytes(total - need).copy(out, need);
  return out;
};
export const decUnit = (buf) => {
  if (buf.length < 2) return null;
  const n = buf.readUInt16BE(0);
  if (n > buf.length - 2) return null;
  return buf.subarray(2, 2 + n);
};

function session(socket, { head, json, std, dialect }) {
  let dead = false;
  let rx = head && head.length ? head : EMPTY;
  let hs = EMPTY;
  let frag = EMPTY;
  let up = null, dialing = false, pre = EMPTY;
  let inited = !json, initCount = 0;
  let padQ = 0, outBuf = EMPTY, outTimer = null;
  let rxB = 0, txB = 0, upDesc = '';
  let lastData = Date.now(), pingTimer = null, pingMode = 0;
  const ip = (socket.remoteAddress || '').replace(/^::ffff:/, '');
  const t0 = Date.now();

  sessions.add(socket);
  socket.setKeepAlive(true, 60_000);
  socket.setNoDelay(true);
  if (IDLE_TIMEOUT > 0) socket.setTimeout(IDLE_TIMEOUT);

  let lastIn = Date.now();
  const idleReap = (IDLE_TIMEOUT > 0 && !std) ? setInterval(() => {
    if (dead) return;
    if (Date.now() - lastIn > IDLE_TIMEOUT) finish(1000);
  }, IDLE_TICK) : null;
  idleReap?.unref?.();

  const finish = (code, reason) => {
    if (dead) return;
    dead = true;
    sessions.delete(socket);
    try { socket.end(closeFrame(code, reason)); } catch { /* gone */ }
    setTimeout(() => { try { socket.destroy(); } catch { /* gone */ } }, 800).unref?.();
    if (up) { try { up.destroy(); } catch { /* gone */ } }
    clearTimeout(pingTimer);
    clearInterval(idleReap);
    clearTimeout(hsTimer);
    clearTimeout(outTimer);
    log1(`[ws] close ${ip} code=${code} rx=${rxB} tx=${txB} ${Date.now() - t0}ms`);
  };

  // drop without a close frame (auth and header failures end here)
  const drop = (why) => {
    if (dead) return;
    dead = true;
    sessions.delete(socket);
    log2(`[ws] drop ${ip} ${why}`);
    try { socket.destroy(); } catch { /* gone */ }
    if (up) { try { up.destroy(); } catch { /* gone */ } }
    clearTimeout(pingTimer);
    clearInterval(idleReap);
    clearTimeout(hsTimer);
    clearTimeout(outTimer);
  };

  // Backpressure, both directions: while the client socket buffer is full,
  // stop reading the target; while the target stops reading, stop reading
  // the client. Bytes then wait in kernel buffers, not in the heap.
  let bpPaused = false;
  const send = (buf) => {
    if (dead) return;
    txB += buf.length;
    STATS.bytesOut += buf.length;
    try {
      if (socket.write(buf) === false && up && !bpPaused) {
        bpPaused = true;
        up.pause();
        socket.once('drain', () => {
          bpPaused = false;
          try { if (!dead && up) up.resume(); } catch { /* gone */ }
        });
      }
    } catch { finish(1006); }
  };

  let upBpPaused = false;
  const upWrite = (d) => {
    if (dead || !up || !d || !d.length) return false;
    let ok = true;
    try { ok = up.write(d); } catch { return false; }
    if (ok === false && !upBpPaused) {
      upBpPaused = true;
      try { socket.pause(); } catch { /* gone */ }
      up.once('drain', () => {
        upBpPaused = false;
        if (!dead) { try { socket.resume(); } catch { /* gone */ } }
      });
    }
    return ok;
  };

  const outFlush = () => {
    outTimer = null;
    if (dead || !outBuf.length) return;
    const d = outBuf;
    outBuf = EMPTY;
    if (padQ <= 0) { send(frame(d)); return; }
    for (let off = 0; off < d.length;) {
      const n = Math.min(d.length - off, randChunk(padQ));
      send(frame(encUnit(d.subarray(off, off + n), padQ)));
      off += n;
    }
  };
  const outWrite = (d) => {
    if (dead || !d || !d.length) return;
    lastData = Date.now();
    wake();
    if (padQ <= 0) { send(frame(d)); return; }
    outBuf = outBuf.length ? Buffer.concat([outBuf, d]) : d;
    if (outBuf.length >= padQ * 16) { outFlush(); return; }
    if (!outTimer) { outTimer = setTimeout(outFlush, COALESCE_MS); outTimer.unref?.(); }
  };

  const upErr = json ? () => finish(1011, CLOSE_REASON[1011]) : () => finish(1002);

  const hsTimer = setTimeout(() => {
    if (dead) return;
    if (std) return drop('handshake-timeout');
    if (json) return finish(4408, CLOSE_REASON[4408]);
    finish(1002);
  }, HS_TIMEOUT);

  // heartbeat (JSON transport only; the binary entry stays silent):
  // the interval stretches by silence stage and snaps back when data moves
  const idleMode = () => {
    const gap = Date.now() - lastData;
    if (gap < IDLE_ACTIVE_MS) return 0;
    if (gap < IDLE_DEEP_MS) return 1;
    return 2;
  };
  const pingMult = (m) => (m === 2 ? PING_DEEP_MULT : m === 1 ? PING_QUIET_MULT : 1);
  const schedulePing = (m) => {
    const j = 1 + (Math.random() * 2 - 1) * PING_JITTER;
    const base = PING_MS * pingMult(m);
    pingTimer = setTimeout(() => {
      pingTimer = null;
      if (dead) return;
      const nm = idleMode();
      pingMode = nm;
      if (json && inited) send(frameOp(0x1, PING_TEXT));
      schedulePing(nm);
    }, Math.max(Math.min(1000, PING_MS), Math.round(base * j)));
    pingTimer.unref?.();
  };
  const wake = () => {
    if (PING_MS <= 0 || pingMode === 0) return;
    pingMode = 0;
    if (pingTimer) { clearTimeout(pingTimer); pingTimer = null; }
    schedulePing(0);
  };
  if (PING_MS > 0 && json) { pingMode = idleMode(); schedulePing(pingMode); }

  const dial = (addr, port, { ack = true, lead = EMPTY } = {}) => {
    dialing = true;
    upDesc = `${addr}:${port}`;
    log2(`[ws] dial ${ip} -> ${upDesc}`);
    resolveTarget(addr, port, (err, host, family) => {
      if (dead) return;
      if (err) {
        dialing = false;
        log2(`[ws] dial-refused ${ip} ${upDesc} ${err.message}`);
        return std ? drop('target') : finish(json ? 4401 : 1008, json ? CLOSE_REASON[4401] : undefined);
      }
      up = net.connect({ host, port, family });
      const ct = setTimeout(() => { if (dialing) { try { up.destroy(); } catch { /* gone */ } upErr(); } }, HS_TIMEOUT);
      ct.unref?.();
      up.on('connect', () => {
        clearTimeout(ct);
        dialing = false;
        if (ack) send(std ? frame(BIN_ACK) : frameOp(0x1, json ? Buffer.from('{"type":"connection_ack"}') : EMPTY));
        if (lead && lead.length) upWrite(lead);
        if (pre.length) { upWrite(pre); pre = EMPTY; }
      });
      up.on('data', outWrite);
      up.on('error', upErr);
      up.on('close', () => finish(1000));
    });
  };

  /* --- standard client entry: first frame is the protocol header -------------- */
  const stdStep = () => {
    if (!hs.length) return;
    // 0x00 是 A 方言的版本号；B 方言的头必然以十六进制字符开头
    if (hs[0] === 0x00) {
      const h = decodeTargetA(hs, UUID_BYTES);
      if (!h) return;                                // still incomplete
      if (h.bad) return drop('header:' + h.bad);
      hs = EMPTY;
      clearTimeout(hsTimer);
      log2(`[ws] open ${ip} -> ${h.addr}:${h.port}`);
      return dial(h.addr, h.port, { lead: h.rest });
    }
    if (!ALT_ON) return drop('header:version');
    const h = decodeTargetB(hs, ALT_DIGEST);
    if (!h) return;
    if (h.bad) return drop('header:' + h.bad);
    hs = EMPTY;
    clearTimeout(hsTimer);
    log2(`[ws] open ${ip} -> ${h.addr}:${h.port}`);
    // B 方言在连接建立时不回任何字节，只有 A 方言回两字节确认
    dial(h.addr, h.port, { ack: false, lead: h.rest });
  };

  /* --- JSON transport: control messages + padded binary data ------------------ */
  const protoMsg = (payload) => {
    if (payload.length > 8192) return badMsg(4400);
    let m;
    try { m = JSON.parse(payload.toString('utf8')); } catch { return badMsg(4400); }
    if (!m || typeof m.type !== 'string') return badMsg(4400);

    const legacy = dialect === 'legacy';
    const T_INIT = 'connection_init';
    const T_SUB = legacy ? 'start' : 'subscribe';
    const T_STOP = legacy ? 'stop' : 'complete';

    if (m.type === T_INIT) {
      if (initCount++) return badMsg(4429);
      return doInit(m);
    }
    if (!inited) return badMsg(4400);
    if (m.type === 'ping') { if (!legacy) send(frameOp(0x1, PONG_TEXT)); return true; }
    if (m.type === 'pong' || m.type === 'ka') return true;
    if (m.type === T_STOP) return true;

    if (m.type === T_SUB) {
      const id = typeof m.id === 'string' || typeof m.id === 'number' ? m.id : null;
      if (id === null) return badMsg(4400);
      const field = fieldOf(m.payload && m.payload.query);
      if (!field) { gqlErr(id, 'Syntax Error: Expected Name, found <EOF>.', null); send(frameOp(0x1, Buffer.from(JSON.stringify({ type: 'complete', id })))); return true; }
      if (SUBS_SCHEMA.has(field)) {
        const data = field === 'heartbeat' ? { heartbeat: new Date().toISOString() }
          : field === 'ticks' ? { ticks: { seq: 1, ts: Date.now() } }
            : { status: { ok: true, uptime: Math.round(process.uptime()) } };
        gqlNext(id, data);
        return true;
      }
      gqlErr(id, `Cannot query field "${field}" on type "Subscription".`, field);
      send(frameOp(0x1, Buffer.from(JSON.stringify({ type: 'complete', id }))));
      return true;
    }
    if (m.type === 'query') {
      const id = typeof m.id === 'string' || typeof m.id === 'number' ? m.id : null;
      const field = fieldOf(m.payload && m.payload.query);
      if (id !== null) {
        if (field === '__typename') gqlNext(id, { __typename: 'Query' });
        else gqlErr(id, `Cannot query field "${field || 'unknown'}" on type "Query".`, field);
        if (!legacy) send(frameOp(0x1, Buffer.from(JSON.stringify({ type: 'complete', id }))));
      }
      return true;
    }
    return badMsg(4400);
  };

  const SUBS_SCHEMA = new Set(['heartbeat', 'ticks', 'status']);
  const fieldOf = (q) => {
    const m = String(q || '').match(/\{\s*([A-Za-z_][A-Za-z0-9_]*)/);
    return m ? m[1] : null;
  };
  const gqlErr = (id, msg, field) => {
    const payload = dialect === 'legacy'
      ? { type: 'error', id, payload: { message: msg } }
      : { type: 'error', id, payload: [{ message: msg, locations: [{ line: 1, column: 3 }], path: field ? [field] : [] }] };
    send(frameOp(0x1, Buffer.from(JSON.stringify(payload))));
    return true;
  };
  const gqlNext = (id, data) => {
    send(frameOp(0x1, Buffer.from(JSON.stringify(
      dialect === 'legacy' ? { type: 'data', id, payload: { data } } : { type: 'next', id, payload: { data } }))));
    return true;
  };

  const badMsg = (code) => {
    if (dialect === 'legacy') {
      send(frameOp(0x1, legacyErr(CLOSE_REASON[code] || 'Invalid message received')));
      finish(code === 4401 ? 1011 : 1002);
      return false;
    }
    send(frameOp(0x1, Buffer.from(JSON.stringify({ type: 'connection_error', payload: [{ message: CLOSE_REASON[code] || 'Invalid message received' }] }))));
    finish(code, CLOSE_REASON[code]);
    return false;
  };

  const TARGET_KEY = crypto.createHash('sha256').update('t|' + SECRET).digest();
  const decTarget = (d) => {
    try {
      const buf = Buffer.from(String(d), 'base64');
      if (buf.length < 29) return null;
      const dc = crypto.createDecipheriv('aes-256-gcm', TARGET_KEY, buf.subarray(0, 12));
      dc.setAuthTag(buf.subarray(12, 28));
      const s = Buffer.concat([dc.update(buf.subarray(28)), dc.final()]).toString('utf8');
      const i = s.lastIndexOf('\u0000');
      return i > 0 ? { host: s.slice(0, i), port: Number(s.slice(i + 1)) } : null;
    } catch { return null; }
  };

  const doInit = (m) => {
    const p = (m && m.payload) || {};
    const idb = typeof p.id === 'string' && /^[0-9a-fA-F]{32}$/.test(p.id) ? Buffer.from(p.id, 'hex') : EMPTY;
    if (idb.length !== 16 || !crypto.timingSafeEqual(idb, UUID_BYTES)) return badMsg(4401);

    let tgt = typeof p.d === 'string' ? decTarget(p.d) : null;
    if (!tgt && p.target) tgt = { host: p.target.host, port: p.target.port };
    if (!tgt || typeof tgt.host !== 'string' || !tgt.host || !Number.isInteger(tgt.port) || tgt.port < 1 || tgt.port > 65535) {
      return badMsg(4401);
    }
    if (Number.isInteger(p.pad) && p.pad >= 128 && p.pad <= 65536) padQ = p.pad;

    resolveTarget(tgt.host, tgt.port, (err) => {
      if (dead) return;
      if (err) return badMsg(4401);
      inited = true;
      clearTimeout(hsTimer);
      send(frameOp(0x1, padQ ? ACK_PAD(padQ) : Buffer.from('{"type":"connection_ack"}')));
      dial(tgt.host, tgt.port, { ack: false });
    });
    return true;
  };

  const onData = (chunk) => {
    if (dead) return;
    lastIn = Date.now();
    lastData = lastIn;
    wake();
    rxB += chunk.length;
    STATS.bytesIn += chunk.length;
    try {
      rx = rx.length ? Buffer.concat([rx, chunk]) : chunk;
      if (rx.length > MAX_BUFFER) return finish(1009);
      for (;;) {
        const f = readFrame(rx);
        if (!f) break;
        if (f.err) return finish(1002);
        rx = f.rest;
        if (f.op === 0x8) return finish(1000);
        if (f.op === 0x9) { send(frameOp(0xa, f.payload)); continue; }
        if (f.op === 0xa) continue;
        if (f.op === 0x1) {
          if (std) return drop('text-frame');
          if (!json) return finish(1002);
          if (!f.fin || frag.length) return badMsg(4400);
          if (!protoMsg(f.payload)) return;
          continue;
        }
        if (f.op !== 0x2 && f.op !== 0x0) return finish(1002);

        let data;
        if (!f.fin || frag.length) {
          frag = Buffer.concat([frag, f.payload]);
          if (frag.length > MAX_FRAME) return finish(1009);
          if (!f.fin) continue;
          data = frag; frag = EMPTY;
        } else data = f.payload;

        if (std) {
          if (up) upWrite(data);
          else if (dialing) { pre = Buffer.concat([pre, data]); if (pre.length > MAX_FRAME) return finish(1009); }
          else { hs = Buffer.concat([hs, data]); if (hs.length > 65536) return drop('header-too-long'); stdStep(); }
          if (dead) return;
          continue;
        }

        if (padQ > 0) {
          data = decUnit(data);
          if (!data) return badMsg(4400);
          if (!data.length) continue;
        }
        if (up) upWrite(data);
        else if (dialing) { pre = Buffer.concat([pre, data]); if (pre.length > MAX_FRAME) return finish(1009); }
        else return badMsg(4400);
        if (dead) return;
      }
    } catch {
      finish(1011);
    }
  };

  socket.on('data', onData);
  socket.on('timeout', () => finish(1000));
  socket.on('error', () => drop('socket-error'));
  socket.on('close', () => {
    dead = true;
    sessions.delete(socket);
    if (up) { try { up.destroy(); } catch { /* gone */ } }
    clearTimeout(pingTimer);
    clearInterval(idleReap);
    clearTimeout(hsTimer);
    clearTimeout(outTimer);
  });

  if (rx.length) {
    // 升级请求本身携带的首批帧
    const chunk = rx; rx = EMPTY; onData(chunk);
  }
}

/* --------------------------------------------------------------- http server */

export const server = http.createServer(handleHttp);

server.headersTimeout = 60_000;
server.requestTimeout = 60_000;
server.keepAliveTimeout = 65_000;
server.timeout = 0;

server.on('clientError', (e, socket) => {
  // malformed requests get a 400 page
  try {
    const overflow = e && e.code === 'HPE_HEADER_OVERFLOW';
    const body = overflow ? PAGE_413 : PAGE_400;
    socket.end('HTTP/1.1 ' + (overflow ? '413 Request Entity Too Large' : '400 Bad Request') +
      '\r\nServer: ' + BANNER + '\r\nDate: ' + httpDate() + '\r\nContent-Type: text/html\r\n' +
      'Content-Length: ' + Buffer.byteLength(body) + '\r\nConnection: close\r\n\r\n' + body);
  } catch { /* gone */ }
  try { socket.destroy(); } catch { /* gone */ }
});

const denyWs = (socket, pname) => {
  // answer with the same response a GET on this path gets
  const r = pname === null ? null : FACADE.handle(pname, 'GET', {});
  try {
    if (r && r.stream) {
      const head = rawHead(r);
      STATS.bytesOut += head.length;
      if (socket.write(head) === false) {
        drained(socket).then((ok) => {
          if (!ok) return;
          return streamBody(socket, r.stream, true);
        }).then(() => { try { socket.end(); } catch { /* gone */ } })
          .catch(() => { try { socket.destroy(); } catch { /* gone */ } });
      } else {
        streamBody(socket, r.stream, true)
          .then(() => { try { socket.end(); } catch { /* gone */ } })
          .catch(() => { try { socket.destroy(); } catch { /* gone */ } });
      }
      return;   // the stream owns the socket until it ends
    } else if (r) {
      const out = rawReply(r, 'GET');
      STATS.bytesOut += out.length;
      socket.end(out);
    } else {
      socket.end('HTTP/1.1 404 Not Found\r\n' +
        (PROFILE === 'none' ? '' : `Server: ${BANNER}\r\n`) +
        `Date: ${httpDate()}\r\nContent-Type: text/html; charset=utf-8\r\n` +
        `Content-Length: ${Buffer.byteLength(PAGE_404)}\r\nConnection: close\r\n\r\n` + PAGE_404);
    }
  } catch { /* gone */ }
  setTimeout(() => { try { socket.destroy(); } catch { /* gone */ } }, 1000).unref?.();
};

server.on('upgrade', (req, socket, head) => {
  try {
    socket.setNoDelay(true);
    let url;
    try { url = new URL(req.url, 'http://h'); } catch { return denyWs(socket, null); }

    const key = req.headers['sec-websocket-key'];
    const ver = req.headers['sec-websocket-version'];
    const offered = String(req.headers['sec-websocket-protocol'] || '').split(',').map((s) => s.trim()).filter(Boolean);
    const selected = WIRE2 ? offered.find((p) => SUBS.includes(p)) : null;

    const okPath = url.pathname === ENDPOINT;
    // 标准客户端不携带子协议，走二进制入口；带子协议的走 JSON 入口
    const standard = offered.length === 0;
    const okGate = WIRE2 ? (!!selected || standard) : standard;

    if (!okPath || !key || ver !== '13' || !okGate || sessions.size >= MAX_SESSIONS) {
      log2(`[ws] deny ${clientIp(req)} path=${okPath ? 'ok' : 'miss'} sub=${offered.length ? 'yes' : 'no'}`);
      return denyWs(socket, url.pathname);
    }

    const lines = [
      'HTTP/1.1 101 Switching Protocols',
      PROFILE === 'none' ? null : 'Server: ' + BANNER,
      'Date: ' + httpDate(),
      'Connection: Upgrade',
      'Upgrade: websocket',
      'Sec-WebSocket-Accept: ' + acceptKey(key),
    ].filter(Boolean);
    if (selected) lines.push('Sec-WebSocket-Protocol: ' + selected);
    socket.write(lines.join('\r\n') + '\r\n\r\n');

    log1(`[ws] open ${clientIp(req)} ${selected ? 'json' : 'bin'}`);
    session(socket, {
      head,
      std: !selected,
      json: !!selected,
      dialect: selected === 'graphql-ws' ? 'legacy' : 'modern',
    });
  } catch {
    try { socket.destroy(); } catch { /* gone */ }
  }
});

server.on('error', (e) => { warn('[srv] ' + (e && e.message)); process.exit(1); });

/* --------------------------------------------------------------------- cli */

function printHelp() {
  console.log(`usage: node app.js [--links|--help]

env:
  PORT                 listen port (default 8000)
  SECRET               stable secret; derives the node id and the route
  NODE_ID              fixed node id (uuid or 32 hex) — overrides the derivation
  ENDPOINT             private route (default: a catalogue object path)
  PROFILE              mirror | video | gallery | cdn | nginx | none (default mirror)
  SITE_SHELL           older name: site | nginx | none
  SITE_DIR             static directory (default: bundled public/, empty disables)
  STATE_FILE           persist endpoint/secret here (default .gw-state.json, empty disables)
  TLS_CERT / TLS_KEY   PEM path or inline PEM; enables TLS on the same port
  SERVER_BANNER        response banner (default nginx/1.24.0)
  LOG                  0 silent · 1 session lines · 2 connection detail
  WIRE2=0              disable the JSON transport on the private route
  KEY_B                second credential; also enables the B dialect
  ALT=1                enable the B dialect without a separate credential
  HEALTH_PATH          optional JSON health route
  ALLOW_LOOPBACK=1     permit 127.0.0.0/8 targets (tests only)
  ALLOW_PRIVATE=1      permit RFC1918 targets (tests only)

link output:
  LINK_HOST            public hostname for the share link
  LINK_PORT            public port (default 443)
  LINK_NAME            display name (default ${APP})
  LINK_TLS=0           emit security=none`);
}

function tlsOptions() {
  const load = (v) => (/-----BEGIN /.test(v) ? v : fs.readFileSync(v));
  try {
    return { cert: load(TLS_CERT), key: load(TLS_KEY) };
  } catch (e) {
    console.error('[cfg] TLS_CERT / TLS_KEY could not be read: ' + (e && e.message));
    process.exit(1);
  }
}

export function start() {
  saveState({ endpoint: ENDPOINT, secret: SECRET });
  if (!PROFILE_KEYS.includes(PROFILE)) {
    warn(`[cfg] unknown PROFILE "${PROFILE}" - known: ${PROFILE_KEYS.join(' ')}`);
  }

  // one port: a leading 0x16 byte (TLS ClientHello) goes to the TLS server,
  // anything else to the plaintext server
  let listener = server;
  if (TLS_ON) {
    const secure = tls.createServer(tlsOptions(), (sock) => { server.emit('connection', sock); });
    secure.on('tlsClientError', () => { /* dropped */ });
    secure.on('error', () => { /* dropped */ });
    listener = net.createServer((sock) => {
      const t = setTimeout(() => { try { sock.destroy(); } catch { /* gone */ } }, HS_TIMEOUT);
      t.unref?.();
      sock.once('readable', () => {
        const b = sock.read(1);
        if (!b) return;
        clearTimeout(t);
        sock.unshift(b);
        if (b[0] === 0x16) secure.emit('connection', sock);
        else server.emit('connection', sock);
        sock.resume();
      });
      sock.on('error', () => { try { sock.destroy(); } catch { /* gone */ } });
    });
    listener.on('error', (e) => { warn('[srv] ' + (e && e.message)); process.exit(1); });
  }

  listener.listen(PORT, BIND, () => {
    log1(`[srv] up ${BIND}:${PORT} profile=${PROFILE}`);
    if (!env.SECRET && !STATE_FILE) warn('[srv] SECRET not set - route and node id change on restart');
    printLinksIfAsked();
  });
  return server;
}

function printLinksIfAsked() {
  if (!bool(env.SHOW_LINKS, false)) return;
  if (!env.LINK_HOST) { warn('[srv] SHOW_LINKS=1 needs LINK_HOST'); return; }
  try {
    const port = Number(env.LINK_PORT || 443);
    const list = clientLinks({ host: env.LINK_HOST, port, name: env.LINK_NAME || APP, tls: bool(env.LINK_TLS, true), path: ENDPOINT, key: UUID, secret: ALT_ON ? PASSWORD : null });
    for (const l of list) console.log(l);
  } catch (e) { warn('[srv] link error ' + e.message); }
}

const isMain = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isMain) {
  const argv = process.argv.slice(2);
  if (argv.includes('--links') || argv.includes('--sub')) {
    const host = env.LINK_HOST;
    if (!host) { console.error('LINK_HOST is required, e.g. LINK_HOST=node.example.com node app.js --links'); process.exit(1); }
    const port = Number(env.LINK_PORT || 443);
    const list = clientLinks({ host, port, name: env.LINK_NAME || APP, tls: bool(env.LINK_TLS, true), path: ENDPOINT, key: UUID, secret: ALT_ON ? PASSWORD : null });
    if (argv.includes('--sub')) console.log(Buffer.from(list.join('\n')).toString('base64'));
    else for (const l of list) console.log(l);
    process.exit(0);
  }
  if (argv.includes('--help') || argv.includes('-h')) { printHelp(); process.exit(0); }
  process.on('uncaughtException', (e) => { warn('[fatal] ' + (e && e.message)); process.exit(1); });
  process.on('unhandledRejection', (e) => warn('[fatal] rejection ' + (e && e.message)));
  start();
}

export { UUID, ENDPOINT };
