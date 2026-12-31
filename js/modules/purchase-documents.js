import { supabase } from '../core/supabase.js';
import { startPage } from '../core/shell.js';
import { ui } from '../core/ui.js';
import { exportSheets } from '../core/export.js';
import { openAttachmentsDialog, uploadAttachment, validateFile, ALLOWED_EXT, clipCell, clipHead, fillClips } from '../core/attachments.js';

const ctx = await startPage();

const TYPE = document.body.dataset.docType === 'credit_note' ? 'credit_note' : 'bill';
const LABEL = TYPE === 'bill' ? 'Bill' : 'Supplier credit note';
const TRX = TYPE === 'bill' ? 'supplier_bill' : 'supplier_credit_note';

const toolbar = document.getElementById('toolbar');
const hint = document.getElementById('hint');
const panel = document.getElementById('panel');

const CAN_DRAFT = ctx ? ['owner', 'admin', 'accountant', 'clerk'].includes(ctx.role) : false;
const CAN_RATE = ctx ? ctx.canEdit : false;

let docs = [];
let suppliers = [];
let currencies = [];
let terms = [];
let taxes = [];
let items = [];
let accounts = [];
let assetCats = [];
let projects = [];
let base = '';
let balances = null;
let statusFilter = 'all';
let needle = '';

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = (n, d = 2) => Number(n).toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: d });
const qtyFmt = (n) => Number(n).toLocaleString(undefined, { maximumFractionDigits: 4 });
const roundTo = (n, d) => { const f = 10 ** d; return Math.round((n + Number.EPSILON) * f) / f; };
const todayIso = () => new Date().toISOString().slice(0, 10);
const decOf = (code) => { const c = currencies.find((x) => x.code === code); return c && c.currencies ? c.currencies.decimals : 2; };
function btn(text, cls, onClick) {
  const b = el('button', `btn ${cls}`.trim(), text);
  b.type = 'button';
  b.addEventListener('click', onClick);
  return b;
}
function option(select, value, text) {
  const o = el('option', '', text);
  o.value = value;
  select.append(o);
}
function calcDue(termsId, dateStr) {
  const t = terms.find((x) => x.id === termsId);
  if (!dateStr) return '';
  if (!t) return dateStr;
  const d = new Date(`${dateStr}T00:00:00Z`);
  if (t.basis === 'days_from_month_end') d.setUTCMonth(d.getUTCMonth() + 1, 0);
  d.setUTCDate(d.getUTCDate() + t.days);
  return d.toISOString().slice(0, 10);
}
const projLabel = (p) => `${p.code} - ${p.name}`;

/* ---------- data ---------- */

async function load() {
  const cid = ctx.companyId;
  const [d, s, cu, t, tx, it, a, ac, pr] = await Promise.all([
    supabase.from('purchase_documents').select('*, suppliers(code, name)').eq('company_id', cid).eq('doc_type', TYPE)
      .order('doc_date', { ascending: false }).order('created_at', { ascending: false }).limit(300),
    supabase.from('suppliers').select('id, code, name').eq('company_id', cid).eq('is_active', true).order('code'),
    supabase.from('company_currencies').select('code, is_base, currencies(decimals)').eq('company_id', cid).order('code'),
    supabase.from('payment_terms').select('id, code, name, basis, days').eq('company_id', cid).eq('is_active', true).order('code'),
    supabase.from('tax_codes').select('id, code, name, rate, applies_to').eq('company_id', cid).eq('is_active', true).order('code'),
    supabase.from('items').select('id, code, name, purchase_tax_code_id, item_categories(is_purchasable, purchase_tax_code_id)')
      .eq('company_id', cid).eq('is_active', true).eq('item_type', 'service').order('code'),
    supabase.from('gl_accounts').select('id, code, name').eq('company_id', cid)
      .eq('is_posting', true).eq('is_active', true).is('control_type', null).order('code'),
    supabase.from('asset_categories').select('id, code, name').eq('company_id', cid).eq('is_active', true).order('code'),
    supabase.from('projects').select('id, code, name, status').eq('company_id', cid).order('code'),
  ]);
  for (const r of [d, s, cu, t, tx, it, a, ac, pr]) if (r.error) throw r.error;
  docs = d.data;
  suppliers = s.data;
  currencies = cu.data;
  terms = t.data;
  taxes = tx.data.filter((x) => x.applies_to === 'purchases' || x.applies_to === 'both');
  items = it.data.filter((x) => x.item_categories && x.item_categories.is_purchasable);
  accounts = a.data;
  assetCats = ac.data;
  projects = pr.data;
  base = (currencies.find((x) => x.is_base) || {}).code || '';
  balances = await openBalances();
  // The list holds the latest 300; add older documents that are still open, so Unpaid shows them all
  if (balances) {
    const have = new Set(docs.map((x) => x.id));
    const missing = [...balances.keys()].filter((id) => !have.has(id));
    for (let i = 0; i < missing.length; i += 100) {
      const { data, error } = await supabase.from('purchase_documents').select('*, suppliers(code, name)')
        .eq('company_id', cid).in('id', missing.slice(i, i + 100));
      if (error) throw error;
      docs.push(...data);
    }
    if (missing.length) docs.sort((a, b) => b.doc_date.localeCompare(a.doc_date) || String(b.created_at).localeCompare(String(a.created_at)));
  }
}

// What is still open on each posted document today, after payments, refunds and applied credits.
// A posted document that is not listed is fully settled. Null when it could not be read: the column then stays blank.
async function openBalances() {
  const out = new Map();
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase.rpc('purchase_open_items', { p_company: ctx.companyId, p_supplier: null, p_as_of: todayIso() })
      .range(from, from + 999);
    if (error) { console.error(error); return null; }
    data.filter((i) => i.doc_kind === TYPE).forEach((i) => out.set(i.doc_id, Math.abs(Number(i.outstanding))));
    if (data.length < 1000) return out;
  }
}
const balanceOf = (d) => (d.status !== 'posted' || !balances ? null : (balances.get(d.id) || 0));

async function refresh() {
  try { await load(); } catch (e) { ui.errorFrom(e, `Could not load ${LABEL.toLowerCase()}s.`); }
  render();
}

async function supplierDefaults(id) {
  if (!id) return null;
  const { data, error } = await supabase.rpc('supplier_defaults', { p_supplier: id });
  return error || !data || !data.length ? null : data[0];
}

/* ---------- list ---------- */

function render() {
  hint.textContent = `${LABEL}s post to the ledger when you post them. Posted documents are locked`
    + (TYPE === 'bill' ? ': correct them with a supplier credit note. Stock items are billed by matching them to goods received.' : '.');
  toolbar.replaceChildren();
  if (CAN_DRAFT) toolbar.append(btn(`New ${LABEL.toLowerCase()}`, 'btn-primary', () => openEditor(null)));
  const box = el('input');
  box.type = 'search';
  box.placeholder = 'Search';
  box.value = needle;
  box.style.maxWidth = '240px';
  box.addEventListener('input', () => { needle = box.value.trim().toLowerCase(); renderTable(); });
  const sel = el('select', 'compact');
  [['all', 'All'], ['draft', 'Drafts'], ['posted', 'Posted'], ['open', TYPE === 'bill' ? 'Unpaid' : 'Unused']].forEach(([v, l]) => option(sel, v, l));
  sel.value = statusFilter;
  sel.addEventListener('change', () => { statusFilter = sel.value; renderTable(); });
  toolbar.append(box, sel, el('span', 'spacer'), btn('Export to Excel', '', doExport));
  renderTable();
}

const supName = (d) => (d.suppliers ? `${d.suppliers.code} - ${d.suppliers.name}` : '');
function visible() {
  // Unpaid / Unused: posted with something still open today
  const keep = (d) => (statusFilter === 'open' ? balanceOf(d) > 0 : (statusFilter === 'all' || d.status === statusFilter));
  return docs.filter((d) => keep(d)
    && (!needle || [d.doc_no, d.supplier_ref, supName(d), d.reference, d.doc_date].some((x) => String(x || '').toLowerCase().includes(needle))));
}

function renderTable() {
  if (!docs.length) { panel.innerHTML = `<p class="muted">No ${LABEL.toLowerCase()}s yet.</p>`; return; }
  const list = visible();
  if (!list.length) { panel.innerHTML = '<p class="muted">Nothing matches.</p>'; return; }
  const body = list.map((d) => {
    const bal = balanceOf(d);
    return `<tr class="clickable" data-id="${d.id}">
    <td>${esc(d.doc_no || 'Draft')}</td><td>${d.doc_date}</td><td>${esc(supName(d))}</td><td>${esc(d.supplier_ref)}</td>
    <td>${esc(d.currency_code)}</td><td class="num">${money(d.gross_total, decOf(d.currency_code))}</td>
    <td class="num">${bal === null ? '' : money(bal, decOf(d.currency_code))}</td>
    <td><span class="badge ${d.status === 'posted' ? 'open' : 'st-update'}">${d.status === 'posted' ? 'Posted' : 'Draft'}</span></td>
    ${clipCell('purchase_documents', d.id)}</tr>`;
  }).join('');
  panel.innerHTML = `<div class="table-wrap"><table class="grid"><thead><tr>
    <th>No</th><th>Date</th><th>Supplier</th><th>Supplier ref</th><th>Cur</th><th style="text-align:right">Total</th>
    <th style="text-align:right">${TYPE === 'bill' ? 'Balance' : 'Unused'}</th><th>Status</th>${clipHead}
    </tr></thead><tbody>${body}</tbody></table></div>`;
  fillClips(ctx, panel, (id) => { const d = docs.find((x) => x.id === id); return `Attachments: ${LABEL} ${(d && d.doc_no) || 'draft'}`; });
}

panel.addEventListener('click', (e) => {
  const tr = e.target.closest('tr[data-id]');
  if (!tr) return;
  const d = docs.find((x) => x.id === tr.dataset.id);
  if (!d) return;
  if (d.status === 'draft') { if (CAN_DRAFT) openEditor(d); } else openViewer(d);
});

async function doExport() {
  try {
    await exportSheets(`${LABEL.toLowerCase().replace(/ /g, '-')}s-${todayIso()}.xlsx`, [{
      name: `${LABEL}s`.slice(0, 31),
      rows: visible().map((d) => ({
        no: d.doc_no || 'Draft', date: d.doc_date, due: d.due_date, supplier: supName(d), supplierRef: d.supplier_ref,
        reference: d.reference || '', currency: d.currency_code, net: Number(d.net_total), tax: Number(d.tax_total),
        total: Number(d.gross_total), balance: balanceOf(d) ?? '', status: d.status,
      })),
      columns: [
        { key: 'no', header: 'No', width: 14 }, { key: 'date', header: 'Date', width: 12 }, { key: 'due', header: 'Due', width: 12 },
        { key: 'supplier', header: 'Supplier', width: 34 }, { key: 'supplierRef', header: 'Supplier ref', width: 18 },
        { key: 'reference', header: 'Reference', width: 18 }, { key: 'currency', header: 'Currency', width: 10 },
        { key: 'net', header: 'Net', width: 14 }, { key: 'tax', header: 'Tax', width: 14 },
        { key: 'total', header: 'Total', width: 14 },
        { key: 'balance', header: TYPE === 'bill' ? 'Balance' : 'Unused', width: 14 }, { key: 'status', header: 'Status', width: 10 },
      ],
    }]);
  } catch (e) { ui.errorFrom(e, 'Could not export.'); }
}

/* ---------- editor ---------- */

async function openEditor(existing) {
  let docId = existing ? existing.id : null;
  let seed = [];
  let seedProject = '';
  const rlInfo = new Map();
  if (existing) {
    const { data, error } = await supabase.from('purchase_document_lines').select('*').eq('document_id', existing.id).order('line_no');
    if (error) return ui.errorFrom(error, 'Could not load the document lines.');
    const tagged = data.find((l) => l.project_id);
    seedProject = tagged ? tagged.project_id : '';
    const ids = data.map((l) => l.receipt_line_id).filter(Boolean);
    if (ids.length) {
      const rl = await supabase.from('goods_receipt_lines')
        .select('id, qty, qty_billed, unit_price, item_id, items(code, name), goods_receipts(grn_no, currency_code)').in('id', ids);
      if (rl.error) return ui.errorFrom(rl.error, 'Could not load the goods received lines.');
      rl.data.forEach((x) => rlInfo.set(x.id, x));
    }
    seed = data.map((l) => ({
      item_id: l.item_id || '', description: l.description, quantity: Number(l.quantity), unit_price: Number(l.unit_price),
      tax_code_id: l.tax_code_id || '', account_id: l.account_id || '', receipt_line_id: l.receipt_line_id || '',
      asset_category_id: l.asset_category_id || '',
    }));
  }
  if (!seed.length) seed.push({});
  let supDef = existing ? await supplierDefaults(existing.supplier_id) : null;

  const prevFocus = document.activeElement;
  const backdrop = el('div', 'modal-backdrop');
  const box = el('div', 'modal xwide');
  box.setAttribute('role', 'dialog');
  box.setAttribute('aria-modal', 'true');
  box.append(el('h3', 'modal-title', existing ? `Edit draft ${LABEL.toLowerCase()}` : `New ${LABEL.toLowerCase()}`));

  const field = (text, input, full) => {
    const w = el('div', `field${full ? ' full' : ''}`);
    w.append(el('label', '', text), input);
    return w;
  };
  const supSel = el('select');
  option(supSel, '', 'Select a supplier');
  suppliers.forEach((s) => option(supSel, s.id, `${s.code} - ${s.name}`));
  supSel.value = existing ? existing.supplier_id : '';
  const srefIn = el('input'); srefIn.value = existing ? existing.supplier_ref : '';
  srefIn.placeholder = 'The number on the supplier\'s document';
  const dateIn = el('input'); dateIn.type = 'date'; dateIn.value = existing ? existing.doc_date : todayIso();
  const curSel = el('select');
  currencies.forEach((c) => option(curSel, c.code, c.code + (c.is_base ? ' (base)' : '')));
  curSel.value = existing ? existing.currency_code : base;
  const termSel = el('select');
  option(termSel, '', 'Supplier default');
  terms.forEach((t) => option(termSel, t.id, `${t.code} - ${t.name}`));
  termSel.value = existing ? (existing.payment_terms_id || '') : '';
  const dueIn = el('input'); dueIn.type = 'date'; dueIn.value = existing ? existing.due_date : '';
  const refIn = el('input'); refIn.value = existing ? (existing.reference || '') : '';
  const projSel = el('select');
  option(projSel, '', 'No project');
  projects.filter((p) => p.status === 'open' || p.id === seedProject).forEach((p) => {
    option(projSel, p.id, projLabel(p) + (p.status === 'open' ? '' : ` (${p.status})`));
  });
  projSel.value = seedProject;
  const rateIn = el('input'); rateIn.type = 'number'; rateIn.step = 'any';
  const notesIn = el('input'); notesIn.value = existing ? (existing.notes || '') : '';
  const photoIn = el('input'); photoIn.type = 'file'; photoIn.accept = 'image/*'; photoIn.setAttribute('capture', 'environment');
  const slipIn = el('input'); slipIn.type = 'file'; slipIn.accept = ALLOWED_EXT;

  let dueManual = !!existing;
  let rateManual = !!(existing && existing.manual_rate);
  if (rateManual) rateIn.value = String(Number(existing.manual_rate));

  const head = el('div', 'form-grid');
  head.append(field('Supplier *', supSel, true), field('Supplier document number *', srefIn), field('Date *', dateIn),
    field('Currency', curSel), field('Payment terms', termSel), field('Due date', dueIn),
    field('Our reference', refIn), field('Project', projSel),
    field(CAN_RATE ? 'Exchange rate (override allowed)' : 'Exchange rate', rateIn), field('Notes', notesIn, true),
    field('Take a photo of the slip (on a phone this opens the camera)', photoIn), field('Or choose a file of the slip', slipIn));
  box.append(head);

  const wrap = el('div', 'lines-wrap');
  const table = el('table', 'lines-table doc-lines');
  table.innerHTML = '<thead><tr><th class="c-item">Item</th><th class="c-desc">Description</th>'
    + '<th class="c-qty">Qty</th><th class="c-price">Price</th><th class="c-tax">Tax</th><th class="c-acc">Account</th>'
    + '<th class="c-net" style="text-align:right">Net</th><th class="c-del"></th></tr></thead>';
  const tbody = el('tbody');
  table.append(tbody);
  wrap.append(table);
  box.append(wrap);

  const rows = [];
  const totals = el('div', 'totals-bar');
  const taxRate = (id) => { const t = taxes.find((x) => x.id === id); return t ? Number(t.rate) : 0; };

  function recalc() {
    const dec = decOf(curSel.value);
    let net = 0;
    let tax = 0;
    rows.forEach((r) => {
      const n = roundTo((Number(r.qty.value) || 0) * (Number(r.price.value) || 0), dec);
      const t = roundTo(n * taxRate(r.taxSel.value) / 100, dec);
      r.netCell.textContent = money(n, dec);
      net += n;
      tax += t;
    });
    totals.innerHTML = `<span>Net: ${money(net, dec)}</span><span>Tax: ${money(tax, dec)}</span>`
      + `<span class="ok">Total (${esc(curSel.value)}): ${money(net + tax, dec)}</span>`;
  }

  async function syncRate() {
    const cur = curSel.value;
    if (cur === base) { rateIn.value = '1'; rateIn.disabled = true; rateManual = false; return; }
    rateIn.disabled = !CAN_RATE;
    if (rateManual || !dateIn.value) return;
    const { data, error } = await supabase.rpc('resolve_fx_rate', {
      p_company: ctx.companyId, p_trx_type: TRX, p_from: cur,
      p_doc_date: dateIn.value, p_trx_date: dateIn.value, p_posting_date: dateIn.value,
    });
    if (curSel.value !== cur) return;
    rateIn.value = error ? '' : String(Number(data[0].rate));
    rateIn.placeholder = error ? 'no rate available' : '';
  }

  function syncDue() {
    if (dueManual) return;
    const t = termSel.value || (supDef && supDef.payment_terms_id) || '';
    dueIn.value = calcDue(t, dateIn.value);
  }

  function addRow(s) {
    const info = s.receipt_line_id ? rlInfo.get(s.receipt_line_id) : null;
    const tr = el('tr');
    const itemSel = el('select');
    if (info) {
      option(itemSel, info.item_id, `${info.items.code} - ${info.items.name} (${info.goods_receipts.grn_no})`);
      itemSel.disabled = true;
    } else {
      option(itemSel, '', 'Free text line');
      items.forEach((i) => option(itemSel, i.id, `${i.code} - ${i.name}`));
      if (TYPE === 'bill' && assetCats.length) {
        const og = el('optgroup');
        og.label = 'Fixed assets';
        assetCats.forEach((c) => { const o = el('option', '', `Asset: ${c.name}`); o.value = `asset:${c.id}`; og.append(o); });
        itemSel.append(og);
      }
      itemSel.value = s.asset_category_id ? `asset:${s.asset_category_id}` : (s.item_id || '');
    }
    const desc = el('input'); desc.value = s.description || (info ? info.items.name : '');
    const remaining = info ? roundTo(Number(info.qty) - Number(info.qty_billed), 4) : null;
    const qty = el('input'); qty.type = 'number'; qty.step = 'any'; qty.min = '0'; qty.value = s.quantity ?? 1;
    if (info) qty.max = String(remaining);
    const price = el('input'); price.type = 'number'; price.step = 'any'; price.min = '0'; price.value = s.unit_price ?? '';
    if (info) price.placeholder = `receipt ${money(info.unit_price, 4)}`;
    const taxSel = el('select');
    option(taxSel, '', 'No tax');
    taxes.forEach((t) => option(taxSel, t.id, `${t.code} (${Number(t.rate)}%)`));
    taxSel.value = s.tax_code_id || (existing || info ? '' : ((supDef && supDef.tax_code_id) || ''));
    const accSel = el('select');
    if (info) {
      option(accSel, '', 'Goods received not invoiced');
      accSel.disabled = true;
    } else {
      option(accSel, '', '');
      accounts.forEach((a) => option(accSel, a.id, `${a.code} - ${a.name}`));
      accSel.value = s.account_id || '';
    }
    const netCell = el('td', 'num');
    const del = el('button', 'btn btn-sm btn-ghost', '✕');
    del.type = 'button';
    del.title = 'Remove line';

    [itemSel, desc, qty, price, taxSel, accSel].forEach((x) => { const td = el('td'); td.append(x); tr.append(td); });
    const delTd = el('td');
    delTd.append(del);
    tr.append(netCell, delTd);
    tbody.append(tr);

    const row = { tr, itemSel, desc, qty, price, taxSel, accSel, netCell, rcl: info ? s.receipt_line_id : null, itemId: info ? info.item_id : null };
    const syncAcc = () => {
      if (info) return;
      accSel.options[0].text = itemSel.value.startsWith('asset:') ? 'Asset category account'
        : (itemSel.value ? 'Item category account' : 'Select account');
    };
    syncAcc();

    if (!info) {
      itemSel.addEventListener('change', () => {
        syncAcc();
        const it = items.find((x) => x.id === itemSel.value);
        if (itemSel.value.startsWith('asset:')) accSel.value = '';
        if (it) {
          if (!desc.value.trim()) desc.value = it.name;
          taxSel.value = it.purchase_tax_code_id || (it.item_categories && it.item_categories.purchase_tax_code_id)
            || (supDef && supDef.tax_code_id) || '';
          accSel.value = '';
        }
        recalc();
      });
    }
    qty.addEventListener('input', () => {
      if (info && Number(qty.value) > remaining) qty.value = String(remaining);
      recalc();
    });
    price.addEventListener('input', recalc);
    taxSel.addEventListener('change', recalc);
    del.addEventListener('click', () => {
      if (rows.length === 1) return ui.warn('A document needs at least one line.');
      rows.splice(rows.indexOf(row), 1);
      tr.remove();
      recalc();
    });
    rows.push(row);
  }

  seed.forEach(addRow);

  function dropLinked() {
    const stale = rows.filter((r) => r.rcl);
    if (!stale.length) return;
    stale.forEach((r) => { r.tr.remove(); rows.splice(rows.indexOf(r), 1); });
    if (!rows.length) addRow({});
    ui.warn('Goods received lines were removed because the supplier or currency changed.');
  }

  async function pickReceipts() {
    if (!supSel.value) return ui.warn('Choose a supplier first.');
    const { data, error } = await supabase.from('goods_receipt_lines')
      .select('id, line_no, qty, qty_billed, unit_price, item_id, items(code, name, purchase_tax_code_id, item_categories(purchase_tax_code_id)), goods_receipts!inner(grn_no, receipt_date, currency_code, supplier_id)')
      .eq('company_id', ctx.companyId).eq('goods_receipts.supplier_id', supSel.value);
    if (error) return ui.errorFrom(error, 'Could not load goods received.');
    const used = new Set(rows.filter((r) => r.rcl).map((r) => r.rcl));
    const list = data
      .filter((l) => Number(l.qty) > Number(l.qty_billed) && l.goods_receipts.currency_code === curSel.value && !used.has(l.id))
      .sort((a, b) => a.goods_receipts.receipt_date.localeCompare(b.goods_receipts.receipt_date)
        || a.goods_receipts.grn_no.localeCompare(b.goods_receipts.grn_no));
    if (!list.length) return ui.warn(`Nothing received from this supplier in ${curSel.value} is waiting to be billed.`);

    const node = el('div');
    const wrapT = el('div', 'table-wrap');
    const t = el('table', 'grid');
    t.innerHTML = '<thead><tr><th></th><th>Goods received</th><th>Date</th><th>Item</th>'
      + '<th style="text-align:right">To bill</th><th style="text-align:right">Receipt price</th></tr></thead>';
    const tb = el('tbody');
    const checks = [];
    list.forEach((l) => {
      const tr2 = el('tr');
      const cb = el('input');
      cb.type = 'checkbox';
      cb.style.width = 'auto';
      const c0 = el('td');
      c0.append(cb);
      tr2.append(c0, el('td', '', l.goods_receipts.grn_no), el('td', '', l.goods_receipts.receipt_date),
        el('td', '', `${l.items.code} - ${l.items.name}`),
        el('td', 'num', qtyFmt(Number(l.qty) - Number(l.qty_billed))), el('td', 'num', money(l.unit_price, 4)));
      tb.append(tr2);
      checks.push({ cb, l });
    });
    t.append(tb);
    wrapT.append(t);
    node.append(wrapT);
    const res = await ui.dialog({
      title: 'Add from goods received', node, wide: true, dismissValue: 'close',
      buttons: [{ label: 'Cancel', value: 'close', className: 'btn-ghost' }, { label: 'Add selected', value: 'add', className: 'btn-primary' }],
    });
    if (res !== 'add') return;
    const chosen = checks.filter((c) => c.cb.checked).map((c) => c.l);
    if (!chosen.length) return;

    rows.filter((r) => !r.rcl && !r.itemSel.value && !r.accSel.value && !r.desc.value.trim() && r.price.value === '')
      .forEach((r) => { r.tr.remove(); rows.splice(rows.indexOf(r), 1); });
    chosen.forEach((l) => {
      rlInfo.set(l.id, l);
      addRow({
        receipt_line_id: l.id, quantity: roundTo(Number(l.qty) - Number(l.qty_billed), 4), unit_price: Number(l.unit_price),
        tax_code_id: l.items.purchase_tax_code_id || (l.items.item_categories && l.items.item_categories.purchase_tax_code_id)
          || (supDef && supDef.tax_code_id) || '',
      });
    });
    recalc();
  }

  supSel.addEventListener('change', async () => {
    dropLinked();
    supDef = await supplierDefaults(supSel.value);
    if (!supDef) return;
    if (currencies.some((c) => c.code === supDef.currency_code)) curSel.value = supDef.currency_code;
    termSel.value = '';
    dueManual = false;
    rateManual = false;
    rows.forEach((r) => { if (!r.taxSel.value && !r.itemSel.value) r.taxSel.value = supDef.tax_code_id || ''; });
    await syncRate();
    syncDue();
    recalc();
  });
  curSel.addEventListener('change', () => { dropLinked(); rateManual = false; rateIn.value = ''; syncRate(); recalc(); });
  dateIn.addEventListener('change', () => { syncDue(); syncRate(); });
  termSel.addEventListener('change', () => { dueManual = false; syncDue(); });
  dueIn.addEventListener('input', () => { dueManual = true; });
  rateIn.addEventListener('input', () => { rateManual = true; });

  const lineButtons = el('div');
  lineButtons.style.cssText = 'display:flex;gap:.5rem;flex-wrap:wrap';
  lineButtons.append(btn('Add line', '', () => { addRow({}); recalc(); }));
  if (TYPE === 'bill') lineButtons.append(btn('Add from goods received', '', pickReceipts));
  box.append(lineButtons, totals);
  syncRate();
  if (!existing) syncDue();
  recalc();

  /* ---- buttons ---- */
  const actions = el('div', 'modal-actions');
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  const close = () => {
    document.removeEventListener('keydown', onKey);
    backdrop.remove();
    if (prevFocus && prevFocus.focus) prevFocus.focus();
  };
  document.addEventListener('keydown', onKey);

  if (existing) {
    actions.append(btn('Delete draft', 'btn-danger', async () => {
      if (!(await ui.confirmDelete(LABEL))) return;
      const { error } = await supabase.rpc('delete_purchase_draft', { p_doc: docId });
      if (error) return ui.errorFrom(error);
      close();
      ui.deleted(LABEL);
      await refresh();
    }));
  }
  actions.append(btn('Attachments', '', () => {
    if (!docId) return ui.warn('Save the draft first, then attach files.');
    openAttachmentsDialog(ctx, {
      table: 'purchase_documents', recordId: docId, title: `Attachments: ${LABEL} ${(existing && existing.doc_no) || 'draft'}`,
    });
  }));
  actions.append(el('span', 'spacer'), btn('Cancel', 'btn-ghost', close));
  const saveBtn = btn('Save draft', '', () => {});
  const postBtn = btn('Post', 'btn-primary', () => {});
  actions.append(saveBtn, postBtn);
  box.append(actions);
  backdrop.append(box);
  document.body.append(backdrop);

  function collect() {
    if (!supSel.value) throw new Error('Choose a supplier.');
    if (!srefIn.value.trim()) throw new Error('Enter the supplier\'s own document number.');
    if (!dateIn.value) throw new Error('Enter the date.');
    return rows.map((r, i) => {
      const n = i + 1;
      if (r.rcl) {
        if (!(Number(r.qty.value) > 0)) throw new Error(`Line ${n}: enter a quantity above zero.`);
        if (r.price.value === '' || Number(r.price.value) < 0) throw new Error(`Line ${n}: enter the price on the supplier's bill.`);
        return {
          receipt_line_id: r.rcl, item_id: r.itemId, description: r.desc.value.trim(), quantity: Number(r.qty.value),
          unit_price: Number(r.price.value), tax_code_id: r.taxSel.value || null, account_id: null,
          project_id: projSel.value || null,
        };
      }
      const isAsset = r.itemSel.value.startsWith('asset:');
      if (!r.itemSel.value && !r.accSel.value) throw new Error(`Line ${n}: choose an item or an account.`);
      if ((!r.itemSel.value || isAsset) && !r.desc.value.trim()) {
        throw new Error(`Line ${n}: enter a description${isAsset ? ' (the asset name)' : ''}.`);
      }
      if (!(Number(r.qty.value) > 0)) throw new Error(`Line ${n}: enter a quantity above zero.`);
      if (r.price.value === '' || Number(r.price.value) < 0) throw new Error(`Line ${n}: enter a price.`);
      if (isAsset && !(Number(r.price.value) > 0)) throw new Error(`Line ${n}: enter the cost of the asset.`);
      return {
        item_id: r.itemSel.value && !isAsset ? r.itemSel.value : null,
        asset_category_id: isAsset ? r.itemSel.value.slice(6) : null,
        description: r.desc.value.trim(), quantity: Number(r.qty.value),
        unit_price: Number(r.price.value), tax_code_id: r.taxSel.value || null,
        account_id: isAsset ? null : (r.accSel.value || null),
        project_id: projSel.value || null,
      };
    });
  }

  async function persist() {
    const p_lines = collect();
    const slips = [photoIn.files[0], slipIn.files[0]].filter(Boolean);
    for (const f of slips) {
      const err = validateFile(f);
      if (err) throw new Error(err);
    }
    const { data, error } = await supabase.rpc('save_purchase_document', {
      p_company: ctx.companyId, p_doc: docId, p_type: TYPE, p_supplier: supSel.value, p_supplier_ref: srefIn.value,
      p_date: dateIn.value, p_due: dueIn.value || null, p_terms: termSel.value || null, p_currency: curSel.value,
      p_reference: refIn.value, p_notes: notesIn.value,
      p_manual_rate: (curSel.value !== base && rateManual && Number(rateIn.value) > 0) ? Number(rateIn.value) : null,
      p_lines,
    });
    if (error) throw error;
    docId = data;
    for (const f of slips) {
      try { await uploadAttachment(ctx, 'purchase_documents', docId, f, 'Slip or receipt'); }
      catch (e) { ui.warn(`The ${LABEL.toLowerCase()} was saved, but the slip could not be uploaded: ${e.message || 'unknown error'}. Use Attachments to add it again.`); }
    }
    photoIn.value = '';
    slipIn.value = '';
    return data;
  }

  saveBtn.addEventListener('click', async () => {
    saveBtn.disabled = true;
    try { await persist(); close(); ui.saved(LABEL); await refresh(); }
    catch (e) { ui.errorFrom(e, `Could not save the ${LABEL.toLowerCase()}.`); }
    finally { saveBtn.disabled = false; }
  });

  postBtn.addEventListener('click', async () => {
    try { collect(); } catch (e) { return ui.warn(e.message); }
    const ok = await ui.confirm({
      title: `Post ${LABEL.toLowerCase()}`,
      message: `Post this ${LABEL.toLowerCase()}?\nIt will be numbered, posted to the ledger and locked.`,
      confirmText: 'Post',
    });
    if (!ok) return;
    postBtn.disabled = true;
    try {
      const id = await persist();
      const { error } = await supabase.rpc('post_purchase_document', { p_doc: id });
      if (error) { await refresh(); throw new Error(`Saved as a draft, but it could not be posted: ${error.message}`); }
      close();
      ui.success(`${LABEL} posted.`);
      await refresh();
    } catch (e) { ui.errorFrom(e, `Could not post the ${LABEL.toLowerCase()}.`); }
    finally { postBtn.disabled = false; }
  });
  supSel.focus();
}

/* ---------- viewer (posted) ---------- */

async function openViewer(d) {
  const [l, j, oi] = await Promise.all([
    supabase.from('purchase_document_lines').select('*, items(code)').eq('document_id', d.id).order('line_no'),
    d.journal_id ? supabase.from('journals').select('journal_no').eq('id', d.journal_id).maybeSingle() : Promise.resolve({ data: null }),
    TYPE === 'bill' ? supabase.rpc('purchase_open_items', { p_company: ctx.companyId, p_supplier: d.supplier_id, p_as_of: todayIso() }) : Promise.resolve({ data: null }),
  ]);
  if (l.error) return ui.errorFrom(l.error, 'Could not load the document lines.');
  const dec = decOf(d.currency_code);
  // What is still owed today, after payments and supplier credit notes applied to it (null when it could not be read)
  let outstanding = null;
  if (oi.data) {
    const row = oi.data.find((i) => i.doc_id === d.id && i.doc_kind === 'bill');
    outstanding = row ? Number(row.outstanding) : 0;
  }
  const tagged = l.data.find((x) => x.project_id);
  const proj = tagged ? projects.find((p) => p.id === tagged.project_id) : null;

  const node = el('div');
  const info = el('p', 'muted',
    [`${supName(d)}`, `Supplier document ${d.supplier_ref}`,
      `Date ${d.doc_date} · Due ${d.due_date}${d.reference ? ` · Our ref ${d.reference}` : ''}`,
      d.currency_code === base ? `Currency ${d.currency_code}` : `Currency ${d.currency_code} · Rate ${Number(d.fx_rate).toFixed(6)} to ${base}`,
      proj ? `Project ${projLabel(proj)}` : '',
      j.data && j.data.journal_no ? `Ledger journal ${j.data.journal_no}` : ''].filter(Boolean).join('\n'));
  info.style.whiteSpace = 'pre-line';
  node.append(info);

  const body = l.data.map((x, i) => `<tr><td>${i + 1}</td><td>${esc(x.items ? x.items.code : '')}</td>
    <td>${esc(x.description)}${x.receipt_line_id ? ' <span class="badge">Goods received</span>' : ''}${x.asset_category_id ? ' <span class="badge">Fixed asset</span>' : ''}</td>
    <td class="num">${money(x.quantity, 2)}</td><td class="num">${money(x.unit_price, dec)}</td>
    <td class="num">${Number(x.tax_rate)}%</td><td class="num">${money(x.net_amount, dec)}</td><td class="num">${money(x.tax_amount, dec)}</td></tr>`).join('');
  const wrapT = el('div', 'table-wrap');
  wrapT.innerHTML = `<table class="grid"><thead><tr><th>#</th><th>Item</th><th>Description</th>
    <th style="text-align:right">Qty</th><th style="text-align:right">Price</th><th style="text-align:right">Tax</th>
    <th style="text-align:right">Net</th><th style="text-align:right">Tax amount</th></tr></thead><tbody>${body}
    <tr><td colspan="6"><strong>Total ${esc(d.currency_code)}</strong></td><td class="num"><strong>${money(d.net_total, dec)}</strong></td>
    <td class="num"><strong>${money(d.tax_total, dec)}</strong></td></tr>
    <tr><td colspan="6"><strong>Amount ${TYPE === 'bill' ? 'payable' : 'credited'}</strong></td><td colspan="2" class="num"><strong>${money(d.gross_total, dec)}</strong></td></tr>
    ${outstanding === null ? '' : `<tr><td colspan="6"><strong>Still outstanding today</strong></td><td colspan="2" class="num"><strong>${money(outstanding, dec)}</strong></td></tr>`}</tbody></table>`;
  node.append(wrapT);
  const buttons = [{ label: 'Attachments', value: 'attach', className: '' }, { label: 'Close', value: 'close', className: 'btn-ghost' }];
  // Same rule as the Payments page; the payment opens filled in for this bill
  if (TYPE === 'bill' && CAN_RATE && outstanding > 0) buttons.push({ label: 'Record payment', value: 'payment', className: 'btn-primary' });
  const res = await ui.dialog({ title: `${LABEL} ${d.doc_no}`, node, wide: true, dismissValue: 'close', buttons });
  if (res === 'payment') { location.href = `/pages/payments.html?bill=${d.id}`; return; }
  if (res === 'attach') {
    await openAttachmentsDialog(ctx, { table: 'purchase_documents', recordId: d.id, title: `Attachments: ${LABEL} ${d.doc_no}` });
    await openViewer(d);
  }
}

if (ctx) {
  document.getElementById('company-title').textContent = ctx.company.name;
  await refresh();
}