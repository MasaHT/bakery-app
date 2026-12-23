import {
  SHOPS,
  PRODUCTS,
  DEFAULT_PRODUCTS,
  TOWN_EXTRAS,
  RETURN_PRODUCTS,
  DISPLAY_NAMES,
  ST_JOHN_DEFAULTS,
  ST_JOHN_PRODUCTS,
  HANDOVER_PRODUCTS,
  HANDOVER_DEFAULTS,
  HANDOVER_LABELS,
  SENT_BACK_FROM
} from '../config.js';
import { callApi, malawiToday, dmy, dmyText, getLastRead, saveLastRead, looksOffline, REPORT_STALE_KEY } from '../api.js';
import { queueSave, onOutboxChange, allItems, waitingText, statusLine } from '../outbox.js';
import { esc, kw, setupDateControl, renderDayWarnings, getWho, notifySaved, clearSaveToast } from '../app.js';

function displayName(n) {
  return DISPLAY_NAMES[n] || n;
}

function hoLabel(n) {
  return HANDOVER_LABELS[n] || displayName(n);
}

function hoId() {
  return 'ho-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
}

export async function mount(panel) {
  const today = malawiToday();

  panel.innerHTML = `
    <form id="ws-entry" novalidate>
      <section class="card" aria-label="Date and shop">
        <div class="block">
          <label class="field-label" for="ws-date">Date (Malawi)</label>
          <div class="date-ctrl">
            <div class="date-top">
              <input id="ws-date" name="date" type="date" required value="${today}" />
              <button type="button" id="ws-refresh" class="btn-refresh" aria-label="Reload saved numbers">↻ Refresh</button>
            </div>
            <div id="ws-date-chips" class="date-chips"></div>
          </div>
          <p id="ws-date-err" class="hint" role="alert">Enter a date</p>
        </div>

        <div class="block" style="margin-bottom:4px">
          <label class="field-label" for="ws-shop">Shop</label>
          <select id="ws-shop" name="shop">
            ${SHOPS.map((s, idx) => `<option value="${esc(s.value)}"${idx === 0 ? ' selected' : ''}>${esc(s.label)}</option>`).join('')}
          </select>
        </div>
        <div id="ws-day-warnings" style="margin-top:8px"></div>
        <p id="ws-date-recorded" class="hint" role="status">This day already has saved numbers. Existing numbers are kept unless you tick “Replace this day”.</p>
        <p id="ws-source" class="note lastknown-note" hidden></p>
      </section>

      <section class="card" aria-labelledby="ws-morning-h">
        <h2 id="ws-morning-h">Morning delivery</h2>
        <p id="ws-morning-already" class="already-line" role="status"></p>
        <p id="ws-legacy-note" class="note">Enter morning deliveries for this shop. Leave unused rows blank.</p>
        <div id="ws-morning-rows"></div>
        <div class="add-product" data-add="morning">
          <label class="sr-only" for="ws-morning-add">Add product to morning</label>
          <select id="ws-morning-add" aria-label="Add product to morning"></select>
          <button type="button" id="ws-morning-add-btn" aria-label="Add product row to morning">Add</button>
        </div>

        <div id="ws-stjohn-delivery" hidden>
          <p class="note">Morning delivery. No closing stock for St. John's. Leave unused quantities blank.</p>
          <p id="ws-delivery-already" class="already-line" role="status"></p>
          <div id="ws-delivery-rows"></div>
          <div class="add-product" data-add="delivery">
            <label class="sr-only" for="ws-delivery-add">Add product to morning delivery</label>
            <select id="ws-delivery-add" aria-label="Add product to morning delivery"></select>
            <button type="button" id="ws-delivery-add-btn" aria-label="Add product row to morning delivery">Add</button>
          </div>
          <button type="button" id="ws-sj-pm-btn" class="sj-pm-btn">+ Add afternoon delivery</button>
          <div id="ws-sj-pm" hidden>
            <h3>Afternoon delivery</h3>
            <p id="ws-delivery2-already" class="already-line" role="status"></p>
            <div id="ws-delivery2-rows"></div>
            <div class="add-product" data-add="delivery2">
              <label class="sr-only" for="ws-delivery2-add">Add product to afternoon delivery</label>
              <select id="ws-delivery2-add" aria-label="Add product to afternoon delivery"></select>
              <button type="button" id="ws-delivery2-add-btn" aria-label="Add product row to afternoon delivery">Add</button>
            </div>
          </div>
          <div class="block" style="margin-top:10px">
            <label class="field-label" for="ws-paidAmount">Paid today (Kwacha)</label>
            <input id="ws-paidAmount" type="number" min="0" step="1" inputmode="numeric" placeholder="e.g. 50000" />
            <p id="ws-sj-money-rec" class="note" role="status"></p>
          </div>
          <div id="ws-sj-balance" class="sj-balance" role="status" aria-live="polite"></div>
          <label class="sj-check"><input type="checkbox" id="ws-sj-replace-bal" /> <span>Replace balance (I disagree with the calculated balance)</span></label>
          <div id="ws-sj-replace-box" class="block" hidden>
            <label class="field-label" for="ws-balance">Correct current balance (Kwacha)</label>
            <input id="ws-balance" type="number" min="0" step="1" inputmode="numeric" />
          </div>
          <label class="sj-check" id="ws-sj-restore-wrap" hidden><input type="checkbox" id="ws-sj-restore" /> <span>Use the calculated balance again</span></label>
        </div>
      </section>

      <button type="button" id="ws-afternoon-btn" class="sj-pm-btn aft-btn" aria-controls="ws-afternoon-card">+ Add afternoon delivery</button>
      <section class="card" id="ws-afternoon-card" aria-labelledby="ws-afternoon-h" hidden>
        <h2 id="ws-afternoon-h">Afternoon delivery</h2>
        <p id="ws-afternoon-already" class="already-line" role="status"></p>
        <div id="ws-afternoon-rows"></div>
        <div class="add-product" data-add="afternoon">
          <label class="sr-only" for="ws-afternoon-add">Add product to afternoon</label>
          <select id="ws-afternoon-add" aria-label="Add product to afternoon"></select>
          <button type="button" id="ws-afternoon-add-btn" aria-label="Add product row to afternoon">Add</button>
        </div>
      </section>

      <section class="card" aria-labelledby="ws-stock-h">
        <h2 id="ws-stock-h">Stock left</h2>
        <p class="note">Leave blank if not counted yet. Tick <strong>Out</strong> (or enter 0) if sold out.</p>
        <p id="ws-stock-avail-note" class="note" hidden>Available = opening + deliveries in sheet today (+ typed above).</p>
        <p id="ws-stock-already" class="already-line" role="status"></p>
        <div id="ws-stock-rows"></div>
        <div class="add-product" data-add="stock">
          <label class="sr-only" for="ws-stock-add">Add product to stock left</label>
          <select id="ws-stock-add" aria-label="Add product to stock"></select>
          <button type="button" id="ws-stock-add-btn" aria-label="Add product row to stock">Add</button>
        </div>
      </section>

      <section class="card ret-card" id="ws-ret-card" aria-label="Sent back to dispatch" hidden>
        <p id="ws-ret-summary" class="ret-summary" role="status" hidden></p>
        <span class="ret-label" id="ws-ret-label">Sent back to dispatch:</span>
        <div class="ret-seg" role="radiogroup" aria-labelledby="ws-ret-label">
          <button type="button" role="radio" class="ret-opt" data-ret="none" aria-checked="false">None</button>
          <button type="button" role="radio" class="ret-opt" data-ret="all" aria-checked="false">All</button>
          <button type="button" role="radio" class="ret-opt" data-ret="some" aria-checked="false">Some</button>
        </div>
        <p id="ws-ret-all-line" class="ret-all-line" hidden>All Stock left goes to dispatch.</p>
        <p id="ws-ret-hint" class="ret-all-hint" role="status" hidden></p>
        <div id="ws-ret-body" hidden>
          <div id="ws-ret-rows"></div>
        </div>
      </section>

      <section class="card cash-section" aria-labelledby="ws-cash-h">
        <h2 id="ws-cash-h">Cash</h2>
        <div class="block" style="margin-bottom:0">
          <label class="field-label" for="ws-cash">Amount (Kwacha)</label>
          <input id="ws-cash" name="cash" type="number" min="0" step="1" inputmode="numeric" placeholder="e.g. 195000" />
          <p id="ws-cash-already" class="already-line cash-already" role="status"></p>
        </div>
      </section>

      <section class="card" aria-labelledby="ws-ho-h">
        <h2 id="ws-ho-h">Handovers</h2>
        <div id="ws-ho-blocks"></div>
        <button type="button" id="ws-ho-add-btn" class="ho-add">+ Add handover</button>
        <button type="button" id="ws-ho-view-btn" class="ho-view" aria-expanded="false" aria-controls="ws-ho-view">View handovers</button>
        <div id="ws-ho-view" hidden></div>
        <p class="note" style="margin-bottom:0">Who handed bread or cash over to whom.</p>
      </section>

      <div id="ws-partial-warn" class="warn-banner" hidden></div>

      <label class="replace-day" for="ws-replace-day">
        <input type="checkbox" id="ws-replace-day" name="replaceDay" />
        <span><strong>Replace this day</strong>
          <small>Tick to edit saved numbers.</small>
        </span>
      </label>

      <button type="submit" class="save" id="ws-save-btn">Save</button>
      <p id="ws-form-err" class="form-hint" role="alert"></p>
      <p id="ws-saved" class="saved" role="status"></p>
      <p id="ws-wh-summary" class="wh-summary" role="status"></p>
    </form>
  `;

  const el = (id) => panel.querySelector('#ws-' + id);
  const SECTIONS = ['morning', 'afternoon', 'stock', 'delivery', 'delivery2'];
  let lastRecorded = null;
  let lastAvailable = null;
  let sjState = null;
  let recordedSeq = 0;
  let saving = false;
  let retOk = false; // v50: the sheet has the Sent back column for this day (dateHasEntries.returnedOk)
  // v51: Town, Home and Wakawaka (never St. John's). The tick moves every Stock left number into Sent back.
  const retOnShop = () => ['Town', 'Home', 'Bypass/Wakawaka'].includes(el('shop').value);
  // v51: "Sent back to dispatch: None / All / Some". Defaults when nothing is saved or tapped: Home All, Town and Wakawaka None.
  // Skipping the choice is normal: the default applies and nothing is flagged.
  // v53: the card shows at once from shop + date (December on). The sheet value is applied later only if the choice was not tapped.
  let retSaved = '';   // what the sheet already holds for this shop/day: 'all' | 'some' | 'none' | '' (blank = default)
  let retChoice = 'none'; // what the buttons show now
  let retTouched = false;
  const retDefault = () => (el('shop').value === 'Home' ? 'all' : 'none');
  const retEff = () => retSaved || retDefault();
  const retEligible = () => retOnShop() && !!el('date').value && el('date').value >= SENT_BACK_FROM;

  setupDateControl(el('date'), el('date-chips'));

  const isSj = () => /st\.?\s*john/i.test(el('shop').value);
  const isTown = () => el('shop').value === 'Town';
  const isTownExtra = (name) => TOWN_EXTRAS.includes(name);
  const isSjKind = (kind) => kind === 'delivery' || kind === 'delivery2';
  // v54: Town, Home and Wakawaka afternoon delivery is on demand, like St. John's: hidden behind "+ Add afternoon delivery".
  // It opens on a tap, or by itself when the loaded day already has afternoon entries (or something is typed in it).
  // afternoonKey = the shop|date the open section belongs to, so a date or shop change collapses it again.
  let afternoonOpen = false;
  let afternoonKey = '';
  const dayKey = () => el('shop').value + '|' + el('date').value;

  function sectionProducts(kind) {
    const list = isSjKind(kind)
      ? ST_JOHN_PRODUCTS
      : (isTown() ? [...PRODUCTS, ...TOWN_EXTRAS] : PRODUCTS);
    return list.filter((n, i) => list.indexOf(n) === i);
  }

  function hasRow(kind, name) {
    return !!panel.querySelector(`.row[data-section="${kind}"][data-product="${CSS.escape(name)}"]`);
  }

  function rowHtml(name, kind) {
    if (kind === 'stock') {
      return `
        <div class="row stock" data-product="${esc(name)}" data-section="stock">
          <span class="pname">${esc(displayName(name))} <span class="already-tag"></span><small class="avail" data-avail="${esc(name)}"></small></span>
          <input type="number" min="0" step="1" inputmode="numeric" aria-label="${esc(name)} stock left" data-kind="stock" data-name="${esc(name)}" />
          <label class="sold"><input type="checkbox" data-soldout="${esc(name)}" /> Out</label>
        </div>`;
    }
    return `
      <div class="row" data-product="${esc(name)}" data-section="${kind}">
        <span class="pname">${esc(displayName(name))} <span class="already-tag"></span></span>
        <input type="number" min="0" step="1" inputmode="numeric" aria-label="${esc(name)} ${kind} qty" data-kind="${kind}" data-name="${esc(name)}" />
      </div>`;
  }

  function wireStockRow(row) {
    if (!row || row.getAttribute('data-section') !== 'stock') return;
    const numIn = row.querySelector('input[type="number"]');
    const outBox = row.querySelector('input[type="checkbox"]');
    const outLabel = row.querySelector('.sold');
    if (!numIn || !outBox || !outLabel) return;

    const syncLabel = () => outLabel.classList.toggle('is-out', outBox.checked);

    outBox.addEventListener('change', () => {
      if (outBox.checked) {
        if (numIn.value === '' || Number(numIn.value) > 0) numIn.value = '0';
      } else if (numIn.value === '0') {
        numIn.value = '';
      }
      syncLabel();
    });

    numIn.addEventListener('input', () => {
      if (numIn.value === '') {
        outBox.checked = false;
      } else if (Number(numIn.value) === 0) {
        outBox.checked = true;
      } else if (Number(numIn.value) > 0) {
        outBox.checked = false;
      }
      syncLabel();
    });
    syncLabel();
  }

  function refreshAddMenu(kind) {
    const sel = el(`${kind}-add`);
    const btn = el(`${kind}-add-btn`);
    if (!sel || !btn) return;
    const left = sectionProducts(kind).filter((n) => !hasRow(kind, n));
    sel.innerHTML = left.length
      ? `<option value="">Add product…</option>${left.map((n) => `<option value="${esc(n)}">${esc(displayName(n))}</option>`).join('')}`
      : '<option value="">All products shown</option>';
    sel.disabled = !left.length || !!sel.closest('[hidden]');
    btn.disabled = !left.length || !!btn.closest('[hidden]');
  }

  function addProductRow(kind, name, auto) {
    if (!sectionProducts(kind).includes(name) || hasRow(kind, name)) return null;
    const box = el(`${kind}-rows`);
    box.insertAdjacentHTML('beforeend', rowHtml(name, kind));
    const row = box.lastElementChild;
    row.setAttribute('data-extra', auto ? 'auto' : 'user');
    if (!isSjKind(kind) && isTownExtra(name)) row.setAttribute('data-town-extra', '');
    wireStockRow(row);
    refreshAddMenu(kind);
    return row;
  }

  function dropEmptyAutoRows() {
    panel.querySelectorAll('.row[data-extra="auto"]').forEach((row) => {
      const inp = row.querySelector('input[type="number"]');
      const so = row.querySelector('input[type="checkbox"]');
      if ((!inp || inp.value === '') && !(so && so.checked)) row.remove();
    });
    SECTIONS.forEach(refreshAddMenu);
  }

  function renderInitialRows() {
    SECTIONS.forEach((k) => {
      const defaults = isSjKind(k) ? ST_JOHN_DEFAULTS : DEFAULT_PRODUCTS;
      const box = el(`${k}-rows`);
      box.innerHTML = defaults.map((n) => rowHtml(n, k)).join('');
      if (k === 'stock') box.querySelectorAll('.row.stock').forEach(wireStockRow);
      refreshAddMenu(k);
      el(`${k}-add-btn`).addEventListener('click', () => {
        const sel = el(`${k}-add`);
        if (!sel.value) return;
        const row = addProductRow(k, sel.value, false);
        if (row) {
          applyCachedMark(k, row);
          renderAvailable();
          row.querySelector('input[type="number"]')?.focus();
        }
      });
    });
  }

  // ---- v51: Sent back to dispatch (Town, Home, Wakawaka; December on): None / All / Some ----
  function renderRetRows() {
    el('ret-rows').innerHTML = RETURN_PRODUCTS.map((n) => rowHtml(n, 'ret')).join('');
  }
  const recStock = (n) => { const i = lastRecorded && lastRecorded.stock && lastRecorded.stock[n]; return i && Number(i.qty) > 0 ? Number(i.qty) : 0; };

  function retHint() {
    const rep = el('replace-day').checked;
    let t = '';
    if (retOk && !rep) {
      if (retSaved && retChoice !== retEff()) t = 'To change, tick Replace this day.';
      else if (retChoice === 'all' && el('shop').value !== 'Home' && RETURN_PRODUCTS.some((n) => recStock(n) > 0)) t = 'Stock left is already saved. Tick Replace this day.';
    }
    el('ret-hint').textContent = t; el('ret-hint').hidden = !t;
  }

  function setRetChoice(c, touched) {
    retChoice = c; if (touched) retTouched = true;
    el('ret-card').querySelectorAll('.ret-opt').forEach((b) => {
      const on = b.getAttribute('data-ret') === c;
      b.setAttribute('aria-checked', on ? 'true' : 'false');
      b.classList.toggle('on', on);
    });
    el('ret-all-line').hidden = c !== 'all';
    el('ret-body').hidden = c !== 'some';
    el('ret-body').querySelectorAll('input').forEach((i) => { i.disabled = c !== 'some' || el('ret-card').hidden; });
    retHint();
  }

  function revealRetCard() {
    const show = retEligible();
    el('ret-card').hidden = !show;
    el('ret-card').querySelectorAll('.ret-opt').forEach((b) => { b.disabled = !show; });
    return show;
  }

  // Typed numbers belong to one shop and one day: clear and reset to the default when either changes.
  // v53: show the card at once with the outlet default; do not wait for the sheet.
  function resetRet() {
    el('ret-rows').querySelectorAll('input').forEach((i) => { i.value = ''; });
    retOk = false; retSaved = ''; retTouched = false;
    el('ret-summary').textContent = '';
    el('ret-summary').hidden = true;
    el('ret-rows').querySelectorAll('.row').forEach((row) => {
      row.classList.remove('recorded');
      const tag = row.querySelector('.already-tag');
      if (tag) tag.textContent = '';
    });
    revealRetCard();
    setRetChoice(retDefault(), false);
  }

  function retSummaryText(map) {
    const parts = RETURN_PRODUCTS.filter((n) => map && map[n] && Number(map[n].qty) > 0).map((n) => `${displayName(n)} ${map[n].qty}`);
    if (retSaved === 'all') return parts.length ? 'All sent back: ' + parts.join(', ') : 'All Stock left sent back';
    return parts.length ? 'Sent back: ' + parts.join(', ') : '';
  }

  function syncRetCard(res) {
    const show = revealRetCard();
    retOk = show && !!res && res.returnedOk === true;
    const map = retOk ? (res.returned || {}) : {};
    retSaved = retOk && ['all', 'some', 'none'].includes(res.sentBack) ? res.sentBack : '';
    const txt = retSummaryText(map);
    el('ret-summary').textContent = txt;
    el('ret-summary').hidden = !txt;
    el('ret-rows').querySelectorAll('.row').forEach((row) => {
      const info = map[row.getAttribute('data-product')];
      row.classList.toggle('recorded', !!info);
      const tag = row.querySelector('.already-tag');
      if (tag) tag.textContent = info ? `already entered: ${qtyText(info)}` : '';
    });
    // Sheet value only wins if the person has not already tapped a choice.
    if (!retTouched) setRetChoice(retEff(), false); else setRetChoice(retChoice, false);
  }

  function qtyText(info) {
    if (!info) return '';
    if (info.qty === null || info.qty === undefined) return info.note || 'entered';
    return info.note ? `${info.qty} (${info.note})` : String(info.qty);
  }

  function applyCachedMark(kind, row) {
    const prod = row.getAttribute('data-product');
    const info = lastRecorded && lastRecorded[kind] && lastRecorded[kind][prod];
    if (!info) return;
    row.classList.add('recorded');
    const tag = row.querySelector('.already-tag');
    if (tag) tag.textContent = `already entered: ${qtyText(info)}`;
  }

  function clearRecordedMarks() {
    panel.querySelectorAll('.row.recorded').forEach((r) => r.classList.remove('recorded'));
    panel.querySelectorAll('.already-tag').forEach((t) => { t.textContent = ''; });
    ['morning-already', 'afternoon-already', 'stock-already', 'delivery-already', 'delivery2-already'].forEach((id) => {
      const line = el(id);
      if (line) { line.textContent = ''; line.classList.remove('show'); }
    });
    el('sj-money-rec').textContent = '';
    const cashLine = el('cash-already');
    if (cashLine) { cashLine.textContent = ''; cashLine.classList.remove('show'); }
    el('cash').closest('.cash-section')?.classList.remove('recorded');
    sjState = null;
    sjRender();
    el('ret-summary').hidden = true;
    el('ret-summary').textContent = '';
    el('date-recorded').classList.remove('show');
  }

  function markSection(kind, recordedMap, alreadyId, label) {
    const parts = [];
    (isSjKind(kind) ? ST_JOHN_PRODUCTS : sectionProducts(kind)).forEach((name) => {
      const info = recordedMap && recordedMap[name];
      if (!info) return;
      if (!hasRow(kind, name)) addProductRow(kind, name, true);
      const row = panel.querySelector(`.row[data-section="${kind}"][data-product="${CSS.escape(name)}"]`);
      if (row) {
        row.classList.add('recorded');
        const tag = row.querySelector('.already-tag');
        if (tag) tag.textContent = `already entered: ${qtyText(info)}`;
      }
      parts.push(`${name} ${qtyText(info)}`);
    });
    if (parts.length) {
      const line = el(alreadyId);
      if (line) {
        line.textContent = `${label}: ${parts.join(', ')}`;
        line.classList.add('show');
      }
    }
  }

  function typedDelivery(kind, name) {
    const inp = panel.querySelector(`input[data-kind="${kind}"][data-name="${CSS.escape(name)}"]`);
    if (!inp || inp.value === '' || !(Number(inp.value) > 0)) return 0;
    const rec = lastRecorded && lastRecorded[kind] && lastRecorded[kind][name];
    return rec ? 0 : Number(inp.value);
  }

  function availText(name) {
    if (!lastAvailable) return '';
    const a = lastAvailable[name];
    const typed = el('replace-day').checked ? 0 : typedDelivery('morning', name) + typedDelivery('afternoon', name);
    if (!a && !typed) return 'Available —';
    const base = a ? a.total : 0;
    return `Available ${base + typed}${typed ? ` (incl. ${typed} typed)` : ''}`;
  }

  function renderAvailable() {
    const on = !!lastAvailable && !isSj();
    el('stock-avail-note').hidden = !on;
    panel.querySelectorAll('[data-avail]').forEach((node) => {
      const t = on ? availText(node.getAttribute('data-avail')) : '';
      node.textContent = t;
      node.classList.toggle('avail-none', /—$/.test(t));
    });
  }

  function updateDayWarnings() {
    el('day-warnings').innerHTML = renderDayWarnings(el('date').value, el('shop').value);
    updatePartialHint();
  }

  function updatePartialHint() {
    const warn = el('partial-warn');
    if (isSj()) { warn.hidden = true; return; }
    const hasM = collect('morning', true).length > 0;
    const hasA = collect('afternoon', true).length > 0;
    const hasS = collectStock().length > 0;
    const hasC = Number(el('cash').value || 0) > 0;
    const partsCount = [hasM || hasA, hasS, hasC].filter(Boolean).length;
    if (partsCount > 0 && partsCount < 3) {
      warn.hidden = false;
      warn.textContent = 'Partial day: you can save just these sections now and enter the rest later.';
    } else {
      warn.hidden = true;
    }
  }

  // Handovers
  function hoRefreshAdd(block) {
    const sel = block.querySelector('.ho-add-sel');
    const have = Array.from(block.querySelectorAll('[data-ho-product]')).map((r) => r.getAttribute('data-ho-product'));
    const left = HANDOVER_PRODUCTS.filter((n) => !have.includes(n));
    sel.innerHTML = `<option value="">Add product…</option>${left.map((n) => `<option value="${esc(n)}">${esc(hoLabel(n))}</option>`).join('')}`;
    sel.disabled = !left.length;
  }

  function hoRenumber() {
    panel.querySelectorAll('#ws-ho-blocks .ho-block').forEach((b, i) => {
      b.querySelector('.ho-head strong').textContent = `Handover ${i + 1}`;
    });
  }

  function hoItemRow(name) {
    return `<div class="row" data-ho-product="${esc(name)}"><span class="pname">${esc(hoLabel(name))}</span><input type="number" min="0" step="1" inputmode="numeric" data-ho-qty="${esc(name)}" aria-label="${esc(name)} handed over" /></div>`;
  }

  function addHandoverBlock() {
    const box = el('ho-blocks');
    const id = hoId();
    const n = box.children.length + 1;
    box.insertAdjacentHTML('beforeend', `
      <div class="ho-block" data-ho-id="${id}">
        <div class="ho-head"><strong>Handover ${n}</strong><button type="button" class="ho-remove">✕ Remove</button></div>
        <label>Time <input type="time" class="ho-time" /></label>
        <div class="ho-pair">
          <label>Who gave <input type="text" maxlength="60" class="ho-giver" /></label>
          <label>Who received <input type="text" maxlength="60" class="ho-receiver" /></label>
        </div>
        <div class="ho-items">${HANDOVER_DEFAULTS.map(hoItemRow).join('')}</div>
        <select class="ho-add-sel" aria-label="Add product to handover"></select>
        <label>Cash handed over (Kwacha) <span class="ho-req">(required, 0 if none)</span> <input type="number" min="0" step="1" inputmode="numeric" class="ho-cash" placeholder="e.g. 45000 or 0" /></label>
        <label>Note (optional) <textarea maxlength="300" rows="2" class="ho-note"></textarea></label>
        <p class="ho-err" role="alert"></p>
      </div>`);
    const block = box.lastElementChild;
    hoRefreshAdd(block);
    block.querySelector('.ho-add-sel').addEventListener('change', function () {
      if (!this.value) return;
      block.querySelector('.ho-items').insertAdjacentHTML('beforeend', hoItemRow(this.value));
      hoRefreshAdd(block);
    });
    block.querySelector('.ho-remove').addEventListener('click', () => {
      block.remove();
      hoRenumber();
    });
    return block;
  }

  function hoBlank(h) {
    return !h.time && !h.giver && !h.receiver && !h.note && h.cash === '' && !h.items.length;
  }

  function collectHandovers() {
    return Array.from(panel.querySelectorAll('#ws-ho-blocks .ho-block')).map((b) => {
      const items = [];
      b.querySelectorAll('[data-ho-qty]').forEach((inp) => {
        if (inp.value !== '') items.push({ name: inp.getAttribute('data-ho-qty'), qty: inp.value });
      });
      return {
        id: b.getAttribute('data-ho-id'),
        time: (b.querySelector('.ho-time')?.value || '').trim(),
        giver: (b.querySelector('.ho-giver')?.value || '').trim(),
        receiver: (b.querySelector('.ho-receiver')?.value || '').trim(),
        cash: (b.querySelector('.ho-cash')?.value || '').trim(),
        note: (b.querySelector('.ho-note')?.value || '').trim(),
        items
      };
    });
  }

  function checkHandovers(list) {
    let bad = 0;
    panel.querySelectorAll('#ws-ho-blocks .ho-block').forEach((b, i) => {
      const h = list[i];
      const f = [];
      if (!hoBlank(h)) {
        if (!h.giver) f.push('who gave');
        if (!h.receiver) f.push('who received');
        if (h.cash === '') f.push('cash handed over (type 0 if no cash)');
        if (h.items.some((it) => !/^\d+$/.test(String(it.qty))) || (h.cash !== '' && !/^\d+$/.test(h.cash))) {
          f.push('whole numbers only');
        }
      }
      b.querySelector('.ho-err').textContent = f.length ? 'Needs: ' + f.join(', ') : '';
      if (f.length) bad++;
    });
    return bad;
  }

  // v54: Town/Home/Wakawaka afternoon on demand
  function afternoonTyped() {
    return Array.from(panel.querySelectorAll('#ws-afternoon-rows input[type="number"]')).some((i) => i.value !== '');
  }
  function openAfternoon() {
    afternoonOpen = true;
    afternoonKey = dayKey();
  }
  function syncAfternoon() {
    const sj = isSj();
    const open = !sj && ((afternoonOpen && afternoonKey === dayKey()) || afternoonTyped());
    const card = el('afternoon-card'), btn = el('afternoon-btn');
    card.hidden = sj || !open;
    btn.hidden = sj || open;
    // The sheet read can open it without applyShopState, so set disabled here too (hidden = disabled, as elsewhere).
    card.querySelectorAll('input, select, button').forEach((n) => { n.disabled = card.hidden; });
    btn.disabled = btn.hidden;
  }

  // St. John's
  function sjShowPm() {
    el('sj-pm').hidden = false;
    el('sj-pm-btn').hidden = true;
    applyShopState();
  }

  function sjTyped(kind, name) {
    const i = panel.querySelector(`input[data-kind="${kind}"][data-name="${CSS.escape(name)}"]`);
    return i && i.value !== '' && Number(i.value) > 0 ? Number(i.value) : null;
  }

  function sjRender() {
    const box = el('sj-balance');
    if (!box) return;
    if (!isSj() || !sjState) {
      box.innerHTML = '';
      el('sj-restore-wrap').hidden = true;
      return;
    }
    const st = sjState;
    const prices = st.prices || {};
    const m = st.money || {};
    const replaceDay = el('replace-day').checked;
    const rec = { delivery: st.morning || st.delivery || {}, delivery2: st.afternoon || {} };
    let value = 0;
    const unpriced = [];
    ST_JOHN_PRODUCTS.forEach((name) => {
      ['delivery', 'delivery2'].forEach((k) => {
        const r = rec[k][name] && rec[k][name].qty;
        const t = sjTyped(k, name);
        const q = t != null && (replaceDay || r == null) ? t : (r || 0);
        if (!q) return;
        if (prices[name] == null) { if (!unpriced.includes(name)) unpriced.push(name); }
        else value += q * prices[name];
      });
    });
    const tp = el('paidAmount').value !== '' ? Number(el('paidAmount').value) : null;
    const paid = tp != null && (replaceDay || m.paidAmount == null) ? tp : (m.paidAmount || 0);
    const bf = m.broughtForward;
    const bal = bf == null ? null : bf + value - paid;
    let html = `
      <div><span>Brought forward</span><strong>${bf == null ? 'not set' : kw(bf)}</strong></div>
      <div><span>+ Today's deliveries</span><strong>${kw(value)}</strong></div>
      <div><span>− Paid today</span><strong>${kw(paid)}</strong></div>
      <div class="sj-total"><span>= Current balance</span><strong>${bal == null ? '—' : kw(bal)} <small>(calculated)</small></strong></div>`;
    if (unpriced.length) html += `<p class="hint show">No St. John's price yet for ${esc(unpriced.join(', '))}.</p>`;
    const overridden = m.balance != null && m.balanceCalculated === false;
    if (overridden) html += `<p class="note">Balance in sheet was replaced by hand: <strong>${kw(m.balance)}</strong></p>`;
    el('sj-restore-wrap').hidden = !overridden;
    box.innerHTML = html;
  }

  function applyShopState() {
    const sj = isSj();
    el('morning-h').textContent = sj ? "St. John's delivery" : 'Morning delivery';
    el('morning-rows').hidden = sj;
    el('legacy-note').hidden = sj;
    panel.querySelector('[data-add="morning"]').hidden = sj;
    ['stock-h', 'cash-h', 'ho-h'].forEach((id) => {
      el(id).closest('section').hidden = sj;
    });
    syncAfternoon();
    el('stjohn-delivery').hidden = !sj;
    el('ho-add-btn').disabled = sj;

    panel.querySelectorAll('#ws-entry input, #ws-entry select, #ws-entry button').forEach((node) => {
      if (node.id !== 'ws-save-btn' && node.id !== 'ws-shop') {
        node.disabled = !!node.closest('[hidden]');
      }
    });
    if (!isTown()) {
      panel.querySelectorAll('.row[data-town-extra]').forEach((r) => r.remove());
    }
    SECTIONS.forEach(refreshAddMenu);
    updateDayWarnings();
    if (sj) sjRender();
  }

  // v48: Cash "already entered". The sheet is the source (res.cash from dateHasEntries). An older sheet script sends no
  // `cash` field: then nothing is shown, except a Cash save from this phone that landed this session.
  const cashLanded = new Set();
  function markCash(res) {
    if (isSj()) return;
    const key = el('date').value + '|' + el('shop').value;
    const known = res && typeof res.cash === 'boolean';
    const entered = known ? res.cash : cashLanded.has(key);
    if (!entered) return;
    const amt = known && res.cashAmount != null ? res.cashAmount : null;
    const line = el('cash-already');
    line.textContent = amt != null ? 'Entered amount: ' + kw(amt) : 'Entered';
    line.classList.add('show');
    el('cash').closest('.cash-section')?.classList.add('recorded');
  }

  function applyRecorded(res) {
    clearRecordedMarks();
    lastAvailable = res && !isSj() && res.available ? res.available : null;
    if (isSj() && res) {
      sjState = res;
      if (res.afternoon && Object.keys(res.afternoon).length) sjShowPm();
      sjRender();
    }
    lastRecorded = res && res.hasEntries ? res : null;
    if (lastAvailable) {
      sectionProducts('stock').forEach((name) => {
        if (lastAvailable[name] && lastAvailable[name].total > 0 && !hasRow('stock', name)) {
          addProductRow('stock', name, true);
        }
      });
    }
    renderAvailable();
    markCash(res);
    syncRetCard(res);
    if (!res || !res.hasEntries) return;
    el('date-recorded').classList.add('show');
    if (isSj()) {
      markSection('delivery', res.morning || res.delivery, 'delivery-already', 'Already entered (morning)');
      markSection('delivery2', res.afternoon, 'delivery2-already', 'Already entered (afternoon)');
      const m = res.money || {};
      el('sj-money-rec').textContent = m.paidAmount != null ? `Paid today: ${kw(m.paidAmount)} already entered` : '';
      return;
    }
    markSection('morning', res.morning, 'morning-already', 'Already entered (morning)');
    markSection('afternoon', res.afternoon, 'afternoon-already', 'Already entered (afternoon)');
    markSection('stock', res.stock, 'stock-already', 'Already entered (stock)');
    if (res.afternoon && Object.keys(res.afternoon).length) openAfternoon(); // v54
    syncAfternoon();
    renderAvailable();
  }

  async function checkDateRecorded() {
    const date = el('date').value;
    const shop = el('shop').value;
    const seq = ++recordedSeq;
    clearRecordedMarks();
    lastRecorded = null;
    lastAvailable = null;
    renderAvailable();
    dropEmptyAutoRows();
    updateDayWarnings();
    el('source').hidden = true;
    if (!date) return;
    // This phone's copy from earlier today first (marked as such), then the sheet in the background.
    const last = getLastRead('wholesale', date + '|' + shop);
    if (last) {
      applyRecorded(last.data);
      el('source').textContent = `“Already entered” marks are from what this phone loaded at ${last.at}. The sheet may have more now.`;
      el('source').hidden = false;
    }
    try {
      const res = await callApi('dateHasEntries', { date, shop }, { isWrite: false });
      if (seq !== recordedSeq) return;
      if (res && (res.date !== date || res.shop !== shop)) return;
      if (res && res.error === undefined) saveLastRead('wholesale', date + '|' + shop, res);
      el('source').hidden = true;
      applyRecorded(res);
    } catch (err) {
      if (seq !== recordedSeq) return;
      if (!last) {
        clearRecordedMarks();
        el('source').textContent = 'No answer from the sheet, so “already entered” marks can’t show. You can still type and Save; the sheet keeps any number it already has.';
        el('source').hidden = false;
      }
    }
  }

  function collect(kind, allowZero) {
    return Array.from(panel.querySelectorAll(`input[data-kind="${kind}"]`))
      .map((inp) => {
        const raw = inp.value;
        const qty = raw === '' ? NaN : Number(raw);
        return {
          name: inp.getAttribute('data-name'),
          qty: isFinite(qty) ? qty : 0,
          explicitZero: allowZero && raw !== '' && Number(raw) === 0
        };
      })
      .filter((r) => (allowZero ? r.qty > 0 || r.explicitZero : r.qty > 0));
  }

  function collectStock() {
    const out = [];
    sectionProducts('stock').forEach((name) => {
      const qtyEl = panel.querySelector(`input[data-kind="stock"][data-name="${CSS.escape(name)}"]`);
      const so = panel.querySelector(`input[data-soldout="${CSS.escape(name)}"]`);
      const raw = qtyEl ? qtyEl.value : '';
      const qty = raw === '' ? NaN : Number(raw);
      const sold_out = !!(so && so.checked) || (raw !== '' && qty === 0);
      if ((isFinite(qty) && qty > 0) || sold_out) {
        out.push({ name, qty: isFinite(qty) && qty > 0 ? qty : 0, sold_out });
      }
    });
    return out;
  }

  // v52: View handovers (same card as Report, this shop and date). Loads only when tapped.
  let hoViewSeq = 0, hoViewOpen = false, hoViewCache = null;
  function hoReportStale() { try { return localStorage.getItem(REPORT_STALE_KEY) === '1'; } catch (e) { return false; } }
  function collapseHoView() {
    hoViewSeq++;
    hoViewOpen = false;
    const box = el('ho-view'), btn = el('ho-view-btn');
    if (box) { box.hidden = true; box.innerHTML = ''; }
    if (btn) { btn.textContent = 'View handovers'; btn.setAttribute('aria-expanded', 'false'); }
  }
  async function toggleHoView() {
    if (hoViewOpen) { collapseHoView(); return; }
    const date = el('date').value, shop = el('shop').value;
    const my = ++hoViewSeq;
    const box = el('ho-view'), btn = el('ho-view-btn');
    hoViewOpen = true;
    box.hidden = false;
    btn.textContent = 'Hide handovers';
    btn.setAttribute('aria-expanded', 'true');
    box.innerHTML = '<p class="note">Loading…</p>';
    try {
      const stale = hoReportStale();
      let r = (!stale && hoViewCache && hoViewCache.date === date) ? hoViewCache.data : null;
      const [mod, data] = await Promise.all([
        import('./report-full.js'),
        r ? Promise.resolve(null) : callApi('readReportFull', { date, force: stale })
      ]);
      if (my !== hoViewSeq) return;
      if (!r) {
        if (!data || data.ok === false) throw new Error((data && data.error) || 'not loaded');
        hoViewCache = { date, data };
        r = data;
      }
      mod.renderHandoversForShop(box, r, shop);
    } catch (err) {
      if (my !== hoViewSeq) return;
      box.innerHTML = '<p class="note">Handovers could not load. They need internet. Tap Hide handovers, then try again.</p>';
    }
  }

  // Events
  el('refresh').addEventListener('click', checkDateRecorded);
  el('ret-card').querySelectorAll('.ret-opt').forEach((b) => b.addEventListener('click', () => setRetChoice(b.getAttribute('data-ret'), true)));
  el('date').addEventListener('change', () => { resetRet(); collapseHoView(); syncAfternoon(); checkDateRecorded(); }); // v54: collapse afternoon for the new day
  el('shop').addEventListener('change', () => {
    try { localStorage.setItem('bakery.shop', el('shop').value); } catch (e) {}
    resetRet();
    collapseHoView();
    applyShopState();
    checkDateRecorded();
  });
  el('replace-day').addEventListener('change', () => {
    retHint();
    renderAvailable();
    if (isSj()) sjRender();
  });
  el('entry').addEventListener('input', (e) => {
    const k = e.target?.getAttribute?.('data-kind');
    if (k === 'morning' || k === 'afternoon') renderAvailable();
    if (isSj()) sjRender();
    updatePartialHint();
  });
  el('ho-add-btn').addEventListener('click', () => {
    const b = addHandoverBlock();
    b.querySelector('.ho-time')?.focus();
  });
  el('ho-view-btn').addEventListener('click', () => { toggleHoView(); });
  el('afternoon-btn').addEventListener('click', () => {
    openAfternoon();
    applyShopState();
    panel.querySelector('#ws-afternoon-rows input')?.focus();
  });
  el('sj-pm-btn').addEventListener('click', () => {
    sjShowPm();
    panel.querySelector('#ws-delivery2-rows input')?.focus();
  });
  el('sj-replace-bal').addEventListener('change', (e) => {
    el('sj-replace-box').hidden = !e.target.checked;
    if (e.target.checked) el('sj-restore').checked = false;
    applyShopState();
  });
  el('sj-restore').addEventListener('change', (e) => {
    if (e.target.checked) {
      el('sj-replace-bal').checked = false;
      el('sj-replace-box').hidden = true;
      applyShopState();
    }
  });

  el('entry').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (saving) return;

    const formErr = el('form-err');
    const saved = el('saved');
    const summary = el('wh-summary');
    const btn = el('save-btn');
    saved.classList.remove('show');
    summary.classList.remove('show');
    formErr.classList.remove('show');

    const dateVal = el('date').value;
    if (!dateVal) {
      el('date-err').classList.add('show');
      el('date').focus();
      return;
    }
    el('date-err').classList.remove('show');

    const sj = isSj();
    // v45 zero fix: a typed 0 (not an empty box) counts for morning too and is sent as explicitZero.
    const morning = collect('morning', true);
    const afternoon = collect('afternoon', true);
    const stock = collectStock();
    // v51: what goes to dispatch. None: nothing. Some: only the typed list. All (Town, Wakawaka): every Stock left number becomes Sent back and
    // Stock left is sent as 0 (Home's Stock left already reaches the room as "Home returns", so Home's All sends nothing extra).
    let returned = [], sentBack;
    if (retEligible()) {
      const eff = retEff(), isHome = el('shop').value === 'Home';
      if (retChoice === 'some') returned = collect('ret', true);
      if (retChoice === 'all' && !isHome) {
        RETURN_PRODUCTS.forEach((n) => {
          const typed = stock.find((x) => x.name === n && x.qty > 0), left = typed ? typed.qty : recStock(n);
          if (!(left > 0)) return;
          returned.push({ name: n, qty: left, explicitZero: false });
          const i = stock.findIndex((x) => x.name === n); if (i >= 0) stock.splice(i, 1);
          stock.push({ name: n, qty: 0, sold_out: true });
        });
      }
      // retTouched: send the tap even if the sheet has not arrived yet (retEff would still be the default).
      if (retTouched || retChoice !== eff || (retChoice === 'all' && !isHome && returned.length)) sentBack = retChoice;
    }
    const cashVal = el('cash').value !== '' ? Number(el('cash').value) : 0;
    const hasCash = cashVal > 0;
    const sjRepl = sj && el('sj-replace-bal').checked;
    const sjRestore = sj && el('sj-restore').checked;

    if (sjRepl && el('balance').value === '') {
      formErr.textContent = 'Type the correct balance, or untick Replace balance.';
      formErr.classList.add('show');
      return;
    }

    const hasEntry = sj
      ? !!(collect('delivery', false).length || collect('delivery2', false).length || el('paidAmount').value !== '' || sjRepl || sjRestore)
      : !!(morning.length || afternoon.length || stock.length || hasCash || returned.length || sentBack !== undefined);

    const allHo = sj ? [] : collectHandovers();
    const handovers = allHo.filter((h) => !hoBlank(h));
    const hoBad = sj ? 0 : checkHandovers(allHo);

    if (!hasEntry && !handovers.length) {
      formErr.textContent = sj ? 'Enter a delivery or Paid amount.' : 'Enter a delivery, stock left, Out, cash, sent back, or handover.';
      formErr.classList.add('show');
      return;
    }
    if (hoBad) {
      formErr.textContent = 'Fix the handover marked in red — nothing was saved.';
      formErr.classList.add('show');
      return;
    }

    const who = getWho() || 'entry-app';
    let body;
    if (sj) {
      body = {
        date: dateVal,
        who,
        shop: el('shop').value,
        morning: collect('delivery', false),
        afternoon: collect('delivery2', false),
        paidAmount: el('paidAmount').value,
        replaceDay: el('replace-day').checked,
        hasEntry,
        handovers: []
      };
      if (sjRepl) { body.replaceBalance = true; body.balance = el('balance').value; }
      if (sjRestore) body.restoreBalance = true;
    } else {
      body = {
        date: dateVal,
        who,
        shop: el('shop').value,
        morning,
        afternoon,
        stock,
        cash: hasCash ? cashVal : '',
        replaceDay: el('replace-day').checked,
        hasEntry,
        handovers
      };
      if (returned.length) body.returned = returned;
      if (sentBack !== undefined) body.sentBack = sentBack;
    }

    if ((sjRepl || sjRestore) && looksOffline()) {
      formErr.textContent = 'Replace or restore balance needs internet, because it changes a number already in the sheet. Untick it to save the rest now.';
      formErr.classList.add('show');
      return;
    }

    // Kept on this phone first; sent to the sheet in the background. Same sheet rules when it lands.
    const action = sj ? 'saveStJohnEntry' : 'saveEntryWithHandovers';
    const shopLabel = el('shop').selectedOptions[0].textContent;
    queueSave({ screen: 'wholesale', action, payload: body, label: `Wholesale ${shopLabel} ${dmy(dateVal)}`, date: dateVal, meta: { shop: body.shop } });
    handovers.forEach((h) => { panel.querySelector(`.ho-block[data-ho-id="${h.id}"]`)?.remove(); });
    hoRenumber();
    saved.textContent = `${waitingText()} (${shopLabel}, ${dmy(dateVal)}).`;
    saved.classList.add('show');
    notifySaved('Saved on this phone');
    el('ret-rows').querySelectorAll('input').forEach((i) => { i.value = ''; });
    retTouched = false; setRetChoice(retEff(), false); // v51: back to what the sheet holds (or the default)
    panel.querySelectorAll('#ws-entry input[type="number"]').forEach((inp) => { inp.value = ''; });
    panel.querySelectorAll('#ws-entry input[type="checkbox"]').forEach((cb) => {
      cb.checked = false;
      cb.closest('.sold')?.classList.remove('is-out');
    });
    if (sj) { el('sj-replace-box').hidden = true; applyShopState(); }
    updatePartialHint();
  });

  const seen = {};
  allItems().forEach((x) => { seen[x.id] = `${x.state}|${x.message || ''}`; });
  onOutboxChange((list) => {
    list.forEach((x) => {
      const key = `${x.state}|${x.message || ''}`;
      const before = seen[x.id];
      seen[x.id] = key;
      if (x.screen !== 'wholesale' || before === key) return;
      const waitingNote = x.state === 'waiting' && String(x.message || '').trim();
      if (x.state !== 'landed' && x.state !== 'accepted' && x.state !== 'rejected' && x.state !== 'check' && x.state !== 'needs_check' && !waitingNote) return;
      if (!panel.isConnected) return;
      const bad = x.state === 'rejected' || x.state === 'check' || x.state === 'needs_check' || waitingNote;
      // One latest state only — hide waiting green, success summary, and error together first.
      if (bad) clearSaveToast();
      el('saved').classList.remove('show');
      el('saved').textContent = '';
      el('form-err').classList.remove('show');
      el('form-err').textContent = '';
      el('wh-summary').classList.remove('show');
      el('wh-summary').textContent = '';
      const elx = bad ? el('form-err') : el('wh-summary');
      elx.textContent = waitingNote ? statusLine(x) : `${x.label}: ${statusLine(x)}`;
      elx.classList.add('show');
      if (x.state === 'landed' && x.action === 'saveEntryWithHandovers' && Number(x.payload?.cash) > 0 && x.meta?.shop) {
        cashLanded.add(x.date + '|' + x.meta.shop); // v48: a Cash save from this phone reached the sheet
      }
      if (x.date === el('date').value && x.meta?.shop === el('shop').value) checkDateRecorded();
    });
  });

  try {
    const savedShop = localStorage.getItem('bakery.shop');
    if (savedShop && SHOPS.some((s) => s.value === savedShop)) {
      el('shop').value = savedShop;
    }
  } catch (e) {}

  renderInitialRows();
  renderRetRows();
  resetRet(); // v53: card + default visible before the sheet read
  applyShopState();
  await checkDateRecorded();
}
