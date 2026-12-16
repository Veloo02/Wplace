/** Steve Marble: checks GitHub for a newer version and shows an update button in the panel.
 * Clicking the button opens the script URL; Tampermonkey then shows its install/update page.
 * @since 1.3.2 (Steve Marble)
 */

const FALLBACK_URL = 'https://raw.githubusercontent.com/Veloo02/Wplace/main/dist/SteveMarble.user.js';
const CHECK_EVERY_MS = 30 * 60 * 1000;

/** URL the script updates from (the @downloadURL / @updateURL of the installed script) */
export function getUpdateUrl() {
  try {
    const s = GM_info?.['script'];
    return s?.['downloadURL'] || s?.['updateURL'] || FALLBACK_URL;
  } catch (_) {
    return FALLBACK_URL;
  }
}

export function getInstalledVersion() {
  try { return String(GM_info?.['script']?.['version'] || '0'); } catch (_) { return '0'; }
}

/** Compares "1.3.10" style versions. @returns {number} >0 if a is newer than b */
export function compareVersions(a, b) {
  const pa = String(a).split('.').map(n => parseInt(n, 10) || 0);
  const pb = String(b).split('.').map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d;
  }
  return 0;
}

/** Reads the @version of the published script. @returns {Promise<string|null>} */
export async function fetchLatestVersion() {
  const url = `${getUpdateUrl()}?t=${Date.now()}`; // query string skips GitHub's CDN cache
  const res = await fetch(url, { cache: 'no-store' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  // Only the meta block is needed; it is at the very top
  const text = (await res.text()).slice(0, 4000);
  const m = text.match(/@version\s+([0-9][0-9.]*)/);
  return m ? m[1] : null;
}

let latestKnown = null;

/** Opens the install page of the newest version (Tampermonkey takes over) */
export function openUpdate() {
  window.open(getUpdateUrl(), '_blank', 'noopener');
}

/** Shows or removes the update button at the top of the main panel */
function renderButton() {
  const overlay = document.getElementById('bm-overlay');
  if (!overlay) return;
  let btn = document.getElementById('bm-update-button');
  const hasUpdate = latestKnown && compareVersions(latestKnown, getInstalledVersion()) > 0;
  if (!hasUpdate) { btn?.remove(); return; }
  if (!btn) {
    btn = document.createElement('button');
    btn.id = 'bm-update-button';
    btn.style.cssText = `
      width: 100%; border: none; border-radius: 8px; padding: 6px 8px; cursor: pointer;
      background: linear-gradient(135deg, #16a34a, #22c55e); color: #fff; font-weight: 700; font-size: 0.85rem;
      box-shadow: 0 0 0 2px rgba(34,197,94,0.35); animation: bm-update-pulse 2s ease-in-out infinite;
    `;
    btn.onclick = (e) => { e.stopPropagation(); openUpdate(); };
    if (!document.getElementById('bm-update-style')) {
      const st = document.createElement('style');
      st.id = 'bm-update-style';
      st.textContent = '@keyframes bm-update-pulse { 0%,100% { box-shadow: 0 0 0 2px rgba(34,197,94,0.35); } 50% { box-shadow: 0 0 0 5px rgba(34,197,94,0.15); } }';
      (document.head || document.documentElement).appendChild(st);
    }
    // Right below the title (logo + "Steve Marble")
    const title = document.getElementById('bm-title-container');
    if (title?.parentNode) title.parentNode.insertBefore(btn, title.nextSibling);
    else overlay.insertBefore(btn, overlay.firstChild);
  }
  // The minimized panel is only ~60px wide
  const small = overlay.getBoundingClientRect().width < 140;
  const text = small ? '⬆️' : `⬆️ Update auf v${latestKnown} installieren`;
  if (btn.textContent !== text) btn.textContent = text;
  btn.title = `Installiert: v${getInstalledVersion()} – Klick öffnet die Tampermonkey-Update-Seite. Danach wplace neu laden.`;
}

/** Checks now. @returns {Promise<{installed: string, latest: string|null, update: boolean}>} */
export async function checkForUpdate() {
  const latest = await fetchLatestVersion();
  if (latest) latestKnown = latest;
  renderButton();
  return { installed: getInstalledVersion(), latest, update: !!latest && compareVersions(latest, getInstalledVersion()) > 0 };
}

/** Checks a few seconds after start and then every 30 minutes */
export function initUpdateChecker() {
  const run = () => checkForUpdate().catch(e => console.warn('Steve Marble update check failed:', e?.message || e));
  setTimeout(run, 5000);
  setInterval(run, CHECK_EVERY_MS);
  setInterval(renderButton, 2000); // follows minimize/maximize of the panel
}
