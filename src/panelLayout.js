/** Steve Marble: collapsible sections and a size setting for the main panel.
 * The panel is built by main.js and parts of it (progress tracker, finish estimate) are
 * re-rendered all the time, so the arrows are (re-)attached by an observer instead of
 * being part of the original markup.
 * @since 1.3.0 (Steve Marble)
 */

const STORE_COLLAPSED = 'bmPanelCollapsed';
const STORE_SCALE = 'bmPanelScale';

export const PANEL_SCALE_MIN = 50;
export const PANEL_SCALE_MAX = 150;

/** @returns {Object<string, boolean>} */
function loadCollapsed() {
  try { return JSON.parse(localStorage.getItem(STORE_COLLAPSED) || '{}') || {}; } catch (_) { return {}; }
}
let collapsed = loadCollapsed();
function saveCollapsed() {
  try { localStorage.setItem(STORE_COLLAPSED, JSON.stringify(collapsed)); } catch (_) {}
}

/** Panel size in percent (50–150, default 100) */
export function getPanelScale() {
  const v = parseInt(localStorage.getItem(STORE_SCALE) || '100', 10);
  return Math.max(PANEL_SCALE_MIN, Math.min(PANEL_SCALE_MAX, Number.isFinite(v) ? v : 100));
}

export function setPanelScale(percent) {
  const v = Math.max(PANEL_SCALE_MIN, Math.min(PANEL_SCALE_MAX, Math.round(Number(percent) || 100)));
  try { localStorage.setItem(STORE_SCALE, String(v)); } catch (_) {}
  applyPanelScale();
  return v;
}

/** Scales the panel content with CSS zoom. The zoom goes on the children and not on
 * #bm-overlay itself, because the drag code moves #bm-overlay with a transform and a
 * zoomed element would move by the wrong distance. */
export function applyPanelScale() {
  const overlay = document.getElementById('bm-overlay');
  if (!overlay) return;
  const s = getPanelScale() / 100;
  for (const child of overlay.children) {
    const want = s === 1 ? '' : String(s);
    if (child.style.getPropertyValue('zoom') !== want) {
      if (want) child.style.setProperty('zoom', want); else child.style.removeProperty('zoom');
    }
  }
  // The panel is at most 320px wide; let it grow with the content when scaled up
  if (s > 1) overlay.style.setProperty('max-width', `${Math.round(320 * s)}px`);
  else overlay.style.removeProperty('max-width');
}

/**
 * The collapsible sections.
 * - title(): the clickable element that gets the arrow
 * - body(): elements that are hidden when collapsed
 */
function sections() {
  const overlay = document.getElementById('bm-overlay');
  if (!overlay) return [];
  const separators = [...overlay.querySelectorAll('#bm-separator')];
  const infoSep = separators.find(s => /Information/.test(s.textContent));
  const tplSep = separators.find(s => /Template/.test(s.textContent));
  const tracker = document.getElementById('bm-mini-tracker');
  const eta = document.getElementById('bm-eta-box');
  const status = overlay.querySelector('textarea');
  const statusHeader = document.getElementById('bm-status-header');
  return [
    { key: 'info', label: 'Information', title: infoSep?.querySelector('#bm-separator-text'), body: () => [document.getElementById('bm-contain-userinfo')] },
    { key: 'template', label: 'Template', title: tplSep?.querySelector('#bm-separator-text'), body: () => {
      // The Color Filter button stays visible: it is used all the time, the rest rarely
      const buttons = document.getElementById('bm-contain-buttons-template');
      const keep = document.getElementById('bm-button-color-filter');
      const rest = buttons ? [...buttons.children].filter(c => c !== keep && !c.contains(keep)) : [];
      return [document.getElementById('bm-contain-coords'), ...rest];
    } },
    { key: 'progress', boxed: true, label: 'Template Progress', title: tracker?.querySelector('.tracker-title'), body: () => tracker ? [...tracker.children].slice(1) : [] },
    { key: 'eta', boxed: true, label: 'Fertig-Schätzung', title: eta?.firstElementChild, body: () => eta ? [...eta.children].slice(1) : [] },
    { key: 'status', label: 'Status', title: statusHeader, body: () => [status] },
  ];
}

/** Puts the status header (the textarea has no title of its own) right before the textarea */
function ensureStatusHeader() {
  const overlay = document.getElementById('bm-overlay');
  const status = overlay?.querySelector('textarea');
  if (!status) return;
  let header = document.getElementById('bm-status-header');
  if (!header) {
    header = document.createElement('div');
    header.id = 'bm-status-header';
    header.textContent = 'Status';
  }
  if (status.previousElementSibling !== header) status.parentNode.insertBefore(header, status);
}

let applying = false;
/** Adds the arrows where they are missing and hides the collapsed bodies */
export function applyCollapsibles() {
  if (applying) return;
  applying = true;
  try {
    ensureStatusHeader();
    applyPanelScale();
    for (const sec of sections()) {
      if (!sec.title) continue;
      const isCollapsed = !!collapsed[sec.key];
      let arrow = sec.title.querySelector(':scope > .bmc-arrow');
      if (!arrow) {
        arrow = document.createElement('span');
        arrow.className = 'bmc-arrow';
        sec.title.insertBefore(arrow, sec.title.firstChild);
      }
      const want = isCollapsed ? '▸' : '▾';
      if (arrow.textContent !== want) arrow.textContent = want;
      if (!sec.title.classList.contains('bmc-title')) sec.title.classList.add('bmc-title');
      const tip = `${sec.label} ${isCollapsed ? 'ausklappen' : 'einklappen'}`;
      if (sec.title.title !== tip) sec.title.title = tip;
      sec.title.dataset['bmcKey'] = sec.key;
      // Boxes with a CSS grid keep empty rows and gaps; drop them while collapsed
      const box = sec.boxed ? sec.title.parentElement : null;
      if (box && box.classList.contains('bmc-collapsed-box') !== isCollapsed) box.classList.toggle('bmc-collapsed-box', isCollapsed);
      for (const el of sec.body()) {
        if (!el) continue;
        if (el.classList.contains('bmc-hidden') !== isCollapsed) el.classList.toggle('bmc-hidden', isCollapsed);
      }
    }
  } finally {
    applying = false;
  }
}

function toggleSection(key) {
  collapsed[key] = !collapsed[key];
  saveCollapsed();
  applyCollapsibles();
}

function injectStyle() {
  if (document.getElementById('bm-panel-layout-style')) return;
  const style = document.createElement('style');
  style.id = 'bm-panel-layout-style';
  style.textContent = `
    .bmc-hidden { display: none !important; }
    .bmc-collapsed-box { grid-template-rows: none !important; gap: 0 !important; padding-top: 8px !important; padding-bottom: 8px !important; }
    .bmc-title { cursor: pointer; user-select: none; }
    .bmc-title:hover { filter: brightness(1.25); }
    .bmc-arrow { display: inline-block; width: 1em; margin-right: 4px; font-size: 0.85em; opacity: 0.8; text-align: center; }
    #bm-status-header { font-size: 0.8rem; font-weight: 600; color: #94a3b8; margin: 2px 0 -2px 2px; }
  `;
  (document.head || document.documentElement).appendChild(style);
}

/** Starts the collapsible sections and the size setting. Call once after the panel is built. */
export function initPanelLayout() {
  injectStyle();
  const start = () => {
    const overlay = document.getElementById('bm-overlay');
    if (!overlay) { setTimeout(start, 500); return; }
    applyPanelScale();
    applyCollapsibles();
    // Clicks on a section title toggle it (capture, so the panel's own handlers do not run)
    overlay.addEventListener('click', (e) => {
      const title = e.target.closest?.('.bmc-title');
      if (!title || !overlay.contains(title)) return;
      // Do not steal clicks from controls inside a title
      if (e.target.closest('button, input, select, textarea, a, label')) return;
      e.preventDefault();
      e.stopPropagation();
      toggleSection(title.dataset['bmcKey']);
    }, true);
    // Re-attach arrows when parts of the panel are re-rendered
    let queued = false;
    new MutationObserver(() => {
      if (applying || queued) return;
      queued = true;
      requestAnimationFrame(() => { queued = false; applyCollapsibles(); });
    }).observe(overlay, { childList: true, subtree: true });
  };
  start();
}
