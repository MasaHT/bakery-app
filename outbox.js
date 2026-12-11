// Offline saves ("outbox"), v47.
// A Save is first kept on this phone, then sent to the sheet in the background.
// Google Sheets stays the store: nothing here is treated as sheet truth.
// Each save has a stable saveId; the Apps Script (v47+) applies one saveId once, so a resend cannot double-write.
// The PIN is never stored in a queued save: it is read from the phone at send time, and never logged.
import { SERVER_SAVE_ONCE } from './config.js';
import { callApi, getPin, isValidPin, looksOffline, dmy, dmyText, malawiNowLabel } from './api.js';

const KEY = 'bakery.outbox.v1';
const NO_SAVE_ONCE_KEY = 'bakery.server.noSaveOnce';
const listeners = new Set();
const SENDABLE = ['waiting', 'sending'];

export const TEXT = {
  waiting: 'Saved on this phone, waiting to reach the sheet',
  sending: 'Sending to the sheet…',
  landed: 'Reached the sheet',
  rejected: 'Did not save',
  check: 'Not sure it reached the sheet'
};

function load() {
  try {
    const a = JSON.parse(localStorage.getItem(KEY) || '[]');
    return Array.isArray(a) ? a : [];
  } catch (e) { return []; }
}

function store(list) {
  try { localStorage.setItem(KEY, JSON.stringify(list)); } catch (e) {}
  listeners.forEach((fn) => { try { fn(list); } catch (e) {} });
}

function update(id, patch) {
  const list = load();
  const it = list.find((x) => x.id === id);
  if (!it) return null;
  Object.assign(it, patch);
  store(list);
  return it;
}

export function allItems() { return load(); }
export function onOutboxChange(fn) { listeners.add(fn); }
export function pendingCount() { return load().filter((x) => SENDABLE.includes(x.state) || x.state === 'check').length; }
export function pendingFor(screen, match) {
  return load().filter((x) => x.screen === screen && (SENDABLE.includes(x.state) || x.state === 'check') && (!match || match(x)));
}
export function dismiss(id) { store(load().filter((x) => x.id !== id)); }
export function getItem(id) { return load().find((x) => x.id === id) || null; }
export function dismissFinished() { store(load().filter((x) => x.state !== 'landed')); }

function newId() {
  try { if (crypto.randomUUID) return crypto.randomUUID(); } catch (e) {}
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

export function serverSaveOnce() {
  if (!SERVER_SAVE_ONCE) return false;
  try { return localStorage.getItem(NO_SAVE_ONCE_KEY) !== '1'; } catch (e) { return false; }
}

/**
 * Keep a save on this phone and start sending it. Returns the item right away; never waits on the sheet.
 * item: { screen, action, payload, label, date, meta }
 */
export function queueSave(item) {
  const it = {
    id: newId(),
    screen: item.screen,
    action: item.action,
    payload: item.payload,
    label: item.label,
    date: item.date || '',
    meta: item.meta || {},
    state: 'waiting',
    createdAt: Date.now(),
    savedAtLabel: malawiNowLabel(),
    attempts: 0,
    message: ''
  };
  // save-fix: a fixed copy of a rejected save takes the old one's place (the old one is removed only now, so nothing is lost before this point).
  const list = load().filter((x) => !(item.replaces && x.id === item.replaces && x.state === 'rejected'));
  list.push(it);
  store(list);
  setTimeout(() => { flushOutbox(); }, 0);
  return it;
}

/** Resend a "not sure" save. Only offered when the sheet applies a saveId once. */
export function retry(id) {
  update(id, { state: 'waiting', message: '', busyTries: 0 });
  flushOutbox({ force: true });
}

// ---- What the sheet said, in plain words ----
function summarize(it, res) {
  if (!res || !res.ok) {
    if (it.action === 'saveEntryWithHandovers' && res && res.entry && res.entry.ok) {
      return { state: 'landed', message: `Entry reached the sheet, but handovers did not save (${dmyText(res.handovers?.error || 'error')}). Enter the handover again.`, kept: keptWholesale(res) };
    }
    const kept = Array.isArray(res?.skipped) ? res.skipped.map(String) : [];
    let msg = dmyText(res?.error || 'The sheet did not accept it.');
    if (kept.length) msg += ` Kept the sheet's numbers: ${kept.join(', ')}.`;
    return { state: 'rejected', message: msg, kept };
  }
  switch (it.action) {
    case 'saveProduction': {
      const kept = (res.skipped || []).map(String);
      return {
        state: 'landed',
        message: `${(res.written || []).length} number(s) saved for ${dmy(it.date)}.` + (kept.length ? ` ${kept.length} kept: the sheet already had a number (${kept.join(', ')}).` : ''),
        kept
      };
    }
    case 'saveDispatchCount':
      return { state: 'landed', message: `${res.type === 'correction' ? 'Correction saved' : 'Count saved'} for ${dmy(res.date || it.date)} by ${res.name || it.meta.who || ''}.`, kept: [] };
    case 'saveExpense':
      return { state: 'landed', message: `${res.rows} expense row(s) saved for ${dmy(it.date)}.` + ((res.incomplete || []).length ? ` ${(res.incomplete || []).length} need an Amount or Paid from.` : ''), kept: [] };
    case 'saveEntryWithHandovers':
    case 'saveStJohnEntry': {
      const kept = keptWholesale(res);
      const wh = res.wholesale || {};
      const parts = [`${(wh.written || []).length} item(s) saved for ${dmy(it.date)}`];
      const ho = res.handovers || {};
      if ((ho.saved || []).length) parts.push(`${ho.saved.length} handover(s) logged`);
      if ((ho.alreadySaved || []).length) parts.push(`${ho.alreadySaved.length} handover(s) already logged`);
      if (kept.length) parts.push(`${kept.length} kept: the sheet already had a number (${kept.slice(0, 8).join(', ')})`);
      (wh.notes || []).forEach((n) => parts.push(dmyText(n)));
      return { state: 'landed', message: parts.join(' · ') + '.', kept };
    }
    default:
      return { state: 'landed', message: 'Saved.', kept: [] };
  }
}

function keptWholesale(res) {
  const wh = res?.wholesale || res?.entry?.wholesale || {};
  return (wh.skipped || []).map((s) => (s && (s.product || s.field)) ? `${s.product || s.field}${s.section ? ' (' + s.section + ')' : ''}` : String(s));
}

// ---- Sheet busy (save-fix) ----
// These answers mean "nothing was written, try again", not "the sheet refused it".
const BUSY_RE = /lock timeout|another process was holding the lock|save_in_progress|too many simultaneous|service invoked too many times|server error occurred|service timed out/i;
const BUSY_MAX_TRIES = 8;
export function isBusyAnswer(res) { return !!res && res.ok !== true && BUSY_RE.test(String(res.error || '')); }

// ---- Sending ----
let flushing = null;
let backoffMs = 0;
let nextTry = 0;

async function withLock(fn) {
  if (navigator.locks && navigator.locks.request) {
    return navigator.locks.request('bakery-outbox', { ifAvailable: true }, async (lock) => (lock ? fn() : undefined));
  }
  return fn();
}

/** Send waiting saves, oldest first. Safe to call often: it does nothing while already sending or offline. */
export async function flushOutbox(opts = {}) {
  if (flushing) return flushing;
  return (flushing = runFlush(opts).finally(() => { flushing = null; }));
}

async function runFlush(opts) {
  if (!opts.force && Date.now() < nextTry) return;
  if (looksOffline()) return;
  if (!isValidPin(getPin())) return;
  try {
    await withLock(async () => {
      // A save left 'sending' (app closed mid-send) is unclear: resend only if the sheet applies a saveId once.
      load().filter((x) => x.state === 'sending').forEach((x) => {
        update(x.id, serverSaveOnce() ? { state: 'waiting' } : { state: 'check', message: 'The app closed while sending. Check the sheet before saving again.' });
      });
      for (;;) {
        const it = load().find((x) => x.state === 'waiting');
        if (!it) break;
        if (looksOffline() || !isValidPin(getPin())) break;
        update(it.id, { state: 'sending', attempts: (it.attempts || 0) + 1 });
        let res;
        try {
          res = await callApi(it.action, it.payload, { isWrite: true, saveId: it.saveId || it.id });
        } catch (err) {
          if (err && err.notSent) { update(it.id, { state: 'waiting' }); scheduleBackoff(); break; }
          // The request may or may not have reached the sheet.
          if (serverSaveOnce()) {
            update(it.id, { state: 'waiting', message: '' });
            scheduleBackoff();
            break;
          }
          update(it.id, { state: 'check', message: 'Weak internet: the phone did not hear back. Check the sheet before saving again.' });
          break;
        }
        if (res && res.error === 'wrong_pin') { update(it.id, { state: 'waiting', message: 'Waiting for the Family PIN.' }); break; }
        if (res && res.retryLater) { update(it.id, { state: 'waiting' }); scheduleBackoff(); break; }
        if (isBusyAnswer(res)) {
          // The sheet was busy with another save. Try again by itself (15 s, 30 s, 1 min ... up to 5 min).
          const tries = (it.busyTries || 0) + 1;
          if (tries >= BUSY_MAX_TRIES) {
            update(it.id, { state: 'check', busyTries: tries, message: 'The sheet stayed busy. Look at the sheet, then tap Send again if it is not there.' });
            continue;
          }
          // A remembered "busy" answer for this save id would repeat forever, so it is sent under a new id (nothing was written).
          const patch = { state: 'waiting', busyTries: tries, message: 'The sheet was busy. Trying again by itself.' };
          if (res.saveOnce && res.duplicate) patch.saveId = newId();
          update(it.id, patch);
          scheduleBackoff();
          break;
        }
        if (res && res.checkSheet) { update(it.id, { state: 'check', message: dmyText(res.error || 'Check the sheet before saving again.') }); continue; }
        // save-fix: only a successful reply without saveOnce proves an old sheet script. An error reply (e.g. "Lock timeout") says nothing about it,
        // and a reply that does carry saveOnce clears a flag a past error set by mistake.
        if (res && res.saveOnce) { try { localStorage.removeItem(NO_SAVE_ONCE_KEY); } catch (e) {} }
        else if (res && res.ok === true) { try { localStorage.setItem(NO_SAVE_ONCE_KEY, '1'); } catch (e) {} }
        const sum = summarize(it, res);
        if (it.action === 'saveProduction' && sum.kept.length) {
          sum.keptNames = await productionKeptNames(it);
          if (sum.keptNames.length) sum.message = sum.message.replace(sum.kept.join(', '), sum.keptNames.join('; '));
        }
        update(it.id, { state: sum.state, message: sum.message, kept: sum.keptNames || sum.kept, landedAt: malawiNowLabel(), duplicate: !!res.duplicate });
        backoffMs = 0;
        nextTry = 0;
      }
    });
  } finally {
    // nothing to release: runFlush's caller clears the running flag
  }
}

function scheduleBackoff() {
  backoffMs = Math.min(backoffMs ? backoffMs * 2 : 15000, 5 * 60000);
  nextTry = Date.now() + backoffMs;
  registerSync();
}

export function waitingCount() { return load().filter((x) => x.state === 'waiting' || x.state === 'sending').length; }

/** Ask the browser to wake the app when the connection returns (Android Chrome Background Sync). No PIN is involved. */
export function registerSync() {
  try {
    if (!waitingCount()) return;
    navigator.serviceWorker?.ready.then((reg) => reg.sync && reg.sync.register('bakery-outbox')).catch(() => {});
  } catch (e) {}
}

/** Production kept cells come back as sheet cells (e.g. AP5). Name them by comparing with a fresh read. */
async function productionKeptNames(it) {
  try {
    const data = await callApi('readProduction', { date: it.date }, { isWrite: false });
    if (!data || !data.ok) return [];
    const out = [];
    const check = (list, rows) => (list || []).forEach((q) => {
      const r = (rows || []).find((x) => x.name === q.name);
      if (!r) return;
      ['day', 'night'].forEach((s) => {
        if (q[s] === '' || q[s] == null) return;
        const sheet = r[s] == null || r[s] === '' ? null : Number(r[s]);
        if (sheet !== Number(q[s])) out.push(`${q.name} ${s === 'day' ? 'Day' : 'Night'}: sheet has ${sheet == null ? 'blank' : sheet}, you typed ${q[s]}`);
      });
    });
    check(it.payload.items, data.rows);
    check(it.payload.inputs, data.inputs?.rows);
    return out;
  } catch (e) { return []; }
}

let started = false;
/**
 * Send on app open, when the connection comes back, when the app is shown or hidden, and every 30 s while open.
 * Background (Android Chrome): the service worker's sync event only wakes this page; the page sends with the PIN it
 * already holds. Nothing here lets the service worker send, or keeps a PIN anywhere a closed app could use it.
 */
export function startOutbox() {
  if (started) return;
  started = true;
  window.addEventListener('online', () => flushOutbox({ force: true }));
  document.addEventListener('visibilitychange', () => {
    // Visible: send. Hidden (app sent to the background, not killed): send now if there is internet, before the phone freezes the page.
    flushOutbox({ force: document.visibilityState === 'visible' });
  });
  window.addEventListener('pagehide', () => { flushOutbox(); });
  setInterval(() => { if (load().some((x) => x.state === 'waiting')) flushOutbox(); }, 30000);
  if (navigator.serviceWorker) {
    navigator.serviceWorker.addEventListener('message', async (e) => {
      if (!e.data || e.data.type !== 'outbox-sync') return;
      // The sync event is the browser's own retry clock, so no extra wait here. Tell the worker how it went.
      try { await flushOutbox({ force: true }); } catch (err) {}
      try { e.ports && e.ports[0] && e.ports[0].postMessage({ type: 'outbox-sync-done', waiting: waitingCount() }); } catch (err) {}
    });
  }
  onOutboxChange(() => registerSync());
  registerSync();
  flushOutbox({ force: true });
}
