#!/usr/bin/env node
// service entrypoint - configuration via environment variables

import http from 'node:http';
import net from 'node:net';
import dns from 'node:dns';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import tls from 'node:tls';
import { pathToFileURL } from 'node:url';
// --- inlined from site/surface.mjs ---
// Public site surface.
//
// Each preset below is a complete static-site personality: the page text, the
// object catalogue and the cache headers it serves.
//
//   mirror  - package mirror. Download archives, large multi-GB objects.
//   video   - segmented media. Many 2-4 MB segments plus a playlist.
//   gallery - image host. Per-file MB-scale images.
//   cdn     - static assets. Small files with long-lived cache headers.
//   nginx   - stock welcome page, for a single-file deployment.
//   none    - no page at all.
//
// Everything served here answers as a file server: Range/206, ETag,
// Last-Modified, If-None-Match/304, Cache-Control and HEAD.


const BLOCK = 65536;
const MAX_RANGE = 1 << 20;

// A slice of a real file, read in place. The streaming path asks for many
// small slices of the same file, so loading the whole file once per slice is
// not an option.
function readSlice(file, start, end) {
  const out = Buffer.allocUnsafe(end - start);
  const fd = fs.openSync(file, 'r');
  try {
    let o = 0;
    while (o < out.length) {
      const n = fs.readSync(fd, out, o, out.length - o, start + o);
      if (n <= 0) break;
      o += n;
    }
    return o === out.length ? out : out.subarray(0, o);
  } finally {
    try { fs.closeSync(fd); } catch {  }
  }
}

// --- deterministic synthetic file bodies -----------------------------------
// A 2.5GB ISO obviously cannot be held in memory. Any byte range of it is
// however reproducible: the same block index always yields the same 64KB.
const blockCache = new Map();
const CACHE_MAX = 8;

function synthBlock(idx, seed) {
  const key = seed + ':' + idx;
  const hit = blockCache.get(key);
  if (hit) return hit;
  const b = Buffer.allocUnsafe(BLOCK);
  let s = (seed ^ Math.imul(idx + 1, 0x9e3779b9)) >>> 0;
  if (s === 0) s = 0x6d2b79f5;
  for (let i = 0; i < BLOCK; i++) {
    s ^= s << 13; s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5; s >>>= 0;
    b[i] = s & 0xff;
  }
  if (blockCache.size >= CACHE_MAX) blockCache.clear();
  blockCache.set(key, b);
  return b;
}

function synthRead(seed, start, end) {
  const out = Buffer.allocUnsafe(end - start);
  let o = 0;
  let pos = start;
  while (pos < end) {
    const idx = Math.floor(pos / BLOCK);
    const off = pos - idx * BLOCK;
    const n = Math.min(BLOCK - off, end - pos);
    synthBlock(idx, seed).copy(out, o, off, off + n);
    o += n;
    pos += n;
  }
  return out;
}

// --- catalogues ------------------------------------------------------------
// Sizes are written out rather than generated, so the listing is identical
// on every page load.
const CATALOGS = {
  mirror: [
    ['debian-12.5.0-amd64-netinst.iso', 629145600],
    ['ubuntu-24.04-live-server-amd64.iso', 2684354560],
    ['alpine-virt-3.19.1-x86_64.iso', 60817408],
    ['node-v20.11.1-linux-x64.tar.xz', 25260012],
    ['python-3.12.2-amd64.exe', 25800112],
    ['go1.22.1.linux-amd64.tar.gz', 66100324],
    ['rust-1.77.0-x86_64-unknown-linux-gnu.tar.xz', 200004512],
    ['postgresql-16.2.tar.bz2', 41002118],
    ['nginx-1.25.4.tar.gz', 1208306],
    ['ffmpeg-6.1.1.tar.xz', 9802144],
    ['redis-7.2.4.tar.gz', 3106778],
    ['openssl-3.2.1.tar.gz', 15400822],
  ],
  video: [
    ['seg/hd/0000-0119.m4s', 4194304],
    ['seg/hd/0120-0239.m4s', 4194304],
    ['seg/hd/0240-0359.m4s', 4194304],
    ['seg/hd/0360-0479.m4s', 4194304],
    ['seg/hd/index.m3u8', 4108],
    ['seg/sd/0000-0239.m4s', 2097152],
    ['seg/sd/0240-0479.m4s', 2097152],
    ['seg/sd/index.m3u8', 3906],
    ['poster/ep-01.jpg', 184322],
    ['poster/ep-02.jpg', 176110],
    ['subs/en.vtt', 12044],
    ['subs/zh.vtt', 13302],
  ],
  gallery: [
    ['i/2024/06/a1f3c9.jpg', 2418204],
    ['i/2024/06/b7d0e2.jpg', 1883110],
    ['i/2024/06/c91a44.jpg', 3102556],
    ['i/2024/06/d02b71.jpg', 1204930],
    ['i/2024/06/e5c8aa.jpg', 2744008],
    ['i/2024/06/f30d19.jpg', 990214],
    ['i/2024/06/g6e4b2.jpg', 1602330],
    ['i/2024/06/h8a7f5.png', 4102208],
    ['i/2024/06/i2c1d8.webp', 620144],
    ['i/thumbs/a1f3c9.jpg', 42112],
    ['i/thumbs/b7d0e2.jpg', 41208],
    ['i/thumbs/c91a44.jpg', 43902],
  ],
  cdn: [
    ['assets/app.7f3a91.js', 244108],
    ['assets/vendor.9c2e04.js', 812004],
    ['assets/main.1b8d33.css', 61042],
    ['assets/theme.dark.4e7f12.css', 20810],
    ['assets/fonts/inter-var.woff2', 118204],
    ['assets/fonts/jetbrains-mono.woff2', 74310],
    ['assets/img/logo.2a9c14.svg', 8104],
    ['assets/img/hero.6d0f77.webp', 184012],
    ['assets/manifest.8e1b22.json', 1204],
    ['assets/chunk.3c7d90.js', 94210],
    ['assets/chunk.5f2a11.js', 132904],
    ['assets/sw.b7e4c3.js', 4012],
  ],
};

const PROFILES = {
  mirror: {
    title: 'Package Mirror',
    prefixes: ['/dl/', '/assets/'],
    cache: 'public, max-age=86400',
    disposition: 'attachment',
    note: 'rsync mirror, hourly sync',
    catalog: 'mirror',
  },
  video: {
    title: 'Media Delivery',
    prefixes: ['/media/', '/seg/'],
    cache: 'public, max-age=21600',
    disposition: 'inline',
    note: 'HLS segments, edge cache',
    catalog: 'video',
  },
  gallery: {
    title: 'Image Host',
    prefixes: ['/i/', '/media/'],
    cache: 'public, max-age=604800',
    disposition: 'inline',
    note: 'direct image host',
    catalog: 'gallery',
  },
  cdn: {
    title: 'Static Assets',
    prefixes: ['/assets/', '/static/'],
    cache: 'public, max-age=31536000, immutable',
    disposition: 'inline',
    note: 'immutable asset origin',
    catalog: 'cdn',
  },
};

const MIME = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8', '.xml': 'application/xml', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2',
  '.pdf': 'application/pdf', '.iso': 'application/octet-stream', '.xz': 'application/x-xz',
  '.gz': 'application/gzip', '.bz2': 'application/x-bzip2', '.exe': 'application/octet-stream',
  '.m4s': 'video/iso.segment', '.ts': 'video/mp2t', '.m3u8': 'application/vnd.apple.mpegurl',
  '.vtt': 'text/vtt; charset=utf-8', '.wasm': 'application/wasm',
};

const mimeOf = (name) => MIME[path.extname(name).toLowerCase()] || 'application/octet-stream';

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function human(n) {
  if (n >= 1 << 30) return (n / (1 << 30)).toFixed(1) + ' GB';
  if (n >= 1 << 20) return (n / (1 << 20)).toFixed(1) + ' MB';
  if (n >= 1 << 10) return (n / (1 << 10)).toFixed(1) + ' KB';
  return n + ' B';
}

// stable per-entry metadata: same name -> same size/mtime/etag on every boot
function entryMeta(profileKey, name, size) {
  const h = crypto.createHash('sha256').update(profileKey + '/' + name).digest();
  const seed = h.readUInt32BE(0);
  const daysAgo = 2 + (h[4] % 40);
  const mtime = Date.now() - daysAgo * 86400000 - (h[5] % 86400) * 1000;
  const etag = '"' + h.subarray(0, 8).toString('hex') + '-' + size.toString(16) + '"';
  return { seed, mtime, etag };
}

function catalogOf(key) {
  const rows = CATALOGS[key] || [];
  return rows.map(([name, size]) => {
    const m = entryMeta(key, name, size);
    return { name, size, ...m };
  });
}

// --- range parsing ---------------------------------------------------------
function parseRange(h, size) {
  const m = /^bytes=(\d*)-(\d*)$/i.exec(String(h || '').trim());
  if (!m) return null; // Ignore malformed or unsupported range sets.
  const [, a, b] = m;
  if (!a && !b) return null;
  const total = BigInt(size);
  let start, end;
  try {
    if (!a) {
      const suffix = BigInt(b);
      if (suffix === 0n || total === 0n) return { unsatisfiable: true };
      start = suffix >= total ? 0n : total - suffix;
      end = total - 1n;
    } else {
      start = BigInt(a);
      end = b ? BigInt(b) : total - 1n;
    }
  } catch { return null; }
  if (start > end || start >= total) return { unsatisfiable: true };
  if (end >= total) end = total - 1n;
  return { start: Number(start), end: Number(end) };
}

// --- page ------------------------------------------------------------------
function indexPage(profile, profileKey, items) {
  const total = items.reduce((a, x) => a + x.size, 0);
  const rows = items.map((x) => {
    const href = profile.prefixes[0] + x.name;
    return '<tr><td><a href="' + esc(href) + '">' + esc(x.name) + '</a></td>' +
      '<td class="n">' + human(x.size) + '</td>' +
      '<td class="n">' + new Date(x.mtime).toISOString().slice(0, 10) + '</td>' +
      '<td class="h">' + esc(x.etag.slice(1, 9)) + '</td></tr>';
  }).join('\n');

  return '<!DOCTYPE html>\n<html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>' + esc(profile.title) + '</title>' +
    '<link rel="stylesheet" href="/assets/main.1b8d33.css">' +
    '</head><body>' +
    '<header><h1>' + esc(profile.title) + '</h1><p>' + esc(profile.note) +
    ' &middot; ' + items.length + ' objects &middot; ' + human(total) + ' total</p></header>' +
    '<main><table><thead><tr><th>Object</th><th class="n">Size</th><th class="n">Modified</th><th>ETag</th></tr></thead>' +
    '<tbody>\n' + rows + '\n</tbody></table></main>' +
    '<footer>index generated ' + new Date().toISOString().replace('T', ' ').slice(0, 19) + ' UTC</footer>' +
    '</body></html>';
}

function notFoundPage() {
  return '<!DOCTYPE html>\n<html lang="en"><head><meta charset="utf-8"><title>404 Not Found</title>' +
    '<link rel="stylesheet" href="/assets/main.1b8d33.css"></head>' +
    '<body><main class="err"><h1>404 Not Found</h1>' +
    '<p>The requested object does not exist on this server.</p></main>' +
    '</body></html>';
}

const NGINX_INDEX = '<!DOCTYPE html>\n<html>\n<head>\n<title>Welcome to nginx!</title>\n</head>\n<body>\n' +
  '<h1>Welcome to nginx!</h1>\n<p>If you see this page, the nginx web server is successfully installed and\n' +
  'working. Further configuration is required.</p>\n</body>\n</html>\n';

// --- surface ---------------------------------------------------------------
function createSurface(opts = {}) {
  const profileKey = String(opts.profile || 'mirror').toLowerCase();
  const realDir = (d) => {
    if (!d) return '';
    try { return fs.realpathSync(path.resolve(d)); } catch { return ''; }
  };
  const siteDir = realDir(opts.siteDir);
  const assetDir = realDir(opts.assetDir);
  const insideRoot = (root, target) => {
    const rel = path.relative(root, target);
    return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
  };
  const banner = opts.banner === undefined ? 'nginx/1.24.0' : String(opts.banner);
  const stats = typeof opts.stats === 'function' ? opts.stats : () => ({});

  const profile = PROFILES[profileKey] || null;
  const items = profile ? catalogOf(profile.catalog) : [];
  const byPath = new Map();
  if (profile) {
    for (const it of items) {
      for (const p of profile.prefixes) byPath.set(p + it.name, it);
    }
  }
  const indexBody = profile ? Buffer.from(indexPage(profile, profileKey, items)) : null;
  const notFound = Buffer.from(notFoundPage());

  const baseHeaders = () => (banner ? { Server: banner } : {});

  // real files on disk take precedence when SITE_DIR is set
  function diskFile(pathname) {
    if (!siteDir) return null;
    let rel;
    try { rel = decodeURIComponent(pathname).replace(/^\/+/, ''); } catch { return null; }
    if (rel === '') rel = 'index.html';
    if (rel.includes('\0') || rel.split(/[\\/]/).some((s) => s === '..')) return null;
    const full = path.resolve(siteDir, rel);
    if (!insideRoot(siteDir, full)) return null;
    try {
      let candidate = full;
      if (fs.statSync(candidate).isDirectory()) candidate = path.join(candidate, 'index.html');
      const canonical = fs.realpathSync(candidate);
      if (!insideRoot(siteDir, canonical)) return null;
      const st = fs.statSync(canonical);
      if (!st.isFile() || !st.size || st.size > (64 << 20)) return null;
      return { type: mimeOf(canonical), size: st.size, mtime: st.mtimeMs, etag: undefined, read: (a, b) => readSlice(canonical, a, b) };
    } catch { return null; }
  }

  // The generated pages point at /assets/*; those live in public/assets and
  // have to resolve even when SITE_DIR is not set, or the index ships a
  // stylesheet link that 404s on every load.
  function assetFile(pathname) {
    if (!assetDir || !pathname.startsWith('/assets/')) return null;
    let rel;
    try { rel = decodeURIComponent(pathname.slice('/assets/'.length)); } catch { return null; }
    if (!rel || rel.includes('\0') || rel.split(/[\\/]/).some((x) => x === '..')) return null;
    const full = path.resolve(assetDir, rel);
    if (!insideRoot(assetDir, full)) return null;
    try {
      const canonical = fs.realpathSync(full);
      if (!insideRoot(assetDir, canonical)) return null;
      const st = fs.statSync(canonical);
      if (!st.isFile() || !st.size || st.size > (64 << 20)) return null;
      return { type: mimeOf(canonical), size: st.size, mtime: st.mtimeMs, etag: undefined, read: (a, b) => readSlice(canonical, a, b) };
    } catch { return null; }
  }

  function synthFor(pathname) {
    const it = byPath.get(pathname);
    if (!it) return null;
    return {
      type: mimeOf(it.name), size: it.size, mtime: it.mtime, etag: it.etag,
      read: (a, b) => synthRead(it.seed, a, b),
    };
  }

  function serveObject(method, obj, headers) {
    const inm = headers['if-none-match'];
    if (obj.etag && inm && String(inm).split(',').some((t) => t.trim() === obj.etag)) {
      return { status: 304, headers: { ...baseHeaders(), ETag: obj.etag }, body: Buffer.alloc(0) };
    }
    const ims = headers['if-modified-since'];
    if (!inm && ims) {
      const t = Date.parse(ims);
      if (Number.isFinite(t) && Math.floor(obj.mtime / 1000) * 1000 <= t) {
        return { status: 304, headers: { ...baseHeaders(), ETag: obj.etag }, body: Buffer.alloc(0) };
      }
    }

    const range = parseRange(headers.range, obj.size);
    const common = {
      ...baseHeaders(),
      'Content-Type': obj.type,
      'Accept-Ranges': 'bytes',
      'Cache-Control': profile ? profile.cache : 'public, max-age=3600',
      'Last-Modified': new Date(obj.mtime).toUTCString(),
    };
    if (obj.etag) common.ETag = obj.etag;
    if (profile && profile.disposition === 'attachment') common['Content-Disposition'] = 'attachment';

    if (range?.unsatisfiable) {
      return { status: 416, headers: { ...common, 'Content-Range': 'bytes */' + obj.size, 'Content-Length': '0', 'Cache-Control': 'no-store' }, body: Buffer.alloc(0) };
    }
    if (range) {
      let { start, end } = range;
      if (end - start + 1 > MAX_RANGE) end = start + MAX_RANGE - 1;
      const body = method === 'HEAD' ? Buffer.alloc(0) : obj.read(start, end + 1);
      return {
        status: 206,
        headers: {
          ...common,
          'Content-Range': 'bytes ' + start + '-' + end + '/' + obj.size,
          'Content-Length': String(end - start + 1),
        },
        body,
      };
    }

    // No range: the whole object.
    //
    // Small objects go out in one piece. A large GET is refused with 416 and a
    // Content-Range of */size: the client is told the object exists and how
    // big it is, but has to ask for a slice, which keeps one request from
    // pulling gigabytes out of a synthesised catalogue. HEAD still answers in
    // full, because a client that never asks for the body must not be told the
    // object is unusable.
    const outHeaders = { ...common, 'Content-Length': String(obj.size) };
    if (method === 'HEAD') return { status: 200, headers: outHeaders, body: Buffer.alloc(0) };
    if (obj.size > MAX_RANGE) {
      const r = { ...common, 'Content-Range': 'bytes */' + obj.size, 'Cache-Control': 'no-store' };
      return { status: 416, headers: r, body: Buffer.alloc(0) };
    }
    return { status: 200, headers: outHeaders, body: obj.read(0, obj.size) };
  }

  return {
    profile: profileKey,
    prefixes: profile ? profile.prefixes.slice() : [],

    // returns { status, headers, body }  (404 is a normal return, not null)
    handle(pathname, method, headers = {}) {
      // `none` means "no generated catalogue"; a SITE_DIR still serves files.
      if (profileKey === 'none' && !siteDir) return null;
      const m = method === 'HEAD' ? 'HEAD' : 'GET';

      if (profileKey === 'none') {
        const disk = diskFile(pathname);
        if (disk) return serveObject(m, disk, headers);
        return {
          status: 404,
          headers: {
            ...baseHeaders(), 'Content-Type': 'text/html; charset=utf-8',
            'Content-Length': String(notFound.length), 'Cache-Control': 'no-store',
          },
          body: m === 'HEAD' ? Buffer.alloc(0) : notFound,
        };
      }

      if (pathname === '/' || pathname === '/index.html') {
        if (!profile) {
          const b = Buffer.from(NGINX_INDEX);
          return { status: 200, headers: { ...baseHeaders(), 'Content-Type': 'text/html', 'Content-Length': String(b.length) }, body: m === 'HEAD' ? Buffer.alloc(0) : b };
        }
        return {
          status: 200,
          headers: {
            ...baseHeaders(), 'Content-Type': 'text/html; charset=utf-8',
            'Content-Length': String(indexBody.length), 'Cache-Control': 'public, max-age=300',
          },
          body: m === 'HEAD' ? Buffer.alloc(0) : indexBody,
        };
      }

      if (pathname === '/robots.txt') {
        const b = Buffer.from('User-agent: *\nAllow: /\nDisallow: /api/\n');
        return { status: 200, headers: { ...baseHeaders(), 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': String(b.length), 'Cache-Control': 'public, max-age=3600' }, body: b };
      }

      if (pathname === '/sitemap.xml' && profile) {
        const urls = items.map((x) => '  <url><loc>' + esc(profile.prefixes[0] + x.name) + '</loc><lastmod>' +
          new Date(x.mtime).toISOString().slice(0, 10) + '</lastmod></url>').join('\n');
        const b = Buffer.from('<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' + urls + '\n</urlset>\n');
        return { status: 200, headers: { ...baseHeaders(), 'Content-Type': 'application/xml', 'Content-Length': String(b.length), 'Cache-Control': 'public, max-age=3600' }, body: m === 'HEAD' ? Buffer.alloc(0) : b };
      }

      // Report the measured counters rather than placeholders, so /api/stats
      // matches what the process has actually moved.
      if (pathname === '/api/stats') {
        const s = stats() || {};
        // Public counters only. Session counts are operational detail, not
        // something an unauthenticated caller gets to read.
        const b = Buffer.from(JSON.stringify({
          objects: items.length,
          catalog_bytes: items.reduce((a, x) => a + x.size, 0),
          served_bytes: s.bytesOut || 0,
          received_bytes: s.bytesIn || 0,
          requests: s.requests || 0,
          uptime_s: Math.floor(process.uptime()),
        }) + '\n');
        return { status: 200, headers: { ...baseHeaders(), 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': String(b.length), 'Cache-Control': 'no-store' }, body: m === 'HEAD' ? Buffer.alloc(0) : b };
      }

      const disk = diskFile(pathname);
      if (disk) return serveObject(m, disk, headers);

      const synth = synthFor(pathname);
      if (synth) return serveObject(m, synth, headers);

      const asset = assetFile(pathname);
      if (asset) return serveObject(m, asset, headers);

      return {
        status: 404,
        headers: {
          ...baseHeaders(), 'Content-Type': 'text/html; charset=utf-8',
          'Content-Length': String(notFound.length), 'Cache-Control': 'no-store',
        },
        body: m === 'HEAD' ? Buffer.alloc(0) : notFound,
      };
    },
  };
}

// Endpoint paths are drawn from the same family the catalogue uses, so the
// path always sits under a prefix the page already serves.
function pickEndpoint(profileKey, rand = crypto.randomBytes) {
  const p = PROFILES[String(profileKey || '').toLowerCase()];
  if (!p) return '/' + rand(16).toString('hex');
  const prefix = p.prefixes[0];
  const catalog = CATALOGS[p.catalog] || [];
  const pick = catalog[rand(1)[0] % catalog.length] || [rand(8).toString('hex') + '.bin'];
  const base = String(pick[0]).split('/').pop();
  const ext = path.extname(base) || '.bin';
  const stem = base.slice(0, base.length - ext.length).replace(/[^A-Za-z0-9._-]/g, '') || 'index';
  return prefix + stem + '.' + rand(4).toString('hex') + ext;
}

const PROFILE_KEYS = Object.keys(PROFILES).concat(['nginx', 'none']);
// --- end site/surface.mjs ---


const env = process.env;
const bool = (v, d = false) => (v === undefined ? d : v === '1' || v === 'true');

const PORT = Number(env.SERVER_PORT || env.PORT || 8080);
const BIND = env.BIND || '0.0.0.0';

// Which surface preset this host serves. It selects the pages, the object
// catalogue and the cache headers, so it is a deployment setting, not decor.
const PROFILE = String(env.PROFILE || 'mirror').toLowerCase();

// Byte and request counters. /api/stats reports these values directly.
const STATS = { bytesIn: 0, bytesOut: 0, requests: 0, sessions: 0 };
const WIRE2 = bool(env.WIRE2, true);          
const QUIET = bool(env.QUIET, false);
const PANEL = bool(env.PANEL, false);             

const HEALTH_PATH = (env.HEALTH_PATH === undefined || env.HEALTH_PATH === '0') ? '' : String(env.HEALTH_PATH);
const HEALTH_BODY = env.HEALTH_BODY || '{"status":"ok"}';

// --- persistent state: 默认存放在 /tmp 目录以适配只读文件系统 ---
const DEFAULT_STATE_DIR = fs.existsSync('/tmp') ? '/tmp' : os.tmpdir();
const STATE_FILE = env.STATE_FILE === undefined
  ? path.join(DEFAULT_STATE_DIR, '.gw-state.json')
  : String(env.STATE_FILE);

const loadState = () => {
  if (!STATE_FILE) return {};
  try {
    const st = fs.statSync(STATE_FILE);
    // 仅允许当前用户读写，防止多租户环境下被其他用户篡改
    if ((st.mode & 0o077) !== 0) return {};
    const j = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    return j && typeof j === 'object' && !Array.isArray(j) ? j : {};
  } catch { return {}; }
};

const saveState = (o) => {
  if (!STATE_FILE) return;
  const target = path.resolve(STATE_FILE);
  const temp = target + '.' + process.pid + '.' + crypto.randomBytes(8).toString('hex') + '.tmp';
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(temp, JSON.stringify(o, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    fs.chmodSync(temp, 0o600);
    fs.renameSync(temp, target);
    fs.chmodSync(target, 0o600);
  } catch (e) {
    try { fs.unlinkSync(temp); } catch { }
    // 如果 /tmp 也因特殊沙箱策略不可写，打印警告而非直接崩溃
    console.warn('[warn] STATE_FILE could not be written securely:', e?.message || e);
  }
};
// ENDPOINT is a path, not just a file name. The mirror surface generates
// nested ones, so reject empty segments and traversal components.
const EP_OK = (s) => typeof s === 'string' && s.length <= 201 &&
  /^\/(?:[A-Za-z0-9._~-]+\/)*[A-Za-z0-9._~-]+$/.test(s) &&
  !s.split('/').some((seg) => seg === '.' || seg === '..');
const LEGACY_SECRET_HASH = '6617864a214b28ea134a9d0450a138b158a491d4d56f9ad9ee0eaab06813ec3d';
const isStrongSecret = (s) => typeof s === 'string' && /^[0-9a-fA-F]{64}$/.test(s) && new Set(s.toLowerCase()).size >= 12 && crypto.createHash('sha256').update(s).digest('hex') !== LEGACY_SECRET_HASH;
const SAVED = loadState();
const ENDPOINT = env.ENDPOINT !== undefined ? String(env.ENDPOINT) : (EP_OK(SAVED.endpoint) ? SAVED.endpoint : '/dl/ubuntu-24.04-live-server-amd64.20bc02a3.iso');
const SECRET = env.SECRET ? String(env.SECRET) : (isStrongSecret(SAVED.secret) ? SAVED.secret : crypto.randomBytes(32).toString('hex'));
// NODE_ID pins the wire id. Dashed and un-dashed UUID forms identify the same bytes.
const NODE_ID_RAW = env.NODE_ID === undefined ? '' : String(env.NODE_ID);
const NODE_ID_HEX = NODE_ID_RAW.replace(/-/g, '');
const ID_FROM_ENV = /^[0-9a-fA-F]{32}$/.test(NODE_ID_RAW) || /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(NODE_ID_RAW);
const ID = ID_FROM_ENV ? Buffer.from(NODE_ID_HEX, 'hex') : (SECRET ? crypto.createHash('sha256').update(SECRET).digest().subarray(0, 16) : crypto.randomBytes(16));

const die = (msg) => { throw new Error('[cfg] ' + msg); };
const validateConfig = () => {
  if (env.ENDPOINT !== undefined && !EP_OK(ENDPOINT)) die('ENDPOINT must be a plain path with no empty, . or .. segments.');
  if (!isStrongSecret(SECRET)) die('Set SECRET to a cryptographically random 32-byte value encoded as 64 hexadecimal characters.');
  if (env.NODE_ID !== undefined && !ID_FROM_ENV) die('NODE_ID must be a UUID (8-4-4-4-12) or 32 hex characters.');
  if (env.TLS_CERT && !env.TLS_KEY || env.TLS_KEY && !env.TLS_CERT) die('TLS_CERT and TLS_KEY must be configured together.');
};

const MODE_1_ON = bool(env.BIN_A, true);
const MODE_2_ON = bool(env.BIN_B, true);
const MODE_ON = MODE_1_ON || MODE_2_ON;
const hexKey = (s) => {
  const raw = String(s);
  const uuid = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(raw);
  const hex = /^[0-9a-fA-F]{32}$/.test(raw);
  return uuid || hex ? Buffer.from(raw.replace(/-/g, ''), 'hex') : null;
};
const ID_BYTES = env.ID_BYTES === undefined ? ID : hexKey(env.ID_BYTES);
const ID_TEXT = ID_BYTES
  ? (() => { const h = ID_BYTES.toString('hex'); return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`; })()
  : '';
const PASSPHRASE = env.KEY_B || SECRET || crypto.randomBytes(32).toString('hex');

const PASS_HASH = crypto.createHash('sha224').update(PASSPHRASE, 'utf8').digest();

const validateOptionalKeys = () => {
  if (env.ID_BYTES !== undefined && !ID_BYTES) die('ID_BYTES must be a UUID (8-4-4-4-12) or 32 hex characters.');
  if (env.KEY_B !== undefined && !/^[!-~]{32,200}$/.test(env.KEY_B)) die('KEY_B must be at least 32 printable ASCII characters.');
};

const SUBS = (env.SUBPROTO || 'graphql-transport-ws,graphql-ws,mqtt,echo')
  .split(',').map((s) => s.trim()).filter(Boolean);

const ACK_V2 = env.ACK_FRAME !== undefined ? Buffer.from(env.ACK_FRAME) : Buffer.from('{"type":"connection_ack"}');

const ACK_PAD = (q) => Buffer.from(`{"type":"connection_ack","payload":{"pad":${q}}}`);

const SUB_ERR = (id) => Buffer.from(JSON.stringify({ id, type: 'error', payload: [{ message: 'PersistedQueryNotFound' }] }));
const SUB_DONE = (id) => Buffer.from(JSON.stringify({ id, type: 'complete' }));
const ACK_COMPAT = Buffer.from([0, 0]);

const MSG_ERR = (m) => Buffer.from(JSON.stringify({ type: 'connection_error', payload: [{ message: m }] }));
const ERR_V2 = env.ERR_FRAME !== undefined ? Buffer.from(env.ERR_FRAME) : MSG_ERR('Unauthorized');
const ERR_INIT_TIMEOUT = MSG_ERR('Connection initialisation timeout');
const ERR_TOO_MANY_INIT = MSG_ERR('Too many initialisation requests');
const ERR_BAD_MSG = MSG_ERR('Invalid message received');
const ERR_UNAVAIL = MSG_ERR('Service unavailable');

const PING_TEXT = Buffer.from('{"type":"ping"}');
const PONG_TEXT = Buffer.from('{"type":"pong"}');

const subNext = (id) => Buffer.from(JSON.stringify({ type: 'next', id, payload: { data: null, errors: [{ message: 'Unknown field.' }] } }));
const subDone = (id) => Buffer.from(JSON.stringify({ type: 'complete', id }));

const PADQ_CFG = Math.min(65536, Math.max(128, Number(env.PADQ || 512) || 512));
const COALESCE_MS = Math.min(50, Math.max(0, Number(env.COALESCE_MS ?? 3)));
const randChunk = (q) => Math.min(65535, q * 4 + Math.floor(Math.random() * (q * 12 + 1)));

export const encUnit = (data, q) => {
  if (data.length > 0xffff) throw new RangeError('padding unit payload exceeds 65535 bytes');
  const need = 2 + data.length;
  const total = Math.ceil(need / q) * q;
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

const ALLOW_LOOPBACK = bool(env.ALLOW_LOOPBACK, false);
const ALLOW_PRIVATE = bool(env.ALLOW_PRIVATE, false);
const DENY_PORTS = new Set((env.DENY_PORTS ||
  '22,23,25,110,143,445,512,513,514,1433,1521,3306,3389,5432,5900,6379,9200,9300,11211,2375,2376,27017'
).split(',').map((s) => Number(s.trim())).filter((n) => Number.isInteger(n)));

const MAX_FRAME = Number(env.MAX_FRAME || 1 << 20);          
const MAX_BUFFER = Number(env.MAX_BUFFER || 4 << 20);        
const MAX_SESSIONS = Number(env.MAX_SESSIONS || 128);
const HS_TIMEOUT = Number(env.HS_TIMEOUT_MS || 10_000);      

// --- idle behaviour --------------------------------------------------------
// Two rules drive this, in order:
//   1. throughput is never capped. When bytes are moving they move at link
//      speed: no sleeps, no token bucket, no artificial pacing.
//   2. the keep-alive interval grows while the connection carries no data and
//      returns to its nominal cadence as soon as data moves again.
//
// ACTIVE  <= IDLE_ACTIVE_MS since last byte  -> nominal interval
// QUIET   <= IDLE_DEEP_MS                    -> x PING_QUIET_MULT
// DEEP    beyond that                        -> x PING_DEEP_MULT, minimal frames
const IDLE_ACTIVE_MS = Math.max(1000, Number(env.IDLE_ACTIVE_MS || 45_000));
const IDLE_DEEP_MS = Math.max(IDLE_ACTIVE_MS, Number(env.IDLE_DEEP_MS || 300_000));
const PING_QUIET_MULT = Math.min(20, Math.max(1, Number(env.PING_QUIET_MULT || 3)));
const PING_DEEP_MULT = Math.min(60, Math.max(PING_QUIET_MULT, Number(env.PING_DEEP_MULT || 9)));

// 0 = never reap. An idle connection may stay open indefinitely.
const IDLE_TIMEOUT = Number(env.IDLE_TIMEOUT_MS !== undefined ? env.IDLE_TIMEOUT_MS : 0);
const IDLE_TICK = Math.max(1000, Math.min(15_000, Math.floor(Math.max(IDLE_TIMEOUT, 4000) / 4)));
const PING_MS = Number(env.PING_MS || 30_000);
const PING_JITTER = Math.min(0.9, Math.max(0, Number(env.PING_JITTER ?? 0) || 0));

// TLS is opt-in. Set it when the port is exposed directly; leave it off when
// a load balancer or platform edge already terminates TLS, because a second
// layer inside the container is redundant and costs an extra handshake.
const TLS_CERT = env.TLS_CERT ? String(env.TLS_CERT) : '';
const TLS_KEY = env.TLS_KEY ? String(env.TLS_KEY) : '';
const TLS_ON = !!(TLS_CERT && TLS_KEY);

const NOT_FOUND = '<!doctype html><html><head><meta charset="utf-8"><title>404 Not Found</title></head>' +
  '<body><h1>404 Not Found</h1></body></html>';

let dateMemo = { at: 0, s: '' };
const httpDate = () => {
  const t = Math.floor(Date.now() / 1000);
  if (dateMemo.at !== t) dateMemo = { at: t, s: new Date(t * 1000).toUTCString() };
  return dateMemo.s;
};
const raw404 = () => Buffer.from(
  'HTTP/1.1 404 Not Found\r\n' +
  `Date: ${httpDate()}\r\n` +
  'Content-Type: text/html; charset=utf-8\r\n' +
  `Content-Length: ${Buffer.byteLength(NOT_FOUND)}\r\n` +
  'Connection: close\r\n\r\n' + NOT_FOUND);

const rawHealth = () => Buffer.from(
  'HTTP/1.1 200 OK\r\n' +
  `Date: ${httpDate()}\r\n` +
  'Content-Type: application/json; charset=utf-8\r\n' +
  `Content-Length: ${Buffer.byteLength(HEALTH_BODY)}\r\n` +
  'Connection: close\r\n\r\n' + HEALTH_BODY);

const PANEL_PAGE = '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
  '<title>status</title></head><body><h1>Service status</h1>' +
  '<p>Operational</p></body></html>';

const SERVER_BANNER = env.SERVER_BANNER === undefined ? 'nginx/1.24.0' : String(env.SERVER_BANNER);

// The public surface: the pages, the object catalogue and the headers the
// selected preset serves.
const SITE = createSurface({
  profile: PROFILE,
  // SITE_DIR is resolved against the process cwd. An empty value, or a value
  // that is not a directory, means "serve nothing from disk" rather than
  // letting every path fall through to the 404 body.
  siteDir: (() => {
    const d = env.SITE_DIR === undefined ? '' : String(env.SITE_DIR);
    if (!d) return '';
    const abs = path.resolve(d);
    try { return fs.statSync(abs).isDirectory() ? abs : ''; } catch { return ''; }
  })(),
  banner: SERVER_BANNER,
  stats: () => ({ ...STATS, sessions: sessions.size }),
});

const STATUS_TEXT = {
  200: 'OK', 204: 'No Content', 206: 'Partial Content', 301: 'Moved Permanently',
  304: 'Not Modified', 403: 'Forbidden', 404: 'Not Found', 416: 'Range Not Satisfiable',
};

function rawHead(r, method = 'GET') {
  const st = STATUS_TEXT[r.status] || 'OK';
  const body = Buffer.isBuffer(r.body) ? r.body : Buffer.from(r.body || '');
  const h = r.headers || {};
  const lines = [`HTTP/1.1 ${r.status} ${st}`];
  if (!('Date' in h)) lines.push(`Date: ${httpDate()}`);
  for (const k of Object.keys(h)) {
    const v = h[k];
    if (v === undefined || v === null || v === '') continue;
    const safeKey = String(k).replace(/[\r\n:]/g, '');
    const safeVal = String(v).replace(/[\r\n]/g, '');
    if (safeKey) lines.push(`${safeKey}: ${safeVal}`);
  }
  if (r.status !== 304 && !('Content-Length' in h)) lines.push(`Content-Length: ${body.length}`);
  lines.push('Connection: close');
  return Buffer.from(lines.join('\r\n') + '\r\n\r\n');
}

function rawReply(r, method = 'GET') {
  const head = rawHead(r, method);
  if (method === 'HEAD' || r.status === 304) return head;
  const body = Buffer.isBuffer(r.body) ? r.body : Buffer.from(r.body || '');
  return body.length ? Buffer.concat([head, body]) : head;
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

// Stream a large object out in bounded slices. The head goes first with its
// full Content-Length, then every slice is written under backpressure, and the
// socket is closed only after the last byte — so the body is exactly as long
// as the header says, at any file size.
async function streamReply(sock, r, method) {
  if (!sock || sock.destroyed || !sock.writable) return;
  const stream = r.stream;
  let outstanding = false;
  try {
    const head = rawHead(r, method);
    STATS.bytesOut += head.length;
    outstanding = sock.write(head) === false;
    if (outstanding && !(await drained(sock))) return;

    const block = Math.min(Math.max(4096, Number(stream.block) || 65536), 1 << 20);
    const total = stream.size;
    for (let pos = 0; pos < total;) {
      if (sock.destroyed || !sock.writable) return;
      const n = Math.min(block, total - pos);
      const chunk = stream.read(pos, pos + n);
      if (!chunk || chunk.length !== n) throw new Error('short read at ' + pos);
      pos += n;
      STATS.bytesOut += chunk.length;
      outstanding = sock.write(chunk) === false;
      if (outstanding && !(await drained(sock))) return;
    }
    sock.end();
  } catch {
    try { sock.destroy(); } catch {  }
  }
}

const reqPath = (raw) => { try { return new URL(raw, 'http://x').pathname; } catch { return null; } };

const log = (...a) => { if (!QUIET) console.log(...a); };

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
    const v4 = s.slice(i + 1);
    tail = Buffer.from(v4.split('.').map(Number));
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
    const allZero = b.every((x) => x === 0);
    const isV4mapped = b.subarray(0, 10).every((x) => x === 0) && b[10] === 0xff && b[11] === 0xff;
    if (isV4mapped) return blockedReason([...b.subarray(12)].join('.'), port);
    if (allZero) return 'unspecified';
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

const DNS_CACHE = new Map();
const DNS_TTL = Math.max(0, Number(env.DNS_CACHE_MS || 60_000));
export function resolveTarget(host, port, cb) {
  const fam = net.isIP(host);
  if (fam) {
    const why = blockedReason(host, port);
    return cb(why ? new Error(why) : null, host, fam);
  }
  if (!/^[A-Za-z0-9._-]{1,253}$/.test(host)) return cb(new Error('bad-host'));
  const key = host.toLowerCase();
  const hit = DNS_TTL > 0 ? DNS_CACHE.get(key) : null;
  if (hit && hit.exp > Date.now()) {
    const bad = firstBlocked(hit.list.map((a) => a.address), port);
    if (bad) return cb(new Error('blocked-by-policy:' + bad.address));
    return cb(null, hit.list[0].address, hit.list[0].family);
  }
  dns.lookup(host, { all: true, verbatim: true }, (err, list) => {
    if (err || !list || !list.length) return cb(err || new Error('dns'));
    if (DNS_TTL > 0) {
      if (DNS_CACHE.size >= 1024) DNS_CACHE.clear();
      DNS_CACHE.set(key, { list, exp: Date.now() + DNS_TTL });
    }
    const bad = firstBlocked(list.map((a) => a.address), port);
    if (bad) return cb(new Error('blocked-by-policy:' + bad.address));
    cb(null, list[0].address, list[0].family);
  });
}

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
  const r = reason ? Buffer.from(reason) : Buffer.alloc(0);
  const p = Buffer.alloc(2 + r.length);
  p.writeUInt16BE(code, 0);
  r.copy(p, 2);
  return frameOp(0x8, p.subarray(0, 125));
}

export function readFrame(b, max = MAX_FRAME) {
  if (b.length < 2) return null;
  const rsv = b[0] & 0x70;
  const op = b[0] & 0x0f, fin = !!(b[0] & 0x80), masked = !!(b[1] & 0x80);
  if (rsv !== 0 || ![0x0, 0x1, 0x2, 0x8, 0x9, 0xa].includes(op)) return { err: 'bad-frame' };
  let len = b[1] & 0x7f, off = 2;
  if (len === 126) {
    if (b.length < 4) return null;
    len = b.readUInt16BE(2); off = 4;
    if (len < 126) return { err: 'bad-length' };
  } else if (len === 127) {
    if (b.length < 10) return null;
    if (b[2] & 0x80) return { err: 'bad-length' };
    const big = b.readBigUInt64BE(2);
    if (big < 65536n) return { err: 'bad-length' };
    if (big > BigInt(max)) return { err: 'too-large' };
    len = Number(big); off = 10;
  }
  if (len > max) return { err: 'too-large' };
  if (!masked) return { err: 'unmasked' };
  if (op >= 0x8 && (!fin || len > 125)) return { err: 'bad-control' };
  const moff = off + 4;
  if (b.length < moff + len) return null;
  const payload = Buffer.from(b.subarray(moff, moff + len));
  const m = b.subarray(off, moff);
  for (let i = 0; i < payload.length; i++) payload[i] ^= m[i & 3];
  if (op === 0x8) {
    if (payload.length === 1) return { err: 'bad-close' };
    if (payload.length >= 2) {
      const code = payload.readUInt16BE(0);
      const validCode = (code >= 1000 && code <= 1014 && ![1004, 1005, 1006].includes(code)) || (code >= 3000 && code <= 4999);
      if (!validCode) return { err: 'bad-close' };
      try { new TextDecoder('utf-8', { fatal: true }).decode(payload.subarray(2)); } catch { return { err: 'bad-close' }; }
    }
  }
  return { op, fin, payload, rest: b.subarray(moff + len) };
}

export function parseHead(buf, id = ID) {
  if (buf.length < 19) return null;
  if (!crypto.timingSafeEqual(buf.subarray(1, 17), id)) return { bad: true };  
  const ext = buf[17];
  if (buf.length < 22 + ext) return null;
  const cmd = buf[18 + ext];
  const port = buf.readUInt16BE(19 + ext);
  const kind = buf[21 + ext];
  let addr, off;
  if (kind === 1) {
    if (buf.length < 26 + ext) return null;
    addr = [...buf.subarray(22 + ext, 26 + ext)].join('.');
    off = 26 + ext;
  } else if (kind === 2) {
    if (buf.length < 23 + ext) return null;
    const l = buf[22 + ext];
    if (!l) return { bad: true };
    if (buf.length < 23 + ext + l) return null;
    addr = buf.subarray(23 + ext, 23 + ext + l).toString('latin1');
    off = 23 + ext + l;
  } else if (kind === 3) {
    if (buf.length < 38 + ext) return null;
    addr = buf.subarray(22 + ext, 38 + ext).toString('hex').match(/.{4}/g).join(':');
    off = 38 + ext;
  } else return { bad: true };
  if (cmd !== 1) return { bad: true };
  return { addr, port, rest: buf.subarray(off) };
}

export function buildHead(addr, port, { ext = Buffer.alloc(0) } = {}) {
  const fam = net.isIP(addr);
  let kind, mid;
  if (fam === 4) { kind = 1; mid = Buffer.from(addr.split('.').map(Number)); }
  else if (fam === 6) {
    kind = 3;
    const b = v6bytes(addr);
    mid = Buffer.from(b.toString('hex'), 'hex');
  } else {
    kind = 2;
    const b = Buffer.from(addr, 'latin1');
    mid = Buffer.concat([Buffer.from([b.length]), b]);
  }
  const p = Buffer.alloc(2);
  p.writeUInt16BE(port, 0);
  return Buffer.concat([Buffer.from([1]), ID, Buffer.from([ext.length]), ext,
    Buffer.from([1]), p, Buffer.from([kind]), mid]);
}

export function parseRawReq(b) {
  if (b.length < 3) return null;
  const cmd = b[0], atyp = b[1];
  let addr, off;
  if (atyp === 1) {
    if (b.length < 8) return null;
    addr = [...b.subarray(2, 6)].join('.'); off = 6;
  } else if (atyp === 3) {
    const l = b[2];
    if (b.length < 5 + l) return null;
    addr = b.subarray(3, 3 + l).toString('latin1'); off = 3 + l;
  } else if (atyp === 4) {
    if (b.length < 20) return null;
    addr = b.subarray(2, 18).toString('hex').match(/.{4}/g).join(':'); off = 18;
  } else return { bad: true };
  const port = b.readUInt16BE(off);
  if (cmd !== 1) return { bad: true };
  if (!addr || !port) return { bad: true };
  const tail = b.subarray(off + 2);
  const rest = tail.length >= 2 && tail[0] === 0x0d && tail[1] === 0x0a ? tail.subarray(2) : tail;
  return { addr, port, rest };
}

const sessions = new Set();
const idleChecks = new Map();
const idleScanner = setInterval(() => { for (const fn of idleChecks.values()) { try { fn(); } catch {} } }, IDLE_TICK);
idleScanner.unref?.();

function deny(socket, pathname = null) {       
  try { socket.end(denyBytes(pathname)); } catch {  }   
  setTimeout(() => { try { socket.destroy(); } catch {  } }, 1000).unref?.();
}

const denyBytes = (pathname) => {
  if (pathname !== null) {
    const r = SITE.handle(pathname, 'GET', {});
    // Only a complete, small reply can stand in for the refusal. A streamed
    // object would need its whole body to be honest about Content-Length, so
    // a refused request never gets one: it gets the plain 404 instead.
    if (r && !r.stream && r.body && r.body.length <= 65536) return rawReply(r);
  }
  return raw404();
};

function session(socket, { early, head, v2, raw = false }) {
  let dead = false;
  let rx = head && head.length ? head : Buffer.alloc(0);   
  let hs = early && early.length ? early : Buffer.alloc(0);
  let frag = Buffer.alloc(0);
  let fragOpcode = 0;
  let up = null;
  let dialing = false;
  let pre = Buffer.alloc(0);
  let inited = !v2;                          
  let initCount = 0;

  let rawMode = null;
  let rawBuf = Buffer.alloc(0);
  
  let padQ = 0;
  let outBuf = Buffer.alloc(0);
  let outTimer = null;

  sessions.add(socket);
  if (raw) {

    
    socket.setKeepAlive(true, 60_000);
  } else if (IDLE_TIMEOUT > 0) socket.setTimeout(IDLE_TIMEOUT);    
  socket.setNoDelay(true);                                  

  
  
  let lastIn = Date.now();
  let lastOut = Date.now();
  // Silence is measured on payload, not on control frames. Counting our own
  // heartbeat would make the link look busy forever and the idle stages would
  // never engage.
  let lastData = Date.now();
  const idleReap = null;
  if (!raw && IDLE_TIMEOUT > 0) idleChecks.set(socket, () => {
    if (!dead && Date.now() - lastIn > IDLE_TIMEOUT) finish(1000, null);
  });

  const finish = (code, reason) => {
    if (dead) return;
    dead = true;
    sessions.delete(socket); idleChecks.delete(socket);
    try { socket.end(closeFrame(code, reason)); } catch {  }
    setTimeout(() => { try { socket.destroy(); } catch {  } }, 800).unref?.();
    if (up) { try { up.destroy(); } catch {  } }
    clearTimeout(pingTimer);
    clearInterval(idleReap);
    clearTimeout(hsTimer);
    clearTimeout(outTimer);
  };

  // Nothing in here paces or caps throughput. The only thing it does under
  // load is stop reading the far end while the kernel send buffer is full,
  // so a fast transfer costs memory in the socket buffer, not in the heap.
  let bpPaused = false;
  const send = (buf) => {
    if (dead) return;
    try {
      STATS.bytesOut += buf.length;
      lastOut = Date.now();
      if (socket.write(buf) === false && up && !bpPaused) {
        bpPaused = true;
        up.pause();
        socket.once('drain', () => {
          bpPaused = false;
          try { if (!dead && up) up.resume(); } catch {  }
        });
      }
    } catch { finish(1006); }
  };

  // The same rule in the other direction: socket -> destination. When the destination
  // stops reading, stop reading the client until it drains. Without this a
  // fast client fills the heap behind a slow destination, and MAX_BUFFER ends up
  // killing a session that was only waiting.
  let upBpPaused = false;
  const upWrite = (d) => {
    if (dead || !up || !d || !d.length) return false;
    let ok = true;
    try { ok = up.write(d); } catch { return false; }
    if (ok === false && !upBpPaused) {
      upBpPaused = true;
      try { socket.pause(); } catch {  }
      up.once('drain', () => {
        upBpPaused = false;
        if (!dead) { try { socket.resume(); } catch {  } }
      });
    }
    return ok;
  };

  

  
  const outFlush = () => {
    outTimer = null;
    if (dead || !outBuf.length) return;
    const data = outBuf;
    outBuf = Buffer.alloc(0);
    if (padQ <= 0) { send(frame(data)); return; }
    for (let off = 0; off < data.length;) {
      const n = Math.min(data.length - off, randChunk(padQ));
      send(frame(encUnit(data.subarray(off, off + n), padQ)));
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

  
  const upErr = v2
    ? () => { send(frameOp(0x1, ERR_UNAVAIL)); finish(1011, null); }
    : () => finish(1002, null);
  
  const hsTimer = setTimeout(() => {
    if (v2) { send(frameOp(0x1, ERR_INIT_TIMEOUT)); return finish(4408, null); }
    finish(1002, null);
  }, HS_TIMEOUT);

  

  // Keep-alive, three stages.
  //
  // This never touches throughput: while bytes are moving the connection runs
  // at link speed and the pulse keeps its nominal cadence. The interval only
  // stretches while the connection carries nothing.
  let pingTimer = null;
  let pingMode = 0;                                  // 0 active, 1 quiet, 2 deep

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
      if (v2 ? inited : !!up) send(v2 ? frameOp(0x1, PING_TEXT) : frameOp(0x9, EMPTY));
      schedulePing(nm);
    }, Math.max(50, Math.round(base * j)));
    pingTimer.unref?.();
  };

  // Traffic resumed: snap straight back to the active cadence instead of
  // waiting out whatever long timer the idle stage installed.
  const wake = () => {
    if (PING_MS <= 0 || raw || pingMode === 0) return;
    pingMode = 0;
    if (pingTimer) { clearTimeout(pingTimer); pingTimer = null; }
    schedulePing(0);
  };

  if (PING_MS > 0 && !raw) { pingMode = idleMode(); schedulePing(pingMode); }

  

  const dial = (addr, port, { ack = true, lead = EMPTY, ackBytes = null } = {}) => {
    dialing = true;
    resolveTarget(addr, port, (err, host, family) => {       
      if (dead) return;
      if (err) {
        dialing = false;
        if (v2) send(frameOp(0x1, ERR_V2));
        return finish(v2 ? 4401 : 1008, null);
      }
      up = net.connect({ host, port, family });
      const ct = setTimeout(() => { if (dialing) { try { up.destroy(); } catch {  } upErr(); } }, HS_TIMEOUT);  
      ct.unref?.();
      up.on('connect', () => {
        clearTimeout(ct);
        dialing = false;
        if (ack) send(ackBytes ? frame(ackBytes) : (v2 ? frame(ACK_V2) : frame(ACK_COMPAT)));   
        if (lead && lead.length) upWrite(lead);
        if (pre.length) { const b = pre; pre = Buffer.alloc(0); upWrite(b); }
      });
      up.on('data', outWrite);   
      up.on('error', upErr);
      up.on('close', () => finish(1000, null));
    });
  };

  
  // A wrong suite, a wrong password or a malformed handshake gets no reply:
  // the connection is torn down without a close frame. `finish()` writes one,
  // and a close frame here would be a protocol-level answer that a plain
  // HTTP/1.1 stack would not send.
  const rawErr = () => {
    if (dead) return;
    dead = true;
    sessions.delete(socket); idleChecks.delete(socket);
    clearTimeout(pingTimer);
    clearInterval(idleReap);
    clearTimeout(hsTimer);
    clearTimeout(outTimer);
    if (up) { try { up.destroy(); } catch {  } }
    try { socket.destroy(); } catch {  }
  };

  const rawStep1 = () => {
    const h = parseHead(rawBuf, ID_BYTES);              
    if (!h) return;                                 
    if (h.bad) return rawErr();                     
    rawBuf = Buffer.alloc(0);
    clearTimeout(hsTimer);
    dial(h.addr, h.port, { ackBytes: Buffer.from([0x00, 0x00]), lead: h.rest });   
  };

  const rawStep2 = () => {
    if (rawBuf.length < 58) return;
    if (rawBuf[56] !== 0x0d || rawBuf[57] !== 0x0a) return rawErr();
    const hexStr = rawBuf.subarray(0, 56).toString('latin1');
    if (!/^[0-9a-fA-F]{56}$/.test(hexStr)) return rawErr();
    const given = Buffer.from(hexStr.toLowerCase(), 'hex');
    if (given.length !== 28 || PASS_HASH.length !== 28 || !crypto.timingSafeEqual(given, PASS_HASH)) return rawErr();
    const r = parseRawReq(rawBuf.subarray(58));
    if (!r) return;
    if (r.bad) return rawErr();
    rawBuf = Buffer.alloc(0);
    clearTimeout(hsTimer);
    dial(r.addr, r.port, { ack: false, lead: r.rest });
  };

  
  
  const hexish = (b) => {
    for (const c of b) {
      if (!((c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x46) || (c >= 0x61 && c <= 0x66) || c === 0x0d || c === 0x0a)) return false;
    }
    return true;
  };

  const rawFeed = (data) => {
    try {
      rawBuf = rawBuf.length ? Buffer.concat([rawBuf, data]) : data;
      if (rawBuf.length > MAX_BUFFER) return finish(1009, null);
      if (!rawMode) {
        if (rawBuf.length < 17) return;                     
        if (MODE_1_ON && crypto.timingSafeEqual(rawBuf.subarray(1, 17), ID_BYTES)) rawMode = 'a';
        else if (MODE_2_ON && rawBuf.length < 58 && hexish(rawBuf.subarray(0, 58))) return;   
        else if (MODE_2_ON && rawBuf.length >= 58 && rawBuf[56] === 0x0d && rawBuf[57] === 0x0a &&
          /^[0-9a-f]{56}$/i.test(rawBuf.subarray(0, 56).toString('latin1'))) rawMode = 'b';
        else return rawErr();                               
      }
      if (rawMode === 'a') rawStep1();
      else rawStep2();
    } catch { finish(1011, null); }
  };

  const step = () => {                                      
    if (dead || !hs.length) return;
    const h = parseHead(hs);
    if (!h) return;                                         
    if (h.bad) {                                            
      if (v2) send(frameOp(0x1, ERR_V2));
      return finish(1008, null);
    }
    hs = Buffer.alloc(0);
    clearTimeout(hsTimer);
    dial(h.addr, h.port, { lead: h.rest });
  };

  
  
  const doInit = (m) => {
    const p = m.payload;
    const hex32 = (s) => typeof s === 'string' && /^[0-9a-fA-F]{32}$/.test(s);
    const idb = p && hex32(p.id) ? Buffer.from(p.id, 'hex') : EMPTY;
    if (idb.length !== 16 || !crypto.timingSafeEqual(idb, ID)) {
      send(frameOp(0x1, ERR_V2));
      return finish(4401, null);
    }
    const host = p && p.target && p.target.host;
    const port = p && p.target && p.target.port;

    
    
    const wantPad = p && Number.isInteger(p.pad) && p.pad >= 128 && p.pad <= 65536 ? p.pad : 0;
    if (wantPad && v2 && !raw) padQ = wantPad;
    if (typeof host !== 'string' || !host || !Number.isInteger(port) || port < 1 || port > 65535) {
      send(frameOp(0x1, ERR_V2));                       
      return finish(4401, null);
    }

    

    resolveTarget(host, port, (err, ip) => {
      if (dead) return;
      if (err) { send(frameOp(0x1, ERR_V2)); return finish(4401, null); }
      inited = true;
      clearTimeout(hsTimer);
      send(frameOp(0x1, padQ ? ACK_PAD(padQ) : ACK_V2));   
      dial(ip, port, { ack: false });                        
    });
  };

  const protoMsg = (payload) => {                            
    if (payload.length > 8192) { send(frameOp(0x1, ERR_BAD_MSG)); finish(4400, null); return false; }
    let m;
    try { m = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(payload)); } catch { send(frameOp(0x1, ERR_BAD_MSG)); finish(4400, null); return false; }
    if (!m || typeof m.type !== 'string') { send(frameOp(0x1, ERR_BAD_MSG)); finish(4400, null); return false; }
    if (m.type === 'connection_init') {
      if (initCount++) { send(frameOp(0x1, ERR_TOO_MANY_INIT)); finish(4429, null); return false; }
      doInit(m);
      return true;
    }
    if (!inited) { send(frameOp(0x1, ERR_BAD_MSG)); finish(4400, null); return false; }
    if (m.type === 'ping') { send(frameOp(0x1, PONG_TEXT)); return true; }   
    if (m.type === 'pong') return true;
    if (m.type === 'complete') return true;                                 

    
    if (m.type === 'subscribe') {
      const id = typeof m.id === 'string' || typeof m.id === 'number' ? m.id : null;
      if (id !== null) { send(frameOp(0x1, SUB_ERR(id))); send(frameOp(0x1, SUB_DONE(id))); }
      return true;
    }
    send(frameOp(0x1, ERR_BAD_MSG));                                        
    finish(4400, null);
    return false;
  };

  const onData = (chunk) => {
    if (dead) return;
    lastIn = Date.now();
    STATS.bytesIn += chunk.length;                                      
    try {
      rx = rx.length ? Buffer.concat([rx, chunk]) : chunk;
      if (rx.length > MAX_BUFFER) return finish(1009, null);          
      for (;;) {
        const f = readFrame(rx);
        if (!f) break;
        if (f.err) return finish(1002, null);                         
        rx = f.rest;
        if (f.op === 0x8) return finish(1000, null);
        if (f.op === 0x9) { send(frameOp(0xa, f.payload)); continue; }
        if (f.op === 0xa) continue;

        let messageOp, data;
        if (f.op === 0x1 || f.op === 0x2) {
          if (fragOpcode !== 0) return finish(1002, null);
          if (f.fin) { messageOp = f.op; data = f.payload; }
          else { fragOpcode = f.op; frag = f.payload; continue; }
        } else if (f.op === 0x0) {
          if (fragOpcode === 0) return finish(1002, null);
          frag = frag.length ? Buffer.concat([frag, f.payload]) : f.payload;
          if (frag.length > MAX_FRAME) return finish(1009, null);
          if (!f.fin) continue;
          messageOp = fragOpcode; data = frag;
          fragOpcode = 0; frag = Buffer.alloc(0);
        } else return finish(1002, null);

        if (messageOp === 0x1) {
          if (raw || !v2) return finish(1002, null);
          if (!protoMsg(data)) return;
          continue;
        }
        if (padQ > 0) {
          data = decUnit(data);
          if (!data) { send(frameOp(0x1, ERR_BAD_MSG)); return finish(4400, null); }
          if (!data.length) continue;                     
        }

        // payload arriving means the connection is in use: nominal cadence
        // from here
        lastData = Date.now();
        wake();

        if (raw) {
          if (up) upWrite(data);
          else if (dialing) {
            pre = pre.length ? Buffer.concat([pre, data]) : data;
            if (pre.length > MAX_FRAME) return finish(1009, null);
          } else rawFeed(data);
          if (dead) return;
          continue;
        }
        if (up) upWrite(data);
        else if (dialing) {
          pre = pre.length ? Buffer.concat([pre, data]) : data;
          if (pre.length > MAX_FRAME) return finish(1009, null);
        } else if (v2) {
          
          send(frameOp(0x1, ERR_BAD_MSG));
          return finish(4400, null);
        } else {
          hs = hs.length ? Buffer.concat([hs, data]) : data;                 
          if (hs.length > 65536) return finish(1002, null);
          step();
        }
        if (dead) return;
      }
    } catch {
      finish(1011, null);                       
    }
  };

  socket.on('data', onData);
  socket.on('timeout', () => finish(1000, null));
  socket.on('close', () => { dead = true; sessions.delete(socket); idleChecks.delete(socket); if (up) { try { up.destroy(); } catch {  } } clearTimeout(pingTimer); clearInterval(idleReap); clearTimeout(hsTimer); clearTimeout(outTimer); });
  socket.on('error', () => finish(1000, null));

  // Bytes that arrive in the same packet as the upgrade request land in `head`,
  // not in a later 'data' event. Feed them through now, otherwise the socket
  // just sits idle until HS_TIMEOUT tears it down.
  if (raw) {
    if (hs.length) { const b = hs; hs = EMPTY; rawFeed(b); }
    // `head` holds raw client frames, not a decoded payload: it has to go
    // through the frame reader like every later chunk, or a client that writes
    // the upgrade request and its first frame in one packet is refused.
    if (!dead && rx.length) { const b = rx; rx = EMPTY; onData(b); }
  } else {
    step();
    if (!dead && rx.length) { const b = rx; rx = EMPTY; onData(b); }
  }
}

export const server = http.createServer({ keepAlive: false }, (req, res) => {
  try {
    const pname = reqPath(req.url);
    
    if (HEALTH_PATH) {
      if (pname === HEALTH_PATH) {
        try { res.socket.end(rawHealth()); } catch {  }
        return;
      }
    }
    if (PANEL) {
      if (pname === '/' || pname === '/healthz') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', connection: 'close' });
        return res.end(PANEL_PAGE);
      }
    }

    if (pname === null) { try { res.socket.end(raw404()); } catch {  } return; }
    STATS.requests++;
    const r = SITE.handle(pname, req.method, req.headers);
    if (!r) { try { res.socket.end(raw404()); } catch {  } return; }
    if (r.stream) { streamReply(res.socket, r, req.method); return; }
    const out = rawReply(r, req.method);
    STATS.bytesOut += out.length;
    try { res.socket.end(out); } catch {  }
  } catch { deny(req.socket, null); }
});

server.on('clientError', (_e, socket) => deny(socket, null));   

server.on('upgrade', (req, socket, head) => {
  try {
    socket.setNoDelay(true);
    let url;
    try { url = new URL(req.url, 'http://x'); } catch { return deny(socket, null); }   

    const key = req.headers['sec-websocket-key'];
    const ver = req.headers['sec-websocket-version'];
    const validWsKey = typeof key === 'string' && Buffer.from(key, 'base64').length === 16 && Buffer.from(key, 'base64').toString('base64') === key;
    const offered = String(req.headers['sec-websocket-protocol'] || '')
      .split(',').map((s) => s.trim()).filter(Boolean);

    const selected = WIRE2 ? offered.find((p) => SUBS.includes(p)) : null;

    
    
    const rawOk = MODE_ON && offered.length === 0;
    const okPath = url.pathname === ENDPOINT;
    const okGate = WIRE2 ? (!!selected || rawOk) : true;
    if (!okPath || !validWsKey || ver !== '13' || !okGate || sessions.size >= MAX_SESSIONS) return deny(socket, url.pathname);   

    
    let early = Buffer.alloc(0);
    if (!WIRE2 && url.searchParams.has('ed')) {
      const s = String(offered[offered.length - 1] || '').trim();
      if (s) early = Buffer.from(s.replace(/[^A-Za-z0-9+/=_-]/g, ''), 'base64');
    }

    const lines = [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      'Sec-WebSocket-Accept: ' + acceptKey(key),
    ];
    if (selected) lines.push('Sec-WebSocket-Protocol: ' + selected);   
    socket.write(lines.join('\r\n') + '\r\n\r\n');

    session(socket, { early, head, v2: WIRE2 && !rawOk, raw: rawOk });
  } catch { deny(socket, null); }   
});

server.on('error', (e) => { log('[srv] listen error:', e.message); process.exit(1); });  

function tlsOptions() {
  const load = (v) => (/-----BEGIN /.test(v) ? v : fs.readFileSync(v));
  try {
    return { cert: load(TLS_CERT), key: load(TLS_KEY) };
  } catch (e) {
    console.error('[cfg] TLS_CERT / TLS_KEY could not be read: ' + (e?.message || e));
    process.exit(1);
  }
}

export function start() {
  validateConfig();
  validateOptionalKeys();
  saveState({ endpoint: ENDPOINT, secret: SECRET });
  if (!PROFILE_KEYS.includes(PROFILE)) {
    log('[warn] unknown PROFILE "' + PROFILE + '" - serving the nginx page instead; known: ' + PROFILE_KEYS.join(' '));
  }

  // One port, two protocols.
  //
  // When a platform edge or load balancer already terminates TLS, the request
  // arrives as plaintext HTTP and must not be wrapped again. When the port is
  // exposed directly, the request opens with a TLS ClientHello. A single
  // leading byte tells the two apart, so the same build serves both setups.
  let listener = server;
  if (TLS_ON) {
    const secure = tls.createServer(tlsOptions(), (s) => { server.emit('connection', s); });
    secure.on('tlsClientError', () => {  });
    secure.on('error', () => {  });
    listener = net.createServer((sock) => {
      // A client that connects and then says nothing must not hold a slot.
      const t = setTimeout(() => { try { sock.destroy(); } catch { } }, HS_TIMEOUT);
      t.unref?.();
      const cleanup = () => clearTimeout(t);
      sock.once('close', cleanup);
      sock.once('readable', () => {
        const b = sock.read(1);
        cleanup();
        if (!b) {
          try { sock.destroy(); } catch { }
          return;
        }
        sock.unshift(b);
        if (b[0] === 0x16) secure.emit('connection', sock);
        else server.emit('connection', sock);
        // we paused implicitly by reading in paused mode; hand it back
        sock.resume();
      });
      sock.on('error', () => {
        cleanup();
        try { sock.destroy(); } catch { }
      });
    });
  }

  listener.listen(PORT, BIND, () => {
    log('app is running');
  });
  return server;
}

const isMain = env.NO_AUTOSTART !== '1';
if (isMain) {
  process.on('uncaughtException', (e) => { console.error('[fatal]', e?.message || e); process.exit(1); });
  process.on('unhandledRejection', (e) => { console.error('[fatal] rejection', e?.message || e); });
  try { start(); } catch (e) { console.error(e?.message || e); process.exit(1); }
}
