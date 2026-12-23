import {
  API_URL,
  DATA_MODE,
  TIMEOUT_READ_MS,
  TIMEOUT_WRITE_MS,
  TIMEOUT_FAST_SAVE_MS,
  READ_RETRIES,
  FAST_SAVE_URL,
  TIMEOUT_FAST_READ_MS,
  isFastSaveActive
} from './config.js';

export function malawiToday() {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Africa/Blantyre',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(new Date());
  } catch (e) {
    const d = new Date(Date.now() + 2 * 3600 * 1000);
    return d.toISOString().slice(0, 10);
  }
}

export function malawiNowLabel() {
  try {
    const s = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Africa/Blantyre',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    }).format(new Date());
    return s.replace(',', '') + ' CAT';
  } catch (e) {
    return dmy(malawiToday()) + ' CAT';
  }
}

export function dmy(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})(.*)$/.exec(String(iso == null ? '' : iso));
  return m ? `${m[3]}/${m[2]}/${m[1]}${m[4]}` : String(iso == null ? '' : iso);
}

export function dmyText(str) {
  return str == null ? '' : String(str).replace(/\b(\d{4})-(\d{2})-(\d{2})\b/g, (_, y, mo, day) => `${day}/${mo}/${y}`);
}

export function addDays(iso, delta) {
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + delta));
  return dt.toISOString().slice(0, 10);
}

export function daySerial(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  return Math.round(Date.UTC(y, m - 1, d) / 86400000);
}

export function dowOf(iso) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso || '')) return -1;
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}


const PIN_STORAGE_KEY = 'bakery.pin';
// Daily report: last short headline kept on this phone, and a 'stale' mark set by this phone's saves.
export const REPORT_HEAD_KEY = 'bakery.report.last';
export const REPORT_STALE_KEY = 'bakery.report.stale';

export function markReportStale() {
  try { localStorage.setItem(REPORT_STALE_KEY, '1'); } catch (e) {}
}
const pinWrongListeners = new Set();

export function isValidPin(pin) {
  return /^\d{6}$/.test(String(pin == null ? '' : pin));
}

export function getPin() {
  try {
    return (localStorage.getItem(PIN_STORAGE_KEY) || '').trim();
  } catch (e) {
    return '';
  }
}

export function setPin(pin) {
  const clean = String(pin == null ? '' : pin).replace(/\D/g, '').slice(0, 6);
  if (!isValidPin(clean)) return false;
  try { localStorage.setItem(PIN_STORAGE_KEY, clean); } catch (e) {}
  return true;
}

export function clearPin() {
  try { localStorage.removeItem(PIN_STORAGE_KEY); } catch (e) {}
}

export function onWrongPin(fn) {
  pinWrongListeners.add(fn);
}

const networkListeners = new Set();

export function onNetworkStatus(fn) {
  networkListeners.add(fn);
}

function reportNetwork(ok) {
  // "No internet" banner only when the phone is really offline — not on a lost reply while online.
  if (!ok) {
    try {
      if (practiceNet() === 'offline') {
        // practice offline hook
      } else if (typeof globalThis !== 'undefined' && typeof globalThis.__testOnline === 'boolean') {
        if (globalThis.__testOnline !== false) return;
      } else if (typeof navigator !== 'undefined' && navigator.onLine !== false) {
        return;
      }
    } catch (e) {}
  }
  networkListeners.forEach((fn) => {
    try { fn(ok); } catch (e) {}
  });
}

function isNetworkError(err) {
  if (!err) return false;
  if (err.name === 'AbortError') return false;
  const msg = String(err.message || err);
  if (/server returned|could not read server reply/i.test(msg)) return false;
  if (err.name === 'TypeError') return true;
  return /failed to fetch|networkerror|network error|load failed/i.test(msg);
}

function handleWrongPin() {
  clearPin();
  try { localStorage.removeItem(REPORT_HEAD_KEY); } catch (e) {}
  pinWrongListeners.forEach((fn) => {
    try { fn(); } catch (e) {}
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchWithTimeout(url, bodyText, timeoutMs, contentType) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': contentType || 'text/plain;charset=utf-8' },
      body: bodyText,
      signal: ctrl.signal
    });
    const text = await res.text();
    let data = null;
    try {
      data = JSON.parse(text);
    } catch (e) {
      data = null;
    }
    return { res, data, text };
  } finally {
    clearTimeout(timer);
  }
}

let mockModPromise = null;

function takeResult(result) {
  if (result && (result.error === 'wrong_pin' || result.error === 'bad_pin')) handleWrongPin();
  return result;
}

// ---- Practice mode (?mock=1) only: test hook to fake no internet / lost reply. Ignored on the live sheet. No UI. ----
const SIM_KEY = 'bakery.practice.net'; // '' = normal, 'offline' = no internet, 'lostReply' = save lands but reply is lost
export function practiceNet() {
  if (DATA_MODE !== 'mock') return '';
  try { return localStorage.getItem(SIM_KEY) || ''; } catch (e) { return ''; }
}
export function setPracticeNet(v) {
  if (DATA_MODE !== 'mock') return;
  try { v ? localStorage.setItem(SIM_KEY, v) : localStorage.removeItem(SIM_KEY); } catch (e) {}
  try { window.dispatchEvent(new Event(v === 'offline' ? 'offline' : 'online')); } catch (e) {}
}
export function looksOffline() {
  if (practiceNet() === 'offline') return true;
  try {
    if (typeof globalThis !== 'undefined' && typeof globalThis.__testOnline === 'boolean') {
      return globalThis.__testOnline === false;
    }
  } catch (e) {}
  try { return navigator.onLine === false; } catch (e) { return false; }
}

// ---- Last-known copy of a sheet read, kept on this phone for the same Malawi day only ----
const LAST_READ_PREFIX = 'bakery.lastread.';
export function saveLastRead(kind, key, data) {
  try {
    localStorage.setItem(LAST_READ_PREFIX + kind + '|' + key, JSON.stringify({ loadedOn: malawiToday(), at: malawiNowLabel(), data }));
  } catch (e) {}
}
/** Returns {data, at} only if this phone loaded it earlier on the same Malawi day; otherwise null. */
export function getLastRead(kind, key) {
  try {
    const raw = localStorage.getItem(LAST_READ_PREFIX + kind + '|' + key);
    if (!raw) return null;
    const j = JSON.parse(raw);
    if (!j || j.loadedOn !== malawiToday()) return null;
    return { data: j.data, at: j.at };
  } catch (e) { return null; }
}
export function pruneLastReads() {
  try {
    const today = malawiToday();
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const k = localStorage.key(i);
      if (!k || !k.startsWith(LAST_READ_PREFIX)) continue;
      let keep = false;
      try { keep = JSON.parse(localStorage.getItem(k)).loadedOn === today; } catch (e) {}
      if (!keep) localStorage.removeItem(k);
    }
  } catch (e) {}
}

/** Thrown when a request never left the phone (no internet). Safe to send later. */
export class NotSentError extends Error {
  constructor() { super('No internet'); this.name = 'NotSentError'; this.notSent = true; }
}

export const WRITE_ACTIONS = new Set([
  'saveEntryWithHandovers',
  'saveStJohnEntry',
  'saveExpense',
  'saveExpenseEdit',
  'saveProduction',
  'saveDispatchCount'
]);

/** Override targets in automated tests only. Never used by the live app. */
let testWriteUrl = null;
let testFastSaveUrl = null;
function isLocalTestHost() {
  try {
    const host = typeof location !== 'undefined' ? String(location.hostname || '') : '';
    return host === 'localhost' || host === '127.0.0.1';
  } catch (e) { return false; }
}

export function setTestWriteTargets(opts = {}) {
  if ('scriptUrl' in opts) testWriteUrl = opts.scriptUrl || null;
  if ('fastUrl' in opts) testFastSaveUrl = opts.fastUrl || null;
  try {
    if (typeof sessionStorage !== 'undefined') {
      if (testFastSaveUrl) sessionStorage.setItem('bakery.test.fastUrl', testFastSaveUrl);
      else sessionStorage.removeItem('bakery.test.fastUrl');
      if (testWriteUrl) sessionStorage.setItem('bakery.test.scriptUrl', testWriteUrl);
      else sessionStorage.removeItem('bakery.test.scriptUrl');
      // bakery.test.fast only on localhost — never arms the switch on the live host.
      if (!isLocalTestHost() || opts.useFastSave === false) sessionStorage.removeItem('bakery.test.fast');
      else if (opts.useFastSave === true || testFastSaveUrl) sessionStorage.setItem('bakery.test.fast', '1');
    }
  } catch (e) {}
}
export function clearTestWriteTargets() {
  testWriteUrl = null;
  testFastSaveUrl = null;
  try {
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.removeItem('bakery.test.fastUrl');
      sessionStorage.removeItem('bakery.test.scriptUrl');
      sessionStorage.removeItem('bakery.test.fast');
    }
  } catch (e) {}
}

// Restore test targets after reload (same tab). Ignored when unset.
try {
  if (typeof sessionStorage !== 'undefined') {
    const f = sessionStorage.getItem('bakery.test.fastUrl');
    const s = sessionStorage.getItem('bakery.test.scriptUrl');
    if (f) testFastSaveUrl = f;
    if (s) testWriteUrl = s;
  }
} catch (e) {}

function scriptWriteUrl() {
  return testWriteUrl || API_URL;
}

function fastSaveBaseUrl() {
  return (testFastSaveUrl || FAST_SAVE_URL || '').replace(/\/$/, '');
}

/**
 * Six write actions only. route 'fast' → fast-save server; otherwise Apps Script.
 * Reads go through callApi, which uses POST /api/read on the fast-save server (Postgres)
 * when fast-save is active, and Apps Script otherwise.
 */
export async function callWrite(action, payload = {}, opts = {}) {
  const route = opts.route === 'fast' ? 'fast' : 'script';
  if (route === 'fast') return callFastSave(action, payload, opts);
  return callApi(action, payload, { ...opts, isWrite: true });
}

function mapFastAuth(data, res) {
  if (data.error === 'bad_pin' || data.error === 'wrong_pin') {
    return takeResult({ ok: false, error: 'wrong_pin' });
  }
  if (data.error === 'locked') {
    return {
      ok: false,
      error: 'locked',
      retry_after_s: data.retry_after_s || Number(res.headers.get('Retry-After')) || 600
    };
  }
  return null;
}

async function postFastJson(path, bodyObj) {
  if (looksOffline()) {
    reportNetwork(false);
    throw new NotSentError();
  }
  if (DATA_MODE === 'mock' && !testFastSaveUrl) {
    throw new Error('Fast-save URL not configured in practice mode');
  }
  const bodyText = JSON.stringify(bodyObj);
  const url = `${fastSaveBaseUrl()}${path}`;
  try {
    const { res, data } = await fetchWithTimeout(url, bodyText, TIMEOUT_FAST_SAVE_MS, 'application/json');
    if (!data || typeof data !== 'object') {
      reportNetwork(false);
      throw new Error(res && res.ok ? 'Could not read server reply' : `Server returned ${res ? res.status : 0}`);
    }
    const auth = mapFastAuth(data, res);
    if (auth) {
      reportNetwork(true);
      return auth;
    }
    if (!res.ok || data.ok === false) {
      reportNetwork(true);
      return {
        ok: false,
        error: data.error || `Server returned ${res.status}`,
        retry_after_s: data.retry_after_s,
        fast: true
      };
    }
    reportNetwork(true);
    return { ...data, fast: true };
  } catch (err) {
    if (err && err.notSent) throw err;
    if (isNetworkError(err)) reportNetwork(false);
    throw err;
  }
}

/** POST /api/save on the fast-save server. Same entry_id again returns status and never double-saves. */
export async function callFastSave(action, payload = {}, opts = {}) {
  const pin = getPin();
  markReportStale();
  if (DATA_MODE === 'mock' && !testFastSaveUrl) {
    // Practice mode with the switch on still uses the local mock unless a test fake is wired.
    return callApi(action, payload, { ...opts, isWrite: true });
  }

  const entryId = opts.saveId || opts.entry_id;
  const body = {
    action,
    payload,
    pin,
    saveId: entryId,
    entry_id: entryId
  };
  if (payload && typeof payload === 'object' && payload.date) body.date = payload.date;
  if (payload && typeof payload === 'object' && payload.shop) body.shop = payload.shop;
  return postFastJson('/api/save', body);
}

/**
 * POST /api/status — read-only follow-up for up to 20 entry_ids.
 * Same PIN / lockout / CORS rules as save. Does not write.
 */
export async function callFastStatus(entryIds = []) {
  const pin = getPin();
  const ids = (Array.isArray(entryIds) ? entryIds : []).filter(Boolean).slice(0, 20);
  if (!ids.length) return { ok: true, entries: [], fast: true };
  return postFastJson('/api/status', { pin, entry_ids: ids });
}

/**
 * POST /api/read on the fast-save server (Postgres). Body { pin, action, payload }, same as Apps Script reads.
 * The reply is passed back unchanged (same shape as Apps Script), including dateHasEntries which has no `ok`.
 * 401 wrong_pin / bad_pin clears the saved PIN exactly like Apps Script; 429 locked is returned as { ok:false, error:'locked' }.
 * Network errors, timeouts and 5xx are retried READ_RETRIES times, like Apps Script reads.
 */
async function callFastRead(action, payload = {}) {
  const pin = getPin();
  if (looksOffline()) {
    reportNetwork(false);
    throw new NotSentError();
  }
  const bodyText = JSON.stringify({ pin, action, payload });
  const url = `${fastSaveBaseUrl()}/api/read`;
  const maxAttempts = 1 + READ_RETRIES;

  let lastErr = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const { res, data } = await fetchWithTimeout(url, bodyText, TIMEOUT_FAST_READ_MS, 'application/json');
      if (data && typeof data === 'object') {
        const auth = mapFastAuth(data, res);
        if (auth) {
          reportNetwork(true);
          return auth;
        }
      }
      if (res.status >= 500) throw new Error(`Server returned ${res.status}`);
      if (!data || typeof data !== 'object') {
        if (!res.ok) throw new Error(`Server returned ${res.status}`);
        throw new Error('Could not read server reply');
      }
      reportNetwork(true);
      return takeResult(data);
    } catch (err) {
      lastErr = err;
      if (isNetworkError(err)) reportNetwork(false);
      const isAbort = err && err.name === 'AbortError';
      if (attempt < maxAttempts) {
        await sleep(attempt === 1 ? 500 : 1200);
        continue;
      }
      if (isAbort) throw new Error('Request timed out. Tap Refresh to try again.');
      throw err;
    }
  }
  throw lastErr || new Error('Network error');
}

export async function callApi(action, payload = {}, opts = {}) {
  const isWrite = !!opts.isWrite;
  const pin = getPin();
  // Any save from this phone may change the report: the next report open asks for a fresh read.
  if (isWrite) markReportStale();
  if (looksOffline()) {
    reportNetwork(false);
    throw new NotSentError();
  }
  // Practice (?mock=1): reads always use the local mock. A test write fake only redirects writes.
  if (DATA_MODE === 'mock' && !(isWrite && testWriteUrl)) {
    if (!mockModPromise) mockModPromise = import('./mock.js');
    const mock = await mockModPromise;
    const res = await mock.runMock(action, payload, pin, opts.saveId);
    if (isWrite && practiceNet() === 'lostReply') {
      // Practice: the sheet got it, but the phone never hears back.
      reportNetwork(false);
      throw new TypeError('Failed to fetch');
    }
    reportNetwork(true);
    return takeResult(res);
  }

  // saveId (queued saves only): a stable id so the sheet applies one save once, even if it is sent again.
  const bodyText = JSON.stringify(opts.saveId ? { action, payload, pin, saveId: opts.saveId } : { action, payload, pin });
  const timeoutMs = isWrite ? TIMEOUT_WRITE_MS : TIMEOUT_READ_MS;
  const maxAttempts = isWrite ? 1 : 1 + READ_RETRIES;
  // Reads: Postgres read layer on the fast-save server while fast-save is active (global switch or this phone's pilot).
  if (!isWrite && isFastSaveActive() && !(DATA_MODE === 'mock' && !testFastSaveUrl)) {
    return callFastRead(action, payload);
  }
  // Automated tests only: a test script fake also stands in for Apps Script reads.
  const url = isWrite ? scriptWriteUrl() : (testWriteUrl || API_URL);

  let lastErr = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const { res, data } = await fetchWithTimeout(url, bodyText, timeoutMs, 'text/plain;charset=utf-8');
      if (!res.ok) throw new Error(`Server returned ${res.status}`);
      if (!data || typeof data !== 'object') throw new Error('Could not read server reply');
      reportNetwork(true);
      return takeResult(data);
    } catch (err) {
      lastErr = err;
      if (isNetworkError(err)) reportNetwork(false);
      const isAbort = err && err.name === 'AbortError';
      if (attempt < maxAttempts) {
        await sleep(attempt === 1 ? 500 : 1200);
        continue;
      }
      if (isAbort) {
        throw new Error(isWrite
          ? 'Timed out waiting for reply — check the sheet before trying again.'
          : 'Request timed out. Tap Refresh to try again.');
      }
      throw err;
    }
  }
  throw lastErr || new Error('Network error');
}
