/**
 * Local fakes of Apps Script writes and the fast-save POST /api/save contract.
 * Never pointed at live URLs. Made-up data only.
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

export function createScriptFake(opts = {}) {
  const state = {
    applied: new Map(), // saveId -> result
    calls: [],
    dropReply: false,
    busyOnce: false,
    pin: opts.pin || '123456',
    failPin: false
  };

  const server = http.createServer(async (req, res) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type'
      });
      return res.end();
    }
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method' });
    let data;
    try { data = await readBody(req); } catch (e) { return json(res, 400, { ok: false, error: 'bad_json' }); }
    state.calls.push({ ...data, at: Date.now() });
    if (state.dropReply) {
      res.destroy();
      return;
    }
    if (state.failPin || data.pin !== state.pin) {
      return json(res, 200, { ok: false, error: 'wrong_pin' });
    }
    if (state.busyOnce) {
      state.busyOnce = false;
      return json(res, 200, { ok: false, error: 'Lock timeout — another process was holding the lock' });
    }
    const { action, payload, saveId } = data;
    if (saveId && state.applied.has(saveId)) {
      return json(res, 200, { ...state.applied.get(saveId), saveOnce: true, saveId, duplicate: true });
    }
    const result = scriptResult(action, payload);
    if (saveId) state.applied.set(saveId, result);
    return json(res, 200, { ...result, saveOnce: true, saveId });
  });

  return { server, state, listen: listen(server) };
}

function scriptResult(action, payload) {
  switch (action) {
    case 'saveEntryWithHandovers':
      return { ok: true, wholesale: { written: ['Baguma'], skipped: [], notes: [] }, handovers: { saved: [], alreadySaved: [] } };
    case 'saveStJohnEntry':
      return { ok: true, wholesale: { written: ['Baguma'], skipped: [], notes: [] } };
    case 'saveExpense':
      return { ok: true, rows: Array.isArray(payload?.expenses) ? payload.expenses.length : 1, incomplete: [] };
    case 'saveExpenseEdit':
      return { ok: true, rows: 1 };
    case 'saveProduction':
      return { ok: true, written: ['Baguma|day'], skipped: [] };
    case 'saveDispatchCount':
      return { ok: true, type: 'count', date: payload?.date, name: payload?.who || 'Test' };
    default:
      return { ok: false, error: `unknown ${action}` };
  }
}

export function createFastFake(opts = {}) {
  const state = {
    entries: new Map(), // entry_id -> { sync, reason, body, received }
    calls: [],
    pin: opts.pin || '123456',
    fails: 0,
    lockedUntil: 0,
    dropReply: false,
    unavailable: false,
    autoSyncMs: opts.autoSyncMs == null ? 30 : opts.autoSyncMs,
    forceSync: null, // set sync status for next insert
    forceReason: null
  };

  const server = http.createServer(async (req, res) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type'
      });
      return res.end();
    }
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method !== 'POST' || url.pathname !== '/api/save') {
      return json(res, 404, { ok: false, error: 'not_found' });
    }
    let data;
    try { data = await readBody(req); } catch (e) { return json(res, 400, { ok: false, error: 'bad_json' }); }
    state.calls.push({ ...data, at: Date.now() });
    if (state.dropReply) {
      res.destroy();
      return;
    }
    if (state.unavailable) return json(res, 503, { ok: false, error: 'unavailable' });

    const now = Date.now();
    if (state.lockedUntil > now) {
      return json(res, 429, {
        ok: false,
        error: 'locked',
        retry_after_s: Math.ceil((state.lockedUntil - now) / 1000)
      }, { retry_after_s: Math.ceil((state.lockedUntil - now) / 1000) });
    }

    if (typeof data.pin !== 'string' || !data.pin) {
      return json(res, 400, { ok: false, error: 'bad_request' });
    }
    if (data.pin !== state.pin) {
      state.fails += 1;
      if (state.fails >= 5) {
        state.lockedUntil = now + 10 * 60 * 1000;
        state.fails = 0;
        return json(res, 429, { ok: false, error: 'locked', retry_after_s: 600 }, { retry_after_s: 600 });
      }
      return json(res, 401, { ok: false, error: 'bad_pin' });
    }
    state.fails = 0;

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
    } else {
      const sync = state.forceSync || 'pending';
      const reason = state.forceReason || null;
      row = {
        entry_id: entryId,
        action,
        payload,
        sync,
        reason,
        received: Date.now()
      };
      state.entries.set(entryId, row);
      state.forceSync = null;
      state.forceReason = null;
      if (sync === 'pending' && state.autoSyncMs >= 0) {
        setTimeout(() => {
          const cur = state.entries.get(entryId);
          if (cur && cur.sync === 'pending') cur.sync = 'synced';
        }, state.autoSyncMs);
      }
    }

    return json(res, 200, {
      ok: true,
      saved: true,
      entry_id: entryId,
      duplicate,
      sync: row.sync,
      balance_ready: row.sync === 'synced',
      balance_mk: row.sync === 'synced' ? 1000 : null,
      available_cash_mk: null,
      deficit_mk: null,
      reason: row.reason,
      server_ms: 1
    });
  });

  return { server, state, listen: listen(server) };
}

function listen(server) {
  return () => new Promise((resolve, reject) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve(`http://127.0.0.1:${port}`);
    });
    server.on('error', reject);
  });
}

export function closeServer(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}
