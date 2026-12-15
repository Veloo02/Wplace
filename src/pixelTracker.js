/** @file Pixel change tracker ("new wrong pixels").
 * Compares every freshly downloaded tile with the previous version of the same tile and records
 * every change that happened on a template pixel:
 *  - who: "me" (we placed it, detected from our own paint request) or "other"
 *         (name can be looked up through wplace's pixel info endpoint)
 *  - what: damaged (was correct, now wrong), wrong (was empty, now wrong),
 *          erased (was correct, now empty), fixed (now correct)
 *  - when: the time we placed it (own pixels) or the time the change was first seen
 * The tracking runs only while the page is open: the first download of a tile is the baseline.
 * @since 1.1.0 (Steve Marble)
 */

import { colorpalette, debugLog } from './utils.js';

const MAX_EVENTS = 5000;          // Events kept in memory (oldest dropped first)
const MAX_SNAPSHOTS = 48;         // Tiles kept as baseline (LRU)
const OWN_PAINT_TTL = 15 * 60e3;  // How long an own paint stays "ours" until the tile shows it
const AUTO_LOOKUP_DELAY = 350;     // ms between automatic pixel info requests
const AUTO_LOOKUP_MAX_QUEUE = 100;  // automatic lookups waiting at most

class PixelTracker {
  constructor() {
    /** @type {Map<string, Uint32Array>} tileKey "x,y" -> packed RGBA of the last seen tile */
    this.snapshots = new Map();
    /** @type {Map<string, {colorIdx:number, time:number}>} "tx,ty,px,py" -> own paint */
    this.ownPaints = new Map();
    /** @type {Array<Object>} */
    this.events = [];
    this.listeners = new Set();
    // Quoted keys: they are accessed with dynamic strings (counters[type]); the build mangles unquoted keys
    this.counters = { 'damaged': 0, 'wrong': 0, 'erased': 0, 'fixed': 0, 'mine': 0, 'others': 0 };
    this.season = 0;
    this.lookupCache = new Map(); // "tx,ty,px,py" -> pixel info JSON
    this.myUserId = null;          // our wplace user id (from /me)
    this.lookupQueue = [];         // events waiting for an automatic "who painted this?" lookup
    this.lookupRunning = false;
  }

  /** wplace now paints through its service worker, so we can't always see our own paint
   * requests. Therefore every new change is looked up automatically (throttled) and marked
   * as "me" when the painter id is our own id. */
  queueLookup(event) {
    if (this.lookupQueue.length >= AUTO_LOOKUP_MAX_QUEUE) return; // user can still click 👤
    this.lookupQueue.push(event);
    if (!this.lookupRunning) this.runLookupQueue();
  }

  async runLookupQueue() {
    this.lookupRunning = true;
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

  /** Marks an event as ours (keeps counters in sync) */
  markMine(event) {
    if (event.by === 'me') return;
    event.by = 'me';
    this.counters['others'] = Math.max(0, this.counters['others'] - 1);
    this.counters['mine']++;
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
        this.ownPaints.set(`${tx},${ty},${px},${py}`, { colorIdx: colors[i], time: now });
      }
      // Drop stale entries
      if (this.ownPaints.size > 20000) {
        for (const [k, v] of this.ownPaints) {
          if (now - v.time > OWN_PAINT_TTL) this.ownPaints.delete(k);
        }
      }
    } catch (e) {
      debugLog('[PixelTracker] could not parse paint body', e);
    }
  }

  /** Returns the previous snapshot of a tile (or null) and stores the new one. */
  swapSnapshot(tileKey, rgbaData) {
    const prev = this.snapshots.get(tileKey) || null;
    // Copy: the caller may modify its buffer afterwards
    const copy = new Uint32Array(rgbaData.buffer.slice(rgbaData.byteOffset, rgbaData.byteOffset + rgbaData.byteLength));
    this.snapshots.delete(tileKey);
    this.snapshots.set(tileKey, copy);
    while (this.snapshots.size > MAX_SNAPSHOTS) {
      this.snapshots.delete(this.snapshots.keys().next().value);
    }
    return prev;
  }

  /** Called for a template pixel whose tile color changed since the last download. */
  addChange({ tileX, tileY, px, py, expected, prevRGBA, curRGBA, templateName }) {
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

    const key = `${tileX},${tileY},${px},${py}`;
    const own = this.ownPaints.get(key);
    const isMine = !!own && (Date.now() - own.time) < OWN_PAINT_TTL;
    if (isMine) this.ownPaints.delete(key);

    const event = {
      id: `${key},${Date.now()},${Math.random().toString(36).slice(2, 7)}`,
      type,
      tileX, tileY, px, py,
      expected,
      actual: cur[3] < 64 ? null : [cur[0], cur[1], cur[2]],
      actualName: cur[3] < 64 ? 'Transparent' : colorName(cur),
      expectedName: colorName(expected),
      by: isMine ? 'me' : 'other',
      time: isMine ? own.time : Date.now(),
      timeIsExact: isMine,
      templateName: templateName || '',
      painter: null // filled by lookup()
    };
    this.events.push(event);
    if (this.events.length > MAX_EVENTS) this.events.splice(0, this.events.length - MAX_EVENTS);
    this.counters[type]++;
    this.counters[isMine ? 'mine' : 'others']++;
    if (!isMine) this.queueLookup(event);
  }

  /** Notifies UI listeners (debounced by the caller - called once per analysed tile). */
  emit() {
    for (const fn of this.listeners) {
      try { fn(this); } catch (e) { console.warn('[PixelTracker] listener failed', e); }
    }
  }

  onChange(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }

  clear() {
    this.events = [];
    for (const k of Object.keys(this.counters)) this.counters[k] = 0;
    this.emit();
  }

  /** Looks up who painted a pixel with wplace's pixel info endpoint (same call the site uses
   * when you click a pixel). Returns {name, id, allianceName, time} or throws. */
  async lookup(event) {
    const key = `${event.tileX},${event.tileY},${event.px},${event.py}`;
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
    // The API does not document a timestamp; use one if a future version adds it
    const rawTime = json?.['paintedAt'] ?? json?.['timestamp'] ?? json?.['date'] ?? by?.['paintedAt'] ?? null;
    event.painter = {
      id: by['id'] ?? null,
      name: by['name'] || (by['id'] === 0 ? 'nobody' : 'unknown'),
      allianceName: by['allianceName'] || '',
      time: rawTime ? new Date(rawTime).getTime() : null
    };
    // Only trust the lookup if the pixel still has the color we saw (otherwise someone painted again since)
    if (this.myUserId != null && by['id'] === this.myUserId) this.markMine(event);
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
