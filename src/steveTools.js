/** @file "Steve Tools" panel - features added by the Steve Marble fork:
 *  - Pixel Finder: colors with only a few pixels left (< N) and jump to every single pixel
 *  - Changes: new wrong pixels (own mistakes + other players) with position, count, painter, time
 *  - Display: dim/hide wrong placed pixels inside templates, hide finished colors in the color filter
 * @since 1.1.0 (Steve Marble)
 */

import { checkForUpdate, getInstalledVersion, openUpdate } from './updateChecker.js';
import { getPanelScale, setPanelScale, PANEL_SCALE_MIN, PANEL_SCALE_MAX } from './panelLayout.js';
import { colorpalette, canvasPosToLatLng, formatGermanDateTime, escapeHTML } from './utils.js';
import pixelTracker from './pixelTracker.js';

let ctx = null; // { templateManager, overlay, flyTo }
let panel = null;
let activeTab = 'finder';
let finderCursor = new Map(); // colorKey -> index of the next pixel for "Next"
let changesFilter = 'problems';
let renderTimer = null;

const HIDE_DONE_KEY = 'bmHideDoneColors';
const FINDER_LIMIT_KEY = 'bmFinderLimit';

/** Entry point, called once from main.js */
export function initSteveTools(context) {
  ctx = context;
  injectStyles();
  applyHideDoneColors(getHideDoneColors());
  pixelTracker.onChange(() => scheduleRender());
  updateBadge();
  // Check all template tiles once after page load: finds changes made while the page was closed
  startupScan();

  // Add the launcher button next to the Error Map buttons (container is created by main.js)
  const observer = new MutationObserver(() => addLauncher());
  observer.observe(document.body, { childList: true, subtree: true });
  addLauncher();
}

function addLauncher() {
  const container = document.querySelector('#bm-map-button-container');
  if (!container || container.querySelector('#bm-button-steve-tools')) return;
  const btn = document.createElement('button');
  btn.id = 'bm-button-steve-tools';
  btn.innerHTML = '🧰';
  btn.className = 'btn btn-lg btn-square sm:btn-xl z-30 shadow-md text-base-content/80';
  btn.title = 'Steve Tools (Pixel Finder, neue falsche Pixel, Anzeige)';
  btn.onclick = () => toggleSteveTools();
  container.insertBefore(btn, container.firstChild);
}

/** Opens/closes the panel (optionally on a given tab) */
export function toggleSteveTools(tab) {
  if (panel && document.body.contains(panel) && (!tab || tab === activeTab)) {
    panel.remove();
    panel = null;
    return;
  }
  if (tab) activeTab = tab;
  if (!panel || !document.body.contains(panel)) buildPanel();
  render();
}

// ---------------------------------------------------------------- hide finished colors (feature 4)

export function getHideDoneColors() {
  try { return JSON.parse(localStorage.getItem(HIDE_DONE_KEY) ?? 'false'); } catch (_) { return false; }
}

export function setHideDoneColors(enabled) {
  try { localStorage.setItem(HIDE_DONE_KEY, JSON.stringify(!!enabled)); } catch (_) {}
  applyHideDoneColors(!!enabled);
  document.querySelectorAll('.bm-hide-done-toggle').forEach(b => updateHideDoneButton(b));
}

function applyHideDoneColors(enabled) {
  document.documentElement.classList.toggle('bm-hide-done', !!enabled);
}

/** Creates a toggle button for the color filter ("0 Left ausblenden") */
export function createHideDoneButton(compact = false) {
  const btn = document.createElement('button');
  btn.className = 'bm-hide-done-toggle';
  btn.type = 'button';
  btn.setAttribute('data-compact', compact ? '1' : '0');
  btn.style.cssText = `
    padding: ${compact ? '2px 6px' : '6px 10px'}; border-radius: 6px; cursor: pointer; white-space: nowrap;
    border: 1px solid rgba(255,255,255,0.2); color: white; font-size: ${compact ? '0.75em' : '0.85em'};
  `;
  btn.onclick = (e) => { e.stopPropagation(); setHideDoneColors(!getHideDoneColors()); };
  updateHideDoneButton(btn);
  return btn;
}

function updateHideDoneButton(btn) {
  const on = getHideDoneColors();
  const compact = btn.getAttribute('data-compact') === '1';
  btn.textContent = on ? (compact ? '👁 0 Left' : '👁 Fertige einblenden') : (compact ? '🙈 0 Left' : '🙈 Fertige (0 Left) ausblenden');
  btn.title = on ? 'Farben mit 0 Left wieder anzeigen' : 'Farben mit 0 Left (und ungenutzte Farben) ausblenden';
  btn.style.background = on ? 'linear-gradient(135deg, #10b981, #059669)' : 'rgba(0,0,0,0.3)';
}

// ---------------------------------------------------------------- data helpers

function colorNameOf(key) {
  const [r, g, b] = key.split(',').map(Number);
  for (let i = 1; i < colorpalette.length; i++) {
    const c = colorpalette[i].rgb;
    if (c[0] === r && c[1] === g && c[2] === b) return colorpalette[i].name;
  }
  return `rgb(${key})`;
}

// ---------------------------------------------------------------- template scanner (Pixel Finder data)
// Downloads every wplace tile that the enabled templates cover (plain fetch with a URL string, so the
// download is NOT altered by our overlay hook) and compares it with the template pixel by pixel.
// Independent of what is on screen, so it also finds pixels in areas you never scrolled to.
let scanState = { running: false, done: 0, total: 0, result: null, time: 0, error: null };
const MAX_PIXELS_PER_COLOR = 5000;

/** Waits until templates are loaded, then scans all their tiles once (startup / offline check) */
function startupScan() {
  const started = Date.now();
  const timer = setInterval(() => {
    const tm = ctx.templateManager;
    const ready = (tm?.templatesArray || []).some(t =>
      tm.isTemplateEnabled(`${t.sortID} ${t.authorID}`) && Object.keys(t.chunked || {}).length > 0);
    if (ready) {
      clearInterval(timer);
      setTimeout(() => { if (!scanState.running && !scanState.result) scanTemplates(); }, 2500);
    } else if (Date.now() - started > 3 * 60e3) {
      clearInterval(timer);
    }
  }, 2000);
}

async function scanTemplates() {
  if (scanState.running) return;
  const tm = ctx.templateManager;
  scanState = { running: true, done: 0, total: 0, result: null, time: 0, error: null };
  render();
  try {
    // Group the chunks of all enabled templates by tile
    const tiles = new Map(); // "x,y" -> [{bitmap, offX, offY}]
    for (const t of (tm.templatesArray || [])) {
      if (!tm.isTemplateEnabled(`${t.sortID} ${t.authorID}`)) continue;
      for (const [key, bitmap] of Object.entries(t.chunked || {})) {
        const [tx, ty, px, py] = key.split(',').map(Number);
        const tileKey = `${tx},${ty}`;
        if (!tiles.has(tileKey)) tiles.set(tileKey, []);
        tiles.get(tileKey).push({ bitmap, offX: px, offY: py, name: t.displayName });
      }
    }
    scanState.total = tiles.size;
    const season = pixelTracker.season || 0;
    const mult = tm.drawMult || 3;
    const half = Math.floor(mult / 2);
    const result = new Map(); // colorKey -> entry

    for (const [tileKey, chunks] of tiles) {
      const [tileX, tileY] = tileKey.split(',').map(Number);
      let real = null, realW = 1000, realH = 1000;
      let real32 = null, prev = null;
      const res = await fetch(`https://backend.wplace.live/files/s${season}/tiles/${tileX}/${tileY}.png`, { cache: 'no-store' });
      if (res.ok) {
        const blob = await res.blob();
        const bmp = await createImageBitmap(blob);
        realW = bmp.width; realH = bmp.height;
        const c = new OffscreenCanvas(realW, realH);
        const cx2 = c.getContext('2d', { willReadFrequently: true });
        cx2.drawImage(bmp, 0, 0);
        real = cx2.getImageData(0, 0, realW, realH).data;
        real32 = new Uint32Array(real.buffer);
        // Change tracking: compare with the last seen state (also from the last visit)
        prev = await pixelTracker.beginTile(`${tileX},${tileY}`, real32, realW, blob);
      } else if (res.status !== 404) {
        throw new Error(`Tile ${tileKey}: HTTP ${res.status}`);
      } // 404 = nothing painted in this tile yet -> everything missing

      for (const { bitmap, offX, offY, name } of chunks) {
        const info = tm.getTemplateBitmapData(bitmap);
        const cols = Math.floor(info.width / mult), rows = Math.floor(info.height / mult);
        for (let cy = 0; cy < rows; cy++) {
          const ny = offY + cy;
          if (ny >= realH) break;
          for (let cx = 0; cx < cols; cx++) {
            const nx = offX + cx;
            if (nx >= realW) break;
            const ti = ((cy * mult + half) * info.width + (cx * mult + half)) * 4;
            if (info.data[ti + 3] < 64) continue;
            const r = info.data[ti], g = info.data[ti + 1], b = info.data[ti + 2];
            if (r === 222 && g === 250 && b === 206) continue; // #deface
            const colorKey = `${r},${g},${b}`;
            let e = result.get(colorKey);
            if (!e) { e = { colorKey, name: colorNameOf(colorKey), missing: 0, wrong: 0, required: 0, pixels: [], truncated: false }; result.set(colorKey, e); }
            e.required++;
            const pi = (ny * realW + nx) * 4;
            if (prev && prev.data[pi >> 2] !== real32[pi >> 2]) {
              pixelTracker.addChange({
                tileX, tileY, px: nx, py: ny, expected: [r, g, b],
                prevRGBA: prev.data[pi >> 2], curRGBA: real32[pi >> 2],
                templateName: name, since: prev.time, offline: prev.offline
              });
            }
            let kind = null;
            if (!real || real[pi + 3] < 64) { e.missing++; kind = 'missing'; }
            else if (real[pi] !== r || real[pi + 1] !== g || real[pi + 2] !== b) { e.wrong++; kind = 'wrong'; }
            if (kind) {
              if (e.pixels.length < MAX_PIXELS_PER_COLOR) e.pixels.push({ tileX, tileY, px: nx, py: ny, kind });
              else e.truncated = true;
            }
          }
        }
        await new Promise(r => setTimeout(r, 0)); // keep the page responsive
      }
      if (real32) pixelTracker.resolveTile(tileX, tileY, real32, realW);
      pixelTracker.emit();
      scanState.done++;
      if (panel && activeTab === 'finder') render();
    }
    scanState.result = result;
    scanState.time = Date.now();
  } catch (e) {
    console.warn('[Steve Tools] scan failed', e);
    scanState.error = e.message || String(e);
  }
  scanState.running = false;
  render();
}

/** Aggregates per color: left (missing + wrong) and all known pixel positions */
function collectColorPixels() {
  const tm = ctx.templateManager;
  const result = new Map();
  if (!tm?.tileProgress) return result;
  for (const [tileKey, tile] of tm.tileProgress.entries()) {
    if (!tile?.colorBreakdown) continue;
    const [tileX, tileY] = tileKey.split(',').map(Number);
    for (const [colorKey, cb] of Object.entries(tile.colorBreakdown)) {
      let entry = result.get(colorKey);
      if (!entry) {
        entry = { colorKey, name: colorNameOf(colorKey), missing: 0, wrong: 0, required: 0, pixels: [], truncated: false };
        result.set(colorKey, entry);
      }
      entry.missing += cb.missing || 0;
      entry.wrong += cb.wrong || 0;
      entry.required += cb.required || 0;
      for (const [px, py] of (cb.missingPixels || [])) entry.pixels.push({ tileX, tileY, px, py, kind: 'missing' });
      for (const [px, py] of (cb.wrongPixels || [])) entry.pixels.push({ tileX, tileY, px, py, kind: 'wrong' });
      if ((cb.missingPixels?.length || 0) < (cb.missing || 0) || (cb.wrongPixels?.length || 0) < (cb.wrong || 0)) entry.truncated = true;
    }
  }
  return result;
}

function jumpTo(tileX, tileY, px, py, label) {
  const latLng = canvasPosToLatLng([tileX, tileY, px + 0.5, py + 0.5]);
  if (!latLng) return;
  try {
    ctx.flyTo(latLng.lat, latLng.lng, 19.5);
    ctx.overlay?.handleDisplayStatus?.(`🧭 ${label || 'Pixel'}: Tile ${tileX},${tileY} Px ${px},${py}`);
  } catch (e) {
    window.location.href = `https://wplace.live/?lat=${latLng.lat}&lng=${latLng.lng}&zoom=19.5`;
  }
}

// ---------------------------------------------------------------- panel

function buildPanel() {
  panel = document.createElement('div');
  panel.id = 'bm-steve-tools';
  panel.innerHTML = `
    <div class="bmst-head">
      <b>🧰 Steve Tools</b>
      <div class="bmst-tabs">
        <button data-tab="finder">🔎 Pixel Finder</button>
        <button data-tab="changes">🚨 Änderungen <span id="bmst-badge"></span></button>
        <button data-tab="display">🎨 Anzeige</button>
      </div>
      <button class="bmst-close" title="Schließen">✕</button>
    </div>
    <div class="bmst-body"></div>
  `;
  panel.querySelector('.bmst-close').onclick = () => { panel.remove(); panel = null; };
  panel.querySelectorAll('.bmst-tabs button').forEach(b => {
    b.onclick = () => { activeTab = b.getAttribute('data-tab'); render(); };
  });
  // Don't let wplace react to keys typed into our inputs
  panel.addEventListener('keydown', (e) => e.stopPropagation());
  makeDraggable(panel, panel.querySelector('.bmst-head'));
  document.body.appendChild(panel);
}

function scheduleRender(tab = 'changes') {
  updateBadge();
  if (!panel || activeTab !== tab) return;
  clearTimeout(renderTimer);
  renderTimer = setTimeout(() => {
    // Don't re-render while the user is typing in one of our inputs
    if (panel && panel.contains(document.activeElement) && document.activeElement.tagName === 'INPUT') return;
    render();
  }, tab === 'finder' ? 1000 : 400);
}

function updateBadge() {
  const c = pixelTracker.counters;
  const problems = c['damaged'] + c['wrong'] + c['erased'];
  const badge = document.getElementById('bmst-badge');
  if (badge) badge.textContent = problems ? `(${problems})` : '';
  const launcher = document.getElementById('bm-button-steve-tools');
  if (launcher) {
    launcher.style.boxShadow = problems ? '0 0 0 3px #ef4444' : '';
    launcher.title = problems ? `Steve Tools: ${problems} neue Problem-Pixel` : 'Steve Tools (Pixel Finder, neue falsche Pixel, Anzeige)';
  }
}

function render() {
  if (!panel) return;
  panel.querySelectorAll('.bmst-tabs button').forEach(b => b.classList.toggle('active', b.getAttribute('data-tab') === activeTab));
  updateBadge();
  const body = panel.querySelector('.bmst-body');
  const scroll = body.scrollTop;
  body.innerHTML = '';
  if (activeTab === 'finder') renderFinder(body);
  else if (activeTab === 'changes') renderChanges(body);
  else renderDisplay(body);
  body.scrollTop = scroll;
}

// ---------------------------------------------------------------- tab: Pixel Finder (feature 5)

function renderFinder(body) {
  const limit = Math.max(1, parseInt(localStorage.getItem(FINDER_LIMIT_KEY) || '10', 10) || 10);
  const top = document.createElement('div');
  top.className = 'bmst-row';
  top.innerHTML = `
    <span>Farben mit weniger als</span>
    <input type="number" min="1" max="100000" value="${limit}" class="bmst-input" style="width:70px">
    <span>Pixeln left</span>
    <button class="bmst-btn" data-act="refresh">↻</button>
  `;
  const input = top.querySelector('input');
  input.onchange = () => { localStorage.setItem(FINDER_LIMIT_KEY, String(Math.max(1, parseInt(input.value, 10) || 10))); render(); };
  top.querySelector('[data-act=refresh]').title = 'Template neu scannen';
  top.querySelector('[data-act=refresh]').onclick = () => scanTemplates();
  body.appendChild(top);

  const hint = document.createElement('div');
  hint.className = 'bmst-hint';
  hint.textContent = 'Scannt alle Tiles deiner aktiven Templates direkt bei wplace (auch Bereiche, die du nicht angeschaut hast). Left = fehlend + falsch. ↻ = neu scannen.';
  body.appendChild(hint);

  // Start a scan automatically the first time (or if the last one is older than 2 minutes)
  if (!scanState.running && !scanState.error && (!scanState.result || Date.now() - scanState.time > 120000)) {
    setTimeout(scanTemplates, 0);
  }
  if (scanState.running) {
    const st = document.createElement('div');
    st.className = 'bmst-empty';
    st.textContent = `⏳ Scanne Tiles… ${scanState.done}/${scanState.total || '?'}`;
    body.appendChild(st);
    return;
  }
  if (scanState.error) {
    const st = document.createElement('div');
    st.className = 'bmst-empty';
    st.textContent = `⚠️ Scan fehlgeschlagen: ${scanState.error} – ↻ zum erneut Versuchen`;
    body.appendChild(st);
    return;
  }

  const source = scanState.result || collectColorPixels();
  const all = [...source.values()].map(c => ({ ...c, left: c.missing + c.wrong }));
  const colors = all
    .filter(c => c.left > 0 && c.left < limit)
    .sort((a, b) => a.left - b.left || a.name.localeCompare(b.name));

  // Diagnostics: how much data do we have?
  const tileCount = scanState.result ? scanState.total : (ctx.templateManager?.tileProgress?.size || 0);
  const diag = document.createElement('div');
  diag.className = 'bmst-muted';
  const when = scanState.time ? ` · Scan ${new Date(scanState.time).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' })}` : '';
  diag.textContent = `Gescannte Tiles: ${tileCount} · Farben im Template: ${all.length} · davon noch offen: ${all.filter(c => c.left > 0).length}${when}`;
  body.appendChild(diag);

  if (colors.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'bmst-empty';
    empty.textContent = tileCount === 0
      ? 'Noch keine Tiles analysiert – Template laden und einmal über die Karte scrollen.'
      : `Keine Farbe mit 1–${limit - 1} Pixel left gefunden 🎉`;
    body.appendChild(empty);
    return;
  }

  for (const c of colors) {
    const card = document.createElement('div');
    card.className = 'bmst-card';
    const [r, g, b] = c.colorKey.split(',').map(Number);
    card.innerHTML = `
      <div class="bmst-row">
        <span class="bmst-swatch" style="background: rgb(${r},${g},${b})"></span>
        <b style="flex:1">${escapeHTML(c.name)}</b>
        <span class="bmst-pill">${c.left} left</span>
        <span class="bmst-muted">${c.missing} fehlen · ${c.wrong} falsch</span>
        <button class="bmst-btn primary" data-act="next" title="Zum nächsten Pixel dieser Farbe springen">▶ Nächster</button>
      </div>
      <div class="bmst-pixels"></div>
    `;
    const list = card.querySelector('.bmst-pixels');
    c.pixels.forEach((p, i) => {
      const btn = document.createElement('button');
      btn.className = 'bmst-chip ' + (p.kind === 'wrong' ? 'wrong' : '');
      btn.textContent = `${p.kind === 'wrong' ? '✗' : '○'} ${p.tileX},${p.tileY} · ${p.px},${p.py}`;
      btn.title = p.kind === 'wrong' ? 'Falsche Farbe - hinspringen' : 'Fehlt - hinspringen';
      btn.onclick = () => { finderCursor.set(c.colorKey, i + 1); jumpTo(p.tileX, p.tileY, p.px, p.py, `${c.name} (${i + 1}/${c.pixels.length})`); };
      list.appendChild(btn);
    });
    if (c.truncated) {
      const more = document.createElement('span');
      more.className = 'bmst-muted';
      more.textContent = ' …weitere Pixel nicht gespeichert';
      list.appendChild(more);
    }
    card.querySelector('[data-act=next]').onclick = () => {
      if (!c.pixels.length) return;
      const i = (finderCursor.get(c.colorKey) || 0) % c.pixels.length;
      finderCursor.set(c.colorKey, i + 1);
      const p = c.pixels[i];
      jumpTo(p.tileX, p.tileY, p.px, p.py, `${c.name} (${i + 1}/${c.pixels.length})`);
    };
    body.appendChild(card);
  }
}

// ---------------------------------------------------------------- tab: Changes (feature 7)

// Quoted keys: looked up with dynamic strings (TYPE_INFO[ev.type]); the build mangles unquoted keys
const TYPE_INFO = {
  'damaged': { icon: '💥', label: 'Zerstört (war richtig, jetzt falsch)' },
  'wrong':   { icon: '❌', label: 'Falsch gesetzt (war leer)' },
  'erased':  { icon: '🧽', label: 'Gelöscht (war richtig, jetzt leer)' },
  'fixed':   { icon: '✅', label: 'Richtig gesetzt' }
};
const typeInfo = (t) => TYPE_INFO[t] || { icon: '•', label: String(t) };
let changesCursor = 0;

function renderChanges(body) {
  const c = pixelTracker.counters;
  const head = document.createElement('div');
  head.innerHTML = `
    <div class="bmst-stats">
      <span title="${typeInfo('damaged').label}">💥 ${c['damaged']}</span>
      <span title="${typeInfo('wrong').label}">❌ ${c['wrong']}</span>
      <span title="${typeInfo('erased').label}">🧽 ${c['erased']}</span>
      <span title="${typeInfo('fixed').label} (diese Sitzung)">✅ ${c['fixed']}</span>
      <span title="Von mir">🙋 ${c['mine']}</span>
      <span title="Von anderen">👥 ${c['others']}</span>
      ${c['offline'] ? `<span title="Passiert, während die Seite zu war">🌙 ${c['offline']}</span>` : ''}
    </div>
    <div class="bmst-row">
      <select class="bmst-input">
        <option value="problems">Nur Probleme (💥❌🧽)</option>
        <option value="mine">Meine Fehler</option>
        <option value="others">Andere Spieler (alles)</option>
        <option value="all">Alles</option>
      </select>
      <button class="bmst-btn" data-act="lookup" title="Für bis zu 25 Pixel nachschlagen, wer sie gesetzt hat">👤 Namen laden</button>
      <button class="bmst-btn" data-act="clear" title="Liste leeren (Pixel verschwinden sonst automatisch, sobald sie wieder richtig sind)">🗑 Leeren</button>
      <button class="bmst-btn primary" data-act="next" title="Der Reihe nach zu den geänderten Pixeln springen">▶ Nächster</button>
    </div>
    <div class="bmst-hint">Problem-Pixel bleiben gespeichert (auch nach Neuladen), bis sie wieder die richtige Farbe haben. Beim Öffnen der Seite werden alle Tiles deiner Templates mit dem zuletzt gesehenen Stand verglichen – 🌙 = passiert, während die Seite zu war (Zeitraum statt genauer Zeit).${pixelTracker.resolvedCount ? ` · ${pixelTracker.resolvedCount} inzwischen korrigiert` : ''}${scanState.running ? ` · Prüfe Tiles ${scanState.done}/${scanState.total}…` : ''}</div>
  `;
  const sel = head.querySelector('select');
  sel.value = changesFilter;
  sel.onchange = () => { changesFilter = sel.value; render(); };
  head.querySelector('[data-act=clear]').onclick = () => { pixelTracker.clear(); changesCursor = 0; render(); };
  head.querySelector('[data-act=next]').onclick = () => {
    const list = filteredEvents();
    if (!list.length) return;
    const i = changesCursor % list.length;
    changesCursor = i + 1;
    const ev = list[i];
    jumpTo(ev.tileX, ev.tileY, ev.px, ev.py, `${typeInfo(ev.type).label} (${i + 1}/${list.length})`);
  };
  head.querySelector('[data-act=lookup]').onclick = async (e) => {
    const btn = e.currentTarget;
    const todo = filteredEvents().filter(ev => ev.by === 'other' && !ev.painter).slice(0, 25);
    btn.disabled = true;
    for (let i = 0; i < todo.length; i++) {
      btn.textContent = `👤 ${i + 1}/${todo.length}…`;
      try { await pixelTracker.lookup(todo[i]); } catch (err) { todo[i].painter = { name: `Fehler: ${err.message}` }; }
      await new Promise(r => setTimeout(r, 400)); // be nice to the API
    }
    btn.disabled = false;
    render();
  };
  body.appendChild(head);

  const events = filteredEvents();
  if (!events.length) {
    const empty = document.createElement('div');
    empty.className = 'bmst-empty';
    empty.textContent = 'Noch keine Änderungen erkannt.';
    body.appendChild(empty);
    return;
  }

  // Summary per painter
  const byName = new Map();
  for (const ev of events) {
    const n = ev.by === 'me' ? 'Ich' : (ev.painter?.name || 'anderer Spieler (Name nicht geladen)');
    byName.set(n, (byName.get(n) || 0) + 1);
  }
  const summary = document.createElement('div');
  summary.className = 'bmst-hint';
  summary.textContent = `${events.length} Pixel · ` + [...byName.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([n, k]) => `${n}: ${k}`).join(' · ');
  body.appendChild(summary);

  for (const ev of events.slice(0, 300)) {
    const row = document.createElement('div');
    row.className = 'bmst-event';
    const info = typeInfo(ev.type);
    const exp = ev.expected;
    const act = ev.actual;
    const who = ev.by === 'me'
      ? '<b style="color:#fbbf24">Ich</b>'
      : (ev.painter ? `<b>${escapeHTML(ev.painter.name)}</b>${ev.painter.allianceName ? ` <span class="bmst-muted">[${escapeHTML(ev.painter.allianceName)}]</span>` : ''}` : '<span class="bmst-muted">anderer Spieler</span>');
    const time = ev.painter?.time ? formatGermanDateTime(ev.painter.time)
      : (ev.offline && ev.since) ? `🌙 zwischen ${formatGermanDateTime(ev.since)} und ${formatGermanDateTime(ev.time)}`
      : `${ev.timeIsExact ? '' : '≈ '}${formatGermanDateTime(ev.time)}`;
    row.innerHTML = `
      <span title="${info.label}">${info.icon}</span>
      <span class="bmst-swatch" title="Soll: ${escapeHTML(ev.expectedName)}" style="background: rgb(${exp[0]},${exp[1]},${exp[2]})"></span>
      <span>→</span>
      <span class="bmst-swatch" title="Ist: ${escapeHTML(ev.actualName)}" style="background: ${act ? `rgb(${act[0]},${act[1]},${act[2]})` : 'repeating-conic-gradient(#999 0 25%, #fff 0 50%) 50% / 6px 6px'}"></span>
      <div style="flex:1; min-width:0; line-height:1.25">
        <div>${who} · <span class="bmst-muted">${time}</span></div>
        <div class="bmst-muted">Tile ${ev.tileX},${ev.tileY} · Px ${ev.px},${ev.py}</div>
      </div>
    `;
    if (ev.by === 'other' && !ev.painter) {
      const who = document.createElement('button');
      who.className = 'bmst-btn';
      who.textContent = '👤';
      who.title = 'Nachschlagen, wer das war';
      who.onclick = async () => {
        who.disabled = true; who.textContent = '…';
        try { await pixelTracker.lookup(ev); } catch (err) { ev.painter = { name: `Fehler: ${err.message}` }; }
        render();
      };
      row.appendChild(who);
    }
    const go = document.createElement('button');
    go.className = 'bmst-btn primary';
    go.textContent = '📍';
    go.title = 'Hinspringen';
    go.onclick = () => jumpTo(ev.tileX, ev.tileY, ev.px, ev.py, info.label);
    row.appendChild(go);
    body.appendChild(row);
  }
}

function filteredEvents() {
  const list = pixelTracker.allEvents.reverse(); // newest first
  switch (changesFilter) {
    case 'problems': return list.filter(e => e.type !== 'fixed');
    case 'mine': return list.filter(e => e.by === 'me' && e.type !== 'fixed');
    case 'others': return list.filter(e => e.by === 'other');
    default: return list;
  }
}

// ---------------------------------------------------------------- tab: Display (features 4 + 6)

function renderDisplay(body) {
  const tm = ctx.templateManager;
  const op = Math.round((tm.getWrongPixelOpacity() || 0) * 100);
  const box = document.createElement('div');
  box.innerHTML = `
    <div class="bmst-card">
      <b>Version</b>
      <div class="bmst-row"><span>Installiert: <b>v${getInstalledVersion()}</b></span><button class="bmst-btn" data-upd-check>Nach Updates suchen</button></div>
      <div class="bmst-hint" data-upd-out>Neue Versionen werden automatisch gesucht (beim Start und alle 30 Min.). Gibt es eine, erscheint oben im Panel ein grüner Update-Button.</div>
    </div>
    <div class="bmst-card">
      <b>Panel-Größe</b>
      <div class="bmst-hint">Größe des Steve-Marble-Panels. Einzelne Abschnitte klappst du direkt im Panel über ▾ / ▸ ein und aus.</div>
      <div class="bmst-row">
        <input type="range" data-scale min="${PANEL_SCALE_MIN}" max="${PANEL_SCALE_MAX}" step="5" value="${getPanelScale()}" style="flex:1">
        <span class="bmst-pill" data-scale-val>${getPanelScale()}%</span>
        <button class="bmst-btn" data-scale-reset>100%</button>
      </div>
    </div>
    <div class="bmst-card">
      <b>Falsch platzierte Pixel im Template</b>
      <div class="bmst-hint">Pixel anderer Artworks / falscher Farbe innerhalb deines Templates abdunkeln oder ganz ausblenden.</div>
      <div class="bmst-row">
        <input type="range" data-op-range min="0" max="100" step="5" value="${op}" style="flex:1">
        <span class="bmst-pill" data-val>${op}%</span>
      </div>
      <div class="bmst-row">
        <button class="bmst-btn" data-op="100">Normal</button>
        <button class="bmst-btn" data-op="30">Abdunkeln</button>
        <button class="bmst-btn" data-op="0">Ausblenden</button>
      </div>
    </div>
    <div class="bmst-card">
      <b>Color Filter</b>
      <div class="bmst-row" data-hide-done></div>
    </div>
    <div class="bmst-card">
      <b>🔬 Pixel-Diagnose</b>
      <div class="bmst-hint">Klick auf der Karte auf einen Pixel, der anders aussieht als erwartet, dann hier auf „Analysieren“. Den Text kannst du kopieren und schicken.</div>
      <div class="bmst-row"><button class="bmst-btn primary" data-diag>Analysieren</button><button class="bmst-btn" data-diag-copy>📋 Kopieren</button></div>
      <textarea data-diag-out readonly style="width:100%;height:150px;font:11px monospace;background:#0f172a;color:#e2e8f0;border:1px solid #334155;border-radius:6px;display:none"></textarea>
    </div>
    <div class="bmst-card">
      <b>Farbwähler (Pipette)</b>
      <label class="bmst-row" style="cursor:pointer">
        <input type="checkbox" data-picker ${tm.getPickerPreferTemplate() ? 'checked' : ''}>
        <span>Template-Farbe bevorzugen (sonst Farbe auf der Leinwand)</span>
      </label>
    </div>
  `;
  const diagOut = box.querySelector('[data-diag-out]');
  box.querySelector('[data-diag]').onclick = async () => {
    diagOut.style.display = 'block';
    const p = tm.lastClickedPixel;
    if (!p || p.length < 4) { diagOut.value = 'Erst auf der Karte einen Pixel anklicken (so dass wplace die Pixel-Info anzeigt).'; return; }
    diagOut.value = 'Analysiere …';
    try { diagOut.value = `Steve Marble v${GM_info?.script?.version || '?'}\n` + await tm.diagnosePixel(p); } catch (e) { diagOut.value = `Fehler: ${e.message}`; }
  };
  box.querySelector('[data-diag-copy]').onclick = async () => {
    diagOut.style.display = 'block';
    try { await navigator.clipboard.writeText(diagOut.value); } catch (_) { diagOut.select(); document.execCommand('copy'); }
  };
  const updOut = box.querySelector('[data-upd-out]');
  box.querySelector('[data-upd-check]').onclick = async () => {
    updOut.textContent = 'Suche …';
    try {
      const r = await checkForUpdate();
      if (r.update) {
        updOut.innerHTML = `Neue Version <b>v${r.latest}</b> verfügbar. <button class="bmst-btn primary" data-upd-go>Jetzt updaten</button>`;
        updOut.querySelector('[data-upd-go]').onclick = () => openUpdate();
      } else {
        updOut.textContent = `Du hast die neueste Version (v${r.installed}${r.latest ? `, online: v${r.latest}` : ''}).`;
      }
    } catch (e) {
      updOut.textContent = `Prüfen fehlgeschlagen: ${e.message}`;
    }
  };
  const scaleRange = box.querySelector('[data-scale]');
  const scaleVal = box.querySelector('[data-scale-val]');
  scaleRange.oninput = () => { scaleVal.textContent = `${setPanelScale(scaleRange.value)}%`; };
  box.querySelector('[data-scale-reset]').onclick = () => { scaleRange.value = setPanelScale(100); scaleVal.textContent = '100%'; };
  const pickerBox = box.querySelector('[data-picker]');
  pickerBox.onchange = () => tm.setPickerPreferTemplate(pickerBox.checked);
  const range = box.querySelector('[data-op-range]');
  const val = box.querySelector('[data-val]');
  const apply = (v) => {
    tm.setWrongPixelOpacity(v);
    val.textContent = `${v}%`;
    range.value = v;
    reloadMapTiles();
  };
  range.oninput = () => { val.textContent = `${range.value}%`; };
  range.onchange = () => apply(Number(range.value));
  box.querySelectorAll('[data-op]').forEach(b => { b.onclick = () => apply(Number(b.getAttribute('data-op'))); });
  box.querySelector('[data-hide-done]').appendChild(createHideDoneButton(false));
  body.appendChild(box);
}

/** Makes maplibre download the wplace tiles again so our changes become visible immediately */
export function reloadMapTiles() {
  try {
    const map = (typeof unsafeWindow !== 'undefined' ? unsafeWindow : window)['bmmap'];
    // NOTE: maplibre API names MUST be quoted (the build mangles unquoted property names)
    if (!map || typeof map['getStyle'] !== 'function') return false;
    const sources = map['getStyle']()?.['sources'] || {};
    let reloaded = 0;
    for (const id of Object.keys(sources)) {
      const src = sources[id];
      const tiles = src?.['tiles'];
      if (src?.['type'] === 'raster' && Array.isArray(tiles) && tiles.some(t => String(t).includes('/tiles/'))) {
        const source = map['getSource'](id);
        if (source && typeof source['setTiles'] === 'function') { source['setTiles']([...tiles]); reloaded++; }
      }
    }
    if (reloaded && typeof map['triggerRepaint'] === 'function') map['triggerRepaint']();
    return reloaded > 0;
  } catch (e) {
    console.warn('[Steve Tools] could not reload tiles', e);
    return false;
  }
}

// ---------------------------------------------------------------- misc

function makeDraggable(el, handle) {
  let sx = 0, sy = 0, ox = 0, oy = 0, dragging = false;
  handle.addEventListener('pointerdown', (e) => {
    if (e.target.closest('button, select, input')) return;
    dragging = true;
    const r = el.getBoundingClientRect();
    sx = e.clientX; sy = e.clientY; ox = r.left; oy = r.top;
    handle.setPointerCapture(e.pointerId);
  });
  handle.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    el.style.left = `${Math.max(0, ox + e.clientX - sx)}px`;
    el.style.top = `${Math.max(0, oy + e.clientY - sy)}px`;
    el.style.right = 'auto';
  });
  handle.addEventListener('pointerup', () => { dragging = false; });
}

function injectStyles() {
  if (document.getElementById('bm-steve-tools-styles')) return;
  const s = document.createElement('style');
  s.id = 'bm-steve-tools-styles';
  s.textContent = `
    /* Feature 4: hide colors with 0 left (and unused colors) */
    .bm-hide-done #bm-color-filter-overlay [data-color-item][data-missing-count="0"],
    .bm-hide-done #bm-color-filter-overlay .bmcf-card[data-color-item]:not([data-missing-count]),
    .bm-hide-done #bm-color-filter-overlay .bmcf-list-item[data-color-item]:not([data-missing-count]),
    .bm-hide-done .bmcf-compact-item[data-remaining="0"] { display: none !important; }

    #bm-steve-tools {
      position: fixed; top: 70px; right: 16px; width: 420px; max-width: calc(100vw - 24px); max-height: 75vh;
      z-index: 10001; display: flex; flex-direction: column; background: #1e293b; color: #f1f5f9;
      border: 1px solid #334155; border-radius: 14px; box-shadow: 0 20px 40px rgba(0,0,0,.55);
      font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; font-size: 13px;
    }
    #bm-steve-tools .bmst-head { display:flex; flex-wrap:wrap; align-items:center; gap:6px; padding:10px 12px; border-bottom:1px solid #334155; cursor:move; user-select:none; }
    #bm-steve-tools .bmst-tabs { display:flex; gap:4px; flex:1; flex-wrap:wrap; }
    #bm-steve-tools .bmst-tabs button { background:#334155; color:#cbd5e1; border:none; border-radius:6px; padding:4px 8px; cursor:pointer; font-size:12px; }
    #bm-steve-tools .bmst-tabs button.active { background:#2563eb; color:white; }
    #bm-steve-tools .bmst-close { background:none; border:none; color:#94a3b8; font-size:16px; cursor:pointer; }
    #bm-steve-tools .bmst-body { overflow-y:auto; padding:10px 12px; display:flex; flex-direction:column; gap:8px; }
    #bm-steve-tools .bmst-row { display:flex; align-items:center; gap:6px; flex-wrap:wrap; }
    #bm-steve-tools .bmst-card { background:#273449; border:1px solid #3b4a63; border-radius:10px; padding:8px 10px; display:flex; flex-direction:column; gap:6px; }
    #bm-steve-tools .bmst-input { background:#0f172a; color:#f1f5f9; border:1px solid #475569; border-radius:6px; padding:3px 6px; }
    #bm-steve-tools .bmst-btn { background:#334155; color:#f1f5f9; border:1px solid #475569; border-radius:6px; padding:3px 8px; cursor:pointer; font-size:12px; }
    #bm-steve-tools .bmst-btn.primary { background:linear-gradient(135deg,#3b82f6,#2563eb); border-color:#2563eb; }
    #bm-steve-tools .bmst-btn:disabled { opacity:.6; cursor:wait; }
    #bm-steve-tools .bmst-swatch { width:16px; height:16px; border-radius:3px; border:1px solid rgba(255,255,255,.35); flex-shrink:0; display:inline-block; }
    #bm-steve-tools .bmst-pill { background:#f59e0b; color:#111827; border-radius:999px; padding:1px 7px; font-weight:700; font-size:11px; }
    #bm-steve-tools .bmst-muted { color:#94a3b8; font-size:11px; }
    #bm-steve-tools .bmst-hint { color:#94a3b8; font-size:11px; line-height:1.35; }
    #bm-steve-tools .bmst-empty { color:#94a3b8; text-align:center; padding:18px; }
    #bm-steve-tools .bmst-pixels { display:flex; flex-wrap:wrap; gap:4px; }
    #bm-steve-tools .bmst-chip { background:#0f172a; color:#cbd5e1; border:1px solid #475569; border-radius:999px; padding:1px 7px; font-size:11px; cursor:pointer; }
    #bm-steve-tools .bmst-chip.wrong { border-color:#ef4444; color:#fecaca; }
    #bm-steve-tools .bmst-chip:hover { background:#2563eb; color:white; }
    #bm-steve-tools .bmst-stats { display:flex; gap:10px; flex-wrap:wrap; font-weight:700; margin-bottom:6px; }
    #bm-steve-tools .bmst-event { display:flex; align-items:center; gap:6px; background:#273449; border:1px solid #3b4a63; border-radius:8px; padding:5px 8px; }
  `;
  document.head.appendChild(s);
}
