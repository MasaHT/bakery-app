/**
 * Local fakes of Apps Script writes and the fast-save contract
 * (POST /api/save + POST /api/status with result). Made-up data only.
 */
import http from 'node:http';

const WRITE_ACTIONS = new Set([
  'saveEntryWithHandovers',
  'saveStJohnEntry',
  'saveExpense',
  'saveExpenseEdit',
  'saveProduction',
  'saveDispatchCount'
]);

const ENTRY_RE = /^[A-Za-z0-9_-]{8,80}$/;

function json(res, status, body, extra = {}) {
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type'
  };
  if (extra.retry_after_s) headers['Retry-After'] = String(extra.retry_after_s);
  res.writeHead(status, headers);
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text ? JSON.parse(text) : {});
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

function corsOptions(res) {
  res.writeHead(204, {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type'
  });
  res.end();
}

function expenseEditConflictBody(payload, saveId) {
  const rows = Array.isArray(payload?.rows) ? payload.rows : [];
  const conflicts = rows
    .filter((r) => r && (r.op === 'update' || r.op === 'add' || r.op === 'remove'))
    .map((r, i) => {
      if (r.op === 'remove') return { cell: `R${i + 1}`, now: 'not in the expense list any more' };
      const label = `${r.use ? r.use + ': ' : ''}${r.category === 'Other' ? (r.name || 'Other') : (r.category || 'No category')}`;
      return { cell: `T${18 + i}`, now: `${label} ${r.amount}` };
    });
  return {
    ok: false,
    error: 'conflict',
    note: 'Someone changed these expenses after you opened them (T18). Nothing was saved.',
    conflicts,
    action: 'saveExpenseEdit',
    saveOnce: true,
    saveId
  };
}


/** Made-up read replies in the Apps Script shapes (no real bakery data). */
export function readResult(action, payload = {}) {
  const date = payload?.date || '2026-12-20';
  switch (action) {
    case 'ping':
      return { ok: true, server_ms: 1 };
    case 'dateHasEntries':
      return { hasEntries: true, date, shop: payload?.shop || 'Town', morning: { Baguma: { qty: 10, src: 'forum' } }, afternoon: {}, stock: {} };
    case 'readReportSummary':
      return { ok: true, kind: 'summary', date, summary: { sales: 1000 }, forceSeen: payload?.force === true };
    case 'readReportFull':
      return { ok: true, date, shops: [], forceSeen: payload?.force === true };
    case 'readProduction':
      return { ok: true, date, rows: [{ name: 'Baguma', day: 10, night: null }], writable: true };
    case 'readDispatch':
      return { ok: true, date, layoutOk: true, problems: [], writable: true, products: [] };
    case 'loadExpensesForEdit':
      return { ok: true, date, editable: true, rows: [] };
    default:
      return { ok: false, error: `unknown ${action}` };
  }
}

export function createScriptFake(opts = {}) {
  const state = {
    applied: new Map(),
    calls: [],
    dropReply: false,
    busyOnce: false,
    pin: opts.pin || '123456',
    failPin: false,
    dropReads: 0,
    // Simulate Apps Script re-checking sig on resend after a lost reply (returns conflict).
    expenseEditConflictOnReplay: false,
    // When true, conflict.now amounts differ from the payload (another phone changed them).
    expenseEditConflictMismatch: false
  };

  const server = http.createServer(async (req, res) => {
    if (req.method === 'OPTIONS') return corsOptions(res);
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method' });
    let data;
    try { data = await readBody(req); } catch (e) { return json(res, 400, { ok: false, error: 'bad_json' }); }
    state.calls.push({ ...data, at: Date.now() });
    if (state.failPin || data.pin !== state.pin) {
      return json(res, 200, { ok: false, error: 'wrong_pin' });
    }
    if (!WRITE_ACTIONS.has(data.action)) {
      if (state.dropReads > 0) { state.dropReads -= 1; res.destroy(); return; }
      return json(res, 200, readResult(data.action, data.payload));
    }
    if (state.busyOnce) {
      state.busyOnce = false;
      return json(res, 200, { ok: false, error: 'Lock timeout — another process was holding the lock' });
    }
    const { action, payload, saveId } = data;
    if (saveId && state.applied.has(saveId)) {
      let body;
      if (action === 'saveExpenseEdit' && state.expenseEditConflictOnReplay) {
        body = expenseEditConflictBody(payload, saveId);
        if (state.expenseEditConflictMismatch) {
          body.conflicts = (body.conflicts || []).map((c) => (
            /not in the expense list/i.test(c.now) ? c : { ...c, now: c.now.replace(/(\d+)(\s*)$/, (_, n) => `${Number(n) + 99}$2`) }
          ));
        }
      } else {
        body = { ...state.applied.get(saveId), saveOnce: true, saveId, duplicate: true };
      }
      if (state.dropReply) { res.destroy(); return; }
      return json(res, 200, body);
    }
    const result = scriptResult(action, payload);
    if (saveId) state.applied.set(saveId, result);
    // Apply first, then drop — same as a real lost reply after the sheet wrote.
    if (state.dropReply) { res.destroy(); return; }
    return json(res, 200, { ...result, saveOnce: true, saveId });
  });

  return { server, state, listen: listen(server) };
}

export function scriptResult(action, payload) {
  switch (action) {
    case 'saveEntryWithHandovers':
      return {
        ok: true,
        wholesale: { written: ['Baguma'], skipped: [], notes: [] },
        handovers: { saved: [], alreadySaved: [] }
      };
    case 'saveStJohnEntry':
      return { ok: true, wholesale: { written: ['Baguma'], skipped: [], notes: [] } };
    case 'saveExpense':
      return { ok: true, rows: Array.isArray(payload?.expenses) ? payload.expenses.length : 1, incomplete: [] };
    case 'saveExpenseEdit':
      return { ok: true, changes: Array.isArray(payload?.rows) ? payload.rows.length : 1, rows: Array.isArray(payload?.rows) ? payload.rows.length : 1 };
    case 'saveProduction':
      return { ok: true, written: ['Baguma|day'], skipped: [] };
    case 'saveDispatchCount':
      return { ok: true, type: payload?.correction ? 'correction' : 'count', date: payload?.date, name: payload?.who || 'Test' };
    default:
      return { ok: false, error: `unknown ${action}` };
  }
}

/** Same wording the live mock / Apps Script path uses for Sent back All refused (Wholesale only). */
export function sentBackAllRefusedResult(products = ['Baguma']) {
  return {
    ok: true,
    wholesale: {
      written: [],
      skipped: [{ field: 'sentBack' }],
      notes: [`All not saved: Stock left is already in the sheet for ${products.join(', ')}. Use Replace this day.`]
    },
    handovers: { saved: [], alreadySaved: [] },
    entry: { ok: true, rows: 0 }
  };
}

/** Expense refusal staff see today (Fix and resend path). */
export function expenseInvalidRowsResult(detail = '1 (positive amount)') {
  return { ok: false, error: `Invalid expense rows: ${detail}` };
}

/** Production blanks-only refusal when the sheet already has numbers. */
export function productionAlreadyRecordedResult(skipped = ['Baguma|day']) {
  return {
    ok: false,
    error: 'Those numbers are already recorded. Tick Replace this day to overwrite.',
    skipped
  };
}

/** Dispatch count refusal when the day is already counted. */
export function dispatchAlreadyCountedResult(name = 'Pascal') {
  return { ok: false, error: `This day is already counted by ${name}.` };
}

/** Fast-save server shape: missing month tab (805e77b). */
export function tabMissingResult(tab = 'JAN SALES', action = 'saveProduction') {
  return {
    ok: false,
    error: 'tab_missing',
    note: `${tab} was not found. Nothing was written.`,
    tab,
    action
  };
}

/** Fast-save server shape: stale expense edit (805e77b). */
export function expenseEditConflictResult() {
  return {
    ok: false,
    error: 'conflict',
    note: 'Someone changed these expenses after you opened them (BB88).',
    conflicts: [{ cell: 'BB88', field: 'amount' }],
    action: 'saveExpenseEdit'
  };
}

/**
 * Production success with some cells kept.
 * Real script skips only cells that already hold a number — never a blank.
 */
export function productionKeptResult(written = ['Baguma|night'], skipped = ['Baguma|day']) {
  return { ok: true, written, skipped };
}

function entryPayload(row) {
  return {
    entry_id: row.entry_id,
    sync: row.sync,
    reason: row.reason,
    result: row.sync === 'pending' ? null : row.result,
    balance_ready: row.sync === 'synced' && row.balance_mk != null,
    balance_mk: row.balance_mk,
    available_cash_mk: row.available_cash_mk,
    deficit_mk: row.deficit_mk
  };
}

function takePin(state, data, res) {
  const now = Date.now();
  if (state.lockedUntil > now) {
    const retry = Math.ceil((state.lockedUntil - now) / 1000);
    json(res, 429, { ok: false, error: 'locked', retry_after_s: retry }, { retry_after_s: retry });
    return false;
  }
  if (typeof data.pin !== 'string' || !data.pin) {
    json(res, 400, { ok: false, error: 'bad_request' });
    return false;
  }
  if (data.pin !== state.pin) {
    state.fails += 1;
    if (state.fails >= 5) {
      state.lockedUntil = now + 10 * 60 * 1000;
      state.fails = 0;
      json(res, 429, { ok: false, error: 'locked', retry_after_s: 600 }, { retry_after_s: 600 });
      return false;
    }
    json(res, 401, { ok: false, error: 'bad_pin' });
    return false;
  }
  state.fails = 0;
  return true;
}

export function createFastFake(opts = {}) {
  const state = {
    entries: new Map(),
    calls: [],
    statusCalls: [],
    readCalls: [],
    readUnavailable: false,
    dropReads: 0,
    readDelayMs: 0,
    pin: opts.pin || '123456',
    fails: 0,
    lockedUntil: 0,
    dropReply: false,
    dropStatusReply: false,
    unavailable: false,
    autoSyncMs: opts.autoSyncMs == null ? 30 : opts.autoSyncMs,
    forceSync: null,
    forceReason: null,
    forceResult: null,
    omitResult: false, // older-server mode: no result field
    expenseEditConflictOnReplay: false,
    expenseEditConflictMismatch: false
  };

  function finishRow(row) {
    if (row.sync !== 'pending') return;
    if (state.forceSync === 'hold') return;
    row.sync = 'synced';
    row.reason = null;
    if (!state.omitResult) {
      row.result = row.result || scriptResult(row.action, row.payload);
    }
    row.balance_mk = 1000;
    row.available_cash_mk = null;
    row.deficit_mk = null;
  }

  const server = http.createServer(async (req, res) => {
    if (req.method === 'OPTIONS') return corsOptions(res);
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method' });

    let data;
    try { data = await readBody(req); } catch (e) { return json(res, 400, { ok: false, error: 'bad_json' }); }

    if (url.pathname === '/api/status') {
      state.statusCalls.push({ ...data, at: Date.now() });
      if (state.dropStatusReply) { res.destroy(); return; }
      if (state.unavailable) return json(res, 503, { ok: false, error: 'unavailable' });
      if (!takePin(state, data, res)) return;
      const ids = Array.isArray(data.entry_ids) ? data.entry_ids.slice(0, 20) : null;
      if (!ids || !ids.length || ids.some((id) => !ENTRY_RE.test(String(id || '')))) {
        return json(res, 400, { ok: false, error: 'bad_request' });
      }
      const entries = ids.map((id) => {
        const row = state.entries.get(id);
        if (!row) {
          return {
            entry_id: id,
            sync: 'unknown',
            reason: null,
            result: null,
            balance_ready: false,
            balance_mk: null,
            available_cash_mk: null,
            deficit_mk: null
          };
        }
        const out = entryPayload(row);
        if (state.omitResult) delete out.result;
        return out;
      });
      return json(res, 200, { ok: true, entries, server_ms: 1 });
    }

    if (url.pathname === '/api/read') {
      state.readCalls.push({ ...data, at: Date.now() });
      if (state.readUnavailable) return json(res, 503, { ok: false, error: 'unavailable' });
      if (state.dropReads > 0) { state.dropReads -= 1; res.destroy(); return; }
      if (!takePin(state, data, res)) return;
      if (state.readDelayMs) await new Promise((r) => setTimeout(r, state.readDelayMs));
      return json(res, 200, readResult(data.action, data.payload));
    }

    if (url.pathname !== '/api/save') {
      return json(res, 404, { ok: false, error: 'not_found' });
    }

    state.calls.push({ ...data, at: Date.now() });
    if (state.unavailable) return json(res, 503, { ok: false, error: 'unavailable' });
    if (!takePin(state, data, res)) return;

    const entryId = data.entry_id || data.saveId;
    const action = data.action;
    if (!ENTRY_RE.test(String(entryId || '')) || !WRITE_ACTIONS.has(action)) {
      return json(res, 400, { ok: false, error: 'bad_request' });
    }
    const payload = data.payload;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return json(res, 400, { ok: false, error: 'bad_request' });
    }
    const date = data.date || payload.date;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || ''))) {
      return json(res, 400, { ok: false, error: 'bad_request' });
    }

    let duplicate = false;
    let row = state.entries.get(entryId);
    if (row) {
      duplicate = true;
      if (action === 'saveExpenseEdit' && state.expenseEditConflictOnReplay) {
        const body = expenseEditConflictBody(payload, entryId);
        if (state.expenseEditConflictMismatch) {
          body.conflicts = (body.conflicts || []).map((c) => (
            /not in the expense list/i.test(c.now) ? c : { ...c, now: c.now.replace(/(\d+)(\s*)$/, (_, n) => `${Number(n) + 99}$2`) }
          ));
        }
        row.sync = 'refused';
        row.reason = 'conflict';
        row.result = body;
      }
    } else {
      const sync = state.forceSync && state.forceSync !== 'hold' ? state.forceSync : 'pending';
      const reason = state.forceReason || null;
      let result = null;
      if (sync !== 'pending') {
        result = state.forceResult != null ? state.forceResult : (
          sync === 'refused'
            ? { ok: false, error: reason || 'refused' }
            : scriptResult(action, payload)
        );
      }
      row = {
        entry_id: entryId,
        action,
        payload,
        sync,
        reason,
        result: state.omitResult ? undefined : result,
        balance_mk: sync === 'synced' ? 1000 : null,
        available_cash_mk: null,
        deficit_mk: null,
        received: Date.now()
      };
      state.entries.set(entryId, row);
      const forced = state.forceSync;
      state.forceSync = null;
      state.forceReason = null;
      state.forceResult = null;
      if (sync === 'pending' && state.autoSyncMs >= 0 && forced !== 'hold') {
        setTimeout(() => {
          const cur = state.entries.get(entryId);
          if (cur) finishRow(cur);
        }, state.autoSyncMs);
      }
    }

    const body = {
      ok: true,
      saved: true,
      entry_id: entryId,
      duplicate,
      sync: row.sync,
      balance_ready: row.sync === 'synced' && row.balance_mk != null,
      balance_mk: row.balance_mk,
      available_cash_mk: row.available_cash_mk,
      deficit_mk: row.deficit_mk,
      reason: row.reason,
      result: row.sync === 'pending' ? null : (state.omitResult ? undefined : row.result),
      server_ms: 1
    };
    if (state.omitResult) delete body.result;
    // Apply/store first, then drop — same as a real lost reply after the server wrote.
    if (state.dropReply) { res.destroy(); return; }
    return json(res, 200, body);
  });

  return {
    server,
    state,
    finishRow: (id) => {
      const row = state.entries.get(id);
      if (row) finishRow(row);
    },
    listen: listen(server)
  };
}

function listen(server) {
  return () => new Promise((resolve, reject) => {
    server.listen(0, '127.0.0.1', () => {
      resolve(`http://127.0.0.1:${server.address().port}`);
    });
    server.on('error', reject);
  });
}

export function closeServer(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}
