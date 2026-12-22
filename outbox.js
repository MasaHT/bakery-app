// Offline saves ("outbox"), v47 + fast-save switch.
// A Save is first kept on this phone, then sent in the background.
// Each save is stamped with route 'script' | 'fast' at queue time so a config flip never
// double-sends one save. Reads stay on Apps Script; only the six writes follow the route.
// The PIN is never stored in a queued save: it is read from the phone at send time, and never logged.
import { SERVER_SAVE_ONCE, USE_FAST_SAVE } from './config.js';
import { callApi, callWrite, getPin, isValidPin, looksOffline, dmy, dmyText, malawiNowLabel } from './api.js';

const KEY = 'bakery.outbox.v1';
const NO_SAVE_ONCE_KEY = 'bakery.server.noSaveOnce';
const listeners = new Set();
const SENDABLE = ['waiting', 'sending'];
/** Still not confirmed in the sheet — keep yellow "on this phone" overlays. */
const PENDING_SHEET = ['waiting', 'sending', 'accepted', 'check', 'needs_check'];

export const TEXT = {
  waiting: 'Saved on this phone, waiting to reach the sheet',
  waitingFast: 'Saved on this phone, waiting to send',
  sending: 'Sending…',
  accepted: 'Saved',
  landed: 'Reached the sheet',
  landedFast: 'Saved',
  rejected: 'Did not save',
  needs_check: 'Ask Masa to check',
  check: 'Not sure it reached the sheet',
  checkFast: 'Not sure it saved'
};

export function waitingText(route) {
  return (route || currentRoute()) === 'fast' ? TEXT.waitingFast : TEXT.waiting;
}

export function stateLabel(item) {
  const st = item && item.state;
  const fast = item && item.route === 'fast';
  if (st === 'waiting') return waitingText(item.route);
  if (st === 'sending') return TEXT.sending;
  if (st === 'accepted') return TEXT.accepted;
  if (st === 'landed') return fast ? TEXT.landedFast : TEXT.landed;
  if (st === 'rejected') return TEXT.rejected;
  if (st === 'needs_check') return TEXT.needs_check;
  if (st === 'check') return fast ? TEXT.checkFast : TEXT.check;
  return st || '';
}

export function currentRoute() {
  return USE_FAST_SAVE ? 'fast' : 'script';
}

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
export function pendingCount() { return load().filter((x) => PENDING_SHEET.includes(x.state)).length; }
export function pendingFor(screen, match) {
  return load().filter((x) => x.screen === screen && PENDING_SHEET.includes(x.state) && (!match || match(x)));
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
 * route is stamped here from USE_FAST_SAVE and never changed — safe across switch flips.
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
    route: item.route || currentRoute(),
    state: 'waiting',
    createdAt: Date.now(),
    savedAtLabel: malawiNowLabel(),
    attempts: 0,
    message: ''
  };
  // save-fix: a fixed copy of a rejected save takes the old one's place (the old one is removed only now, so nothing is lost before this point).
  const list = load().filter((x) => !(item.replaces && x.id === item.replaces && (x.state === 'rejected' || x.state === 'needs_check')));
  list.push(it);
  store(list);
  setTimeout(() => { flushOutbox(); }, 0);
  return it;
}

/** Resend a "not sure" save. Only offered when the sheet applies a saveId once (script) or for fast (idempotent). */
export function retry(id) {
  const it = getItem(id);
  if (!it) return;
  if (it.state === 'needs_check') return; // never resend needs_check by itself
  update(id, { state: 'waiting', message: '', busyTries: 0, nextPollAt: 0 });
  flushOutbox({ force: true });
}

// ---- Plain words for fast-save refusal / needs_check reasons ----
export function reasonText(reason) {
  const r = String(reason || '').trim();
  if (!r) return 'The save was refused.';
  if (/stock_left_not_zero|Stock left is already/i.test(r)) return 'Stock left is already filled.';
  if (/expense_ledger_full/i.test(r)) return 'Expense list is full.';
  if (/already_counted|already counted/i.test(r)) return 'Already counted.';
  if (/already_recorded|already recorded/i.test(r)) return 'Already recorded.';
  if (/tab_missing|no_tab_for_month|no wholesale tab/i.test(r)) return 'Month tab is missing.';
  if (/needs_check/i.test(r)) return 'Ask Masa to check the books.';
  if (/^refused$/i.test(r)) return 'The save was refused.';
  return dmyText(r);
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

function applyFastResult(it, res) {
  const sync = res && res.sync;
  if (res && res.saved === true && (sync === 'pending' || !sync)) {
    return update(it.id, {
      state: 'accepted',
      message: '',
      duplicate: !!res.duplicate,
      sync: 'pending',
      nextPollAt: Date.now() + pollDelay(it, true),
      pollTries: (it.pollTries || 0)
    });
  }
  if (sync === 'synced' || sync === 'checked') {
    return update(it.id, {
      state: 'landed',
      message: '',
      sync,
      duplicate: !!res.duplicate,
      landedAt: malawiNowLabel(),
      nextPollAt: 0
    });
  }
  if (sync === 'refused') {
    return update(it.id, {
      state: 'rejected',
      message: reasonText(res.reason),
      sync,
      duplicate: !!res.duplicate,
      nextPollAt: 0
    });
  }
  if (sync === 'needs_check') {
    return update(it.id, {
      state: 'needs_check',
      message: reasonText(res.reason || 'needs_check'),
      sync,
      duplicate: !!res.duplicate,
      nextPollAt: 0
    });
  }
  // Unexpected but saved — keep following.
  if (res && res.saved === true) {
    return update(it.id, {
      state: 'accepted',
      message: '',
      sync: sync || 'pending',
      nextPollAt: Date.now() + pollDelay(it, true)
    });
  }
  return update(it.id, {
    state: 'rejected',
    message: reasonText(res && res.error),
    nextPollAt: 0
  });
}

function pollDelay(it, first) {
  // Back off on weak links: 3s → 6s → 12s → 24s → 48s → 60s cap.
  const n = first ? 0 : (it.pollTries || 0);
  return Math.min(3000 * Math.pow(2, n), 60000);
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
let pollTimer = null;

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
  if (!opts.force && Date.now() < nextTry) {
    schedulePoll();
    return;
  }
  if (looksOffline()) return;
  if (!isValidPin(getPin())) return;
  try {
    await withLock(async () => {
      // A save left 'sending' (app closed mid-send) is unclear: resend only if the destination is idempotent.
      load().filter((x) => x.state === 'sending').forEach((x) => {
        const safe = x.route === 'fast' || serverSaveOnce();
        update(x.id, safe
          ? { state: x.route === 'fast' && x.sync === 'pending' ? 'accepted' : 'waiting', message: '' }
          : { state: 'check', message: 'The app closed while sending. Check the sheet before saving again.' });
      });
      for (;;) {
        const it = load().find((x) => x.state === 'waiting');
        if (!it) break;
        if (looksOffline() || !isValidPin(getPin())) break;
        const route = it.route === 'fast' ? 'fast' : 'script';
        // Never re-stamp route: a switch flip must not move an in-flight or waiting save.
        if (!it.route) update(it.id, { route: 'script' });
        update(it.id, { state: 'sending', attempts: (it.attempts || 0) + 1 });
        let res;
        try {
          res = await callWrite(it.action, it.payload, { isWrite: true, saveId: it.saveId || it.id, route });
        } catch (err) {
          if (err && err.notSent) { update(it.id, { state: 'waiting' }); scheduleBackoff(); break; }
          // The request may or may not have reached the destination.
          if (route === 'fast' || serverSaveOnce()) {
            update(it.id, { state: 'waiting', message: '' });
            scheduleBackoff();
            break;
          }
          update(it.id, { state: 'check', message: 'Weak internet: the phone did not hear back. Check the sheet before saving again.' });
          break;
        }
        if (res && res.error === 'wrong_pin') { update(it.id, { state: 'waiting', message: 'Waiting for the Family PIN.' }); break; }
        if (res && res.error === 'locked') {
          const waitS = Math.max(1, Number(res.retry_after_s) || 600);
          update(it.id, { state: 'waiting', message: `Wrong PIN too many times. Wait ${Math.ceil(waitS / 60)} min.` });
          backoffMs = waitS * 1000;
          nextTry = Date.now() + backoffMs;
          registerSync();
          break;
        }
        if (route === 'fast') {
          if (res && res.ok === false && (res.error === 'unavailable' || res.error === 'bad_request')) {
            if (res.error === 'bad_request') {
              update(it.id, { state: 'rejected', message: 'Could not send this save.' });
              continue;
            }
            update(it.id, { state: 'waiting', message: 'Server busy. Trying again by itself.' });
            scheduleBackoff();
            break;
          }
          applyFastResult(it, res);
          backoffMs = 0;
          nextTry = 0;
          continue;
        }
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
      await pollAccepted({ force: !!opts.force });
    });
  } finally {
    schedulePoll();
  }
}

async function pollAccepted(opts = {}) {
  if (looksOffline() || !isValidPin(getPin())) return;
  const now = Date.now();
  const list = load().filter((x) => x.state === 'accepted' && x.route === 'fast');
  for (const it of list) {
    if (!opts.force && it.nextPollAt && it.nextPollAt > now) continue;
    if (looksOffline()) break;
    let res;
    try {
      res = await callWrite(it.action, it.payload, { isWrite: true, saveId: it.saveId || it.id, route: 'fast' });
    } catch (err) {
      if (err && err.notSent) break;
      // Lost reply while polling: try again later; same entry_id cannot double-save.
      update(it.id, {
        pollTries: (it.pollTries || 0) + 1,
        nextPollAt: Date.now() + pollDelay(it, false)
      });
      continue;
    }
    if (res && res.error === 'wrong_pin') { update(it.id, { message: 'Waiting for the Family PIN.' }); break; }
    if (res && res.error === 'locked') {
      const waitS = Math.max(1, Number(res.retry_after_s) || 600);
      update(it.id, {
        message: `Wrong PIN too many times. Wait ${Math.ceil(waitS / 60)} min.`,
        nextPollAt: Date.now() + waitS * 1000
      });
      break;
    }
    if (res && res.ok === false && res.error === 'unavailable') {
      update(it.id, {
        pollTries: (it.pollTries || 0) + 1,
        nextPollAt: Date.now() + pollDelay(it, false)
      });
      continue;
    }
    const before = it.sync;
    applyFastResult(it, res);
    const after = getItem(it.id);
    if (after && after.state === 'accepted') {
      const tries = (it.pollTries || 0) + (after.sync === before ? 1 : 0);
      update(it.id, {
        pollTries: tries,
        nextPollAt: Date.now() + pollDelay({ pollTries: tries }, false)
      });
    }
  }
}

function schedulePoll() {
  if (pollTimer) return;
  const next = load()
    .filter((x) => x.state === 'accepted' && x.route === 'fast')
    .map((x) => x.nextPollAt || 0)
    .filter((t) => t > 0)
    .sort((a, b) => a - b)[0];
  if (!next && !load().some((x) => x.state === 'accepted')) return;
  const delay = Math.max(500, (next || Date.now() + 3000) - Date.now());
  pollTimer = setTimeout(() => {
    pollTimer = null;
    flushOutbox().catch(() => {});
  }, delay);
}

function scheduleBackoff() {
  backoffMs = Math.min(backoffMs ? backoffMs * 2 : 15000, 5 * 60000);
  nextTry = Date.now() + backoffMs;
  registerSync();
}

export function waitingCount() {
  return load().filter((x) => x.state === 'waiting' || x.state === 'sending' || x.state === 'accepted').length;
}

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
  setInterval(() => {
    const list = load();
    if (list.some((x) => x.state === 'waiting' || x.state === 'accepted')) flushOutbox();
  }, 30000);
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
