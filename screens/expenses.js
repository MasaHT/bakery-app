import {
  EXPENSE_CATEGORIES,
  EXPENSE_USES,
  EXPENSE_USE_LABELS,
  EXPENSE_SHOPS,
  EXPENSE_EDIT_DAYS_BACK
} from '../config.js';
import { callApi, malawiToday, dmy, dmyText, daySerial } from '../api.js';
import { queueSave, onOutboxChange, allItems, getItem, pendingFor, waitingText, statusLine, TEXT } from '../outbox.js';
import { warnField, clearWarns } from '../warn.js';
import { esc, kw, setupDateControl, renderDayWarnings, getWho, onWhoChange, notifySaved, clearSaveToast } from '../app.js';

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 .,'&()\/-]*$/;

let fixer = null;
/** Called by the Saves bar ("Fix and resend") once this screen is open. */
export function fixRejected(id) { return fixer ? fixer(id) : false; }

export async function mount(panel) {
  const today = malawiToday();

  panel.innerHTML = `
    <form id="exp-entry">
      <h2>Expenses</h2>
      <div class="block">
        <label class="field-label" for="exp-date">Date (Malawi)</label>
        <div class="date-ctrl">
          <div class="date-top">
            <input id="exp-date" type="date" required value="${today}" />
          </div>
          <div id="exp-date-chips" class="date-chips"></div>
        </div>
        <div id="exp-day-warnings"></div>
      </div>

      <div id="exp-rows"></div>
      <button id="exp-add-btn" type="button" class="btn-add-row" aria-label="Add expense row">+ Add another expense</button>

      <p class="note"><strong>Amount</strong> and <strong>Paid from</strong> must be filled. Category and For are optional. Leave unused rows blank.</p>

      <button class="save" id="exp-save-btn" type="submit">Save all expenses</button>
      <p id="exp-status" class="saved" role="status" aria-live="polite" style="display:none"></p>
      <p id="exp-err" class="form-hint" role="alert"></p>
      <div id="exp-warn" class="warn-card" role="alert" hidden></div>

      <div class="exp-edit-entry" id="exp-edit-entry">
        <button type="button" class="link-btn" id="exp-edit-btn">Edit this day's expenses</button>
        <p class="exp-edit-lock" id="exp-edit-lock" hidden></p>
      </div>
    </form>

    <section id="exp-edit-panel" class="card" aria-labelledby="exp-edit-h" hidden>
      <h3 id="exp-edit-h">Editing expenses</h3>
      <p class="note" id="exp-edit-summary"></p>
      <div class="block">
        <label class="field-label" for="exp-edit-who">Your name <span style="font-weight:400;opacity:.75">(for the change log)</span></label>
        <input id="exp-edit-who" type="text" maxlength="40" autocomplete="name" placeholder="Pascal, Papa, Mummy…" />
      </div>
      <div id="exp-edit-rows"></div>
      <button type="button" class="link-btn" id="exp-edit-add">+ Add a line</button>
      <div class="edit-review" id="exp-edit-review" hidden></div>
      <div class="edit-actions">
        <button type="button" class="link-btn" id="exp-edit-cancel">Cancel</button>
        <button type="button" class="save" id="exp-edit-next">Review changes</button>
      </div>
      <p id="exp-edit-status" class="form-hint" role="alert"></p>
    </section>
  `;

  const el = (id) => panel.querySelector('#exp-' + id);
  let editState = { data: null, reviewing: false, busy: false };
  let saving = false;
  let replacing = ''; // save-fix: id of the rejected save that the rows on screen are a fixed copy of

  setupDateControl(el('date'), el('date-chips'));

  function updateWarnings() {
    el('day-warnings').innerHTML = renderDayWarnings(el('date').value, '');
  }

  function addExpenseRow() {
    const box = el('rows');
    const n = box.children.length + 1;
    const fs = document.createElement('fieldset');
    fs.className = 'expense-row';
    fs.innerHTML = `
      <legend>Expense ${n}</legend>
      <div class="expense-fields">
        <label class="expense-category-field">Category
          <select data-expense="category">
            <option value="">Choose category</option>
            ${EXPENSE_CATEGORIES.map((c) => `<option value="${esc(c)}">${esc(c)}</option>`).join('')}
          </select>
        </label>
        <label>Amount (K)
          <input data-expense="amount" type="number" min="0.01" step="0.01" inputmode="decimal" placeholder="e.g. 25000" />
        </label>
        <label>Paid from
          <select data-expense="shop">
            <option value="">Which shop?</option>
            ${EXPENSE_SHOPS.map((s) => `<option value="${esc(s)}">${esc(s)}</option>`).join('')}
          </select>
        </label>
        <label class="expense-use-field">For
          <select data-expense="use">
            <option value="">Bakery, Family or Farm?</option>
            ${EXPENSE_USES.map((u) => `<option value="${esc(u)}">${esc(EXPENSE_USE_LABELS[u] || u)}</option>`).join('')}
          </select>
        </label>
        <label class="expense-name-field" hidden>Expense name
          <input data-expense="name" type="text" maxlength="40" autocomplete="off" placeholder="e.g. Mama, Lunch, Water" />
        </label>
      </div>`;

    const sel = fs.querySelector('[data-expense="category"]');
    const nameField = fs.querySelector('.expense-name-field');
    const nameInput = fs.querySelector('[data-expense="name"]');
    sel.addEventListener('change', () => {
      const other = sel.value === 'Other';
      nameField.hidden = !other;
      if (!other) nameInput.value = '';
    });
    box.appendChild(fs);
  }

  function resetRows() {
    el('rows').innerHTML = '';
    for (let i = 0; i < 4; i++) addExpenseRow();
    replacing = '';
  }

  // save-fix (Masa 10 Dec): Amount and Paid from are the only must-fill boxes. A row missing one is still saved; it is marked red with one line.
  // Category and For are optional: no outline, no message.
  const MISS_LABEL = { amount: 'Amount', shop: 'Paid from' };
  const isStarted = (x) => !!(x.category || x.amount || x.use || x.shop || x.name);
  function rowMissing(r) {
    const m = [];
    if (!(Number(r.amount) > 0)) m.push('amount');
    if (!r.shop) m.push('shop');
    return m;
  }
  /** [{ row, missing:['amount','shop'] }] for every started row that lacks Amount or Paid from. */
  function missingList(expenses) {
    const out = [];
    expenses.forEach((x, i) => { if (!isStarted(x)) return; const m = rowMissing(x); if (m.length) out.push({ row: i + 1, missing: m }); });
    return out;
  }
  const warnLines = (list) => list.flatMap((w) => w.missing.map((k) => `${MISS_LABEL[k]} missing on row ${w.row}`));
  function readRows() {
    return Array.from(el('rows').children).map((row) => ({
      category: row.querySelector('[data-expense="category"]').value,
      amount: row.querySelector('[data-expense="amount"]').value,
      use: row.querySelector('[data-expense="use"]').value,
      shop: row.querySelector('[data-expense="shop"]').value,
      name: row.querySelector('[data-expense="category"]').value === 'Other'
        ? row.querySelector('[data-expense="name"]').value.trim()
        : ''
    }));
  }
  /** Red outline + one line right under the box. Clears by itself once the box is filled. */
  function clearMarks() { clearWarns(el('rows')); }
  function markRows(list) {
    clearMarks();
    let first = null;
    list.forEach((w) => {
      const fs = el('rows').children[w.row - 1];
      w.missing.forEach((k) => { const f = fs?.querySelector(`[data-expense="${k}"]`); if (f) { warnField(f, `${MISS_LABEL[k]} missing on row ${w.row}`); first = first || f; } });
    });
    return first;
  }

  /** "Fix and resend" on a rejected save: its rows come back into the form, saving replaces the old one. */
  function fixItem(id) {
    const it = getItem(id);
    if (!it || it.screen !== 'expenses' || !Array.isArray(it.payload?.expenses)) return false;
    if (editState.data) setEditMode(false);
    el('rows').innerHTML = '';
    const rows = it.payload.expenses;
    for (let i = 0; i < Math.max(4, rows.length); i++) addExpenseRow();
    Array.from(el('rows').children).forEach((fs, i) => {
      const r = rows[i] || {};
      const set = (k, v) => { const f = fs.querySelector(`[data-expense="${k}"]`); if (f) f.value = v == null ? '' : v; };
      set('category', r.category); set('amount', r.amount); set('use', r.use); set('shop', r.shop); set('name', r.name);
      fs.querySelector('[data-expense="category"]').dispatchEvent(new Event('change'));
      set('name', r.name);
    });
    if (it.payload.date) { el('date').value = it.payload.date; el('date').dispatchEvent(new Event('change')); }
    replacing = it.id;
    const first = markRows(missingList(readRows()));
    if (first) { first.scrollIntoView({ block: 'center' }); try { first.focus({ preventScroll: true }); } catch (e) {} }
    const errEl = el('err');
    errEl.textContent = 'Check the rows, then tap Save.';
    errEl.classList.add('show');
    return true;
  }
  fixer = fixItem;

  function editLockReason(date) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '')) return 'Pick a date first.';
    const d = daySerial(date);
    const t = daySerial(malawiToday());
    if (d > t) return 'Future dates cannot be edited.';
    if (t - d > EXPENSE_EDIT_DAYS_BACK) {
      return `Locked: only today and the ${EXPENSE_EDIT_DAYS_BACK} days before can be edited.`;
    }
    return '';
  }

  function refreshEditEntry() {
    const lock = editLockReason(el('date').value);
    el('edit-btn').disabled = !!lock || editState.busy;
    el('edit-lock').hidden = !lock;
    el('edit-lock').textContent = lock;
  }

  function expOptions(list, val, blank, labels) {
    return `<option value="">${esc(blank)}</option>` + list.map((v) =>
      `<option value="${esc(v)}"${v === val ? ' selected' : ''}>${esc((labels && labels[v]) || v)}</option>`
    ).join('');
  }

  function setEditMode(on) {
    ['rows', 'add-btn', 'save-btn', 'edit-entry'].forEach((id) => { el(id).hidden = on; });
    const note = panel.querySelector('#exp-entry > p.note');
    if (note) note.hidden = on;
    el('edit-panel').hidden = !on;
    if (!on) {
      editState = { data: null, reviewing: false, busy: false };
      el('edit-rows').innerHTML = '';
      el('edit-review').hidden = true;
      el('edit-next').textContent = 'Review changes';
      refreshEditEntry();
    }
  }

  function backToRows() {
    editState.reviewing = false;
    el('edit-review').hidden = true;
    el('edit-next').textContent = 'Review changes';
  }

  function editFields(fs) {
    const q = (k) => fs.querySelector(`[data-edit="${k}"]`)?.value || '';
    const cat = q('category');
    return { category: cat, amount: q('amount'), shop: q('shop'), use: q('use'), name: cat === 'Other' ? q('name').trim() : '' };
  }

  // Zero fix: an existing line whose amount is typed as 0 (it was not 0 before) = remove that line. Blank is not 0.
  function zeroRemove(fs) {
    const r = fs._row;
    if (!r.loaded || !r.editable || fs._removed || r.amount === 0) return false;
    const a = fs.querySelector('[data-edit="amount"]');
    return !!a && /^0+(\.0*)?$/.test(String(a.value).trim());
  }

  function editOp(fs) {
    const r = fs._row;
    if (r.loaded && !r.editable) return 'keep';
    if (fs._removed) return r.loaded ? 'remove' : 'blank';
    if (zeroRemove(fs)) return 'remove';
    const f = editFields(fs);
    if (!r.loaded) return (f.category || f.amount || f.use || f.shop || f.name) ? 'add' : 'blank';
    const same = f.category === r.category &&
      Number(f.amount) === r.amount &&
      String(f.amount).trim() !== '' &&
      f.shop === r.shop &&
      f.use === (r.use || '') &&
      (f.category !== 'Other' || f.name.replace(/\s+/g, ' ') === String(r.name || '').replace(/\s+/g, ' ').trim());
    return same ? 'keep' : 'update';
  }

  function markEditRow(fs) {
    const op = editOp(fs);
    const badge = fs.querySelector('[data-edit="badge"]');
    fs.classList.toggle('changed', op === 'update' || op === 'add');
    fs.classList.toggle('removed', op === 'remove');
    if (badge) {
      badge.textContent = op === 'update' ? '· changed' : op === 'remove' ? '· will be removed' : op === 'add' ? '· new' : '';
    }
    const rm = fs.querySelector('[data-edit="remove"]');
    if (rm && fs._row.loaded) rm.textContent = (fs._removed || op === 'remove') ? 'Undo remove' : 'Remove this line';
    if (editState.reviewing) backToRows();
  }

  function addEditRow(r) {
    const box = el('edit-rows');
    const fs = document.createElement('fieldset');
    fs.className = 'expense-row edit-row';
    fs._row = r;
    fs._removed = false;
    const cats = EXPENSE_CATEGORIES.slice();
    if (r.category && !cats.includes(r.category)) cats.push(r.category);
    const n = box.querySelectorAll('.edit-row:not([data-loaded])').length + 1;
    fs.innerHTML = `
      <legend>${r.loaded ? `${esc(r.shop)} ${esc(r.labelCell)}` : `New line ${n}`}<span class="edit-badge" data-edit="badge"></span></legend>
      ${r.loaded ? `<p class="edit-was">Now in sheet: ${esc(r.label || '(no label)')} · ${r.amount == null ? 'no amount' : kw(r.amount)}${r.tagged ? '' : ' · Not split'}</p>` : ''}
      <div class="expense-fields">
        <label class="expense-category-field">Category
          <select data-edit="category">${expOptions(cats, r.category || '', 'Choose category')}</select>
        </label>
        <label>Amount (K)
          <input data-edit="amount" type="number" min="${r.loaded ? '0' : '0.01'}" step="0.01" inputmode="decimal" value="${r.amount == null ? '' : esc(r.amount)}" />
        </label>
        <label>Paid from
          <select data-edit="shop">${expOptions(EXPENSE_SHOPS, r.shop || '', 'Which shop?')}</select>
        </label>
        <label class="expense-use-field">For
          <select data-edit="use">${expOptions(EXPENSE_USES, r.use || '', r.loaded && !r.tagged ? 'Not split (pick if changing)' : 'Bakery, Family or Farm?', EXPENSE_USE_LABELS)}</select>
        </label>
        <label class="expense-name-field"${r.category === 'Other' ? '' : ' hidden'}>Expense name
          <input data-edit="name" type="text" maxlength="40" autocomplete="off" value="${esc(r.name || '')}" />
        </label>
        ${r.loaded && r.editable ? '<p class="edit-hint">Type 0 to remove this line.</p>' : ''}
      </div>
      <div class="edit-tools"><button type="button" class="link-btn" data-edit="remove">${r.loaded ? 'Remove this line' : 'Clear'}</button></div>`;
    if (r.loaded) fs.setAttribute('data-loaded', `${r.shop}|${r.row}`);
    const cat = fs.querySelector('[data-edit="category"]');
    cat.addEventListener('change', () => {
      fs.querySelector('.expense-name-field').hidden = cat.value !== 'Other';
    });
    fs.addEventListener('input', () => markEditRow(fs));
    fs.addEventListener('change', () => markEditRow(fs));
    fs.querySelector('[data-edit="remove"]').addEventListener('click', () => {
      if (r.loaded && zeroRemove(fs)) fs.querySelector('[data-edit="amount"]').value = r.amount == null ? '' : r.amount; // undo a typed 0
      else if (r.loaded) fs._removed = !fs._removed;
      else fs.querySelectorAll('input,select').forEach((x) => { x.value = ''; });
      markEditRow(fs);
    });
    box.appendChild(fs);
    if (r.loaded && r.amount == null) warnField(fs.querySelector('[data-edit="amount"]'), 'Amount missing');
    if (r.fromRow) {
      warnField(fs.querySelector('[data-edit="shop"]'), `Paid from missing on row ${r.fromRow}`);
      if (r.warnAmount) warnField(fs.querySelector('[data-edit="amount"]'), `Amount missing on row ${r.fromRow}`);
    }
  }

  function collectEditChanges() {
    const rows = [];
    const problems = [];
    panel.querySelectorAll('#exp-edit-rows .edit-row').forEach((fs) => {
      const op = editOp(fs);
      const r = fs._row;
      if (op === 'keep' || op === 'blank') return;
      const where = r.loaded ? `${r.shop} ${r.labelCell}` : 'New line';
      if (op === 'remove') {
        rows.push({ op: 'remove', origShop: r.shop, origRow: r.row, sig: r.sig, _el: fs });
        return;
      }
      const f = editFields(fs);
      const miss = [];
      if (!(Number(f.amount) > 0)) { miss.push('amount'); warnField(fs.querySelector('[data-edit="amount"]'), 'Amount missing'); }
      if (!f.shop) { miss.push('Paid from'); warnField(fs.querySelector('[data-edit="shop"]'), 'Paid from missing'); }
      if (miss.length) problems.push(`${where}: ${miss.join(', ')}`);
      const row = { op, category: f.category, amount: f.amount, shop: f.shop, use: f.use, name: f.name, _el: fs };
      if (r.loaded) { row.origShop = r.shop; row.origRow = r.row; row.sig = r.sig; }
      rows.push(row);
    });
    return { rows, problems };
  }

  // Events
  el('add-btn').addEventListener('click', addExpenseRow);
  el('date').addEventListener('change', () => {
    updateWarnings();
    if (editState.data && !editState.busy) setEditMode(false);
    refreshEditEntry();
  });

  el('entry').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (saving) return;
    if (!el('date').value) { el('err').textContent = 'Pick a date.'; el('err').classList.add('show'); return; }

    const status = el('status');
    const errEl = el('err');
    const btn = el('save-btn');
    status.style.display = 'none';
    errEl.classList.remove('show');

    const expenses = readRows();

    const hasAny = expenses.some(isStarted);
    if (!hasAny) {
      errEl.textContent = 'Enter at least one expense row.';
      errEl.classList.add('show');
      return;
    }
    // Kept on this phone first; sent to the sheet in the background (sent once, by its save id). Never held back for a missing box.
    const date = el('date').value;
    const filled = expenses.filter(isStarted).length;
    const miss = missingList(expenses);
    const it = queueSave({
      screen: 'expenses',
      action: 'saveExpense',
      payload: { action: 'expense', date, who: getWho() || 'entry-app', expenses },
      label: `Expenses ${dmy(date)} (${filled} row(s))`,
      date,
      meta: { miss },
      replaces: replacing
    });
    showWarn(miss, it.id);
    status.textContent = `${waitingText()} (${filled} row(s) for ${dmy(date)}).`;
    status.style.display = 'block';
    notifySaved('Saved on this phone');
    resetRows();
  });

  // The red card under Save: one line per missing box. "Fix now" opens Edit this day's expenses once the save has reached the sheet.
  function showWarn(miss, itemId) {
    const card = el('warn');
    card.dataset.item = itemId || '';
    if (!miss.length) { card.hidden = true; card.innerHTML = ''; return; }
    card.innerHTML = warnLines(miss).map((t) => `<p class="field-warn">${esc(t)}</p>`).join('') + '<button type="button" class="link-btn" id="exp-warn-fix" hidden>Fix now</button>';
    card.hidden = false;
    card.querySelector('#exp-warn-fix').addEventListener('click', () => fixNow(getItem(card.dataset.item)));
    card.scrollIntoView({ block: 'nearest' });
  }

  const seen = {};
  allItems().forEach((x) => { seen[x.id] = `${x.state}|${x.message || ''}`; });
  onOutboxChange((list) => {
    list.forEach((x) => {
      const key = `${x.state}|${x.message || ''}`;
      const before = seen[x.id];
      seen[x.id] = key;
      if (x.screen !== 'expenses' || before === key || !panel.isConnected) return;
      if (x.state === 'landed' || x.state === 'accepted') {
        // One latest state only — clear any earlier red line for this save.
        el('err').classList.remove('show');
        el('err').textContent = '';
        el('status').textContent = `${x.label}: ${statusLine(x)}`;
        el('status').style.display = 'block';
        const fixBtn = el('warn').dataset.item === x.id ? el('warn-fix') : null;
        if (fixBtn && x.state === 'landed') fixBtn.hidden = false;
      } else if (x.state === 'waiting' && String(x.message || '').trim()) {
        clearSaveToast();
        el('status').style.display = 'none';
        el('status').textContent = '';
        el('err').textContent = statusLine(x);
        el('err').classList.add('show');
      } else if (x.state === 'rejected' || x.state === 'check' || x.state === 'needs_check') {
        // Clear the green “Saved / waiting” line and toast so staff only see the problem.
        clearSaveToast();
        el('status').style.display = 'none';
        el('status').textContent = '';
        el('err').textContent = /Invalid expense rows/.test(x.message || '')
          ? `${x.label}: ${TEXT.rejected}. Kept on this phone. Tap Fix and resend.`
          : `${x.label}: ${statusLine(x)}`;
        el('err').classList.add('show');
      }
    });
  });

  async function openEdit() {
    const date = el('date').value;
    if (editLockReason(date)) { refreshEditEntry(); return false; }
    const errEl = el('err');
    errEl.classList.remove('show');
    // Do not load the sheet for edit while an earlier expense save for this day is still on its way —
    // the sheet would show old numbers and an edit could be checked against the wrong day state.
    if (pendingFor('expenses', (x) => x.date === date).length) {
      errEl.textContent = 'Wait until this day’s expense save finishes before editing.';
      errEl.classList.add('show');
      return false;
    }
    el('edit-btn').disabled = true;
    el('edit-btn').textContent = 'Loading…';

    try {
      const data = await callApi('loadExpensesForEdit', { date }, { isWrite: false });
      if (!data || !data.ok || !data.editable) {
        errEl.textContent = dmyText(data?.note || data?.error || 'Could not load expenses.');
        errEl.classList.add('show');
        return false;
      }
      editState = { data, reviewing: false, busy: false };
      el('edit-rows').innerHTML = '';
      let total = 0;
      data.rows.forEach((r) => { r.loaded = true; if (r.amount != null) total += r.amount; addEditRow(r); });
      if (!data.rows.length) addEditRow({ loaded: false });
      el('edit-summary').textContent = `Editing ${dmy(data.date)}: ${data.rows.length} line(s), total ${kw(total)}.`;
      if (!el('edit-who').value) el('edit-who').value = getWho();
      el('edit-status').classList.remove('show');
      setEditMode(true);
      return true;
    } catch (err) {
      errEl.textContent = err?.notSent ? 'Editing saved expenses needs internet. New expenses can still be saved on this phone.' : (err?.message || 'Could not load expenses — try again.');
      errEl.classList.add('show');
      return false;
    } finally {
      el('edit-btn').textContent = "Edit this day's expenses";
      refreshEditEntry();
    }
  }
  el('edit-btn').addEventListener('click', openEdit);

  /** "Fix now": open the day for editing; lines saved without an Amount are marked, and lines saved without Paid from come back as new lines to finish. */
  async function fixNow(it) {
    if (!it || !it.payload) return;
    if (it.payload.date && el('date').value !== it.payload.date) { el('date').value = it.payload.date; el('date').dispatchEvent(new Event('change')); }
    if (!(await openEdit())) return;
    (it.meta?.miss || []).forEach((w) => {
      if (!w.missing.includes('shop')) return;
      const r = it.payload.expenses[w.row - 1] || {};
      addEditRow({ loaded: false, category: r.category, amount: r.amount, use: r.use, name: r.name, shop: '', fromRow: w.row, warnAmount: w.missing.includes('amount') });
    });
    const first = panel.querySelector('#exp-edit-rows .fld-bad input, #exp-edit-rows .fld-bad select');
    if (first) { first.scrollIntoView({ block: 'center' }); }
  }

  el('edit-add').addEventListener('click', () => {
    addEditRow({ loaded: false });
    if (editState.reviewing) backToRows();
  });

  el('edit-cancel').addEventListener('click', () => {
    if (!editState.busy) setEditMode(false);
  });

  el('edit-next').addEventListener('click', async () => {
    if (editState.busy) return;
    const st = el('edit-status');
    st.classList.remove('show');
    const who = el('edit-who').value.trim();
    const c = collectEditChanges();
    if (!c.rows.length) { st.textContent = 'Nothing changed yet.'; st.classList.add('show'); backToRows(); return; }
    if (c.problems.length) { st.textContent = 'Fill in: ' + c.problems.join('; '); st.classList.add('show'); backToRows(); return; }
    if (who.length < 2) { st.textContent = 'Type your name for the change log.'; st.classList.add('show'); el('edit-who').focus(); return; }

    if (!editState.reviewing) {
      const items = c.rows.map((x) => {
        if (x.op === 'remove') return `<li>Remove ${esc(x._el._row.label)} · ${kw(x._el._row.amount)}</li>`;
        const lbl = `${x.use ? x.use + ': ' : ''}${x.category === 'Other' ? (x.name || 'Other') : (x.category || 'No category')}`;
        if (x.op === 'add') return `<li>Add to ${esc(x.shop)}: ${esc(lbl)} · ${kw(x.amount)}</li>`;
        return `<li>${esc(x._el._row.shop)}: ${esc(x._el._row.label)} → ${esc(lbl)} · ${kw(x.amount)}</li>`;
      }).join('');
      el('edit-review').innerHTML = `<strong>Check before saving</strong><ul>${items}</ul>`;
      el('edit-review').hidden = false;
      editState.reviewing = true;
      el('edit-next').textContent = 'Confirm & overwrite';
      return;
    }

    // Same path as the other five writes: keep on this phone, stamp the route, one stable id.
    // Earlier same-day expense saves must finish first (blockedByEarlier + pending check).
    // Stale risk: this edit is the view loaded earlier (each row keeps its sig). If another
    // phone changed the day since then, the sheet should refuse a mismatched sig — we do not
    // re-read here so an offline phone can still keep the edit. Opening Edit is blocked while
    // a same-day expense save is still pending.
    const date = editState.data.date;
    if (pendingFor('expenses', (x) => x.date === date).length) {
      st.textContent = 'Wait until this day’s expense save finishes before editing.';
      st.classList.add('show');
      backToRows();
      return;
    }

    const payload = {
      date,
      who,
      rows: c.rows.map(({ _el, ...rest }) => rest)
    };
    const n = payload.rows.length;
    queueSave({
      screen: 'expenses',
      action: 'saveExpenseEdit',
      payload,
      label: `Expense edit ${dmy(date)} (${n} change(s))`,
      date,
      meta: { who, changes: n, viewAt: editState.data.generatedAt || editState.data.loadedAt || null }
    });
    setEditMode(false);
    el('err').classList.remove('show');
    el('status').textContent = `${waitingText()} (${n} change(s) for ${dmy(date)}).`;
    el('status').style.display = 'block';
    notifySaved('Saved on this phone');
  });

  onWhoChange((name) => {
    const whoIn = el('edit-who');
    if (whoIn && !whoIn.value) whoIn.value = name;
  });

  resetRows();
  updateWarnings();
  refreshEditEntry();
}
