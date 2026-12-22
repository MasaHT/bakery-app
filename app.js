import {
  DATA_MODE,
  WHO_QUICK_NAMES,
  APP_SHELL_VERSION,
  ALLOW_FAST_SAVE_PILOT,
  isFastSavePilotOn,
  setFastSavePilot
} from './config.js';
import { malawiToday, dmy, addDays, dowOf, getPin, setPin, isValidPin, onWrongPin, onNetworkStatus, callApi, looksOffline, pruneLastReads } from './api.js';
import { startOutbox, flushOutbox, onOutboxChange, visibleItems, dismiss, dismissFinished, retry, serverSaveOnce, stateLabel, statusLine, outboxHeading } from './outbox.js';
// statusLine kept for screens; the Saves bar shows label+state only (full text on-screen or when that tab is closed).

const WHO_STORAGE_KEY = 'bakery.who';
const TAB_STORAGE_KEY = 'bakery.tab';
const TAB_NAMES = ['wholesale', 'expenses', 'production', 'dispatch', 'report'];
// Report is never remembered as the start tab: launching on it would fire a slow report read.
const NO_REMEMBER_TABS = ['report'];
const loadedScreens = {};
const whoListeners = new Set();

function getSavedTab() {
  try {
    const t = localStorage.getItem(TAB_STORAGE_KEY);
    if (TAB_NAMES.includes(t) && !NO_REMEMBER_TABS.includes(t)) return t;
  } catch (e) {}
  return 'wholesale';
}

let activeTab = getSavedTab();
/** Which tab is showing — used so the Saves bar can hide a duplicate full message when that screen is open. */
export function getActiveTab() { return activeTab; }

export function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}

export function kw(n) {
  return n == null ? '—' : 'K' + Number(n).toLocaleString('en-US');
}

export function num(n) {
  return n == null ? '' : Number(n).toLocaleString('en-US');
}

export function getWho() {
  try {
    return (localStorage.getItem(WHO_STORAGE_KEY) || '').trim();
  } catch (e) {
    return '';
  }
}

export function setWho(name) {
  const clean = String(name || '').replace(/\s+/g, ' ').trim();
  if (!clean) return;
  try {
    localStorage.setItem(WHO_STORAGE_KEY, clean);
    localStorage.setItem('bakery.dispatch.who', clean);
  } catch (e) {}
  updateWhoBar();
  whoListeners.forEach((fn) => {
    try { fn(clean); } catch (e) {}
  });
}

export function onWhoChange(fn) {
  whoListeners.add(fn);
}

let toastTimer = null;
export function notifySaved(message) {
  markActiveDatesClean(); // v48: what was typed is now saved, so the date may follow midnight again
  const text = String(message || 'Saved');
  const el = document.getElementById('save-toast');
  if (el) {
    el.textContent = text;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 2800);
  }
  try {
    if (navigator.vibrate) navigator.vibrate(40);
  } catch (e) {}
}

/** Drop the green toast when a later state (refuse / check) replaces “Saved on this phone”. */
export function clearSaveToast() {
  const el = document.getElementById('save-toast');
  if (el) el.classList.remove('show');
  clearTimeout(toastTimer);
}

function updateWhoBar() {
  const cur = getWho();
  const el = document.getElementById('who-current');
  if (el) el.textContent = cur || 'Not picked';
}

export function openWhoModal(allowCancel = true) {
  const modal = document.getElementById('who-modal');
  const grid = document.getElementById('who-quick-grid');
  const cancelBtn = document.getElementById('who-cancel-btn');
  const customInput = document.getElementById('who-custom-input');
  const errEl = document.getElementById('who-custom-err');
  const current = getWho();

  errEl.textContent = '';
  errEl.classList.remove('show');
  customInput.value = '';
  cancelBtn.hidden = !allowCancel || !current;

  grid.innerHTML = WHO_QUICK_NAMES.map((name) => {
    const active = current.toLowerCase() === name.toLowerCase();
    return `<button type="button" class="who-btn${active ? ' active' : ''}" data-who-pick="${esc(name)}">${esc(name)}</button>`;
  }).join('');

  grid.querySelectorAll('[data-who-pick]').forEach((btn) => {
    btn.addEventListener('click', () => {
      setWho(btn.getAttribute('data-who-pick'));
      modal.hidden = true;
      afterIdentityChange();
    });
  });

  modal.hidden = false;
}

function initWhoModal() {
  const modal = document.getElementById('who-modal');
  const changeBtn = document.getElementById('who-change-btn');
  const cancelBtn = document.getElementById('who-cancel-btn');
  const form = document.getElementById('who-custom-form');
  const customInput = document.getElementById('who-custom-input');
  const errEl = document.getElementById('who-custom-err');

  changeBtn.addEventListener('click', () => openWhoModal(true));
  cancelBtn.addEventListener('click', () => { modal.hidden = true; });
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const val = customInput.value.replace(/\s+/g, ' ').trim();
    if (val.length < 2 || !/^[A-Za-z][A-Za-z .'\-]*$/.test(val)) {
      errEl.textContent = 'Type a name (letters only, at least 2 letters).';
      errEl.classList.add('show');
      customInput.focus();
      return;
    }
    setWho(val);
    modal.hidden = true;
    afterIdentityChange();
  });

  updateWhoBar();
}

export function openPinModal(opts = {}) {
  const modal = document.getElementById('pin-modal');
  const input = document.getElementById('pin-input');
  const errEl = document.getElementById('pin-err');
  const cancelBtn = document.getElementById('pin-cancel-btn');
  const current = getPin();
  const allowCancel = !!opts.allowCancel && isValidPin(current);
  const message = opts.message || '';

  errEl.textContent = message;
  errEl.classList.toggle('show', !!message);
  input.value = '';
  cancelBtn.hidden = !allowCancel;
  modal.hidden = false;
  setTimeout(() => { try { input.focus(); } catch (e) {} }, 50);
}

function initPinModal() {
  const modal = document.getElementById('pin-modal');
  const form = document.getElementById('pin-form');
  const input = document.getElementById('pin-input');
  const errEl = document.getElementById('pin-err');
  const cancelBtn = document.getElementById('pin-cancel-btn');
  const changeBtn = document.getElementById('pin-change-btn');

  input.addEventListener('input', () => {
    input.value = input.value.replace(/\D/g, '').slice(0, 6);
  });

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const val = input.value.replace(/\D/g, '');
    if (!isValidPin(val)) {
      errEl.textContent = 'Enter the 6-digit Family PIN (numbers only).';
      errEl.classList.add('show');
      input.focus();
      return;
    }
    setPin(val);
    modal.hidden = true;
    afterIdentityChange();
  });

  cancelBtn.addEventListener('click', () => { modal.hidden = true; });
  changeBtn.addEventListener('click', () => openPinModal({ allowCancel: true }));
  onWrongPin(() => {
    openPinModal({
      allowCancel: false,
      message: 'That PIN is not right. Ask Masa for the Family PIN and try again.'
    });
  });
}

function appReady() {
  return !!getWho() && isValidPin(getPin());
}

function afterIdentityChange() {
  if (!getWho()) {
    openWhoModal(false);
    return;
  }
  if (!isValidPin(getPin())) {
    openPinModal({ allowCancel: false });
    return;
  }
  maybeStartApp();
}

async function maybeStartApp() {
  if (!appReady()) return;
  // PIN and name already on this phone: open and send waiting saves; no sheet answer is needed to start.
  startOutbox();
  flushOutbox({ force: true });
  if (!loadedScreens[activeTab]) {
    await openTab(activeTab || 'wholesale');
    return;
  }
  if (activeTab === 'wholesale') {
    const btn = document.getElementById('ws-refresh');
    if (btn) { btn.click(); return; }
  }
  if (activeTab === 'production' && document.getElementById('pr-content')?.hidden) {
    const btn = document.getElementById('pr-refresh');
    if (btn) { btn.click(); return; }
  }
  if (activeTab === 'dispatch' && document.getElementById('dp-content')?.hidden) {
    const btn = document.getElementById('dp-refresh');
    if (btn) { btn.click(); return; }
  }
  // Screens already open (e.g. after Change PIN): a quick ping confirms the PIN.
  if (!looksOffline()) { try { await callApi('ping', {}); } catch (e) {} }
}


// Shared DD/MM/YYYY date picker + quick backdate chips (Today, Yesterday, 2 days ago)
// v48: "today" is the Malawi day read at tap time and again whenever the app is shown (tab shown, app brought back
// to the front, focus). A phone left open overnight therefore never keeps yesterday's Today/Yesterday chips.
const dateControls = new Set();
const QUICK_DATES = [['Today', 0], ['Yesterday', -1], ['2 days ago', -2]];

export function refreshDateControls() {
  dateControls.forEach((c) => {
    if (!c.isConnected()) { dateControls.delete(c); return; }
    c.refresh();
  });
}
function markActiveDatesClean() {
  const active = document.querySelector('[role="tabpanel"]:not([hidden])');
  dateControls.forEach((c) => { if (c.panel === active) c.markClean(); });
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') refreshDateControls(); });
window.addEventListener('focus', refreshDateControls);
window.addEventListener('pageshow', refreshDateControls);

export function setupDateControl(inputEl, chipsEl, opts = {}) {
  const wrap = document.createElement('span');
  wrap.className = 'dmy-wrap';
  inputEl.parentNode.insertBefore(wrap, inputEl);
  wrap.appendChild(inputEl);
  inputEl.classList.add('dmy-input');

  const face = document.createElement('span');
  face.className = 'dmy-face';
  face.setAttribute('aria-hidden', 'true');
  wrap.appendChild(face);

  const panel = inputEl.closest('[role="tabpanel"]');
  // followDay: the day this field was set to as "today" (so it may follow midnight). null = a date somebody picked on purpose.
  let followDay = inputEl.value === malawiToday() ? inputEl.value : null;
  let dirty = false; // something was typed in this screen's number/text boxes and not saved yet
  const curMax = () => (opts.maxToday ? malawiToday() : opts.max);
  const inRange = (d) => !((opts.min && d < opts.min) || (curMax() && d > curMax()));

  function chipDates() {
    const t = malawiToday();
    return QUICK_DATES.map(([label, off]) => ({ label, off, date: addDays(t, off) }));
  }

  function sync() {
    face.textContent = inputEl.value ? dmy(inputEl.value) : 'DD/MM/YYYY';
    face.classList.toggle('dmy-empty', !inputEl.value);
    if (chipsEl) {
      chipsEl.querySelectorAll('[data-quick-date]').forEach((b) => {
        const d = b.getAttribute('data-quick-date');
        b.disabled = !inRange(d) || inputEl.disabled;
        b.setAttribute('aria-pressed', String(inputEl.value === d));
      });
    }
  }

  const proto = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
  Object.defineProperty(inputEl, 'value', {
    configurable: true,
    get() { return proto.get.call(inputEl); },
    set(v) { proto.set.call(inputEl, v); sync(); }
  });

  ['input', 'change', 'blur'].forEach((ev) => inputEl.addEventListener(ev, sync));
  // Whatever the person (or a chip) sets: only "today" keeps following midnight; any other day is theirs and never moves.
  inputEl.addEventListener('change', () => { followDay = inputEl.value === malawiToday() ? inputEl.value : null; });
  inputEl.addEventListener('click', () => {
    if (typeof inputEl.showPicker === 'function') {
      try { inputEl.showPicker(); } catch (e) {}
    }
  });
  new MutationObserver(sync).observe(inputEl, { attributes: true, attributeFilter: ['disabled'] });

  function paintChips() {
    if (!chipsEl) return;
    chipsEl.querySelectorAll('[data-quick-offset]').forEach((b) => {
      b.setAttribute('data-quick-date', addDays(malawiToday(), Number(b.getAttribute('data-quick-offset'))));
    });
  }

  if (chipsEl) {
    chipsEl.innerHTML = chipDates().map((c) =>
      `<button type="button" class="date-chip" data-quick-offset="${c.off}" data-quick-date="${c.date}" aria-pressed="false">${esc(c.label)}</button>`
    ).join('');
    chipsEl.querySelectorAll('[data-quick-offset]').forEach((btn) => {
      btn.addEventListener('click', () => {
        // Work the date out now, at tap time, not when the screen was opened.
        const next = addDays(malawiToday(), Number(btn.getAttribute('data-quick-offset')));
        paintChips();
        if (opts.maxToday) inputEl.max = malawiToday();
        if (!inRange(next) || inputEl.value === next) { sync(); return; }
        inputEl.value = next;
        inputEl.dispatchEvent(new Event('change', { bubbles: true }));
      });
    });
  }

  if (panel) {
    panel.addEventListener('input', (e) => {
      const t = e.target;
      if (!t || t === inputEl || !t.matches) return;
      if (t.matches('textarea, input:not([type="date"]):not([type="checkbox"]):not([type="radio"]):not([type="button"])')) dirty = true;
    });
  }

  function refresh() {
    const t = malawiToday();
    paintChips();
    if (opts.maxToday) inputEl.max = t;
    // Left on the old "today", nothing typed and unsaved, and the new day is allowed here: follow midnight.
    if (followDay && inputEl.value === followDay && followDay !== t && !dirty && !inputEl.disabled && inRange(t)) {
      inputEl.value = t;
      inputEl.dispatchEvent(new Event('change', { bubbles: true }));
    }
    sync();
  }

  dateControls.add({
    panel,
    isConnected: () => inputEl.isConnected,
    refresh,
    markClean: () => { dirty = false; }
  });

  sync();
  return { sync, refresh };
}

export function renderDayWarnings(date, shop) {
  if (!date) return '';
  const dow = dowOf(date);
  const warnings = [];
  if (dow === 0) {
    warnings.push('Sunday: bakery is usually closed. You can still save if needed.');
  }
  if (dow === 1 && shop === 'Town') {
    warnings.push("Monday: no Town opening stock (Saturday's closing is not carried over).");
  }
  return warnings.map((w) => `<p class="warn-banner" role="status">${esc(w)}</p>`).join('');
}

async function openTab(name) {
  if (!TAB_NAMES.includes(name)) return;
  // Re-paint the Saves bar so a refusal message moves between bar and on-screen line.
  if (!appReady()) {
    afterIdentityChange();
    return;
  }
  activeTab = name;
  // Opening Report sets the start tab back to Wholesale (Masa, 26 Nov).
  try { localStorage.setItem(TAB_STORAGE_KEY, NO_REMEMBER_TABS.includes(name) ? 'wholesale' : name); } catch (e) {}

  TAB_NAMES.forEach((t) => {
    const selected = t === name;
    const tab = document.getElementById(`tab-${t}`);
    const panel = document.getElementById(`panel-${t}`);
    tab.setAttribute('aria-selected', String(selected));
    tab.tabIndex = selected ? 0 : -1;
    panel.hidden = !selected;
  });

  const panel = document.getElementById(`panel-${name}`);
  if (!loadedScreens[name]) {
    panel.innerHTML = `<div class="screen-loading">Loading ${esc(name)}…</div>`;
    try {
      const mod = await import(`./screens/${name}.js`);
      loadedScreens[name] = mod;
      await mod.mount(panel);
    } catch (err) {
      panel.innerHTML = `
        <div class="screen-loading">
          <p>Could not open this screen.</p>
          <button type="button" class="btn-refresh" id="retry-load-${name}">Try again</button>
        </div>`;
      const retryBtn = document.getElementById(`retry-load-${name}`);
      if (retryBtn) {
        retryBtn.addEventListener('click', () => {
          delete loadedScreens[name];
          openTab(name);
        });
      }
    }
  } else {
    refreshDateControls(); // v48: re-read the Malawi day before the screen is used
    if (typeof loadedScreens[name].onShow === 'function') loadedScreens[name].onShow();
  }
  renderOutbox();
}

function initTabs() {
  TAB_NAMES.forEach((name) => {
    const tab = document.getElementById(`tab-${name}`);
    tab.addEventListener('click', () => openTab(name));
    tab.addEventListener('keydown', (e) => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
      e.preventDefault();
      const idx = TAB_NAMES.indexOf(name);
      const next = e.key === 'Home'
        ? TAB_NAMES[0]
        : e.key === 'End'
          ? TAB_NAMES[TAB_NAMES.length - 1]
          : TAB_NAMES[(idx + (e.key === 'ArrowRight' ? 1 : TAB_NAMES.length - 1)) % TAB_NAMES.length];
      openTab(next);
      document.getElementById(`tab-${next}`).focus();
    });
  });
}

let fetchLooksOffline = false;

function updateOfflineBanner() {
  const el = document.getElementById('offline-banner');
  if (!el) return;
  const offline = looksOffline() || fetchLooksOffline;
  el.hidden = !offline;
}

function initOfflineBanner() {
  const el = document.getElementById('offline-banner');
  if (el) el.textContent = 'No internet — you can still type and Save. Saves stay on this phone and go to the sheet when the internet is back.';
  window.addEventListener('online', () => {
    fetchLooksOffline = false;
    updateOfflineBanner();
  });
  window.addEventListener('offline', () => {
    updateOfflineBanner();
  });
  onNetworkStatus((ok) => {
    fetchLooksOffline = !ok;
    updateOfflineBanner();
  });
  updateOfflineBanner();
}

// ---- Saves kept on this phone (outbox) ----
function renderOutbox() {
  const bar = document.getElementById('outbox-bar');
  if (!bar) return;
  const items = visibleItems();
  if (!items.length) { bar.hidden = true; bar.innerHTML = ''; return; }
  const waiting = items.filter((x) => x.state === 'waiting' || x.state === 'sending').length;
  const accepted = items.filter((x) => x.state === 'accepted').length;
  const problems = items.filter((x) => x.state === 'rejected' || x.state === 'check' || x.state === 'needs_check').length;
  const landed = items.filter((x) => x.state === 'landed').length;
  bar.classList.toggle('all-done', !waiting && !accepted && !problems);
  const head = outboxHeading(items);
  bar.innerHTML = `
    <h3>${esc(head)}</h3>
    ${items.slice().reverse().map((x) => {
      // On the save’s own open screen the full text lives under Save. In the bar: label + state only.
      // If that screen is not open, refusal / needs-check / check must still be readable here.
      const problem = x.state === 'rejected' || x.state === 'check' || x.state === 'needs_check';
      const waitingNote = (x.state === 'waiting' || x.state === 'sending') && String(x.message || '').trim();
      const onOwnScreen = activeTab === x.screen;
      let extra = '';
      // Waiting notes (PIN lockout) always show here — screens only update on state change.
      // Refusal / check text shows when that screen is closed.
      if (waitingNote || (problem && !onOwnScreen)) {
        const full = statusLine(x);
        const label = stateLabel(x);
        extra = full === label ? '' : full.replace(new RegExp('^' + label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\.?\\s*'), '');
        if (!extra && waitingNote) extra = String(x.message).trim();
      }
      return `
      <div class="outbox-item st-${esc(x.state)}">
        <strong>${esc(x.label)}</strong> · <span class="ob-state">${esc(stateLabel(x))}</span>
        <small> (kept on phone ${esc(x.savedAtLabel || '')})</small>
        ${extra ? `<span class="ob-msg">${esc(extra)}</span>` : ''}
        ${x.state === 'landed' || x.state === 'accepted' || x.state === 'rejected' || x.state === 'check' || x.state === 'needs_check' ? `<div class="ob-actions">
          ${x.state === 'check' && (x.route === 'fast' || serverSaveOnce()) ? `<button type="button" data-ob-retry="${esc(x.id)}">Send again</button>` : ''}
          ${x.state === 'rejected' && x.screen === 'expenses' && Array.isArray(x.payload?.expenses) ? `<button type="button" data-ob-fix="${esc(x.id)}">Fix and resend</button>` : ''}
          <button type="button" data-ob-ok="${esc(x.id)}">OK</button></div>` : ''}
      </div>`;
    }).join('')}
    ${landed > 1 ? '<div class="ob-actions"><button type="button" data-ob-clear="1">Clear finished</button></div>' : ''}`;
  bar.hidden = false;
  bar.querySelectorAll('[data-ob-ok]').forEach((b) => b.addEventListener('click', () => dismiss(b.getAttribute('data-ob-ok'))));
  bar.querySelectorAll('[data-ob-retry]').forEach((b) => b.addEventListener('click', () => retry(b.getAttribute('data-ob-retry'))));
  bar.querySelectorAll('[data-ob-fix]').forEach((b) => b.addEventListener('click', async () => {
    await openTab('expenses');
    loadedScreens.expenses?.fixRejected?.(b.getAttribute('data-ob-fix'));
  }));
  bar.querySelectorAll('[data-ob-clear]').forEach((b) => b.addEventListener('click', () => dismissFinished()));
}

function initOutboxBar() {
  onOutboxChange(renderOutbox);
  window.addEventListener('storage', (e) => { if (e.key === 'bakery.outbox.v1') renderOutbox(); });
  renderOutbox();
}

function isStandalone() {
  return window.matchMedia('(display-mode: standalone)').matches
    || window.matchMedia('(display-mode: fullscreen)').matches
    || window.navigator.standalone === true;
}

function initInstallPrompt() {
  const bar = document.getElementById('install-bar');
  const btn = document.getElementById('install-btn');
  const dismiss = document.getElementById('install-dismiss');
  if (!bar || !btn || !dismiss) return;
  if (isStandalone()) {
    bar.hidden = true;
    return;
  }

  let dismissed = false;
  try { dismissed = localStorage.getItem('bakery.installDismissed') === '1'; } catch (e) {}
  let deferred = null;

  const show = () => {
    if (!deferred || dismissed || isStandalone()) return;
    bar.hidden = false;
  };

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferred = e;
    show();
  });

  window.addEventListener('appinstalled', () => {
    deferred = null;
    bar.hidden = true;
  });

  btn.addEventListener('click', async () => {
    if (!deferred) return;
    try { await deferred.prompt(); } catch (e) {}
    deferred = null;
    bar.hidden = true;
  });

  dismiss.addEventListener('click', () => {
    dismissed = true;
    bar.hidden = true;
    try { localStorage.setItem('bakery.installDismissed', '1'); } catch (e) {}
  });
}

function visibleFields() {
  return [...document.querySelectorAll(
    'input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([disabled]), select:not([disabled]), textarea:not([disabled])'
  )].filter((f) => !f.closest('[hidden]') && f.offsetParent !== null);
}

function initFieldAdvance() {
  document.addEventListener('focusin', (e) => {
    const el = e.target;
    if (!el || !el.matches) return;
    if (!el.matches('input[type="number"], input[inputmode="numeric"], input[inputmode="decimal"]')) return;
    const fields = visibleFields();
    const i = fields.indexOf(el);
    el.setAttribute('enterkeyhint', (i >= 0 && i < fields.length - 1) ? 'next' : 'done');
  });

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    const el = e.target;
    if (!el || !el.matches) return;
    if (el.id === 'pin-input' || el.id === 'who-custom-input') return;
    if (!el.matches('input[type="number"], input[type="text"], input[inputmode="numeric"], input[inputmode="decimal"]')) return;
    if (el.tagName === 'TEXTAREA') return;
    e.preventDefault();
    const fields = visibleFields();
    const i = fields.indexOf(el);
    if (i >= 0 && i < fields.length - 1) {
      fields[i + 1].focus();
      return;
    }
    const form = el.closest('form');
    const save = form && form.querySelector('button.save, button[type="submit"]');
    if (save && !save.disabled) save.focus();
  });
}

function registerSW() {
  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
}

/** Update the tiny “Fast save on” sign. Hidden for phones without the pilot. */
export function refreshPilotSign() {
  const el = document.getElementById('pilot-sign');
  if (!el) return;
  const on = isFastSavePilotOn();
  el.hidden = !on;
  if (on) el.textContent = `${APP_SHELL_VERSION} · Fast save on`;
}

/**
 * ?fast=1 turns the per-phone pilot on; ?fast=0 turns it off.
 * Remembers in localStorage, then strips the parameter without reloading.
 */
export function applyFastSavePilotFromUrl() {
  try {
    const u = new URL(location.href);
    const fast = u.searchParams.get('fast');
    if (fast !== '1' && fast !== '0') return false;
    setFastSavePilot(fast === '1');
    u.searchParams.delete('fast');
    const qs = u.searchParams.toString();
    const next = u.pathname + (qs ? `?${qs}` : '') + u.hash;
    history.replaceState(null, '', next);
    refreshPilotSign();
    return true;
  } catch (e) {
    return false;
  }
}

/**
 * Installed iPhone (and other standalone) PWAs open at start_url without query params
 * and may not share Safari’s localStorage. Long-press the brand title (~2s), then confirm,
 * to flip the pilot — accidental taps do nothing.
 */
function initPilotBrandToggle() {
  const title = document.getElementById('brand-title');
  if (!title) return;
  let timer = null;
  const clear = () => { if (timer) { clearTimeout(timer); timer = null; } };
  const arm = () => {
    clear();
    timer = setTimeout(() => {
      timer = null;
      if (!ALLOW_FAST_SAVE_PILOT) {
        window.alert('Fast-save pilot is turned off for everyone right now.');
        return;
      }
      const on = isFastSavePilotOn();
      const ok = window.confirm(on
        ? 'Turn off fast save on this phone?'
        : 'Turn on fast save on this phone only?');
      if (!ok) return;
      setFastSavePilot(!on);
      refreshPilotSign();
    }, 2000);
  };
  title.addEventListener('pointerdown', (e) => {
    if (e.button != null && e.button !== 0) return;
    arm();
  });
  title.addEventListener('pointerup', clear);
  title.addEventListener('pointercancel', clear);
  title.addEventListener('pointerleave', clear);
  title.addEventListener('contextmenu', (e) => e.preventDefault());
}

// Boot shell
const modePill = document.getElementById('mode-pill');
if (DATA_MODE === 'mock') {
  modePill.hidden = false;
  modePill.textContent = 'Practice mode';
} else {
  modePill.hidden = true;
}
// Rollback: if pilots are disabled for everyone, clear any old per-phone flag so
// re-enabling later does not silently put this phone back on fast-save.
if (!ALLOW_FAST_SAVE_PILOT) setFastSavePilot(false);
applyFastSavePilotFromUrl();
if (!ALLOW_FAST_SAVE_PILOT) setFastSavePilot(false);
refreshPilotSign();
initPilotBrandToggle();
pruneLastReads();
initOfflineBanner();
initOutboxBar();
initWhoModal();
initPinModal();
initTabs();
initInstallPrompt();
initFieldAdvance();
registerSW();
afterIdentityChange();
