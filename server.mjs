import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const NODE_MODULES = path.join(__dirname, 'node_modules');
const DATA_DIR = path.join(process.env.DEVELOPER_ROOT || '/Users/openfrontierlabs/Developer', 'data', 'flipbook-reader');
const BOOKS_DIR = path.join(DATA_DIR, 'books');
const LIBRARY_FILE = path.join(DATA_DIR, 'library.json');
const LOCK_FILE = path.join(DATA_DIR, 'library.lock');
const SERVER_INFO_FILE = path.join(DATA_DIR, 'server.json');
const MAX_RECENT_BOOKS = 100;
const LOCK_STALE_MS = 10000;
const LOCK_WAIT_MS = 4000;

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(BOOKS_DIR, { recursive: true });

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
  '.bcmap': 'application/octet-stream',
  '.pfb': 'application/octet-stream',
  '.ttf': 'font/ttf',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.properties': 'text/plain; charset=utf-8',
  '.pdf': 'application/pdf',
};

const COMFORT_SOUNDS_DIR = '/System/Library/PrivateFrameworks/HearingUtilities.framework/Resources';
const COMFORT_SOUND_FILES = new Map([
  ['Rain', 'Rain.m4a'],
  ['RainOnRoof', 'RainOnRoof.m4a'],
  ['Stream', 'Stream.m4a'],
  ['Ocean', 'Ocean.m4a'],
  ['Fire', 'Fire.m4a'],
  ['Night', 'Night.m4a'],
  ['QuietNight', 'QuietNight.m4a'],
  ['Steam', 'Steam.m4a'],
  ['BrownNoise', 'BrownNoise.m4a'],
  ['PinkNoise', 'PinkNoise.m4a'],
  ['WhiteNoise', 'WhiteNoise.m4a'],
  ['Train', 'Train.m4a'],
  ['Airplane', 'Airplane.m4a'],
  ['Boat', 'Boat.m4a'],
  ['Bus', 'Bus.m4a'],
  ['Babble', 'Babble.m4a'],
]);

const VALID_THEMES = new Set(['charcoal', 'slate', 'obsidian', 'warm']);
const VALID_GRAIN_STYLES = new Set(['cotton', 'linen', 'parchment', 'kraft']);
const LEGACY_GRAIN_SCALE_PX = { fine: 110, medium: 160, coarse: 235 };
const VALID_SCROLL_MODES = new Set(['flip', 'scroll']);
const VALID_SOUND_PRESETS = new Set(['uppbeat-book', 'small-page', 'classic-synth']);
const VALID_PAGE_MODES = new Set(['auto', 'double', 'single']);
const VALID_CLICK_MODES = new Set(['smart', 'anywhere']);
const VALID_MAG_STYLES = new Set(['circle', 'bar']);
const VALID_CURTAIN_TONES = new Set(['clean', 'warm', 'deep']);
const AMBIENT_LEGACY_ALIASES = new Map([
  ['rain', 'Rain'],
  ['fireplace', 'Fire'],
  ['library', 'QuietNight'],
  ['darknoise', 'BrownNoise'],
  ['balancednoise', 'PinkNoise'],
  ['brightnoise', 'WhiteNoise'],
]);
const COMFORT_SOUND_LOOKUP = new Map(
  Array.from(COMFORT_SOUND_FILES.keys()).map((k) => [k.toLowerCase(), k])
);

const VALID_HIGHLIGHT_COLORS = new Set(['yellow', 'green', 'blue', 'pink', 'orange']);
const VALID_TAB_COLORS = new Set(['coral', 'amber', 'mint', 'sky', 'violet']);
const VALID_NOTE_COLORS = new Set(['yellow', 'blue', 'mint', 'coral', 'violet']);

function clampNum(val, min, max, decimals = 0) {
  const num = Number(val);
  if (!Number.isFinite(num)) return null;
  const clamped = Math.max(min, Math.min(max, num));
  if (decimals <= 0) return Math.round(clamped);
  const factor = 10 ** decimals;
  return Math.round(clamped * factor) / factor;
}

function clampPct(v) {
  return Math.max(0, Math.min(100, Math.round(Number(v) * 1000) / 1000));
}

function sanitizeRect(r) {
  if (!r || typeof r !== 'object') return null;
  const l = Number(r.l);
  const t = Number(r.t);
  const w = Number(r.w);
  const h = Number(r.h);
  if (!Number.isFinite(l) || !Number.isFinite(t) || !Number.isFinite(w) || !Number.isFinite(h)) return null;
  if (w <= 0 || h <= 0) return null;
  return { l: clampPct(l), t: clampPct(t), w: clampPct(w), h: clampPct(h) };
}

function normalizeAmbientPreset(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().slice(0, 64);
  if (!trimmed || trimmed.toLowerCase() === 'off') return 'off';
  if (COMFORT_SOUND_FILES.has(trimmed)) return trimmed;
  const lower = trimmed.toLowerCase();
  if (AMBIENT_LEGACY_ALIASES.has(lower)) return AMBIENT_LEGACY_ALIASES.get(lower);
  if (COMFORT_SOUND_LOOKUP.has(lower)) return COMFORT_SOUND_LOOKUP.get(lower);
  return 'off';
}

export function sanitizeSettings(raw, base = {}) {
  const out = {};
  if (base && typeof base === 'object' && !Array.isArray(base)) {
    for (const [k, v] of Object.entries(base)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      out[k] = v;
    }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;

  const setBool = (key) => {
    if (typeof raw[key] === 'boolean') out[key] = raw[key];
  };
  const setEnum = (key, allowed) => {
    if (typeof raw[key] === 'string' && allowed.has(raw[key])) out[key] = raw[key];
  };
  const setNum = (key, min, max, decimals = 0) => {
    if (raw[key] === undefined) return;
    const v = clampNum(raw[key], min, max, decimals);
    if (v !== null) out[key] = v;
  };

  setEnum('theme', VALID_THEMES);
  setBool('readDark');
  setNum('paperWarmth', 0, 100, 0);
  setBool('paperGrain');
  setNum('paperGrainStrength', 10, 100, 0);
  setEnum('paperGrainStyle', VALID_GRAIN_STYLES);
  if (typeof raw.paperGrainScale === 'string' && LEGACY_GRAIN_SCALE_PX[raw.paperGrainScale]) {
    out.paperGrainScale = raw.paperGrainScale;
    if (raw.paperGrainScalePx === undefined && out.paperGrainScalePx === undefined) {
      out.paperGrainScalePx = LEGACY_GRAIN_SCALE_PX[raw.paperGrainScale];
    }
  }
  setNum('paperGrainScalePx', 90, 280, 0);
  setBool('autoHideBars');
  setBool('twoFingerPan');
  setEnum('scrollMode', VALID_SCROLL_MODES);
  setBool('soundEnabled');
  setEnum('soundPreset', VALID_SOUND_PRESETS);
  if (raw.ambientPreset !== undefined) {
    const norm = normalizeAmbientPreset(raw.ambientPreset);
    if (norm !== null) out.ambientPreset = norm;
  }
  setNum('ambientVolume', 0, 100, 0);
  setEnum('pageMode', VALID_PAGE_MODES);
  setBool('showCover');
  setEnum('clickMode', VALID_CLICK_MODES);
  setNum('autoFlipSeconds', 0.5, 300, 1);
  setNum('autoScrollSpeed', 0.2, 5, 1);
  setEnum('magStyle', VALID_MAG_STYLES);
  setNum('magPower', 1.4, 4.5, 1);
  setNum('magCircleSize', 110, 420, 0);
  setNum('magBarWidth', 180, 780, 0);
  setNum('magBarHeight', 48, 240, 0);
  setNum('curtainHeight', 22, 360, 0);
  setNum('curtainLengthPct', 20, 100, 0);
  setNum('curtainDim', 15, 75, 0);
  setEnum('curtainTone', VALID_CURTAIN_TONES);
  setBool('curtainGuide');
  setBool('curtainFollow');
  return out;
}

function sanitizeBookmarks(list) {
  if (!Array.isArray(list)) return [];
  return [...new Set(list.filter((n) => Number.isInteger(n) && n >= 1))]
    .sort((a, b) => a - b)
    .slice(0, 2000);
}

function sanitizeStickyTabs(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((t) => t && typeof t === 'object' && Number.isInteger(t.page) && t.page >= 1)
    .slice(0, 200)
    .map((t) => ({
      id: String(t.id || `tab-${t.page}`).slice(0, 64),
      page: Math.floor(t.page),
      label: String(t.label || `p.${t.page}`).trim().slice(0, 18) || `p.${t.page}`,
      color: VALID_TAB_COLORS.has(t.color) ? t.color : 'amber',
    }));
}

function sanitizeHighlights(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((h) => h && typeof h === 'object' && Number.isInteger(h.page) && h.page >= 1 && Array.isArray(h.rects))
    .slice(0, 2000)
    .map((h) => ({
      id: String(h.id || '').slice(0, 64),
      page: Math.floor(h.page),
      color: VALID_HIGHLIGHT_COLORS.has(h.color) ? h.color : 'yellow',
      text: String(h.text || '').slice(0, 600),
      rects: h.rects.map(sanitizeRect).filter(Boolean).slice(0, 120),
      createdAt: typeof h.createdAt === 'string' ? h.createdAt.slice(0, 40) : '',
    }))
    .filter((h) => h.id && h.rects.length > 0);
}

function sanitizeMarginNotes(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((n) => n && typeof n === 'object' && Number.isInteger(n.page) && n.page >= 1)
    .slice(0, 500)
    .map((n) => ({
      id: String(n.id || `note-${n.page}-${Date.now().toString(36)}`).slice(0, 64),
      page: Math.floor(n.page),
      xPct: clampPct(Number.isFinite(Number(n.xPct)) ? n.xPct : 8),
      yPct: clampPct(Number.isFinite(Number(n.yPct)) ? n.yPct : 14),
      color: VALID_NOTE_COLORS.has(n.color) ? n.color : 'yellow',
      text: String(n.text || '').slice(0, 2000),
      snipRect: sanitizeRect(n.snipRect),
      createdAt: typeof n.createdAt === 'string' ? n.createdAt.slice(0, 40) : '',
    }))
    .filter((n) => n.id && (n.text.trim() || n.snipRect));
}

function sanitizePinnedRefs(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((p) => p && typeof p === 'object' && Number.isInteger(p.page) && p.page >= 1)
    .slice(0, 12)
    .map((p) => ({
      id: String(p.id || `pin-${p.page}`).slice(0, 64),
      page: Math.floor(p.page),
      label: String(p.label || `Page ${p.page}`).trim().slice(0, 48) || `Page ${p.page}`,
      crop: sanitizeRect(p.crop),
      x: Number.isFinite(Number(p.x)) ? Math.round(Number(p.x)) : 24,
      y: Number.isFinite(Number(p.y)) ? Math.round(Number(p.y)) : 64,
      width: Math.max(220, Math.min(720, Math.round(Number(p.width) || 340))),
      height: Math.max(180, Math.min(760, Math.round(Number(p.height) || 360))),
      zoom: Math.max(0.75, Math.min(4.0, Math.round((Number(p.zoom) || 1) * 100) / 100)),
      collapsed: Boolean(p.collapsed),
    }));
}

function atomicWriteJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code !== 'ESRCH';
  }
}

function tryAcquireFileLock() {
  try {
    const fd = fs.openSync(LOCK_FILE, 'wx', 0o600);
    fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, ts: Date.now() }), 'utf8');
    return fd;
  } catch (err) {
    if (err?.code !== 'EEXIST') throw err;
    try {
      const stat = fs.statSync(LOCK_FILE);
      let info = null;
      try {
        info = JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8'));
      } catch {
        info = null;
      }
      const age = Date.now() - Math.max(Number(info?.ts) || 0, stat.mtimeMs || 0);
      const ownerDead = Number.isInteger(info?.pid) && !isProcessAlive(info.pid);
      if (ownerDead || age > LOCK_STALE_MS) {
        try { fs.unlinkSync(LOCK_FILE); } catch {}
      }
    } catch {
      // ignore stat race
    }
    return null;
  }
}

function releaseFileLock(fd) {
  try {
    if (typeof fd === 'number') fs.closeSync(fd);
  } catch {}
  try {
    if (fs.existsSync(LOCK_FILE)) fs.unlinkSync(LOCK_FILE);
  } catch {}
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(1, ms));
}

function withDataLockSync(fn) {
  const deadline = Date.now() + LOCK_WAIT_MS;
  let fd = null;
  while ((fd = tryAcquireFileLock()) === null) {
    if (Date.now() >= deadline) {
      throw new Error('Timed out waiting for library data lock');
    }
    sleepSync(8);
  }
  try {
    return fn();
  } finally {
    releaseFileLock(fd);
  }
}

let inProcessLockQueue = Promise.resolve();
function withDataLockAsync(fn) {
  const run = async () => {
    const deadline = Date.now() + LOCK_WAIT_MS;
    let fd = null;
    while ((fd = tryAcquireFileLock()) === null) {
      if (Date.now() >= deadline) {
        throw new Error('Timed out waiting for library data lock');
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    try {
      return await fn();
    } finally {
      releaseFileLock(fd);
    }
  };
  const next = inProcessLockQueue.then(run, run);
  inProcessLockQueue = next.catch(() => {});
  return next;
}

export function computePdfFingerprint(filePath, knownSize = null) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const size = Number.isFinite(knownSize) ? knownSize : fs.fstatSync(fd).size;
    const hash = crypto.createHash('sha256');
    hash.update(`pdf-v1:${size}:`);
    const chunkLen = 65536;
    if (size <= chunkLen * 3) {
      const buf = Buffer.allocUnsafe(size);
      let off = 0;
      while (off < size) {
        const n = fs.readSync(fd, buf, off, size - off, off);
        if (n <= 0) break;
        off += n;
      }
      hash.update(buf.subarray(0, off));
    } else {
      const offsets = [0, Math.floor((size - chunkLen) / 2), size - chunkLen];
      const buf = Buffer.allocUnsafe(chunkLen);
      for (const pos of offsets) {
        const n = fs.readSync(fd, buf, 0, chunkLen, pos);
        if (n > 0) hash.update(buf.subarray(0, n));
      }
    }
    return hash.digest('hex').slice(0, 32);
  } finally {
    fs.closeSync(fd);
  }
}

function isSafeBookId(id) {
  return typeof id === 'string' && /^[a-f0-9]{16}$/.test(id);
}

function bookFilePath(bookId) {
  if (!isSafeBookId(bookId)) return null;
  return path.join(BOOKS_DIR, `${bookId}.json`);
}

function hasAnyAnnotations(rec) {
  if (!rec) return false;
  return Boolean(
    rec.bookmarks?.length ||
    rec.stickyTabs?.length ||
    rec.highlights?.length ||
    rec.marginNotes?.length ||
    rec.pinnedRefs?.length
  );
}

function normalizeBookRecord(raw, fallback = null) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const fb = fallback && typeof fallback === 'object' ? fallback : {};
  const id = String(src.id || fb.id || '');
  const title = String(src.title || fb.title || path.basename(src.path || fb.path || 'Book').replace(/\.pdf$/i, '') || 'Book');
  const lastOpened = String(src.lastOpened || fb.lastOpened || new Date().toISOString());
  const updatedAt = String(src.updatedAt || fb.updatedAt || lastOpened);
  return {
    id,
    path: String(src.path || fb.path || ''),
    title,
    size: Number.isFinite(Number(src.size ?? fb.size)) ? Number(src.size ?? fb.size) : 0,
    contentHash: typeof (src.contentHash ?? fb.contentHash) === 'string' ? (src.contentHash ?? fb.contentHash) : '',
    lastPage: Number.isInteger(Number(src.lastPage ?? fb.lastPage)) && Number(src.lastPage ?? fb.lastPage) >= 1
      ? Math.floor(Number(src.lastPage ?? fb.lastPage))
      : 1,
    ...(Number.isInteger(Number(src.totalPages ?? fb.totalPages)) && Number(src.totalPages ?? fb.totalPages) >= 1
      ? { totalPages: Math.floor(Number(src.totalPages ?? fb.totalPages)) }
      : {}),
    bookmarks: sanitizeBookmarks(src.bookmarks ?? fb.bookmarks),
    stickyTabs: sanitizeStickyTabs(src.stickyTabs ?? fb.stickyTabs),
    highlights: sanitizeHighlights(src.highlights ?? fb.highlights),
    marginNotes: sanitizeMarginNotes(src.marginNotes ?? fb.marginNotes),
    pinnedRefs: sanitizePinnedRefs(src.pinnedRefs ?? fb.pinnedRefs),
    lastOpened,
    updatedAt,
  };
}

function toLibraryIndexEntry(rec) {
  const entry = {
    id: rec.id,
    path: rec.path,
    title: rec.title,
    size: rec.size,
    contentHash: rec.contentHash || '',
    lastPage: rec.lastPage || 1,
    lastOpened: rec.lastOpened,
    updatedAt: rec.updatedAt || rec.lastOpened,
    stats: {
      bookmarks: rec.bookmarks?.length || 0,
      stickyTabs: rec.stickyTabs?.length || 0,
      highlights: rec.highlights?.length || 0,
      marginNotes: rec.marginNotes?.length || 0,
      pinnedRefs: rec.pinnedRefs?.length || 0,
    },
  };
  if (Number.isInteger(rec.totalPages) && rec.totalPages >= 1) {
    entry.totalPages = rec.totalPages;
  }
  return entry;
}

function readBookRecord(id, fallbackIndexEntry = null) {
  const fp = bookFilePath(id);
  let fileData = null;
  if (fp && fs.existsSync(fp)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        fileData = parsed;
      }
    } catch {
      fileData = null;
    }
  }
  if (!fileData && !fallbackIndexEntry) return null;
  return normalizeBookRecord(fileData || fallbackIndexEntry, fallbackIndexEntry);
}

function writeBookRecord(rec) {
  const fp = bookFilePath(rec.id);
  if (!fp) throw new Error('Invalid book id');
  const clean = normalizeBookRecord(rec);
  atomicWriteJson(fp, clean);
  return clean;
}

function listAllStoredBookRecords(lib) {
  const byId = new Map();
  if (Array.isArray(lib?.books)) {
    for (const b of lib.books) {
      if (!isSafeBookId(b?.id)) continue;
      const rec = readBookRecord(b.id, b);
      if (rec) byId.set(b.id, rec);
    }
  }
  try {
    for (const name of fs.readdirSync(BOOKS_DIR)) {
      if (!name.endsWith('.json')) continue;
      const id = name.slice(0, -5);
      if (!isSafeBookId(id) || byId.has(id)) continue;
      const rec = readBookRecord(id, null);
      if (rec) byId.set(id, rec);
    }
  } catch {
    // ignore scan errors
  }
  return Array.from(byId.values());
}

function loadLibraryRaw() {
  try {
    if (fs.existsSync(LIBRARY_FILE)) {
      const raw = JSON.parse(fs.readFileSync(LIBRARY_FILE, 'utf8'));
      if (raw && typeof raw === 'object') {
        return {
          books: Array.isArray(raw.books) ? raw.books : [],
          settings: sanitizeSettings(raw.settings),
        };
      }
    }
  } catch (err) {
    // Preserve corrupt library before resetting so user annotations are never silently lost
    try {
      if (fs.existsSync(LIBRARY_FILE)) {
        const backup = `${LIBRARY_FILE}.corrupt-${Date.now()}.bak`;
        fs.copyFileSync(LIBRARY_FILE, backup);
      }
    } catch {
      // ignore backup errors
    }
    console.error('Warning: Failed to parse library.json, reset cleanly:', err.message);
  }
  return { books: [], settings: {} };
}

function loadLibrary() {
  return loadLibraryRaw();
}

function ensureLibraryMigratedLocked() {
  const lib = loadLibraryRaw();
  let changed = false;
  const nextBooks = [];
  for (const b of lib.books) {
    if (!b || !isSafeBookId(b.id)) continue;
    const fp = bookFilePath(b.id);
    const hasFile = fs.existsSync(fp);
    const full = hasFile ? readBookRecord(b.id, b) : normalizeBookRecord(b);
    if (!hasFile) {
      writeBookRecord(full);
      changed = true;
    }
    if (
      !hasFile ||
      Array.isArray(b.bookmarks) ||
      Array.isArray(b.stickyTabs) ||
      Array.isArray(b.highlights) ||
      Array.isArray(b.marginNotes) ||
      Array.isArray(b.pinnedRefs)
    ) {
      changed = true;
    }
    nextBooks.push(toLibraryIndexEntry(full));
  }
  if (changed) {
    lib.books = nextBooks;
    saveLibrary(lib);
  }
  return lib;
}

function saveLibrary(lib) {
  const cleanLib = {
    books: Array.isArray(lib.books) ? lib.books : [],
    settings: sanitizeSettings(lib.settings),
  };
  atomicWriteJson(LIBRARY_FILE, cleanLib);
}

export function bookIdForPath(resolvedPath) {
  return crypto.createHash('sha256').update(resolvedPath).digest('hex').slice(0, 16);
}

function mergeStickyTabLists(primary = [], secondary = []) {
  const byPage = new Map();
  for (const item of secondary || []) {
    if (item && Number.isInteger(item.page) && item.page >= 1) byPage.set(item.page, item);
  }
  for (const item of primary || []) {
    if (item && Number.isInteger(item.page) && item.page >= 1) byPage.set(item.page, item);
  }
  return Array.from(byPage.values()).sort((a, b) => a.page - b.page);
}

function mergeAnnotationLists(primary = [], secondary = []) {
  const byId = new Map();
  for (const item of secondary || []) {
    if (item && item.id) byId.set(item.id, item);
  }
  for (const item of primary || []) {
    if (item && item.id) byId.set(item.id, item);
  }
  return Array.from(byId.values());
}

function registerLocalPdf(filePath, initialPage = null, { relinkFromId = null } = {}) {
  const resolved = fs.realpathSync(path.resolve(filePath));
  const stat = fs.statSync(resolved);
  if (!stat.isFile()) {
    throw new Error('Not a regular file');
  }
  if (path.extname(resolved).toLowerCase() !== '.pdf') {
    throw new Error('Only PDF files are supported');
  }

  const id = bookIdForPath(resolved);
  const title = path.basename(resolved).replace(/\.pdf$/i, '');
  let contentHash = '';
  try {
    contentHash = computePdfFingerprint(resolved, stat.size);
  } catch {
    contentHash = '';
  }

  const lib = loadLibrary();
  const now = new Date().toISOString();
  const explicitPage = Number.isFinite(initialPage) && initialPage >= 1 ? Math.floor(initialPage) : null;

  const indexEntry = lib.books.find((b) => b.id === id) || null;
  let existingRec = readBookRecord(id, indexEntry);
  let relocatedFrom = null;
  let removedSourceId = null;

  if (relinkFromId && isSafeBookId(relinkFromId) && relinkFromId !== id) {
    const srcIdx = lib.books.find((b) => b.id === relinkFromId) || null;
    const srcRec = readBookRecord(relinkFromId, srcIdx);
    if (srcRec) {
      relocatedFrom = srcRec.path || srcRec.title;
      removedSourceId = srcRec.id;
      if (!existingRec) {
        existingRec = {
          ...srcRec,
          id,
          path: resolved,
          title: srcRec.title || title,
          size: stat.size,
          contentHash,
          lastOpened: now,
          updatedAt: srcRec.updatedAt || now,
        };
      } else {
        existingRec = normalizeBookRecord({
          ...existingRec,
          path: resolved,
          size: stat.size,
          contentHash,
          lastPage: existingRec.lastPage > 1 ? existingRec.lastPage : srcRec.lastPage,
          totalPages: existingRec.totalPages || srcRec.totalPages,
          bookmarks: [...new Set([...(existingRec.bookmarks || []), ...(srcRec.bookmarks || [])])],
          stickyTabs: mergeStickyTabLists(existingRec.stickyTabs, srcRec.stickyTabs),
          highlights: mergeAnnotationLists(existingRec.highlights, srcRec.highlights),
          marginNotes: mergeAnnotationLists(existingRec.marginNotes, srcRec.marginNotes),
          pinnedRefs: mergeAnnotationLists(existingRec.pinnedRefs, srcRec.pinnedRefs),
          lastOpened: now,
          updatedAt: now,
        });
      }
    }
  } else if (!existingRec) {
    const allStored = listAllStoredBookRecords(lib);
    const baseName = path.basename(resolved);
    const movedMatch = allStored.find((cand) => {
      if (!cand || cand.id === id) return false;
      if (isRegularFile(cand.path)) return false;
      if (contentHash && cand.contentHash && cand.contentHash === contentHash && cand.size === stat.size) {
        return true;
      }
      if (!cand.contentHash && cand.size === stat.size && path.basename(cand.path || '') === baseName) {
        return true;
      }
      return false;
    });
    if (movedMatch) {
      relocatedFrom = movedMatch.path || movedMatch.title;
      removedSourceId = movedMatch.id;
      existingRec = normalizeBookRecord({
        ...movedMatch,
        id,
        path: resolved,
        title: title || movedMatch.title,
        size: stat.size,
        contentHash,
        lastOpened: now,
        updatedAt: movedMatch.updatedAt || now,
      });
    }
  }

  let savedRec;
  if (existingRec) {
    savedRec = writeBookRecord({
      ...existingRec,
      id,
      path: resolved,
      title: existingRec.title || title,
      size: stat.size,
      contentHash: contentHash || existingRec.contentHash || '',
      lastOpened: now,
      lastPage: explicitPage ?? existingRec.lastPage ?? 1,
      updatedAt: explicitPage ? now : (existingRec.updatedAt || now),
    });
  } else {
    savedRec = writeBookRecord({
      id,
      path: resolved,
      title,
      size: stat.size,
      contentHash,
      lastPage: explicitPage ?? 1,
      bookmarks: [],
      stickyTabs: [],
      highlights: [],
      marginNotes: [],
      pinnedRefs: [],
      lastOpened: now,
      updatedAt: now,
    });
  }

  if (removedSourceId) {
    lib.books = lib.books.filter((b) => b.id !== removedSourceId);
    const oldBookPath = bookFilePath(removedSourceId);
    try {
      if (oldBookPath && fs.existsSync(oldBookPath)) fs.unlinkSync(oldBookPath);
    } catch {}
  }

  const nextIndex = toLibraryIndexEntry(savedRec);
  const existingPos = lib.books.findIndex((b) => b.id === id);
  if (existingPos >= 0) {
    lib.books[existingPos] = nextIndex;
  } else {
    lib.books.unshift(nextIndex);
  }

  // Keep most recent MAX_RECENT_BOOKS in index; per-book data files in BOOKS_DIR are NEVER truncated
  lib.books.sort((a, b) => (b.lastOpened || '').localeCompare(a.lastOpened || ''));
  if (lib.books.length > MAX_RECENT_BOOKS) lib.books = lib.books.slice(0, MAX_RECENT_BOOKS);
  saveLibrary(lib);
  return relocatedFrom ? { ...savedRec, relocatedFrom } : savedRec;
}

const MAX_JSON_BODY_BYTES = 16 * 1024 * 1024;

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    req.on('data', (chunk) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > MAX_JSON_BODY_BYTES) {
        fail(new Error('Body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      try {
        const raw = chunks.length ? Buffer.concat(chunks).toString('utf8') : '';
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', fail);
  });
}

const BASE_SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'SAMEORIGIN',
};

const HTML_CSP_HEADER = [
  "default-src 'self' blob: data:",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data: blob:",
  "worker-src 'self' blob:",
  "media-src 'self' blob: data:",
  "connect-src 'self' https://api.dictionaryapi.dev blob: data:",
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'self'",
].join('; ');

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    ...BASE_SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function pipeStreamSafely(res, filePath, streamOptions = undefined) {
  const stream = fs.createReadStream(filePath, streamOptions);
  const destroyStream = () => {
    if (!stream.destroyed) stream.destroy();
  };
  res.on('close', destroyStream);
  stream.on('error', () => {
    res.off('close', destroyStream);
    if (!res.headersSent) {
      res.writeHead(500);
      res.end('Failed to read file');
    } else if (!res.destroyed) {
      res.destroy();
    }
  });
  stream.pipe(res);
}

function sendStaticFile(req, res, rootDir, relPath) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD' });
    res.end('Method not allowed');
    return;
  }

  let realRoot;
  let realFull;
  let stat;
  try {
    realRoot = fs.realpathSync(rootDir);
    const safeRel = path.normalize(relPath).replace(/^(\.\.(\/|\\|$))+/, '').replace(/^[/\\]+/, '');
    const fullPath = path.resolve(realRoot, safeRel);
    if (fullPath !== realRoot && !fullPath.startsWith(realRoot + path.sep)) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }
    realFull = fs.realpathSync(fullPath);
    if (realFull !== realRoot && !realFull.startsWith(realRoot + path.sep)) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }
    stat = fs.statSync(realFull);
    if (!stat.isFile()) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
  } catch (err) {
    if (err && (err.code === 'EACCES' || err.code === 'EPERM')) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }
    res.writeHead(404);
    res.end('Not found');
    return;
  }

  const ext = path.extname(realFull).toLowerCase();
  const isVendor = path.resolve(rootDir) === path.resolve(NODE_MODULES);
  const headers = {
    ...BASE_SECURITY_HEADERS,
    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    'Content-Length': stat.size,
    'Cache-Control': isVendor ? 'public, max-age=3600' : 'no-store',
  };
  if (ext === '.html' || ext === '.htm') {
    headers['Content-Security-Policy'] = HTML_CSP_HEADER;
  }
  res.writeHead(200, headers);
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  pipeStreamSafely(res, realFull);
}

function streamFileWithRanges(
  req,
  res,
  filePath,
  contentType = 'application/pdf',
  cacheControl = 'no-cache',
  notFoundMessage = 'File not found on disk'
) {
  let stat;
  try {
    stat = fs.statSync(filePath);
    if (!stat.isFile()) throw new Error('Not a file');
  } catch {
    res.writeHead(404);
    res.end(notFoundMessage);
    return;
  }

  const total = stat.size;
  if (req.method === 'HEAD') {
    res.writeHead(200, {
      ...BASE_SECURITY_HEADERS,
      'Content-Type': contentType,
      'Accept-Ranges': 'bytes',
      'Content-Length': total,
      'Cache-Control': cacheControl,
    });
    res.end();
    return;
  }

  const range = req.headers.range;
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    if (!match || (!match[1] && !match[2])) {
      res.writeHead(416, { 'Content-Range': `bytes */${total}` });
      res.end();
      return;
    }

    let start;
    let end;
    if (!match[1]) {
      const suffixLen = parseInt(match[2], 10);
      if (!Number.isFinite(suffixLen) || suffixLen <= 0 || total === 0) {
        res.writeHead(416, { 'Content-Range': `bytes */${total}` });
        res.end();
        return;
      }
      start = Math.max(0, total - suffixLen);
      end = total - 1;
    } else {
      start = parseInt(match[1], 10);
      end = match[2] ? Math.min(parseInt(match[2], 10), total - 1) : total - 1;
      if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= total) {
        res.writeHead(416, { 'Content-Range': `bytes */${total}` });
        res.end();
        return;
      }
    }

    res.writeHead(206, {
      ...BASE_SECURITY_HEADERS,
      'Content-Type': contentType,
      'Accept-Ranges': 'bytes',
      'Content-Range': `bytes ${start}-${end}/${total}`,
      'Content-Length': end - start + 1,
      'Cache-Control': cacheControl,
    });
    pipeStreamSafely(res, filePath, { start, end });
  } else {
    res.writeHead(200, {
      ...BASE_SECURITY_HEADERS,
      'Content-Type': contentType,
      'Accept-Ranges': 'bytes',
      'Content-Length': total,
      'Cache-Control': cacheControl,
    });
    pipeStreamSafely(res, filePath);
  }
}

let pendingMacPickPromise = null;

function pickPdfWithMacDialog() {
  if (pendingMacPickPromise) return pendingMacPickPromise;
  pendingMacPickPromise = new Promise((resolve) => {
    const script = 'POSIX path of (choose file with prompt "Select a PDF book to read" of type {"com.adobe.pdf", "pdf"})';
    execFile('/usr/bin/osascript', ['-e', script], { timeout: 120000 }, (err, stdout, stderr) => {
      pendingMacPickPromise = null;
      if (err) {
        const msg = `${err.message || ''}\n${stderr || ''}`;
        if (/User canceled|\(-128\)/i.test(msg)) {
          resolve({ cancelled: true, path: null, error: null });
        } else {
          resolve({ cancelled: false, path: null, error: (stderr || err.message || 'osascript failed').trim() });
        }
        return;
      }
      const chosen = stdout.trim();
      resolve(chosen ? { cancelled: false, path: chosen, error: null } : { cancelled: true, path: null, error: null });
    });
  });
  return pendingMacPickPromise;
}

const isMainModule = (() => {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
  }
})();

export function isRegularFile(filePath) {
  try {
    return Boolean(filePath) && fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function createFlipBookServer({ initialBook = null } = {}) {
  let activeBook = initialBook;
  let boundPort = 0;

  function isAllowedLocalOrigin(originStr) {
    try {
      const u = new URL(originStr);
      if (u.protocol !== 'http:') return false;
      if (u.hostname !== '127.0.0.1' && u.hostname !== 'localhost') return false;
      const portNum = u.port ? Number(u.port) : 80;
      return !boundPort || portNum === boundPort;
    } catch {
      return false;
    }
  }

  function validateCsrf(req, res, { requireJson = false } = {}) {
    const origin = req.headers.origin;
    if (typeof origin === 'string' && !isAllowedLocalOrigin(origin)) {
      sendJson(res, 403, { error: 'Forbidden cross-origin request' });
      return false;
    }
    const secFetchSite = req.headers['sec-fetch-site'];
    if (typeof secFetchSite === 'string' && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
      sendJson(res, 403, { error: 'Forbidden cross-site request' });
      return false;
    }
    if (requireJson) {
      const ct = String(req.headers['content-type'] || '').toLowerCase();
      if (!ct.startsWith('application/json')) {
        sendJson(res, 415, { error: 'Content-Type must be application/json' });
        return false;
      }
    }
    return true;
  }

  const server = http.createServer(async (req, res) => {
    try {
      const host = req.headers.host || '';
      if (!/^127\.0\.0\.1(:\d+)?$|^localhost(:\d+)?$/.test(host)) {
        res.writeHead(403);
        res.end('Forbidden host');
        return;
      }

      let parsedUrl;
      let pathname;
      try {
        parsedUrl = new URL(req.url || '/', `http://${host}`);
        pathname = decodeURIComponent(parsedUrl.pathname);
      } catch {
        res.writeHead(400);
        res.end('Bad request URL');
        return;
      }

      if (pathname === '/' || pathname === '/index.html') {
        sendStaticFile(req, res, PUBLIC_DIR, 'index.html');
        return;
      }

      if (pathname === '/favicon.ico' && (req.method === 'GET' || req.method === 'HEAD')) {
        if (isRegularFile(path.join(PUBLIC_DIR, 'favicon.ico'))) {
          sendStaticFile(req, res, PUBLIC_DIR, 'favicon.ico');
        } else {
          res.writeHead(204, { 'Cache-Control': 'public, max-age=86400' });
          res.end();
        }
        return;
      }

      if (pathname.startsWith('/assets/')) {
        sendStaticFile(req, res, PUBLIC_DIR, pathname.slice('/assets/'.length));
        return;
      }

      if (pathname.startsWith('/vendor/pdfjs/')) {
        sendStaticFile(req, res, path.join(NODE_MODULES, 'pdfjs-dist'), pathname.slice('/vendor/pdfjs/'.length));
        return;
      }

      if (pathname === '/api/health') {
        sendJson(res, 200, { ok: true, pid: process.pid });
        return;
      }

      if (pathname === '/api/library' && req.method === 'GET') {
        const lib = loadLibrary();
        const hydrated = lib.books
          .map((b) => {
            if (!isSafeBookId(b?.id)) return null;
            const rec = readBookRecord(b.id, b);
            if (!rec) return null;
            const missing = !isRegularFile(rec.path);
            return {
              ...rec,
              missing,
              url: `/api/book/${rec.id}.pdf`,
            };
          })
          .filter(Boolean);
        const activeEntry = activeBook ? hydrated.find((b) => b.id === activeBook.id) : null;
        const activeStillValid = Boolean(activeEntry && !activeEntry.missing);
        if (!activeStillValid) activeBook = null;
        sendJson(res, 200, {
          books: hydrated,
          settings: lib.settings,
          activeBookId: activeStillValid ? activeBook.id : null,
        });
        return;
      }

      if (pathname === '/api/book-state' && req.method === 'POST') {
        if (!validateCsrf(req, res, { requireJson: true })) return;
        try {
          const body = await readJsonBody(req);
          if (!body || typeof body !== 'object' || Array.isArray(body)) {
            sendJson(res, 400, { error: 'Invalid JSON payload' });
            return;
          }
          const result = await withDataLockAsync(() => {
            const lib = ensureLibraryMigratedLocked();
            if (body.settings && typeof body.settings === 'object' && !Array.isArray(body.settings)) {
              lib.settings = sanitizeSettings(body.settings, lib.settings);
            }
            let missingBookId = false;
            const savedUpdatedAt = new Date().toISOString();
            if (body.id) {
              const id = String(body.id);
              const indexPos = lib.books.findIndex((b) => b.id === id);
              const existingRec = readBookRecord(id, indexPos >= 0 ? lib.books[indexPos] : null);
              if (!existingRec) {
                missingBookId = true;
              } else {
                const incomingUpdatedMs = body.updatedAt ? Date.parse(String(body.updatedAt)) : NaN;
                const existingUpdatedMs = existingRec.updatedAt ? Date.parse(existingRec.updatedAt) : 0;
                const shouldRejectStaleWrite =
                  Number.isFinite(incomingUpdatedMs) &&
                  Number.isFinite(existingUpdatedMs) &&
                  incomingUpdatedMs > 0 &&
                  incomingUpdatedMs < existingUpdatedMs;

                if (!shouldRejectStaleWrite) {
                  const nextRec = normalizeBookRecord({
                    ...existingRec,
                    ...(Number.isFinite(body.lastPage) && body.lastPage >= 1 ? { lastPage: Math.floor(body.lastPage) } : {}),
                    ...(Number.isFinite(body.totalPages) && body.totalPages >= 1 ? { totalPages: Math.floor(body.totalPages) } : {}),
                    ...(Array.isArray(body.bookmarks) ? { bookmarks: sanitizeBookmarks(body.bookmarks) } : {}),
                    ...(Array.isArray(body.stickyTabs) ? { stickyTabs: sanitizeStickyTabs(body.stickyTabs) } : {}),
                    ...(Array.isArray(body.highlights) ? { highlights: sanitizeHighlights(body.highlights) } : {}),
                    ...(Array.isArray(body.marginNotes) ? { marginNotes: sanitizeMarginNotes(body.marginNotes) } : {}),
                    ...(Array.isArray(body.pinnedRefs) ? { pinnedRefs: sanitizePinnedRefs(body.pinnedRefs) } : {}),
                    lastOpened: savedUpdatedAt,
                    updatedAt: savedUpdatedAt,
                  });
                  const written = writeBookRecord(nextRec);
                  const idxEntry = toLibraryIndexEntry(written);
                  if (indexPos >= 0) {
                    lib.books[indexPos] = idxEntry;
                  } else {
                    lib.books.unshift(idxEntry);
                    lib.books.sort((a, b) => (b.lastOpened || '').localeCompare(a.lastOpened || ''));
                    if (lib.books.length > MAX_RECENT_BOOKS) lib.books = lib.books.slice(0, MAX_RECENT_BOOKS);
                  }
                }
              }
            }
            saveLibrary(lib);
            return { missingBookId, updatedAt: savedUpdatedAt };
          });
          if (result.missingBookId) {
            sendJson(res, 404, { error: 'Unknown book id', settingsSaved: true });
            return;
          }
          sendJson(res, 200, { ok: true, updatedAt: result.updatedAt });
        } catch (err) {
          sendJson(res, 400, { error: err.message });
        }
        return;
      }

      if (pathname === '/api/open' && req.method === 'POST') {
        if (!validateCsrf(req, res, { requireJson: true })) return;
        try {
          const body = await readJsonBody(req);
          if (!body.path || typeof body.path !== 'string') {
            sendJson(res, 400, { error: 'Missing path' });
            return;
          }
          const relinkFromId = typeof body.relinkFromId === 'string' ? body.relinkFromId : null;
          const book = await withDataLockAsync(() => {
            ensureLibraryMigratedLocked();
            return registerLocalPdf(body.path, body.page || null, { relinkFromId });
          });
          activeBook = book;
          sendJson(res, 200, {
            ...book,
            missing: false,
            url: `/api/book/${book.id}.pdf`,
          });
        } catch (err) {
          sendJson(res, 400, { error: err.message });
        }
        return;
      }

      if (pathname === '/api/relink-book' && req.method === 'POST') {
        if (!validateCsrf(req, res, { requireJson: true })) return;
        try {
          const body = await readJsonBody(req);
          const fromId = typeof body.fromId === 'string' ? body.fromId : '';
          if (!isSafeBookId(fromId)) {
            sendJson(res, 400, { error: 'Invalid source book id' });
            return;
          }
          let targetPath = typeof body.path === 'string' ? body.path : '';
          if (!targetPath) {
            const result = await pickPdfWithMacDialog();
            if (result.error) {
              sendJson(res, 500, { error: result.error });
              return;
            }
            if (result.cancelled || !result.path) {
              sendJson(res, 200, { cancelled: true });
              return;
            }
            targetPath = result.path;
          }
          const book = await withDataLockAsync(() => {
            ensureLibraryMigratedLocked();
            return registerLocalPdf(targetPath, null, { relinkFromId: fromId });
          });
          activeBook = book;
          sendJson(res, 200, {
            ...book,
            missing: false,
            url: `/api/book/${book.id}.pdf`,
          });
        } catch (err) {
          sendJson(res, 400, { error: err.message });
        }
        return;
      }

      if (pathname === '/api/library/remove' && req.method === 'POST') {
        if (!validateCsrf(req, res, { requireJson: true })) return;
        try {
          const body = await readJsonBody(req);
          const id = typeof body.id === 'string' ? body.id : '';
          if (!isSafeBookId(id)) {
            sendJson(res, 400, { error: 'Invalid book id' });
            return;
          }
          await withDataLockAsync(() => {
            const lib = ensureLibraryMigratedLocked();
            lib.books = lib.books.filter((b) => b.id !== id);
            const fp = bookFilePath(id);
            try {
              if (fp && fs.existsSync(fp)) fs.unlinkSync(fp);
            } catch {}
            saveLibrary(lib);
          });
          if (activeBook?.id === id) activeBook = null;
          sendJson(res, 200, { ok: true, id });
        } catch (err) {
          sendJson(res, 400, { error: err.message });
        }
        return;
      }

      if (pathname === '/api/pick-file' && req.method === 'POST') {
        if (!validateCsrf(req, res, { requireJson: false })) return;
        const result = await pickPdfWithMacDialog();
        if (result.error) {
          sendJson(res, 500, { error: result.error });
          return;
        }
        if (result.cancelled || !result.path) {
          sendJson(res, 200, { cancelled: true });
          return;
        }
        try {
          const book = await withDataLockAsync(() => {
            ensureLibraryMigratedLocked();
            return registerLocalPdf(result.path);
          });
          activeBook = book;
          sendJson(res, 200, {
            ...book,
            missing: false,
            url: `/api/book/${book.id}.pdf`,
          });
        } catch (err) {
          sendJson(res, 400, { error: err.message });
        }
        return;
      }

      const ambientMatch = /^\/api\/ambient-sound\/([A-Za-z0-9]+)\.m4a$/.exec(pathname);
      if (ambientMatch && (req.method === 'GET' || req.method === 'HEAD')) {
        const filename = COMFORT_SOUND_FILES.get(ambientMatch[1]);
        if (!filename) {
          res.writeHead(404);
          res.end('Unknown ambient sound');
          return;
        }
        streamFileWithRanges(
          req,
          res,
          path.join(COMFORT_SOUNDS_DIR, filename),
          'audio/mp4',
          'public, max-age=86400',
          'Ambient sound not found on system'
        );
        return;
      }

      const bookMatch = /^\/api\/book\/([a-f0-9]{16})\.pdf$/.exec(pathname);
      if (bookMatch && (req.method === 'GET' || req.method === 'HEAD')) {
        const lib = loadLibrary();
        const indexEntry = lib.books.find((b) => b.id === bookMatch[1]) || null;
        const entry = readBookRecord(bookMatch[1], indexEntry);
        if (!entry || !entry.path) {
          res.writeHead(404);
          res.end('Unknown book');
          return;
        }
        streamFileWithRanges(req, res, entry.path, 'application/pdf', 'no-cache', 'PDF not found on disk');
        return;
      }

      res.writeHead(404);
      res.end('Not found');
    } catch (err) {
      console.error('Unhandled server request error:', err);
      if (!res.headersSent) {
        sendJson(res, 500, { error: 'Internal server error' });
      } else if (!res.destroyed) {
        res.destroy();
      }
    }
  });

  server.setBoundPort = (port) => {
    boundPort = port;
  };
  return server;
}

if (isMainModule) {
  const cliArgs = process.argv.slice(2);
  let requestedPort = 0;
  let initialFile = null;
  let initialPage = null;
  let registerOnly = false;
  let writeServerInfo = true;
  let watchStdin = false;

  for (let i = 0; i < cliArgs.length; i++) {
    const arg = cliArgs[i];
    if (arg === '--port' && cliArgs[i + 1]) {
      const parsedPort = parseInt(cliArgs[++i], 10);
      if (!Number.isInteger(parsedPort) || parsedPort < 0 || parsedPort > 65535) {
        console.error('Invalid port:', cliArgs[i]);
        process.exit(1);
      }
      requestedPort = parsedPort;
    } else if (arg === '--page' && cliArgs[i + 1]) {
      const parsedPage = parseInt(cliArgs[++i], 10);
      initialPage = Number.isInteger(parsedPage) && parsedPage >= 1 ? parsedPage : null;
    } else if (arg === '--register') {
      registerOnly = true;
    } else if (arg === '--no-server-info') {
      writeServerInfo = false;
    } else if (arg === '--watch-stdin') {
      watchStdin = true;
    } else if (!arg.startsWith('-') && !initialFile) {
      initialFile = arg;
    }
  }

  if (registerOnly) {
    if (!initialFile || !fs.existsSync(initialFile)) {
      console.error('File not found:', initialFile || '');
      process.exit(1);
    }
    try {
      const book = withDataLockSync(() => {
        ensureLibraryMigratedLocked();
        return registerLocalPdf(initialFile, initialPage);
      });
      console.log(JSON.stringify(book));
      process.exit(0);
    } catch (err) {
      console.error(err.message);
      process.exit(1);
    }
  }

  let initialBook = null;
  withDataLockSync(() => {
    ensureLibraryMigratedLocked();
    if (initialFile && fs.existsSync(initialFile)) {
      try {
        initialBook = registerLocalPdf(initialFile, initialPage);
      } catch (err) {
        console.error(`Warning: Could not register initial file ${initialFile}:`, err.message);
      }
    }
  });

  const server = createFlipBookServer({ initialBook });

  server.on('error', (err) => {
    console.error('FlipBook server failed:', err.message);
    process.exit(1);
  });

  server.listen(requestedPort, '127.0.0.1', () => {
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : requestedPort;
    server.setBoundPort(port);
    if (writeServerInfo) {
      const info = { port, pid: process.pid, startedAt: new Date().toISOString() };
      try {
        fs.writeFileSync(SERVER_INFO_FILE, JSON.stringify(info, null, 2), 'utf8');
      } catch {
        // ignore
      }
    }
    console.log(`FLIPBOOK_READY port=${port} url=http://127.0.0.1:${port}/`);
  });

  let isCleaningUp = false;
  function cleanup() {
    if (isCleaningUp) return;
    isCleaningUp = true;
    if (writeServerInfo) {
      try {
        if (fs.existsSync(SERVER_INFO_FILE)) {
          const current = JSON.parse(fs.readFileSync(SERVER_INFO_FILE, 'utf8'));
          if (current.pid === process.pid) fs.unlinkSync(SERVER_INFO_FILE);
        }
      } catch {
        // ignore
      }
    }
    server.close(() => process.exit(0));
    server.closeAllConnections?.();
    setTimeout(() => process.exit(0), 500).unref();
  }

  process.on('SIGINT', cleanup);
  process.on('SIGTERM', cleanup);
  process.on('SIGHUP', cleanup);
  if (watchStdin) {
    process.stdin.resume();
    process.stdin.on('end', cleanup);
    process.stdin.on('close', cleanup);
    process.stdin.on('error', cleanup);
  }
}
