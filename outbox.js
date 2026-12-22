// Offline saves ("outbox"), v47 + fast-save switch.
// A Save is first kept on this phone, then sent in the background.
// Each save is stamped with route 'script' | 'fast' at queue time so a config flip never
// double-sends one save. Reads stay on Apps Script; only the six writes follow the route.
// The PIN is never stored in a queued save: it is read from the phone at send time, and never logged.
import { SERVER_SAVE_ONCE, isFastSaveActive } from './config.js';
import { callApi, callWrite, callFastStatus, getPin, isValidPin, looksOffline, dmy, dmyText, malawiNowLabel } from './api.js';

const KEY = 'bakery.outbox.v1';
const NO_SAVE_ONCE_KEY = 'bakery.server.noSaveOnce';
const listeners = new Set();
/** Still not confirmed in the sheet — keep yellow "on this phone" overlays. */
const PENDING_SHEET = ['waiting', 'sending', 'accepted', 'check', 'needs_check'];
/** Still not confirmed in the sheet — a later same-day save must wait. */
const BLOCKING = ['waiting', 'sending', 'accepted', 'check', 'needs_check'];
const UNKNOWN_BEFORE_CHECK = 3;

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

/** Exact lockout line (server: 429, error locked, retry_after_s 600). */
export const LOCKOUT_MESSAGE = 'Wrong PIN too many times. Wait 10 min.';
/** Stale expense edit on a first attempt that got a reply. */
export const EXPENSE_EDIT_CONFLICT_MESSAGE = 'Someone else changed these expenses. Open them again and try again.';
/** Resend after lost reply: conflict values do not match, or cannot be read. */
export const EXPENSE_EDIT_UNSURE_MESSAGE = 'Not sure it saved. Open these expenses and check.';
/** Dispatch sheet layout / title probe failed (cell code stripped). */
export const DISPATCH_LAYOUT_MESSAGE = 'The dispatch part of the sheet is not ready for this date. Tell Masa.';

/** One short line for a save’s latest state — never repeats the label inside the message. */
export function statusLine(item) {
  const label = stateLabel(item);
  const msg = String(item && item.message != null ? item.message : '').trim();
  if (!msg) return label;
  if (!label) return msg;
  const bare = label.replace(/\.$/, '');
  if (msg === label || msg === bare) return msg;
  if (msg.toLowerCase().startsWith(bare.toLowerCase())) return msg;
  // Full outcome / PIN / unsure lines stand alone — do not prefix the state label.
  if (/^Not all saved\b|^Not saved:|^Not sure it saved\b|^Wrong PIN too many times\b|^Waiting for the Family PIN\b|^Someone else changed\b/i.test(msg)) return msg;
  return `${label}. ${msg}`;
}

/** Short heading that matches what is in the visible list. */
export function outboxHeading(items) {
  const list = (items || []).filter((x) => !x.muted);
  if (!list.length) return '';
  const waiting = list.filter((x) => x.state === 'waiting' || x.state === 'sending').length;
  const accepted = list.filter((x) => x.state === 'accepted').length;
  const problems = list.filter((x) => x.state === 'rejected' || x.state === 'check' || x.state === 'needs_check').length;
  const landed = list.filter((x) => x.state === 'landed').length;
  const parts = [];
  if (waiting) parts.push(`${waiting} waiting to send`);
  if (accepted) parts.push(`${accepted} saved, finishing`);
  if (problems) parts.push(`${problems} need a look`);
  if (!parts.length) return landed ? 'All saves done' : '';
  return parts.join(' · ');
}

export function currentRoute() {
  return isFastSaveActive() ? 'fast' : 'script';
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
/** Items shown in the Saves bar (muted accepted saves stay hidden while still followed). */
export function visibleItems() { return load().filter((x) => !x.muted); }
export function onOutboxChange(fn) { listeners.add(fn); }
export function pendingCount() { return load().filter((x) => PENDING_SHEET.includes(x.state)).length; }
export function pendingFor(screen, match) {
  return load().filter((x) => x.screen === screen && PENDING_SHEET.includes(x.state) && (!match || match(x)));
}

/**
 * OK on an accepted (server has it, sheet not yet) only hides it — following continues.
 * A later refused / needs_check un-mutes so staff see it. Landed while muted is dropped.
 */
export function dismiss(id) {
  const it = getItem(id);
  if (!it) return;
  if (it.state === 'accepted' && it.route === 'fast') {
    update(id, { muted: true });
    return;
  }
  store(load().filter((x) => x.id !== id));
}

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

function depKey(it) {
  if (!it) return '';
  if (it.action === 'saveExpense' || it.action === 'saveExpenseEdit') return `exp|${it.date}`;
  if (it.action === 'saveProduction') return `pr|${it.date}`;
  if (it.action === 'saveDispatchCount') return `dp|${it.date}`;
  if (it.action === 'saveEntryWithHandovers' || it.action === 'saveStJohnEntry') {
    return `wh|${it.date}|${it.meta?.shop || it.payload?.shop || ''}`;
  }
  return `${it.action}|${it.date}`;
}

/** True if an older save that this one depends on is still not in the sheet. */
export function blockedByEarlier(it, list = load()) {
  const key = depKey(it);
  if (!key) return null;
  return list.find((x) =>
    x.id !== it.id
    && x.createdAt <= it.createdAt
    && BLOCKING.includes(x.state)
    && depKey(x) === key
  ) || null;
}

/**
 * Keep a save on this phone and start sending it. Returns the item right away; never waits on the sheet.
 * item: { screen, action, payload, label, date, meta }
 * route is stamped here from isFastSaveActive() and never changed — safe across switch/pilot flips.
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
    message: '',
    muted: false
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
  update(id, { state: 'waiting', message: '', busyTries: 0, nextPollAt: 0, unknownTries: 0, muted: false });
  flushOutbox({ force: true });
}

/** Sheet cell codes (BB88, AP409…) — never shown to staff; console only. */
function looksLikeCellCode(tok) {
  return /^[A-Z]{1,3}\d{1,4}$/i.test(String(tok || '').trim());
}

/** Raw snake_case reason / error codes — never shown to staff. */
function looksLikeReasonCode(tok) {
  const t = String(tok || '').trim();
  return /^[a-z][a-z0-9_]*$/i.test(t) && !/\s/.test(t);
}

function logRefuseDetail(kind, value) {
  try { console.info(`[bakery] ${kind}:`, value); } catch (e) {}
}

/**
 * Drop cell codes so staff never see BB88-style tokens.
 * If stripping would leave a verb-first fragment (no subject), replace with a
 * short complete sentence instead of a broken line.
 */
export function staffSafeText(str) {
  const raw = String(str == null ? '' : str).trim();
  if (!raw) return '';
  // Known dispatch layout / title probes put the cell code as the subject.
  if (/DISPATCH ROOM BALANCE title/i.test(raw) || /is not the .+ title for\b/i.test(raw)) {
    logRefuseDetail('layout message', raw);
    return DISPATCH_LAYOUT_MESSAGE;
  }
  let out = raw
    .replace(/\b[A-Z]{1,3}\d{1,4}\b/g, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/\s+([,.;:])/g, '$1')
    .replace(/^[,.;:\-–—]+\s*/, '')
    .trim();
  // e.g. "BB88 is not…" → "is not…" — no subject left.
  if (!out || /^(is|are|was|were|has|have|had|does|do|did|not|to)\b/i.test(out)) {
    logRefuseDetail('broken after cell strip', raw);
    if (/dispatch|balance title|day block|layout/i.test(raw)) return DISPATCH_LAYOUT_MESSAGE;
    return 'The sheet is not ready for this. Tell Masa.';
  }
  return out;
}

// ---- Plain words when the server has no Apps Script result object (older server / reason only) ----
export function reasonText(reason) {
  const r = String(reason || '').trim();
  if (!r) return 'The sheet did not accept it.';
  // Match today's Sent back All refusal note (mock / Apps Script wording).
  if (/stock_left_not_zero|Stock left is already/i.test(r)) {
    return 'Not all saved. Sent back All was not saved: Stock left is already in the sheet. Tick Replace this day and save again.';
  }
  if (/expense_ledger_full/i.test(r)) return 'Expense list is full.';
  if (/already_counted|already counted/i.test(r)) return 'Already counted.';
  // Only this path uses “already in the sheet” — never as a fallthrough for unknown codes.
  if (/already_recorded|already recorded|Those numbers are already recorded/i.test(r)) {
    return 'Not saved: these numbers are already in the sheet. Refresh, or tick Replace this day.';
  }
  if (/tab_missing|no_tab_for_month|no wholesale tab/i.test(r)) {
    return 'Not saved: the sheet for that month is not ready. Tell Masa.';
  }
  if (/^conflict$/i.test(r) || (/\bconflict\b/i.test(r) && !/\s/.test(r))) {
    return EXPENSE_EDIT_CONFLICT_MESSAGE;
  }
  if (/needs_check/i.test(r)) return ''; // label already says "Ask Masa to check"
  if (/^refused$/i.test(r)) return 'The sheet did not accept it.';
  if (looksLikeReasonCode(r)) {
    logRefuseDetail('refused reason', r);
    return 'The sheet did not accept it. Tell Masa.';
  }
  return staffSafeText(dmyText(r));
}

function fieldLabel(field) {
  if (field === 'sentBack') return 'Sent back';
  if (field === 'cash') return 'Cash';
  if (field === 'paidAmount') return 'Paid today';
  if (field === 'balance') return 'Balance';
  return field ? String(field) : '';
}

/** Plain product / field names for skipped wholesale cells — never sheet cell codes. */
function keptWholesale(res) {
  const wh = res?.wholesale || res?.entry?.wholesale || {};
  return (wh.skipped || []).map((s) => {
    if (s && typeof s === 'object') {
      if (s.field === 'sentBack') return 'Sent back';
      if (s.product) return `${s.product}${s.section ? ' (' + s.section + ')' : ''}`;
      if (s.field) return fieldLabel(s.field);
    }
    const t = String(s || '');
    if (/^sentBack$/i.test(t)) return 'Sent back';
    return t;
  });
}

/** Map production skipped tokens to product Day/Night when the payload still has those rows. */
function productionSkippedPlain(it, skipped) {
  const tokens = (skipped || []).map(String);
  const named = [];
  const items = [...(it.payload?.items || []), ...(it.payload?.inputs || [])];
  tokens.forEach((tok) => {
    const m = /^(.*?)[|\s]+(day|night)$/i.exec(tok.trim());
    if (m) {
      named.push(`${m[1].trim()} ${/^day$/i.test(m[2]) ? 'Day' : 'Night'}`);
      return;
    }
    // Sheet cell codes (AP409…) — only name them when exactly one typed cell matches and we can be sure.
    const hits = [];
    items.forEach((q) => {
      ['day', 'night'].forEach((s) => {
        if (q[s] === '' || q[s] == null) return;
        hits.push(`${q.name} ${s === 'day' ? 'Day' : 'Night'}`);
      });
    });
    if (hits.length === 1) named.push(hits[0]);
  });
  return named;
}

function sentBackAllMessage(wh) {
  const notes = wh.notes || [];
  const stock = notes.find((n) => /Stock left is already/i.test(String(n || '')));
  if (!stock) return '';
  // Keep the real product name(s) from the script note; drop the old "Use Replace…" ending.
  const m = /Stock left is already in the sheet for ([^.]+)\./i.exec(String(stock));
  const products = m ? m[1].trim() : '';
  const core = products
    ? `Sent back All was not saved: Stock left is already in the sheet for ${products}. Tick Replace this day and save again.`
    : 'Sent back All was not saved: Stock left is already in the sheet. Tick Replace this day and save again.';
  const n = (wh.written || []).length;
  if (n > 0) return `${n} item${n === 1 ? '' : 's'} saved. Not all saved. ${core}`;
  return `Not all saved. ${core}`;
}

function formatProductionKept(lines) {
  if (!lines.length) return '';
  const already = lines.filter((x) => x.kind === 'already');
  const blank = lines.filter((x) => x.kind === 'blank');
  const parts = [];
  if (already.length) {
    const body = already.map((x) => `${x.label} already has ${x.sheet} in the sheet (you typed ${x.typed})`).join('; ');
    parts.push(`${already.length} number${already.length === 1 ? '' : 's'} not saved: ${body}.`);
  }
  blank.forEach((x) => {
    parts.push(`${x.label} was not saved (you typed ${x.typed}). Enter it again.`);
  });
  return parts.join(' ');
}

function expenseEditWantLabel(row) {
  return `${row.use ? row.use + ': ' : ''}${row.category === 'Other' ? (row.name || 'Other') : (row.category || 'No category')}`;
}

function parseConflictNow(now) {
  const s = String(now == null ? '' : now).trim();
  if (/not in the expense list/i.test(s)) return { removed: true };
  const m = /^(.*)\s(-?\d+(?:\.\d+)?)$/.exec(s);
  if (!m) return null;
  return { label: m[1].trim(), amount: Number(m[2]) };
}

/**
 * true = conflict.now values match what this edit asked for (our earlier apply).
 * false = readable values that do not match.
 * null = cannot tell from the conflict list alone.
 */
export function expenseEditConflictsMatchRequest(it, conflicts) {
  const changes = (it?.payload?.rows || []).filter((r) => r && (r.op === 'update' || r.op === 'add' || r.op === 'remove'));
  if (!changes.length || !Array.isArray(conflicts) || !conflicts.length) return null;
  for (const ch of changes) {
    if (ch.op === 'remove') {
      if (!conflicts.some((c) => /not in the expense list/i.test(String(c?.now || '')))) return false;
      continue;
    }
    const wantLabel = expenseEditWantLabel(ch);
    const wantAmt = Number(ch.amount);
    if (!Number.isFinite(wantAmt)) return null;
    const hit = conflicts.some((c) => {
      const p = parseConflictNow(c?.now);
      if (!p || p.removed) return false;
      if (p.amount !== wantAmt) return false;
      return !p.label || p.label === wantLabel || p.label.includes(wantLabel) || wantLabel.includes(p.label);
    });
    if (!hit) return false;
  }
  return true;
}

function expenseEditSheetMatchesRequest(it, data) {
  const rows = data?.rows || [];
  const changes = (it?.payload?.rows || []).filter((r) => r && (r.op === 'update' || r.op === 'add' || r.op === 'remove'));
  if (!changes.length) return false;
  return changes.every((ch) => {
    if (ch.op === 'remove') {
      return !rows.some((r) => r.shop === ch.origShop && Number(r.row) === Number(ch.origRow));
    }
    const wantLabel = expenseEditWantLabel(ch);
    const wantAmt = Number(ch.amount);
    return rows.some((r) => r.shop === ch.shop
      && Number(r.amount) === wantAmt
      && String(r.label || '') === wantLabel);
  });
}

/**
 * After a lost reply, a resend can get "conflict" because the sheet already holds
 * our values (old sig in the payload). Only then: match → saved; mismatch/unread → unsure.
 * A conflict on a first attempt that got a reply stays EXPENSE_EDIT_CONFLICT_MESSAGE.
 */
async function resolveExpenseEditConflict(it, res) {
  const n = (it.payload?.rows || []).length;
  const saved = { state: 'landed', message: `Saved ${n} change(s) for ${dmy(it.date)}.`, kept: [] };
  const unsure = { state: 'check', message: EXPENSE_EDIT_UNSURE_MESSAGE, kept: [] };

  if (Array.isArray(res?.conflicts) && res.conflicts.length) {
    const match = expenseEditConflictsMatchRequest(it, res.conflicts);
    if (match === true) return saved;
    if (match === false) return unsure;
  }

  try {
    const data = await callApi('loadExpensesForEdit', { date: it.date }, { isWrite: false });
    if (!data || data.ok === false) return unsure;
    if (expenseEditSheetMatchesRequest(it, data)) return saved;
    return unsure;
  } catch (e) {
    return unsure;
  }
}

async function finalizeSummarize(it, res, sum) {
  if (it.action === 'saveExpenseEdit'
    && res && res.ok === false
    && /^conflict$/i.test(String(res.error || ''))
    && it.unconfirmedSend) {
    return resolveExpenseEditConflict(it, res);
  }
  return sum;
}

/** Plain staff line for a refused result — never raw codes or cell refs. */
function refusedFromResult(it, res) {
  const err = String(res?.error || '').trim();
  const note = String(res?.note || '').trim();
  if (err) logRefuseDetail('refused error', err);
  if (note) logRefuseDetail('refused note', note);
  if (Array.isArray(res?.skipped) && res.skipped.some((t) => looksLikeCellCode(t))) {
    logRefuseDetail('refused skipped cells', res.skipped);
  }

  if (/^conflict$/i.test(err) || (it.action === 'saveExpenseEdit' && /^conflict$/i.test(err))) {
    return { state: 'rejected', message: EXPENSE_EDIT_CONFLICT_MESSAGE, kept: [] };
  }
  if (/tab_missing|no_tab_for_month/i.test(err)) {
    return { state: 'rejected', message: 'Not saved: the sheet for that month is not ready. Tell Masa.', kept: [] };
  }

  if (it.action === 'saveEntryWithHandovers' && res && res.entry && res.entry.ok) {
    const hoErr = res.handovers?.error;
    if (hoErr) logRefuseDetail('handover error', hoErr);
    const hoPlain = looksLikeReasonCode(hoErr) ? 'error' : staffSafeText(dmyText(hoErr || 'error'));
    return { state: 'landed', message: `Entry reached the sheet, but handovers did not save (${hoPlain}). Enter the handover again.`, kept: keptWholesale(res) };
  }

  if (it.action === 'saveProduction') {
    // Bug that showed tab_missing as “already in the sheet”: every failed production
    // used that line. Only use it when the error clearly means already recorded.
    if (/already_recorded|already recorded|Those numbers are already recorded/i.test(err)) {
      const raw = Array.isArray(res?.skipped) ? res.skipped : [];
      const named = productionSkippedPlain(it, raw);
      let msg = 'Not saved: these numbers are already in the sheet. Refresh, or tick Replace this day.';
      if (named.length) msg += ` (${named.join(', ')})`;
      return { state: 'rejected', message: msg, kept: named };
    }
    return { state: 'rejected', message: reasonText(err || note), kept: [] };
  }

  // Prefer a human note only when it is not a raw code (and strip any cell codes).
  if (note && !looksLikeReasonCode(note)) {
    const plain = staffSafeText(dmyText(note));
    if (plain) return { state: 'rejected', message: plain, kept: [] };
  }
  if (err && !looksLikeReasonCode(err)) {
    return { state: 'rejected', message: staffSafeText(dmyText(err)), kept: [] };
  }
  return { state: 'rejected', message: reasonText(err || note), kept: [] };
}

// ---- What the sheet said, in plain words (also used for fast-save `result`) ----
function summarize(it, res) {
  if (!res || !res.ok) {
    return refusedFromResult(it, res);
  }
  switch (it.action) {
    case 'saveProduction': {
      const kept = (res.skipped || []).map(String);
      const nWrite = (res.written || []).length;
      let message = nWrite ? `${nWrite} number(s) saved for ${dmy(it.date)}.` : `Nothing new saved for ${dmy(it.date)}.`;
      // Kept lines are filled in after a sheet re-read (productionKeptNames) when possible.
      if (kept.length) message += ` ${kept.length} number${kept.length === 1 ? '' : 's'} not saved.`;
      return { state: 'landed', message, kept };
    }
    case 'saveDispatchCount':
      return { state: 'landed', message: `${res.type === 'correction' ? 'Correction saved' : 'Count saved'} for ${dmy(res.date || it.date)} by ${res.name || it.meta.who || ''}.`, kept: [] };
    case 'saveExpense':
      return { state: 'landed', message: `${res.rows} expense row(s) saved for ${dmy(it.date)}.` + ((res.incomplete || []).length ? ` ${(res.incomplete || []).length} need an Amount or Paid from.` : ''), kept: [] };
    case 'saveExpenseEdit': {
      const n = res.changes != null ? res.changes : res.rows;
      return { state: 'landed', message: `Saved ${n} change(s) for ${dmy(it.date)}.`, kept: [] };
    }
    case 'saveEntryWithHandovers':
    case 'saveStJohnEntry': {
      const wh = res.wholesale || {};
      const sentBackNote = sentBackAllMessage(wh);
      if (sentBackNote) {
        return { state: 'landed', message: sentBackNote, kept: keptWholesale(res) };
      }
      const kept = keptWholesale(res);
      const parts = [];
      const nWrite = (wh.written || []).length;
      if (nWrite) parts.push(`${nWrite} item(s) saved for ${dmy(it.date)}`);
      const ho = res.handovers || {};
      if ((ho.saved || []).length) parts.push(`${ho.saved.length} handover(s) logged`);
      if ((ho.alreadySaved || []).length) parts.push(`${ho.alreadySaved.length} handover(s) already logged`);
      if (kept.length) parts.push(`${kept.length} kept: the sheet already had a number (${kept.slice(0, 8).join(', ')})`);
      (wh.notes || []).forEach((n) => parts.push(dmyText(n)));
      if (!parts.length) parts.push(`Saved for ${dmy(it.date)}`);
      return { state: 'landed', message: parts.join(' · ') + '.', kept };
    }
    default:
      return { state: 'landed', message: 'Saved.', kept: [] };
  }
}

async function applyProductionKeptMessage(it, sum) {
  if (!(it.action === 'saveProduction' && sum.kept && sum.kept.length && sum.state === 'landed')) return sum;
  const lines = await productionKeptNames(it, sum.kept);
  if (lines.length) {
    const keptText = formatProductionKept(lines);
    const nWrite = (sum.message.match(/^(\d+) number/) || [])[1];
    const prefix = nWrite
      ? `${nWrite} number(s) saved for ${dmy(it.date)}. `
      : '';
    sum.message = prefix + keptText;
    sum.kept = lines.map((x) => x.label);
    sum.keptNames = sum.kept;
  }
  return sum;
}

async function messageFromFast(it, entry) {
  const hasResult = entry && Object.prototype.hasOwnProperty.call(entry, 'result') && entry.result != null;
  if (hasResult) {
    let sum = summarize(it, entry.result);
    sum = await applyProductionKeptMessage(it, sum);
    if (entry.sync === 'refused') {
      sum = await finalizeSummarize(it, entry.result, sum);
      // Default refused → rejected. Only expense-edit lost-reply reconciliation may land/check.
      const reconciled = it.action === 'saveExpenseEdit' && it.unconfirmedSend
        && (sum.state === 'landed' || sum.state === 'check');
      return {
        state: reconciled ? sum.state : 'rejected',
        message: sum.message || reasonText(entry.reason),
        kept: sum.kept || []
      };
    }
    if (entry.sync === 'needs_check') {
      // One short line only — do not append a second "Ask Masa…" sentence.
      return { state: 'needs_check', message: '', kept: sum.kept || [] };
    }
    return { state: 'landed', message: sum.message, kept: sum.kept || [] };
  }
  // Older server: no result field — fall back to reason / short labels.
  if (entry.sync === 'refused') {
    const fakeRes = { ok: false, error: entry.reason };
    let sum = { state: 'rejected', message: reasonText(entry.reason), kept: [] };
    sum = await finalizeSummarize(it, fakeRes, sum);
    const reconciled = it.action === 'saveExpenseEdit' && it.unconfirmedSend
      && (sum.state === 'landed' || sum.state === 'check');
    return { state: reconciled ? sum.state : 'rejected', message: sum.message, kept: sum.kept || [] };
  }
  if (entry.sync === 'needs_check') return { state: 'needs_check', message: '', kept: [] };
  return { state: 'landed', message: '', kept: [] };
}

async function applyFastEntry(it, entry) {
  const sync = entry && entry.sync;
  if (sync === 'pending' || (entry && entry.saved === true && (sync === 'pending' || !sync))) {
    return update(it.id, {
      state: 'accepted',
      message: '',
      sync: 'pending',
      duplicate: !!entry.duplicate,
      nextPollAt: Date.now() + pollDelay(it, true),
      unknownTries: 0
    });
  }
  if (sync === 'unknown') {
    // Phone thinks the server had it; status says it does not. Confirm a few times, then stop
    // auto-send and ask staff to check. Manual Send again re-POSTs the same entry_id only
    // (cannot create a second id; cannot silently drop the save).
    const tries = (it.unknownTries || 0) + 1;
    if (tries < UNKNOWN_BEFORE_CHECK) {
      return update(it.id, {
        state: 'accepted',
        sync: 'pending',
        unknownTries: tries,
        nextPollAt: Date.now() + pollDelay({ pollTries: tries }, false),
        message: ''
      });
    }
    return update(it.id, {
      state: 'check',
      sync: 'unknown',
      unknownTries: tries,
      muted: false,
      nextPollAt: 0,
      message: 'Not on the server. Check the books, then tap Send again if needed.'
    });
  }
  if (sync === 'synced' || sync === 'checked') {
    const msg = await messageFromFast(it, entry);
    if (it.muted) {
      // Staff already OK'd the "Saved" line; drop quietly once the sheet has it.
      store(load().filter((x) => x.id !== it.id));
      return null;
    }
    return update(it.id, {
      state: 'landed',
      message: msg.message,
      kept: msg.kept,
      sync,
      duplicate: !!entry.duplicate,
      landedAt: malawiNowLabel(),
      nextPollAt: 0,
      unknownTries: 0,
      muted: false,
      unconfirmedSend: false
    });
  }
  if (sync === 'refused') {
    const msg = await messageFromFast(it, entry);
    const st = msg.state === 'landed' || msg.state === 'check' ? msg.state : 'rejected';
    return update(it.id, {
      state: st,
      message: msg.message,
      kept: msg.kept,
      sync: st === 'landed' ? 'synced' : (st === 'check' ? sync : sync),
      duplicate: !!entry.duplicate,
      landedAt: st === 'landed' ? malawiNowLabel() : undefined,
      nextPollAt: 0,
      unconfirmedSend: false,
      unknownTries: 0,
      muted: false // show again even if OK hid it while pending
    });
  }
  if (sync === 'needs_check') {
    const msg = await messageFromFast(it, entry);
    return update(it.id, {
      state: 'needs_check',
      message: msg.message,
      sync,
      duplicate: !!entry.duplicate,
      nextPollAt: 0,
      unknownTries: 0,
      muted: false
    });
  }
  if (entry && entry.saved === true) {
    return update(it.id, {
      state: 'accepted',
      message: '',
      sync: sync || 'pending',
      nextPollAt: Date.now() + pollDelay(it, true),
      unknownTries: 0
    });
  }
  return update(it.id, {
    state: 'rejected',
    message: reasonText(entry && entry.error),
    nextPollAt: 0,
    muted: false
  });
}

/**
 * Status poll spacing for accepted (pending) fast saves.
 * First follow at 3s, then 6s / 12s / 24s / 30s cap — often enough that a server
 * restart of entries pending 3+ minutes is seen on a later /api/status (no /api/retry).
 */
export function pollDelay(it, first) {
  const n = first ? 0 : (it.pollTries || it.unknownTries || 0);
  return Math.min(3000 * Math.pow(2, n), 30000);
}

// ---- Sheet busy (save-fix) ----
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
        const list = load();
        const it = list
          .filter((x) => x.state === 'waiting')
          .sort((a, b) => a.createdAt - b.createdAt)
          .find((x) => !blockedByEarlier(x, list));
        if (!it) break;
        if (looksOffline() || !isValidPin(getPin())) break;
        const route = it.route === 'fast' ? 'fast' : 'script';
        if (!it.route) update(it.id, { route: 'script' });
        update(it.id, { state: 'sending', attempts: (it.attempts || 0) + 1 });
        let res;
        try {
          res = await callWrite(it.action, it.payload, { isWrite: true, saveId: it.saveId || it.id, route });
        } catch (err) {
          if (err && err.notSent) { update(it.id, { state: 'waiting' }); scheduleBackoff(); break; }
          // Reply lost after the request may have left the phone — keep the same id for resend.
          if (route === 'fast' || serverSaveOnce()) {
            update(it.id, { state: 'waiting', message: '', unconfirmedSend: true });
            scheduleBackoff();
            break;
          }
          update(it.id, { state: 'check', message: 'Weak internet: the phone did not hear back. Check the sheet before saving again.' });
          break;
        }
        // Keep unconfirmedSend on this reply so a conflict can be reconciled, then clear below.
        const pendingConfirm = !!it.unconfirmedSend;
        if (res && res.error === 'wrong_pin') { update(it.id, { state: 'waiting', message: 'Waiting for the Family PIN.', unconfirmedSend: pendingConfirm }); break; }
        if (res && res.error === 'locked') {
          // Server: 429 + { error: 'locked', retry_after_s: 600 } (10 min). Keep save queued.
          const waitS = Math.max(1, Number(res.retry_after_s) || 600);
          const mins = Math.max(1, Math.ceil(waitS / 60));
          const lockMsg = mins === 10 ? LOCKOUT_MESSAGE : `Wrong PIN too many times. Wait ${mins} min.`;
          update(it.id, { state: 'waiting', message: lockMsg });
          backoffMs = waitS * 1000;
          nextTry = Date.now() + backoffMs;
          registerSync();
          break;
        }
        if (route === 'fast') {
          if (res && res.ok === false && (res.error === 'unavailable' || res.error === 'bad_request')) {
            if (res.error === 'bad_request') {
              update(it.id, { state: 'rejected', message: 'Could not send this save.', muted: false });
              continue;
            }
            update(it.id, { state: 'waiting', message: 'Server busy. Trying again by itself.' });
            scheduleBackoff();
            break;
          }
          await applyFastEntry(it, res);
          backoffMs = 0;
          nextTry = 0;
          continue;
        }
        if (res && res.retryLater) { update(it.id, { state: 'waiting' }); scheduleBackoff(); break; }
        if (isBusyAnswer(res)) {
          const tries = (it.busyTries || 0) + 1;
          if (tries >= BUSY_MAX_TRIES) {
            update(it.id, { state: 'check', busyTries: tries, message: 'The sheet stayed busy. Look at the sheet, then tap Send again if it is not there.' });
            continue;
          }
          const patch = { state: 'waiting', busyTries: tries, message: 'The sheet was busy. Trying again by itself.' };
          if (res.saveOnce && res.duplicate) patch.saveId = newId();
          update(it.id, patch);
          scheduleBackoff();
          break;
        }
        if (res && res.checkSheet) { update(it.id, { state: 'check', message: dmyText(res.error || 'Check the sheet before saving again.'), unconfirmedSend: false }); continue; }
        if (res && res.saveOnce) { try { localStorage.removeItem(NO_SAVE_ONCE_KEY); } catch (e) {} }
        else if (res && res.ok === true) { try { localStorage.setItem(NO_SAVE_ONCE_KEY, '1'); } catch (e) {} }
        // Use the in-memory item (still has unconfirmedSend) for conflict reconciliation.
        const forSum = pendingConfirm ? { ...it, unconfirmedSend: true } : it;
        let sum = summarize(forSum, res);
        sum = await applyProductionKeptMessage(forSum, sum);
        sum = await finalizeSummarize(forSum, res, sum);
        update(it.id, {
          state: sum.state,
          message: sum.message,
          kept: sum.keptNames || sum.kept,
          landedAt: sum.state === 'landed' ? malawiNowLabel() : undefined,
          duplicate: !!res.duplicate,
          unconfirmedSend: false
        });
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
  const due = load().filter((x) =>
    x.state === 'accepted'
    && x.route === 'fast'
    && (opts.force || !x.nextPollAt || x.nextPollAt <= now)
  );
  if (!due.length) return;

  // Batch up to 20 ids per /api/status call (read-only; no full body resend).
  for (let i = 0; i < due.length; i += 20) {
    const batch = due.slice(i, i + 20);
    let res;
    try {
      res = await callFastStatus(batch.map((x) => x.saveId || x.id));
    } catch (err) {
      if (err && err.notSent) break;
      batch.forEach((it) => {
        update(it.id, {
          pollTries: (it.pollTries || 0) + 1,
          nextPollAt: Date.now() + pollDelay(it, false)
        });
      });
      continue;
    }
    if (res && res.error === 'wrong_pin') {
      batch.forEach((it) => update(it.id, { message: 'Waiting for the Family PIN.' }));
      break;
    }
    if (res && res.error === 'locked') {
      const waitS = Math.max(1, Number(res.retry_after_s) || 600);
      const mins = Math.max(1, Math.ceil(waitS / 60));
      const lockMsg = mins === 10 ? LOCKOUT_MESSAGE : `Wrong PIN too many times. Wait ${mins} min.`;
      batch.forEach((it) => update(it.id, {
        message: lockMsg,
        nextPollAt: Date.now() + waitS * 1000
      }));
      break;
    }
    if (res && res.ok === false) {
      batch.forEach((it) => update(it.id, {
        pollTries: (it.pollTries || 0) + 1,
        nextPollAt: Date.now() + pollDelay(it, false)
      }));
      continue;
    }
    const byId = new Map((res.entries || []).map((e) => [e.entry_id, e]));
    for (const it of batch) {
      const entry = byId.get(it.saveId || it.id) || { entry_id: it.saveId || it.id, sync: 'unknown', result: null };
      const before = it.sync;
      await applyFastEntry(it, entry);
      const after = getItem(it.id);
      if (after && after.state === 'accepted' && after.sync !== 'unknown') {
        const tries = (it.pollTries || 0) + (after.sync === before ? 1 : 0);
        update(it.id, {
          pollTries: tries,
          nextPollAt: Date.now() + pollDelay({ pollTries: tries }, false)
        });
      }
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

/** After a lost reply / soft failure: first retry in 3s (same save id), then double up to 5 min. */
function scheduleBackoff() {
  backoffMs = Math.min(backoffMs ? backoffMs * 2 : 3000, 5 * 60000);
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

function skippedShiftKeys(skipped) {
  const keys = new Set();
  (skipped || []).forEach((tok) => {
    const t = String(tok || '').trim();
    const m = /^(.*?)[|\s]+(day|night)$/i.exec(t);
    if (m) keys.add(`${m[1].trim().toLowerCase()}|${m[2].toLowerCase()}`);
  });
  return keys;
}

/**
 * Production kept cells: compare the typed payload with a fresh sheet read.
 * Only cells listed in `skipped` (script skips cells that already hold a number).
 * Returns { kind, label, sheet, typed } for plain staff wording (no cell codes).
 */
async function productionKeptNames(it, skipped) {
  try {
    const data = await callApi('readProduction', { date: it.date }, { isWrite: false });
    if (!data || !data.ok) return [];
    const want = skippedShiftKeys(skipped);
    const out = [];
    const check = (list, rows) => (list || []).forEach((q) => {
      const r = (rows || []).find((x) => x.name === q.name);
      if (!r) return;
      ['day', 'night'].forEach((s) => {
        if (q[s] === '' || q[s] == null) return;
        if (want.size && !want.has(`${String(q.name).toLowerCase()}|${s}`)) return;
        const sheet = r[s] == null || r[s] === '' ? null : Number(r[s]);
        if (sheet === Number(q[s])) return;
        out.push({
          kind: sheet == null ? 'blank' : 'already',
          label: `${q.name} ${s === 'day' ? 'Day' : 'Night'}`,
          sheet,
          typed: q[s]
        });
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
      try { await flushOutbox({ force: true }); } catch (err) {}
      try { e.ports && e.ports[0] && e.ports[0].postMessage({ type: 'outbox-sync-done', waiting: waitingCount() }); } catch (err) {}
    });
  }
  onOutboxChange(() => registerSync());
  registerSync();
  flushOutbox({ force: true });
}
