import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const expandHome = (p) => (typeof p === 'string' && p.startsWith('~') ? path.join(os.homedir(), p.slice(1)) : p);

export function slugify(s, max = 40) {
  const out = String(s || '')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
    .slice(0, max).replace(/-+$/g, '');
  return out || 'call';
}

// Parts of a date in a time zone: { y, mo, d, h, mi }
export function zonedParts(date, timeZone) {
  const f = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  const p = Object.fromEntries(f.formatToParts(date).map((x) => [x.type, x.value]));
  return { y: p.year, mo: p.month, d: p.day, h: p.hour, mi: p.minute };
}

export function clock(sec) {
  const s = Math.max(0, Math.floor(sec || 0));
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

export function readBody(req, limit = 1 << 20) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(Object.assign(new Error('body too large'), { status: 413 })); req.destroy(); } else chunks.push(c); });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch { reject(Object.assign(new Error('invalid JSON'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

// The one locale rule (CLI, config, panel, capture hello): a BCP 47
// language-region tag, optionally with a script ("en-US", "pt-BR", "es-419",
// "zh-Hans-CN"), returned in canonical case ("pt-br" and "pt_BR" -> "pt-BR").
// Anything else -> null.
export function normalizeLocale(v) {
  if (typeof v !== 'string') return null;
  const parts = v.trim().replace(/_/g, '-').split('-');
  if (parts.length < 2 || parts.length > 3) return null;
  const [lang, ...rest] = parts;
  const region = rest.pop();
  const script = rest[0];
  if (!/^[a-z]{2,3}$/i.test(lang) || !/^([a-z]{2}|\d{3})$/i.test(region) || (script !== undefined && !/^[a-z]{4}$/i.test(script))) return null;
  return [lang.toLowerCase(), script && script[0].toUpperCase() + script.slice(1).toLowerCase(), region.toUpperCase()].filter(Boolean).join('-');
}

// mode: also for a folder that already exists (0o700 for private ones).
export function ensureDir(d, mode) {
  fs.mkdirSync(d, { recursive: true, ...(mode ? { mode } : {}) });
  if (mode) fs.chmodSync(d, mode);
  return d;
}

// A file only the user may read (the profile, notes, transcript text): mode 600,
// also when it already existed.
export function writePrivate(file, text) {
  fs.writeFileSync(file, text, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
}

export function log(...a) {
  const ts = new Date().toISOString().slice(11, 23);
  console.log(ts, ...a);
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Normalized tokens for dedupe.
export function tokens(s) {
  return String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter((w) => w.length > 1);
}
export function jaccard(a, b) {
  const A = new Set(a); const B = new Set(b);
  if (!A.size && !B.size) return 1;
  let i = 0; for (const x of A) if (B.has(x)) i++;
  return i / (A.size + B.size - i);
}
