import {
  PRODUCTION_NAMES,
  PRODUCTION_DEFAULTS,
  PRODUCTION_MIN_DATE,
  PRODUCTION_MAX_DATE,
  DISPLAY_NAMES
} from '../config.js';
import { callApi, malawiToday, dmy, dmyText, getLastRead, saveLastRead } from '../api.js';
import { queueSave, pendingFor, onOutboxChange, allItems, waitingText, statusLine } from '../outbox.js';
import { esc, kw, num, setupDateControl, renderDayWarnings, notifySaved, clearSaveToast } from '../app.js';

function displayName(n) {
  return DISPLAY_NAMES[n] || n;
}

function priceLabel(n) {
  return n == null || !isFinite(n) ? 'no price' : 'K' + Number(n).toLocaleString('en-US', { maximumFractionDigits: 2 });
}

export async function mount(panel) {
  const today = malawiToday();
  const initialDate = today >= PRODUCTION_MIN_DATE && today <= PRODUCTION_MAX_DATE ? today : PRODUCTION_MAX_DATE;

  panel.innerHTML = `
    <h2>Production</h2>
    <div class="block">
      <label class="field-label" for="pr-date">Production date (Malawi)</label>
      <div class="date-ctrl">
        <div class="date-top">
          <input id="pr-date" type="date" min="${PRODUCTION_MIN_DATE}" max="${PRODUCTION_MAX_DATE}" value="${initialDate}" />
          <button type="button" id="pr-refresh" class="btn-refresh">↻ Refresh</button>
        </div>
        <div id="pr-date-chips" class="date-chips"></div>
      </div>
      <div id="pr-day-warnings"></div>
    </div>

    <p id="pr-status" class="note" role="status" aria-live="polite">Checking the sheet…</p>
    <p id="pr-source" class="note lastknown-note" hidden></p>

    <div id="pr-content">
      <form id="pr-form">
        <section class="card">
          <p class="note">Day and Night are entered on the same date. Night counts in the next day's Daily Report. Leave blank if not entered; enter 0 for zero.</p>
          <div class="pr-row pr-head"><span>Product</span><span>Day</span><span>Night</span></div>
          <div id="pr-rows"></div>
          <div class="add-product">
            <label class="sr-only" for="pr-add">Add product</label>
            <select id="pr-add"></select>
            <button id="pr-add-btn" type="button" aria-label="Add product">Add</button>
          </div>
        </section>

        <section id="pr-inputs-wrap" class="card" hidden>
          <h3>Inputs used</h3>
          <p id="pr-inputs-note" class="note"></p>
          <div class="pr-row pr-head"><span>Input</span><span>Day</span><span>Night</span></div>
          <div id="pr-inputs"></div>
          <p id="pr-inputs-total" class="pr-in-total"></p>
        </section>

        <label class="replace-day">
          <input id="pr-replace" type="checkbox" />
          <span><strong>Replace this day</strong>
            <small>Tick to unlock already-entered numbers for editing. Blank cells never clear existing numbers.</small>
          </span>
        </label>

        <button id="pr-save" class="save" type="submit">Save production</button>
        <p id="pr-save-msg" class="saved" role="status"></p>
        <p id="pr-save-err" class="form-hint" role="alert"></p>
      </form>

      <section id="pr-totals" class="card" aria-label="Month so far" style="margin-top:14px"></section>
    </div>
  `;

  const el = (id) => panel.querySelector('#pr-' + id);
  let prState = null;
  let prShown = [];
  let prLoadedDate = '';
  let prBusy = false;
  let prDirty = false;
  let prSeq = 0;
  let prSource = 'none'; // 'sheet' = just read; 'lastknown' = this phone's copy from earlier today; 'none' = nothing known
  let prPending = new Set(); // 'p|name|shift' or 'i|name|shift' boxes waiting on this phone
  let prLoading = false;

  setupDateControl(el('date'), el('date-chips'), { min: PRODUCTION_MIN_DATE, max: PRODUCTION_MAX_DATE });

  function updateWarnings() {
    el('day-warnings').innerHTML = renderDayWarnings(el('date').value, '');
  }

  function lockInputs() {
    if (!prState) return;
    const replace = el('replace').checked;
    el('rows').querySelectorAll('input').forEach((inp) => {
      const row = prState.rows.find((r) => r.name === inp.dataset.product);
      const hasVal = row && row[inp.dataset.shift] !== null;
      const pend = prPending.has('p|' + inp.dataset.product + '|' + inp.dataset.shift);
      inp.disabled = prBusy || !prState.writable || pend || (!replace && hasVal);
      inp.classList.toggle('is-pending-cell', pend);
    });
    const inpState = prState.inputs;
    el('inputs').querySelectorAll('input').forEach((inp) => {
      const row = inpState?.rows[+inp.dataset.input];
      const hasVal = row && row[inp.dataset.shift] !== null;
      const pend = row && prPending.has('i|' + row.name + '|' + inp.dataset.shift);
      inp.disabled = prBusy || !prState.writable || pend || !!inpState?.locked || !row?.writable || (!replace && hasVal);
      inp.classList.toggle('is-pending-cell', !!pend);
    });
    el('save').disabled = prBusy || !prState.writable;
    // Replace needs to know what the sheet had; with nothing known on this phone it stays off.
    el('replace').disabled = prBusy || prSource === 'none';
    if (prSource === 'none') el('replace').checked = false;
  }

  function calcInputs() {
    const inp = prState?.inputs;
    if (!inp || !inp.ok) return;
    let total = 0;
    let typedAny = false;
    let anyPrice = false;
    inp.rows.forEach((row, i) => {
      const valOf = (s) => {
        const input = el('inputs').querySelector(`input[data-input="${i}"][data-shift="${s}"]`);
        if (input && !input.disabled && input.value !== '' && isFinite(Number(input.value)) && Number(input.value) !== row[s]) {
          typedAny = true;
          return Number(input.value);
        }
        return row[s];
      };
      const dq = valOf('day');
      const nq = valOf('night');
      let amt = null;
      if (row.price != null && (dq != null || nq != null)) {
        amt = ((dq || 0) + (nq || 0)) * row.price;
        total += amt;
        anyPrice = true;
      }
      const noteEl = el('inputs').querySelector(`[data-in-amt="${i}"]`);
      if (noteEl) {
        noteEl.textContent = `@ ${priceLabel(row.price)} · ${amt == null ? '—' : kw(amt)}${row.fixed ? ' · fixed daily cost' : ''}`;
      }
    });
    el('inputs-total').innerHTML = `<span>Total input cost${typedAny ? ' (with typed)' : ''}</span><span>${anyPrice || inp.total != null ? kw(typedAny || inp.total == null ? total : inp.total) : '—'}</span>`;
  }

  function renderInputs() {
    const inp = prState.inputs;
    const wrap = el('inputs-wrap');
    if (!inp) { wrap.hidden = true; return; }
    wrap.hidden = false;
    if (!inp.ok) {
      el('inputs').innerHTML = `<p class="hint show">${esc((inp.problems || []).join('; '))}</p>`;
      el('inputs-total').innerHTML = '';
      return;
    }
    el('inputs-note').textContent = inp.locked
      ? 'This day’s inputs were entered as one combined number in Day qty, so they are view-only here.'
      : 'What each shift used, as named in the sheet. Amount = (Day + Night) × price.';
    el('inputs').innerHTML = inp.rows.map((r, i) => `
      <div class="pr-row pr-in${r.day !== null || r.night !== null ? ' is-rec' : ''}">
        <span class="pr-in-name"><strong>${esc(r.name)}</strong><small data-in-amt="${i}"></small></span>
        ${['day', 'night'].map((s) => `
          <label><span class="sr-only">${esc(r.name)} ${s}</span>
            <input class="${r[s] !== null ? 'is-rec-cell' : ''}" aria-label="${esc(r.name)} ${s}" data-input="${i}" data-shift="${s}" type="number" min="0" step="any" inputmode="decimal" value="${r[s] === null ? '' : r[s]}" />
          </label>`).join('')}
      </div>`).join('');
    calcInputs();
  }

  function renderRows() {
    el('rows').innerHTML = prShown.map((n) => {
      const r = prState.rows.find((x) => x.name === n) || { day: null, night: null };
      const anyRec = r.day !== null || r.night !== null;
      const anyPend = prPending.has('p|' + n + '|day') || prPending.has('p|' + n + '|night');
      return `
        <div class="pr-row${anyRec ? ' is-rec' : ''}">
          <span class="pname"><strong>${esc(displayName(n))}</strong>${anyRec ? ' <span class="already-tag">already entered</span>' : ''}${anyPend ? ' <span class="pending-tag">on this phone</span>' : ''}</span>
          ${['day', 'night'].map((s) => `
            <label><span class="sr-only">${esc(n)} ${s}</span>
              <input class="${r[s] !== null ? 'is-rec-cell' : ''}" aria-label="${esc(n)} ${s}" data-product="${esc(n)}" data-shift="${s}" type="number" min="0" step="1" inputmode="numeric" value="${r[s] === null ? '' : r[s]}" />
            </label>`).join('')}
        </div>`;
    }).join('');
    const left = PRODUCTION_NAMES.filter((n) => !prShown.includes(n));
    el('add').innerHTML = `<option value="">Add product…</option>${left.map((n) => `<option value="${esc(n)}">${esc(displayName(n))}</option>`).join('')}`;
    el('add-btn').disabled = !left.length;
    lockInputs();
  }

  function renderTotals() {
    if (!prState.totals) {
      el('totals').hidden = true;
      el('totals').innerHTML = '';
      return;
    }
    el('totals').hidden = false;
    el('totals').innerHTML = `
      <h3>Month so far${prSource === 'lastknown' ? ' (this phone’s copy)' : ''}</h3>
      <p class="note">01/${String(prState.date).slice(5, 7)}/${String(prState.date).slice(0, 4)} through ${esc(dmy(prState.date))}. Blank = not entered; 0 = zero.</p>
      <div class="pr-total-row pr-head"><span>Product</span><span>Day</span><span>Night</span><span>Total</span></div>
      ${(prState.totals || []).map((t) => `
        <div class="pr-total-row">
          <strong>${esc(displayName(t.name))}</strong>
          <span>${t.day == null ? '—' : num(t.day)}</span>
          <span>${t.night == null ? '—' : num(t.night)}</span>
          <strong>${t.total == null ? '—' : num(t.total)}</strong>
        </div>`).join('')}`;
  }

  function blankState(date) {
    return { ok: true, date, rows: PRODUCTION_NAMES.map((n) => ({ name: n, day: null, night: null })), inputs: null, totals: null, writable: true, synthetic: true };
  }

  function normalize(data) {
    data.rows.forEach((r) => { ['day', 'night'].forEach((s) => { if (r[s] == null || r[s] === '') r[s] = null; }); });
    if (data.inputs?.rows) {
      data.inputs.rows.forEach((r) => { ['day', 'night'].forEach((s) => { if (r[s] == null || r[s] === '') r[s] = null; }); });
    }
    return data;
  }

  // What the person has typed in open boxes (so a late sheet answer never wipes it).
  function collectTyped() {
    const t = {};
    el('rows').querySelectorAll('input').forEach((i) => { if (!i.disabled && i.value !== '') t['p|' + i.dataset.product + '|' + i.dataset.shift] = i.value; });
    el('inputs').querySelectorAll('input').forEach((i) => {
      const row = prState?.inputs?.rows?.[+i.dataset.input];
      if (row && !i.disabled && i.value !== '') t['i|' + row.name + '|' + i.dataset.shift] = i.value;
    });
    return t;
  }

  function myPending(date) {
    return pendingFor('production', (x) => x.date === date);
  }

  // Paint the form from a sheet read, this phone's copy, or nothing; then lay waiting saves and typed numbers on top.
  function paint(state, source, date, typed) {
    prState = state;
    prSource = source;
    prLoadedDate = date;
    prShown = PRODUCTION_DEFAULTS.slice();
    state.rows.forEach((r) => { if ((r.day !== null || r.night !== null) && !prShown.includes(r.name)) prShown.push(r.name); });
    const pendVals = {};
    prPending = new Set();
    myPending(date).forEach((x) => {
      (x.payload.items || []).forEach((it) => ['day', 'night'].forEach((s) => {
        if (it[s] === '' || it[s] == null) return;
        const row = state.rows.find((r) => r.name === it.name);
        if (row && row[s] !== null && !x.payload.replace) return; // the sheet already shows a number: that is what it has
        pendVals['p|' + it.name + '|' + s] = it[s];
        prPending.add('p|' + it.name + '|' + s);
        if (!prShown.includes(it.name)) prShown.push(it.name);
      }));
      (x.payload.inputs || []).forEach((it) => ['day', 'night'].forEach((s) => {
        if (it[s] === '' || it[s] == null) return;
        const row = state.inputs?.rows?.find((r) => r.name === it.name);
        if (!row || (row[s] !== null && !x.payload.replace)) return;
        pendVals['i|' + it.name + '|' + s] = it[s];
        prPending.add('i|' + it.name + '|' + s);
      }));
    });
    Object.keys(typed || {}).forEach((k) => {
      const [kind, name] = k.split('|');
      if (kind === 'p' && !prShown.includes(name)) prShown.push(name);
    });
    renderInputs();
    renderRows();
    renderTotals();
    // Values: waiting saves first, then what was typed in boxes that are still open.
    const conflicts = [];
    el('rows').querySelectorAll('input').forEach((i) => {
      const k = 'p|' + i.dataset.product + '|' + i.dataset.shift;
      if (k in pendVals) i.value = pendVals[k];
    });
    el('inputs').querySelectorAll('input').forEach((i) => {
      const row = state.inputs?.rows?.[+i.dataset.input];
      const k = row && 'i|' + row.name + '|' + i.dataset.shift;
      if (k && k in pendVals) i.value = pendVals[k];
    });
    lockInputs();
    const put = (i, k, label) => {
      if (!(k in (typed || {}))) return;
      if (!i.disabled) { i.value = typed[k]; prDirty = true; }
      else if (String(i.value) !== String(typed[k])) conflicts.push(`${label}: sheet has ${i.value === '' ? 'a number' : i.value}, you typed ${typed[k]}`);
    };
    el('rows').querySelectorAll('input').forEach((i) => put(i, 'p|' + i.dataset.product + '|' + i.dataset.shift, `${displayName(i.dataset.product)} ${i.dataset.shift === 'day' ? 'Day' : 'Night'}`));
    el('inputs').querySelectorAll('input').forEach((i) => {
      const row = state.inputs?.rows?.[+i.dataset.input];
      if (row) put(i, 'i|' + row.name + '|' + i.dataset.shift, `${row.name} ${i.dataset.shift === 'day' ? 'Day' : 'Night'}`);
    });
    calcInputs();
    el('content').hidden = false;
    return conflicts;
  }

  function showSource(text) {
    el('source').textContent = text || '';
    el('source').hidden = !text;
  }

  async function loadProduction(force = false, opts = {}) {
    const date = el('date').value;
    updateWarnings();
    if (prBusy || (!force && date === prLoadedDate && prSource === 'sheet')) return;
    if (!date || date < PRODUCTION_MIN_DATE || date > PRODUCTION_MAX_DATE) {
      el('status').textContent = `Production is set up for ${dmy(PRODUCTION_MIN_DATE)}–${dmy(PRODUCTION_MAX_DATE)} only.`;
      el('content').hidden = true;
      return;
    }

    const seq = ++prSeq;
    let typed = date === prLoadedDate && prState ? collectTyped() : {};
    if (opts.typed) typed = Object.assign({}, opts.typed, typed);
    if (date !== prLoadedDate) { prDirty = false; el('replace').checked = false; }

    // 1) Show the form right away: this phone's copy from earlier today, or empty boxes.
    const last = getLastRead('production', date);
    if (!(prSource === 'sheet' && date === prLoadedDate)) {
      paint(last ? normalize(JSON.parse(JSON.stringify(last.data))) : blankState(date), last ? 'lastknown' : 'none', date, typed);
      typed = collectTyped();
    }
    showSource(prSource === 'lastknown' ? `Showing what this phone loaded at ${last.at}. Red boxes are from then; the sheet may have more now.` : '');
    el('status').textContent = 'Checking the sheet… You can type now.';
    prLoading = true;
    el('refresh').disabled = true;

    // 2) Ask the sheet in the background.
    try {
      const data = await callApi('readProduction', { date }, { isWrite: false });
      if (seq !== prSeq) return;
      if (!data || !data.ok) {
        el('status').textContent = 'Could not load: ' + dmyText(data?.error || 'unknown error');
        return;
      }
      saveLastRead('production', date, data);
      if (!prBusy) typed = collectTyped();
      const conflicts = paint(normalize(data), 'sheet', date, typed);
      showSource('');
      el('status').textContent = `Loaded ${dmy(date)}. Red boxes already have numbers in the sheet.`
        + (myPending(date).length ? ' Yellow boxes are saved on this phone, waiting to reach the sheet.' : '');
      if (conflicts.length) {
        el('save-err').textContent = `The sheet already had numbers, so it keeps them: ${conflicts.join('; ')}. Tick Replace this day to change them.`;
        el('save-err').classList.add('show');
      }
    } catch (err) {
      if (seq !== prSeq) return;
      el('status').textContent = prSource === 'lastknown'
        ? 'No answer from the sheet. You can still type and Save; the phone keeps it and sends it later.'
        : 'No internet. You can still type and Save; the phone keeps it and sends it later. Red “already entered” boxes show only once the sheet answers.';
    } finally {
      if (seq === prSeq) {
        prLoading = false;
        el('refresh').disabled = false;
        lockInputs();
      }
    }
  }

  el('date').addEventListener('change', () => {
    if (prDirty && !window.confirm('Discard unsaved production changes?')) {
      el('date').value = prLoadedDate;
      return;
    }
    prDirty = false;
    loadProduction(true);
  });
  el('refresh').addEventListener('click', () => { loadProduction(true); });
  el('replace').addEventListener('change', () => { if (prState) { lockInputs(); calcInputs(); } });
  el('inputs').addEventListener('input', () => { prDirty = true; calcInputs(); });
  el('rows').addEventListener('input', () => { prDirty = true; });
  el('add-btn').addEventListener('click', () => {
    const n = el('add').value;
    if (!n || prShown.includes(n)) return;
    const typed = {};
    el('rows').querySelectorAll('input').forEach((i) => { typed[i.dataset.product + '|' + i.dataset.shift] = i.value; });
    prShown.push(n);
    renderRows();
    el('rows').querySelectorAll('input').forEach((i) => {
      const k = i.dataset.product + '|' + i.dataset.shift;
      if (Object.prototype.hasOwnProperty.call(typed, k)) i.value = typed[k];
    });
  });

  el('form').addEventListener('submit', (e) => {
    e.preventDefault();
    if (prBusy || !prState || !prState.writable || !el('form').reportValidity()) return;
    el('save-msg').classList.remove('show');
    el('save-err').classList.remove('show');

    const items = [];
    prShown.forEach((n) => {
      const row = prState.rows.find((r) => r.name === n) || { day: null, night: null };
      const it = { name: n, day: '', night: '', expected: { day: row.day, night: row.night } };
      el('rows').querySelectorAll('input').forEach((i) => {
        if (i.dataset.product === n && !i.disabled) it[i.dataset.shift] = i.value;
      });
      if (it.day !== '' || it.night !== '') items.push(it);
    });

    const inputs = [];
    if (prState.inputs?.ok) {
      prState.inputs.rows.forEach((r, idx) => {
        const it = { name: r.name, day: '', night: '', expected: { day: r.day, night: r.night } };
        el('inputs').querySelectorAll(`input[data-input="${idx}"]`).forEach((i) => {
          if (!i.disabled) it[i.dataset.shift] = i.value;
        });
        if (it.day !== '' || it.night !== '') inputs.push(it);
      });
    }

    if (!items.length && !inputs.length) {
      el('save-err').textContent = 'Enter a quantity in an empty box, or tick Replace this day.';
      el('save-err').classList.add('show');
      return;
    }

    // Same rules as before when it reaches the sheet: blank-only unless Replace; Replace checks the loaded numbers.
    const body = { date: prLoadedDate, replace: el('replace').checked, items };
    if (inputs.length) body.inputs = inputs;

    queueSave({ screen: 'production', action: 'saveProduction', payload: body, label: `Production ${dmy(prLoadedDate)}`, date: prLoadedDate });
    prDirty = false;
    el('replace').checked = false;
    paint(prState, prSource, prLoadedDate, {});
    el('save-msg').textContent = `${waitingText()}. Yellow boxes stay until it is in the books.`;
    el('save-msg').classList.add('show');
    notifySaved('Saved on this phone');
  });

  // When a waiting save reaches the sheet (or is refused), say so here and refresh from the sheet.
  const seen = {};
  allItems().forEach((x) => { seen[x.id] = `${x.state}|${x.message || ''}`; });
  onOutboxChange((list) => {
    list.forEach((x) => {
      const key = `${x.state}|${x.message || ''}`;
      const before = seen[x.id];
      seen[x.id] = key;
      if (x.screen !== 'production' || before === key) return;
      const waitingNote = x.state === 'waiting' && String(x.message || '').trim();
      if (x.state !== 'landed' && x.state !== 'accepted' && x.state !== 'rejected' && x.state !== 'check' && x.state !== 'needs_check' && !waitingNote) return;
      if (!panel.isConnected || x.date !== el('date').value) return;
      const bad = x.state === 'rejected' || x.state === 'check' || x.state === 'needs_check' || waitingNote;
      if (bad) clearSaveToast();
      el('save-msg').classList.remove('show');
      el('save-err').classList.remove('show');
      el(bad ? 'save-err' : 'save-msg').textContent = statusLine(x);
      el(bad ? 'save-err' : 'save-msg').classList.add('show');
      // A refused save puts its numbers back in the boxes so they can be fixed and saved again.
      const back = {};
      if (x.state === 'rejected') {
        (x.payload.items || []).forEach((it) => ['day', 'night'].forEach((s) => { if (it[s] !== '' && it[s] != null) back['p|' + it.name + '|' + s] = it[s]; }));
        (x.payload.inputs || []).forEach((it) => ['day', 'night'].forEach((s) => { if (it[s] !== '' && it[s] != null) back['i|' + it.name + '|' + s] = it[s]; }));
      }
      if (!waitingNote) setTimeout(() => loadProduction(true, { typed: back }), 0);
    });
  });

  await loadProduction(true);
}
