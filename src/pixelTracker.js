/** @file Pixel change tracker ("new wrong pixels").
 * Compares every downloaded tile with the last seen version of the same tile and records every
 * change on a template pixel:
 *  - who: "me" or "other" (the painter is looked up through wplace's pixel info endpoint)
 *  - what: damaged (was correct, now wrong), wrong (was empty, now wrong),
 *          erased (was correct, now empty), fixed (now correct)
 *  - when: the time we placed it / first saw the change. Changes that happened while the page
 *          was closed are found by comparing with the tile state stored in IndexedDB ("offline").
 * Problem events are stored in localStorage and stay until the pixel has the right color again.
 * @since 1.1.0 (Steve Marble), persistence + offline baseline since 1.1.5
 */

import { colorpalette, debugLog } from './utils.js';

const MAX_EVENTS = 3000;          // Open problem events kept (oldest dropped first)
const MAX_FIXED = 500;            // "fixed" events kept for this session only
const MAX_SNAPSHOTS = 48;         // Tiles kept in memory as baseline (LRU)
const OWN_PAINT_TTL = 15 * 60e3;  // How long an own paint stays "ours" until the tile shows it
const AUTO_LOOKUP_DELAY = 350;     // ms between automatic pixel info requests
const AUTO_LOOKUP_MAX_QUEUE = 100;  // automatic lookups waiting at most
const EVENTS_KEY = 'bmChangeEvents';
const BASELINE_REFRESH = 60e3;    // re-store an unchanged tile baseline at most once a minute
const DB_NAME = 'steveMarble';
const DB_STORE = 'tiles';

const pixelKey = (tx, ty, px, py) => `${tx},${ty},${px},${py}`;

/** Tiny IndexedDB wrapper. Quoted names everywhere: the build mangles unquoted property names and
 * stored objects must stay readable by future builds. */
let dbPromise = null;
function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve) => {
    try {
      const req = window['indexedDB']['open'](DB_NAME, 1);
      req['onupgradeneeded'] = () => {
        const db = req['result'];
        if (!db['objectStoreNames']['contains'](DB_STORE)) db['createObjectStore'](DB_STORE);
      };
      req['onsuccess'] = () => resolve(req['result']);
      req['onerror'] = () => { debugLog('[PixelTracker] IndexedDB unavailable', req['error']); resolve(null); };
    } catch (e) { resolve(null); }
  });
  return dbPromise;
}
async function dbGet(key) {
  const db = await openDB();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const req = db['transaction'](DB_STORE, 'readonly')['objectStore'](DB_STORE)['get'](key);
      req['onsuccess'] = () => resolve(req['result'] || null);
      req['onerror'] = () => resolve(null);
    } catch (e) { resolve(null); }
  });
}
async function dbPut(key, value) {
  const db = await openDB();
  if (!db) return;
  try { db['transaction'](DB_STORE, 'readwrite')['objectStore'](DB_STORE)['put'](value, key); } catch (e) { debugLog('[PixelTracker] dbPut failed', e); }
}
async function dbClear() {
  const db = await openDB();
  if (!db) return;
  try { db['transaction'](DB_STORE, 'readwrite')['objectStore'](DB_STORE)['clear'](); } catch (_) {}
}

/** FNV-1a over the packed pixels (fast enough for 1000x1000) */
function hashPixels(u32) {
  let h = 0x811c9dc5;
  for (let i = 0; i < u32.length; i++) { h ^= u32[i]; h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(36) + ':' + u32.length;
}

async function decodeToU32(blob) {
  const bmp = await createImageBitmap(blob);
  const w = bmp.width, h = bmp.height;
  const c = (typeof OffscreenCanvas !== 'undefined') ? new OffscreenCanvas(w, h) : Object.assign(document.createElement('canvas'), { width: w, height: h });
  const cx = c.getContext('2d', { willReadFrequently: true });
  cx.drawImage(bmp, 0, 0);
  return { data: new Uint32Array(cx.getImageData(0, 0, w, h).data.buffer), width: w, height: h };
}

/** Event <-> JSON with quoted keys (stable across builds) */
function serializeEvent(e) {
  return {
    'id': e.id, 'type': e.type, 'tileX': e.tileX, 'tileY': e.tileY, 'px': e.px, 'py': e.py,
    'expected': e.expected, 'actual': e.actual, 'actualName': e.actualName, 'expectedName': e.expectedName,
    'by': e.by, 'time': e.time, 'timeIsExact': e.timeIsExact, 'since': e.since, 'offline': e.offline,
    'templateName': e.templateName,
    'painter': e.painter ? { 'id': e.painter.id ?? null, 'name': e.painter.name, 'allianceName': e.painter.allianceName || '', 'time': e.painter.time ?? null } : null
  };
}
function deserializeEvent(o) {
  const p = o['painter'];
  return {
    id: o['id'], type: o['type'], tileX: o['tileX'], tileY: o['tileY'], px: o['px'], py: o['py'],
    expected: o['expected'], actual: o['actual'], actualName: o['actualName'], expectedName: o['expectedName'],
    by: o['by'], time: o['time'], timeIsExact: !!o['timeIsExact'], since: o['since'] ?? null, offline: !!o['offline'],
    templateName: o['templateName'] || '',
    painter: p ? { id: p['id'] ?? null, name: p['name'], allianceName: p['allianceName'] || '', time: p['time'] ?? null } : null
  };
}

class PixelTracker {
  constructor() {
    /** @type {Map<string, Uint32Array>} tileKey "x,y" -> packed RGBA of the last seen tile */
    this.snapshots = new Map();
    /** @type {Map<string, {hash:string, time:number}>} what is stored in IndexedDB */
    this.storedBaselines = new Map();
    /** @type {Map<string, {colorIdx:number, time:number}>} "tx,ty,px,py" -> own paint */
    this.ownPaints = new Map();
    /** @type {Array<Object>} open problem events (persisted) followed by nothing else */
    this.events = [];
    /** @type {Array<Object>} fixed events of this session */
    this.fixedEvents = [];
    /** @type {Map<string, Object>} pixel key -> open problem event */
    this.openByPixel = new Map();
    this.resolvedCount = 0;        // problem events removed because the pixel is correct again
    this.listeners = new Set();
    this.season = 0;
    this.lookupCache = new Map();
    this.myUserId = null;
    this.lookupQueue = [];
    this.lookupRunning = false;
    this.saveTimer = null;
    this.load();
  }

  /** Counters (quoted keys: read with dynamic strings in the UI) */
  get counters() {
    const c = { 'damaged': 0, 'wrong': 0, 'erased': 0, 'fixed': this.fixedEvents.length, 'mine': 0, 'others': 0, 'offline': 0 };
    for (const e of this.events) {
      c[e.type] = (c[e.type] || 0) + 1;
      c[e.by === 'me' ? 'mine' : 'others']++;
      if (e.offline) c['offline']++;
    }
    return c;
  }

  /** All events for the UI: open problems + this session's fixed ones, oldest first */
  get allEvents() {
    return this.events.concat(this.fixedEvents).sort((a, b) => a.time - b.time);
  }

  load() {
    try {
      const raw = localStorage.getItem(EVENTS_KEY);
      if (!raw) return;
      const arr = JSON.parse(raw);
      if (!Array.isArray(arr)) return;
      for (const o of arr) {
        const e = deserializeEvent(o);
        if (!e.id || !e.type || e.type === 'fixed' || !Array.isArray(e.expected)) continue;
        this.events.push(e);
        this.openByPixel.set(pixelKey(e.tileX, e.tileY, e.px, e.py), e);
      }
      for (const e of this.events) { if (e.by !== 'me' && !e.painter) this.queueLookup(e); }
    } catch (e) {
      console.warn('[PixelTracker] could not load stored changes', e);
    }
  }

  save() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      try {
        localStorage.setItem(EVENTS_KEY, JSON.stringify(this.events.map(serializeEvent)));
      } catch (e) {
        console.warn('[PixelTracker] could not store changes', e);
      }
    }, 500);
  }

  queueLookup(event) {
    if (this.lookupQueue.length >= AUTO_LOOKUP_MAX_QUEUE) return; // user can still click 👤
    this.lookupQueue.push(event);
    if (!this.lookupRunning) this.runLookupQueue();
  }

  async runLookupQueue() {
    this.lookupRunning = true;
    // Wait a moment after startup so the season (and our user id) are known
    await new Promise(r => setTimeout(r, 1500));
    while (this.lookupQueue.length) {
      const ev = this.lookupQueue.shift();
      if (!ev.painter && ev.by !== 'me') {
        try { await this.lookup(ev); } catch (e) { debugLog('[PixelTracker] auto lookup failed', e); }
        this.emit();
        await new Promise(r => setTimeout(r, AUTO_LOOKUP_DELAY));
      }
    }
    this.lookupRunning = false;
  }

  markMine(event) {
    if (event.by === 'me') return;
    event.by = 'me';
    this.save();
  }

  /** Records pixels we just painted (parsed from the POST /s0/pixel/{tx}/{ty} body). */
  recordOwnPaint(endpoint, bodyText) {
    try {
      const m = String(endpoint).match(/\/s(\d+)\/pixel\/(-?\d+)\/(-?\d+)/);
      if (!m || !bodyText) return;
      this.season = Number(m[1]);
      const tx = Number(m[2]);
      const ty = Number(m[3]);
      const body = JSON.parse(bodyText);
      const colors = body?.['colors'] || []; // quoted: the build mangles unquoted property names
      const coords = body?.['coords'] || [];
      const now = Date.now();
      for (let i = 0; i < colors.length; i++) {
        const px = coords[i * 2];
        const py = coords[i * 2 + 1];
        if (px == null || py == null) continue;
        this.ownPaints.set(pixelKey(tx, ty, px, py), { colorIdx: colors[i], time: now });
      }
      if (this.ownPaints.size > 20000) {
        for (const [k, v] of this.ownPaints) {
          if (now - v.time > OWN_PAINT_TTL) this.ownPaints.delete(k);
        }
      }
    } catch (e) {
      debugLog('[PixelTracker] could not parse paint body', e);
    }
  }

  /** Returns the previous state of a tile and stores the new one.
   * Previous = the version seen earlier in this session, or else the version stored in IndexedDB
   * the last time the page was open (then `offline` is true and `time` = when it was seen).
   * @param {string} tileKey "x,y" (numbers, no padding)
   * @param {Uint32Array} rgba32 packed pixels of the current tile (not modified)
   * @param {number} width tile width
   * @param {Blob|null} blob the tile image (stored as the new baseline)
   * @returns {Promise<{data:Uint32Array, time:number, offline:boolean}|null>} */
  async beginTile(tileKey, rgba32, width, blob) {
    const now = Date.now();
    let prev = null;
    const mem = this.snapshots.get(tileKey);
    if (mem && mem.data.length === rgba32.length) {
      prev = { data: mem.data, time: mem.time, offline: false };
    } else {
      const stored = await dbGet(tileKey);
      const storedBlob = stored?.['blob'];
      if (storedBlob) {
        try {
          const dec = await decodeToU32(storedBlob);
          if (dec.data.length === rgba32.length && dec.width === width) {
            prev = { data: dec.data, time: stored['time'] || now, offline: true };
            this.storedBaselines.set(tileKey, { hash: stored['hash'], time: stored['time'] || 0 });
          }
        } catch (e) { debugLog('[PixelTracker] stored baseline unreadable', e); }
      }
    }
    // A concurrent call may have stored a newer snapshot meanwhile: prefer that one
    const memNow = this.snapshots.get(tileKey);
    if (memNow && memNow !== mem && memNow.data.length === rgba32.length) {
      prev = { data: memNow.data, time: memNow.time, offline: false };
    }

    // New in-memory snapshot (copy: the caller may modify its buffer afterwards)
    const copy = new Uint32Array(rgba32.buffer.slice(rgba32.byteOffset, rgba32.byteOffset + rgba32.byteLength));
    this.snapshots.delete(tileKey);
    this.snapshots.set(tileKey, { data: copy, time: now });
    while (this.snapshots.size > MAX_SNAPSHOTS) this.snapshots.delete(this.snapshots.keys().next().value);

    // New persistent baseline (only when changed, or refresh the "last seen" time once a minute)
    if (blob) {
      const hash = hashPixels(copy);
      const info = this.storedBaselines.get(tileKey);
      if (!info || info.hash !== hash || now - info.time > BASELINE_REFRESH) {
        this.storedBaselines.set(tileKey, { hash, time: now });
        dbPut(tileKey, { 'blob': blob, 'time': now, 'hash': hash });
      }
    }
    if (prev && prev.data === copy) return null;
    return prev;
  }

  /** Called for a template pixel whose color changed since the previous version of the tile. */
  addChange({ tileX, tileY, px, py, expected, prevRGBA, curRGBA, templateName, since, offline }) {
    const unpack = (v) => [v & 255, (v >>> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255];
    const prev = unpack(prevRGBA);
    const cur = unpack(curRGBA);
    const same = (c) => c[3] >= 64 && c[0] === expected[0] && c[1] === expected[1] && c[2] === expected[2];
    const prevState = prev[3] < 64 ? 'missing' : (same(prev) ? 'correct' : 'wrong');
    const curState = cur[3] < 64 ? 'missing' : (same(cur) ? 'correct' : 'wrong');
    if (prevState === curState && curState !== 'wrong') return; // e.g. wrong -> other wrong color is still interesting

    let type;
    if (curState === 'correct') type = 'fixed';
    else if (curState === 'missing') type = 'erased';
    else if (prevState === 'correct') type = 'damaged';
    else type = 'wrong';

    const key = pixelKey(tileX, tileY, px, py);
    const actual = cur[3] < 64 ? null : [cur[0], cur[1], cur[2]];
    const existing = this.openByPixel.get(key);

    if (type === 'fixed') {
      if (existing) this.removeOpen(existing);
    } else if (existing) {
      // Same pixel already listed: duplicate detection (two downloads of one state) -> ignore
      const sameActual = (existing.actual === null && actual === null) ||
        (existing.actual && actual && existing.actual[0] === actual[0] && existing.actual[1] === actual[1] && existing.actual[2] === actual[2]);
      if (sameActual) return;
      // The pixel was correct before the first problem: keep calling it "damaged"
      if (type === 'wrong' && (existing.type === 'damaged' || existing.type === 'erased')) type = 'damaged';
      this.removeOpen(existing);
    }

    const own = this.ownPaints.get(key);
    const isMine = !!own && (Date.now() - own.time) < OWN_PAINT_TTL;
    if (isMine) this.ownPaints.delete(key);

    const now = Date.now();
    const event = {
      id: `${key},${now},${Math.random().toString(36).slice(2, 7)}`,
      type,
      tileX, tileY, px, py,
      expected,
      actual,
      actualName: actual ? colorName(cur) : 'Transparent',
      expectedName: colorName(expected),
      by: isMine ? 'me' : 'other',
      time: isMine ? own.time : now,
      timeIsExact: isMine,
      since: (!isMine && offline && since) ? since : null, // changed while the page was closed: between since and time
      offline: !isMine && !!offline,
      templateName: templateName || '',
      painter: null
    };

    if (type === 'fixed') {
      this.fixedEvents.push(event);
      if (this.fixedEvents.length > MAX_FIXED) this.fixedEvents.splice(0, this.fixedEvents.length - MAX_FIXED);
      return;
    }
    this.events.push(event);
    this.openByPixel.set(key, event);
    if (this.events.length > MAX_EVENTS) {
      for (const old of this.events.splice(0, this.events.length - MAX_EVENTS)) {
        this.openByPixel.delete(pixelKey(old.tileX, old.tileY, old.px, old.py));
      }
    }
    this.save();
    if (!isMine) this.queueLookup(event);
  }

  removeOpen(event) {
    const i = this.events.indexOf(event);
    if (i >= 0) this.events.splice(i, 1);
    const key = pixelKey(event.tileX, event.tileY, event.px, event.py);
    if (this.openByPixel.get(key) === event) this.openByPixel.delete(key);
    this.save();
  }

  /** Removes open problems of a tile whose pixel has the expected color again
   * (also catches fixes that the snapshot comparison could not see). */
  resolveTile(tileX, tileY, rgba32, width) {
    let removed = 0;
    for (const e of this.events.slice()) {
      if (e.tileX !== tileX || e.tileY !== tileY) continue;
      const v = rgba32[e.py * width + e.px];
      if (v === undefined) continue;
      if (((v >>> 24) & 255) >= 64 && (v & 255) === e.expected[0] && ((v >>> 8) & 255) === e.expected[1] && ((v >>> 16) & 255) === e.expected[2]) {
        this.removeOpen(e);
        removed++;
      }
    }
    this.resolvedCount += removed;
    return removed;
  }

  emit() {
    for (const fn of this.listeners) {
      try { fn(this); } catch (e) { console.warn('[PixelTracker] listener failed', e); }
    }
  }

  onChange(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }

  /** Clears the list (the tile baselines stay, so only new changes appear from now on) */
  clear() {
    this.events = [];
    this.fixedEvents = [];
    this.openByPixel.clear();
    this.lookupQueue = [];
    try { localStorage.removeItem(EVENTS_KEY); } catch (_) {}
    this.emit();
  }

  /** Forgets everything incl. the stored tile states (next visit starts with a fresh baseline) */
  async reset() {
    this.clear();
    this.snapshots.clear();
    this.storedBaselines.clear();
    await dbClear();
  }

  /** Looks up who painted a pixel with wplace's pixel info endpoint (same call the site uses
   * when you click a pixel). Returns {name, id, allianceName, time} or throws. */
  async lookup(event) {
    let json = this.lookupCache.get(event.id);
    if (!json) {
      const url = `https://backend.wplace.live/s${this.season}/pixel/${event.tileX}/${event.tileY}?x=${event.px}&y=${event.py}`;
      const res = await fetch(url, { credentials: 'include' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      json = await res.json();
      this.lookupCache.set(event.id, json);
      if (this.lookupCache.size > 5000) this.lookupCache.delete(this.lookupCache.keys().next().value);
    }
    // NOTE: server JSON fields MUST be accessed with quoted names (the build mangles unquoted ones)
    const by = json?.['paintedBy'] || {};
    const rawTime = json?.['paintedAt'] ?? json?.['timestamp'] ?? json?.['date'] ?? by?.['paintedAt'] ?? null;
    event.painter = {
      id: by['id'] ?? null,
      name: by['name'] || (by['id'] === 0 ? 'nobody' : 'unknown'),
      allianceName: by['allianceName'] || '',
      time: rawTime ? new Date(rawTime).getTime() : null
    };
    if (this.myUserId != null && by['id'] === this.myUserId) this.markMine(event);
    this.save();
    return event.painter;
  }
}

/** Finds the palette name of a color */
function colorName(rgb) {
  for (let i = 1; i < colorpalette.length; i++) {
    const c = colorpalette[i].rgb;
    if (c[0] === rgb[0] && c[1] === rgb[1] && c[2] === rgb[2]) return colorpalette[i].name;
  }
  return `rgb(${rgb[0]},${rgb[1]},${rgb[2]})`;
}

export const pixelTracker = new PixelTracker();
export default pixelTracker;
