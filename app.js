/* Shubh Enterprise — Quotation Generator (frontend) */
'use strict';

const APP_VERSION = 'v55'; // bump on every deploy so you can confirm you're on the latest
// cloud.js reads this for the diagnostics readout, so it has to be reachable
// from there and not just a file-scoped const.
window.APP_VERSION = APP_VERSION;

const State = {
  catalog: [],
  categories: [],
  activeCategory: 'All',
  search: '',
  settings: {},
  cart: [],          // {sku,name,brand,price,unit,hsn,image,description, qty, disc}
  overall: { value: 0, type: 'percent' },
  gst: { enabled: true, percent: 18 },
  showTotals: true,  // include the totals & GST block on the generated document
  revisionOf: '',            // base quote number this draft is a revision of (blank = not a revision)
  quoteCtx: { mode: 'new' }, // what the editor is currently working on (drives the context bar)
  quoteDateISO: '',          // the quotation's own date; blank means "today"
  savedFilter: 'all',        // active filter in the Saved Quotes screen
};

const $ = (id) => document.getElementById(id);
const fmt = (n) => (State.settings.currency || '₹') + Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 });
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const imgURL = (src) => CDATA.assetUrl(src);

/* ---------------- Init ---------------- */
async function init() {
  const v = $('appVer'); if (v) v.textContent = APP_VERSION;
  await loadSettings();
  await loadCatalog();
  bindUI();
  renderCatalog();
  recalc();
  renderQuoteContext();

  // Cloud sync: refresh open lists when remote data streams in; keep the header status current.
  if (window.Cloud) {
    Cloud.onAuth(() => { updateSyncUI(); if ($('syncModal').classList.contains('open')) renderSyncBody(); });
    if (Cloud.onStatus) Cloud.onStatus(updateSyncUI);
    // The label carries a relative time, so it has to re-draw on its own or it
    // would still read "just now" ten minutes later.
    setInterval(updateSyncUI, 15000);
    Cloud.onData(() => {
      if ($('customersModal').classList.contains('open')) renderCustomersList($('custSearch').value);
      if ($('savedModal').classList.contains('open')) renderSaved();
      if ($('customerSheet').classList.contains('open')) renderCustomerSheet();
      if (State.view === 'inventory') { renderInvChips(); renderInventory($('invSearch').value); }
      else if (State.view === 'payments') renderPayments();
      else if (State.view === 'dashboard') renderDashboard();
      else if (State.view === 'history') renderHistory();
      renderCatalog(); // reflect synced stock levels on the catalog badges
    });
  }
  updateSyncUI();
}

async function loadSettings() {
  try {
    const s = await CDATA.getSettings();
    State.settings = s;
    State.gst.enabled = s.gstEnabled !== false;
    State.gst.percent = s.gstPercent != null ? s.gstPercent : 18;
    applySettingsToHeader();
  } catch (e) { console.error(e); }
}

function wordmarkHTML(name) {
  // Emphasize the first capital of each word, like the Shubh Enterprise letterhead
  return esc(name).split(/(\s+)/).map(part =>
    /\s+/.test(part) ? part : part.replace(/^([A-Za-z])/, '<span class="cap">$1</span>')
  ).join('');
}
function applySettingsToHeader() {
  const s = State.settings;
  $('brandName').innerHTML = wordmarkHTML(s.company || 'Shubh Enterprise');
  $('brandTagline').textContent = s.tagline || '';
  document.title = (s.company || 'Shubh Enterprise') + ' — Quotation Generator';
  const logo = $('brandLogo');
  if (s.logo) { logo.innerHTML = `<img src="${imgURL(s.logo)}" alt="logo" onerror="this.parentNode.textContent='SE'"/>`; }
  else { logo.textContent = (s.company || 'SE').split(/\s+/).map(w => w[0]).join('').slice(0, 2).toUpperCase(); }
  $('gstEnabled').checked = State.gst.enabled;
  $('gstPercent').value = State.gst.percent;
}

async function loadCatalog() {
  try {
    const data = await CDATA.catalog();
    State.catalog = data.items || [];
    const cats = Array.from(new Set(State.catalog.map(i => i.category).filter(Boolean)));
    State.categories = ['All', ...cats];
  } catch (e) { console.error(e); }
}

/* ---------------- Catalog rendering ---------------- */
function renderCategoryChips() {
  $('categoryChips').innerHTML = State.categories.map(c =>
    `<button class="chip ${c === State.activeCategory ? 'active' : ''}" data-cat="${esc(c)}">${esc(c)}</button>`
  ).join('');
}

function filteredCatalog() {
  const q = State.search.toLowerCase();
  return State.catalog.filter(i => {
    if (State.activeCategory !== 'All' && i.category !== State.activeCategory) return false;
    if (!q) return true;
    return [i.name, i.sku, i.brand, i.category, i.description].join(' ').toLowerCase().includes(q);
  });
}

const CATALOG_CAP = 300; // keep the grid snappy for very large result sets
const CART_CAP = 250;    // past this the quote panel re-renders too slowly to type in
const NOIMG = `<div class="noimg"></div>`;
// Replace a failed <img> with the placeholder (used via onerror — avoids quoting issues)
window.imgFail = function (el) { if (el && el.parentNode) el.parentNode.innerHTML = NOIMG; };

function renderCatalog() {
  renderCategoryChips();
  const grid = $('catalogGrid');
  const all = filteredCatalog();
  if (!all.length) {
    grid.innerHTML = `<div class="empty" style="grid-column:1/-1">No equipment matches your search.</div>`;
    return;
  }
  const items = all.slice(0, CATALOG_CAP);
  const capped = all.length > CATALOG_CAP;
  const inv = CDATA.inventoryMap();
  grid.innerHTML = items.map(i => {
    const inCart = State.cart.find(c => c.uid === i.uid);
    const thumb = i.image
      ? `<img src="${imgURL(i.image)}" alt="${esc(i.name)}" loading="lazy" onerror="imgFail(this)"/>`
      : NOIMG;
    const tracked = i.sku in inv;
    const q = inv[i.sku] || 0;
    const stockBadge = tracked
      ? `<div class="card-stock ${q === 0 ? 'out' : q <= 5 ? 'low' : 'ok'}">${q === 0 ? 'Out of stock' : q + ' in stock'}</div>`
      : '';
    return `
    <div class="card ${inCart ? 'in-cart' : ''}" data-uid="${esc(i.uid)}">
      <div class="thumb">${thumb}</div>
      <div class="body">
        <div class="name" title="${esc(i.name)}">${esc(i.name)}</div>
        <div class="meta">${esc(i.brand || i.category)}</div>
        <div class="sku">${esc(i.sku)}</div>
        ${stockBadge}
      </div>
      <div class="foot">
        <span class="price">${fmt(i.price)}</span>
        <button class="add" data-add="${esc(i.uid)}">
          ${inCart ? `<span class="badge-qty">${inCart.qty} added</span>` : `+ Add`}
        </button>
      </div>
    </div>`;
  }).join('') + (capped
    ? `<div class="empty" style="grid-column:1/-1">Showing first ${CATALOG_CAP} of ${all.length.toLocaleString('en-IN')} items — use search or a category to narrow down.</div>`
    : '');
}

/* ---------------- Cart ---------------- */
// Cart lines are identified by uid, never by sku — several products can share
// a sku, and keying on it made one click select every sibling variant.
function addToCart(uid) {
  const item = State.catalog.find(i => i.uid === uid);
  if (!item) return;
  const existing = State.cart.find(c => c.uid === uid);
  // Every line re-renders the whole panel, so an unbounded cart eventually
  // freezes the page. Quantities on existing lines are always allowed.
  if (!existing && State.cart.length >= CART_CAP) {
    return alert('This quotation already has ' + CART_CAP + ' items, which is as many as one document can hold comfortably.\n\nRaise the quantity on an existing line, or split the rest into a second quotation.');
  }
  if (existing) existing.qty += 1;
  else State.cart.push({ ...item, qty: 1, disc: 0 });
  renderCatalog();
  renderCart();
  recalc();
}
function setQty(uid, qty) {
  const c = State.cart.find(x => x.uid === uid);
  if (!c) return;
  c.qty = Math.max(0, Math.floor(qty || 0));
  if (c.qty === 0) State.cart = State.cart.filter(x => x.uid !== uid);
  renderCatalog(); renderCart(); recalc();
}
function setLineDisc(uid, disc) {
  const c = State.cart.find(x => x.uid === uid);
  if (!c) return;
  c.disc = Math.min(100, Math.max(0, Number(disc) || 0));
  recalc();
}
function removeLine(uid) {
  State.cart = State.cart.filter(x => x.uid !== uid);
  renderCatalog(); renderCart(); recalc();
}

function renderCart() {
  const wrap = $('quoteLines');
  $('itemCount').textContent = State.cart.length ? `(${State.cart.length})` : '';
  if (!State.cart.length) {
    wrap.innerHTML = `<div class="empty" id="emptyState">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M3 3h2l.4 2M7 13h10l4-8H5.4M7 13L5.4 5M7 13l-2.3 4.6a1 1 0 0 0 .9 1.4h11"/><circle cx="9" cy="20" r="1"/><circle cx="18" cy="20" r="1"/></svg>
      <div>No items yet. Click <b>Add</b> on any equipment to build the quote.</div></div>`;
    return;
  }
  wrap.innerHTML = State.cart.map(c => {
    const gross = c.price * c.qty;
    const net = gross * (1 - c.disc / 100);
    return `
    <div class="line" data-uid="${esc(c.uid)}">
      <div class="info">
        <div class="lname">${esc(c.name)}</div>
        <div class="lsku">${esc(c.sku)}${c.brand ? ' · ' + esc(c.brand) : ''}</div>
        <div class="lprice">${fmt(c.price)} / ${esc(c.unit || 'unit')}</div>
      </div>
      <button class="remove" data-remove="${esc(c.uid)}" title="Remove">&times;</button>
      <div class="line-controls">
        <div class="stepper">
          <button data-dec="${esc(c.uid)}">−</button>
          <input type="number" min="0" value="${c.qty}" data-qty="${esc(c.uid)}"/>
          <button data-inc="${esc(c.uid)}">+</button>
        </div>
        <span class="disc-inline">Disc <input type="number" min="0" max="100" value="${c.disc}" data-disc="${esc(c.uid)}"/> %</span>
        <label class="desc-check" title="${c.descImage ? 'Append this product\'s description photo on a fresh page' : 'No description photo linked for this item (add its filename in the catalog\'s descimage column)'}">
          <input type="checkbox" data-desc="${esc(c.uid)}" ${c.includeDesc ? 'checked' : ''} ${c.descImage ? '' : 'disabled'}/> Desc
        </label>
        <span class="ltotal">${fmt(net)}</span>
      </div>
    </div>`;
  }).join('');
}

/* ---------------- Totals ---------------- */
function computeTotals() {
  let subtotal = 0, itemDisc = 0;
  State.cart.forEach(c => {
    const gross = c.price * c.qty;
    subtotal += gross;
    itemDisc += gross * (c.disc / 100);
  });
  const afterItem = subtotal - itemDisc;
  let overallDisc = 0;
  if (State.overall.type === 'percent') overallDisc = afterItem * (State.overall.value / 100);
  else overallDisc = Math.min(afterItem, State.overall.value);
  const taxable = Math.max(0, afterItem - overallDisc);
  const gstAmt = State.gst.enabled ? taxable * (State.gst.percent / 100) : 0;
  const grandTotal = taxable + gstAmt;
  return { subtotal, itemDisc, overallDisc, taxable, gstAmt, grandTotal };
}

function recalc() {
  const t = computeTotals();
  $('tSubtotal').textContent = fmt(t.subtotal);
  $('tItemDisc').textContent = '−' + fmt(t.itemDisc);
  $('tOverallDisc').textContent = '−' + fmt(t.overallDisc);
  $('tGst').textContent = fmt(t.gstAmt);
  $('tGrand').textContent = fmt(t.grandTotal);
  $('gstRow').style.opacity = State.gst.enabled ? '1' : '.5';
  const totBox = document.querySelector('.totals');
  if (totBox) totBox.classList.toggle('no-totals', !State.showTotals);
  // mobile bottom bar
  const n = State.cart.reduce((s, c) => s + c.qty, 0);
  $('mcbCount').textContent = State.cart.length + (State.cart.length === 1 ? ' item' : ' items') + (n ? ' · ' + n + ' qty' : '');
  $('mcbTotal').textContent = fmt(t.grandTotal);
  autosaveSoon();   // every cart, discount or GST change lands here
}

/* ---------------- UI bindings ---------------- */
function bindUI() {
  $('searchInput').addEventListener('input', e => { State.search = e.target.value; renderCatalog(); });

  $('categoryChips').addEventListener('click', e => {
    const btn = e.target.closest('[data-cat]');
    if (!btn) return;
    State.activeCategory = btn.dataset.cat; renderCatalog();
  });

  $('catalogGrid').addEventListener('click', e => {
    const add = e.target.closest('[data-add]');
    if (add) addToCart(add.dataset.add);
  });

  $('quoteLines').addEventListener('click', e => {
    const inc = e.target.closest('[data-inc]'); const dec = e.target.closest('[data-dec]'); const rm = e.target.closest('[data-remove]');
    if (inc) { const c = State.cart.find(x => x.uid === inc.dataset.inc); if (c) setQty(inc.dataset.inc, c.qty + 1); }
    if (dec) { const c = State.cart.find(x => x.uid === dec.dataset.dec); if (c) setQty(dec.dataset.dec, c.qty - 1); }
    if (rm) removeLine(rm.dataset.remove);
  });
  $('quoteLines').addEventListener('input', e => {
    const q = e.target.closest('[data-qty]'); const d = e.target.closest('[data-disc]');
    if (q) setQty(q.dataset.qty, parseInt(q.value, 10));
    if (d) setLineDisc(d.dataset.disc, d.value);
  });
  $('quoteLines').addEventListener('change', e => {
    const dc = e.target.closest('[data-desc]');
    if (dc) { const c = State.cart.find(x => x.uid === dc.dataset.desc); if (c) c.includeDesc = dc.checked; }
  });

  $('overallDiscValue').addEventListener('input', e => { State.overall.value = Number(e.target.value) || 0; recalc(); });
  $('overallDiscType').addEventListener('change', e => { State.overall.type = e.target.value; recalc(); });
  $('gstEnabled').addEventListener('change', e => { State.gst.enabled = e.target.checked; recalc(); });
  $('gstPercent').addEventListener('input', e => { State.gst.percent = Number(e.target.value) || 0; recalc(); });
  $('showTotals').addEventListener('change', e => { State.showTotals = e.target.checked; recalc(); });

  // Mobile: open/close the quotation sheet
  $('mobileCartBar').addEventListener('click', () => $('quotePanel').classList.add('open'));
  $('quoteClose').addEventListener('click', () => $('quotePanel').classList.remove('open'));

  $('btnClear').addEventListener('click', () => {
    const clientIds = ['clientName', 'clientContact', 'clientPhone', 'clientEmail', 'clientAddress'];
    const hasData = State.cart.length || clientIds.some(id => $(id).value.trim());
    if (!hasData) return;
    if (!confirm('Clear all items and client details from this quotation?')) return;
    State.cart = [];
    clientIds.forEach(id => $(id).value = '');
    renderCatalog(); renderCart(); recalc();
  });
  $('btnNew').addEventListener('click', newQuote);
  $('btnPrint').addEventListener('click', printQuote);
  $('btnWord').addEventListener('click', saveWord);
  $('btnSave').addEventListener('click', saveQuote);

  // Settings modal
  $('btnSettings').addEventListener('click', openSettings);
  $('btnSaveSettings').addEventListener('click', saveSettingsFromModal);
  // Saved quotes modal (event-delegated: the list is re-rendered on every change)
  $('btnSaved').addEventListener('click', openSaved);
  $('customerSheetBody').addEventListener('click', onCustomerSheetClick);
  $('savedList').addEventListener('click', onSavedClick);
  $('savedList').addEventListener('change', onSavedChange);
  $('savedList').addEventListener('input', onSavedInput);
  // Inventory
  /* Auto-save triggers. The client fields fire as they are typed; the cart,
     discounts and totals re-render through recalc(), which calls autosaveSoon
     itself, so adding an item or changing a quantity is covered without
     listening to each control separately. */
  ['clientName', 'clientContact', 'clientPhone', 'clientEmail', 'clientAddress']
    .forEach(id => $(id).addEventListener('input', autosaveSoon));
  // Leaving the page is the last chance to keep what is on screen.
  window.addEventListener('beforeunload', autosaveNow);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') autosaveNow();
  });

  // The brand mark is the way home, as it is on most sites.
  $('brandHome').addEventListener('click', () => setView('catalog'));
  $('btnInventory').addEventListener('click', openInventory);
  $('inventoryList').addEventListener('click', onInventoryClick);
  $('inventoryList').addEventListener('change', onInventoryChange);
  $('invSearch').addEventListener('input', e => renderInventory(e.target.value));
  $('btnInvClose').addEventListener('click', closeInventory);
  // Dashboard
  $('btnDashboard').addEventListener('click', openDashboard);
  $('btnDashClose').addEventListener('click', closeDashboard);
  $('dashRange').addEventListener('click', onDashRangeClick);
  // Delegated on the body, which survives every re-render of the chart.
  $('dashboardBody').addEventListener('pointermove', onDashMove);
  $('dashboardBody').addEventListener('pointerleave', onDashLeave, true);
  $('dashboardBody').addEventListener('click', onDashBodyClick);
  $('dashboardBody').addEventListener('input', onDashInput);
  // A row that behaves like a button has to answer the keyboard like one.
  $('dashboardBody').addEventListener('keydown', e => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const row = e.target.closest('[data-csclient]');
    if (!row) return;
    e.preventDefault();
    openCustomerSheet(row.dataset.csclient, row);
  });
  // History
  $('btnHistory').addEventListener('click', openHistory);
  $('btnHistClose').addEventListener('click', closeHistory);
  $('btnHistExport').addEventListener('click', exportHistory);
  $('histChips').addEventListener('click', onHistClick);
  // The people bar is a sibling of the chips, so it needs its own binding;
  // without this the person filter renders but never filters.
  if ($('histWho')) $('histWho').addEventListener('click', onHistClick);
  $('histSearch').addEventListener('input', renderHistory);
  // Payments
  $('btnPayments').addEventListener('click', openPayments);
  $('btnPayClose').addEventListener('click', closePayments);
  $('paymentsList').addEventListener('click', onPaymentsClick);
  $('paymentsList').addEventListener('change', onPaymentsChange);
  $('btnInvAdd').addEventListener('click', openInvAdd);
  $('btnInvExport').addEventListener('click', exportInventory);
  $('invAddSearch').addEventListener('input', e => renderInvAdd(e.target.value));
  $('invAddList').addEventListener('change', onInvAddChange);
  $('invChips').addEventListener('click', e => {
    const b = e.target.closest('[data-invcat]');
    if (!b) return;
    State.invCat = b.dataset.invcat;
    renderInvChips();
    renderInventory($('invSearch').value);
  });
  // Record purchase (delegated: the body is re-rendered each time it opens)
  $('btnSavePurchase').addEventListener('click', savePurchaseFromModal);
  $('purchaseBody').addEventListener('click', e => {
    const go = e.target.closest('[data-gopurchase]');
    if (go) openPurchaseEdit(go.dataset.gopurchase);
  });
  $('purchaseBody').addEventListener('input', updatePurchaseTotal);
  $('purchaseBody').addEventListener('change', updatePurchaseTotal);
  // Cloud sync
  $('btnSync').addEventListener('click', openSync);
  // Customer directory
  $('btnPickCustomer').addEventListener('click', openCustomers);
  $('btnSaveCustomer').addEventListener('click', saveCurrentCustomer);
  $('custSearch').addEventListener('input', e => renderCustomersList(e.target.value));

  document.querySelectorAll('[data-close]').forEach(b => b.addEventListener('click', closeModals));
  document.querySelectorAll('.modal-backdrop').forEach(bd => bd.addEventListener('click', e => { if (e.target === bd) closeModals(); }));
  document.addEventListener('keydown', e => { if (e.key === 'Escape') closeModals(); });
}

function newQuote() {
  // Nothing is lost by saying yes: whatever is on screen has already been kept
  // as a draft, so the warning can say so rather than sounding final.
  autosaveNow();
  const kept = State.draftId ? ' It stays in Saved Quotes as a draft.' : '';
  if (State.cart.length && !confirm('Start a new quotation?' + kept + ' Current items will be cleared.')) return;
  State.draftId = null;
  State.cart = []; State.overall = { value: 0, type: 'percent' }; State.showTotals = true;
  State.revisionOf = ''; State.quoteCtx = { mode: 'new' }; State.quoteDateISO = '';
  $('printDoc').dataset.quoteNo = '';
  $('showTotals').checked = true;
  $('overallDiscValue').value = 0; $('overallDiscType').value = 'percent';
  ['clientName', 'clientContact', 'clientPhone', 'clientEmail', 'clientAddress'].forEach(id => $(id).value = '');
  renderCatalog(); renderCart(); recalc(); renderQuoteContext();
}

/* ---------------- Settings ---------------- */
function openSettings() {
  const s = State.settings;
  $('setCompany').value = s.company || ''; $('setTagline').value = s.tagline || '';
  $('setAddress').value = s.address || ''; $('setPhone').value = s.phone || '';
  $('setEmail').value = s.email || ''; $('setGstin').value = s.gstin || '';
  $('setLogo').value = s.logo || ''; $('setGstPercent').value = s.gstPercent != null ? s.gstPercent : 18;
  $('setProprietor').value = s.proprietorName || ''; $('setProprietorTitle').value = s.proprietorTitle || '';
  $('setSignature').value = s.signature || ''; $('setIntro').value = s.introLine || '';
  $('setShowGrand').checked = s.showGrandTotal === true;
  $('setShowPhotos').checked = s.showPhotos !== false;
  // Blank is a real choice (no validity line on the document), so show it as
  // blank rather than falling back to a default.
  $('setValidity').value = (s.quoteValidityDays === '' || s.quoteValidityDays == null) ? '' : s.quoteValidityDays;
  $('setTerms').value = s.termsText || '';
  $('settingsModal').classList.add('open');
}
async function saveSettingsFromModal() {
  const payload = {
    company: $('setCompany').value, tagline: $('setTagline').value, address: $('setAddress').value,
    phone: $('setPhone').value, email: $('setEmail').value, gstin: $('setGstin').value,
    logo: $('setLogo').value, gstPercent: Number($('setGstPercent').value) || 0,
    proprietorName: $('setProprietor').value, proprietorTitle: $('setProprietorTitle').value,
    signature: $('setSignature').value, introLine: $('setIntro').value,
    showGrandTotal: $('setShowGrand').checked, showPhotos: $('setShowPhotos').checked,
    quoteValidityDays: String($('setValidity').value).trim() === '' ? '' : (Number($('setValidity').value) || ''),
    termsText: $('setTerms').value,
  };
  State.settings = await CDATA.saveSettings(payload);
  State.gst.percent = State.settings.gstPercent; $('gstPercent').value = State.gst.percent;
  applySettingsToHeader(); recalc(); closeModals();
}
function closeModals() { document.querySelectorAll('.modal-backdrop').forEach(m => m.classList.remove('open')); }

/* ---------------- Save / Load quotes ---------------- */
function collectQuote(quoteNo) {
  const t = computeTotals();
  // Editing a saved quote keeps its original date; a fresh one is dated today.
  const dateISO = State.quoteDateISO || CDATA.isoToday();
  return {
    quoteNo: quoteNo,
    dateISO,
    date: CDATA.displayDate(dateISO),
    revisionOf: State.revisionOf || '',
    client: {
      name: $('clientName').value, contact: $('clientContact').value, phone: $('clientPhone').value,
      email: $('clientEmail').value, address: $('clientAddress').value,
    },
    items: State.cart.map(c => ({ sku: c.sku, uid: c.uid, name: c.name, brand: c.brand, hsn: c.hsn, unit: c.unit, price: c.price, qty: c.qty, disc: c.disc, description: c.description, descImage: c.descImage, includeDesc: c.includeDesc })),
    overall: State.overall, gst: State.gst, showTotals: State.showTotals !== false,
    totals: { subtotal: t.subtotal, itemDisc: t.itemDisc, overallDisc: t.overallDisc, taxable: t.taxable, gstAmt: t.gstAmt, grandTotal: t.grandTotal },
  };
}

async function saveQuote() {
  if (!State.cart.length) return alert('Add at least one item before saving.');
  let quoteNo = $('printDoc').dataset.quoteNo;
  const isUpdate = !!(quoteNo && CDATA.getQuotation(idOf(quoteNo)));
  if (!quoteNo) { quoteNo = (await CDATA.nextQuoteNo()).quoteNo; $('printDoc').dataset.quoteNo = quoteNo; }
  CDATA.saveQuotation(collectQuote(quoteNo));
  clearDraft();
  markSavedContext(quoteNo);
  alert(isUpdate ? ('Quotation ' + quoteNo + ' updated.') : ('Quotation saved as ' + quoteNo + '.'));
}

/* ----- Quote lifecycle: status, follow-ups, open / revise / duplicate ----- */
function idOf(quoteNo) { return String(quoteNo || '').replace(/[^\w\-]/g, '_'); }
function baseQuoteNo(no) { return String(no || '').replace(/-R\d+$/i, ''); }
function statusLabel(s) { return s === 'won' ? 'Won' : s === 'lost' ? 'Lost' : s === 'partial' ? 'Part bought' : 'Pending'; }
function todayISO() {
  const d = new Date();
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}
// A quote needs chasing when it is still pending and its follow-up date is today or earlier.
/* ---------------- Origin stamp ----------------
   "Created 26 Dec 2026, 4:32 pm IST" rather than a bare date, so a quotation
   can be checked against a conversation or an email later.

   It is rendered in the zone of the device that WROTE it, not the zone of the
   device reading it. Otherwise the same quote reads 4:32pm on the office
   laptop and 11:02am to anyone opening it while travelling, and nobody can
   tell which figure is the real one. */
function tzLabel(offsetMin) {
  if (offsetMin === undefined || offsetMin === null || isNaN(offsetMin)) return '';
  const sign = offsetMin < 0 ? '-' : '+';
  const a = Math.abs(offsetMin);
  return 'UTC' + sign + String(Math.floor(a / 60)).padStart(2, '0') + ':' + String(a % 60).padStart(2, '0');
}

function stampText(ms, tz, offsetMin) {
  if (!ms) return '';
  const base = { day: 'numeric', month: 'short', year: 'numeric',
                 hour: 'numeric', minute: '2-digit', hour12: true };
  // A stored IANA zone gives both the right clock reading and its short name
  // (IST, GMT+4). Without one - a record written before this was captured -
  // fall back to the reader's own zone and say so at the call site.
  if (tz) {
    try {
      return new Intl.DateTimeFormat('en-IN',
        Object.assign({}, base, { timeZone: tz, timeZoneName: 'short' })).format(new Date(ms));
    } catch (e) { /* unknown zone id: fall through */ }
  }
  const local = new Intl.DateTimeFormat('en-IN', base).format(new Date(ms));
  const zone = tzLabel(offsetMin);
  return zone ? (local + ' ' + zone) : local;
}

/* The line under a saved quote. "Last saved" is only worth the space once it
   says something the created stamp does not - a different moment, a different
   person, or a different place. */
function originLine(q) {
  const made = stampText(q.createdAt, q.createdTZ, q.createdOffset);
  if (!made) return '';
  const bits = ['Created ' + esc(made)];
  if (q.createdBy) bits.push('by ' + esc(q.createdBy));
  const edited = q.savedAt && q.createdAt && (q.savedAt - q.createdAt > 60000);
  if (edited) {
    const last = stampText(q.savedAt, q.savedTZ, q.savedOffset);
    let tail = 'last saved ' + esc(last);
    if (q.savedBy && q.savedBy !== q.createdBy) tail += ' by ' + esc(q.savedBy);
    bits.push(tail);
  }
  const unknown = !q.createdTZ;
  return `<div class="qc-stamp"${unknown ? ' title="This quotation predates time-zone recording, so it is shown in this device\'s time zone."' : ''}>${bits.join(' \u00b7 ')}${unknown ? ' <em>(this device\'s time zone)</em>' : ''}</div>`;
}

function isFollowDue(q) { return (q.status || 'pending') === 'pending' && !!q.followUp && q.followUp <= todayISO(); }

// Next revision number for a quote, e.g. SE/2026/0012 -> SE/2026/0012-R1 -> -R2 …
function nextRevisionNo(originalNo) {
  const base = baseQuoteNo(originalNo);
  let max = 0;
  CDATA.listQuotations().forEach(q => {
    if (baseQuoteNo(q.quoteNo) === base) {
      const m = /-R(\d+)$/i.exec(q.quoteNo || '');
      if (m) max = Math.max(max, parseInt(m[1], 10));
    }
  });
  return base + '-R' + (max + 1);
}

// The always-visible bar in the editor telling staff exactly which quote they're on.
function renderQuoteContext() {
  const el = $('quoteContext'); if (!el) return;
  const ctx = State.quoteCtx || { mode: 'new' };
  let html;
  if (ctx.mode === 'existing') {
    const st = ctx.status || 'pending';
    html = `<span class="qc-tag">Editing</span><b>${esc(ctx.quoteNo)}</b><span class="qc-status s-${st}">${statusLabel(st)}</span>`;
  } else if (ctx.mode === 'revision') {
    html = `<span class="qc-tag qc-rev">New revision</span><b>${esc(ctx.quoteNo)}</b><span class="qc-sub">revising ${esc(ctx.sourceNo)} — the original stays saved.</span>`;
  } else if (ctx.mode === 'duplicate') {
    html = `<span class="qc-tag qc-new">New quote</span><span class="qc-sub">copied from ${esc(ctx.sourceNo)} — a new number is assigned when you save.</span>`;
  } else {
    html = `<span class="qc-tag qc-new">New quote</span><span class="qc-sub">A number is assigned when you save, print or export.</span>`;
  }
  el.innerHTML = html;
}
/* ---------------- Auto-save ----------------
   A quote in progress is kept the moment it is worth keeping: a client name
   and at least one item. Close the tab, press New Quote or lose the laptop,
   and the work is still in Saved Quotes.

   A draft does NOT take a quotation number. Numbers are a sequence the
   business reads - burning SE/Q/0042 on something abandoned half-built leaves
   a hole nobody can explain later. A draft carries a provisional id instead
   and is handed a real number the moment it is saved, printed or exported,
   at which point the draft record is removed so there is never a duplicate.

   Writing on every keystroke would mean a localStorage write and a Firestore
   push per character, so it settles for a moment first. */
const AUTOSAVE_IDLE_MS = 900;
let autosaveTimer = null;

function autosaveSoon() {
  clearTimeout(autosaveTimer);
  autosaveTimer = setTimeout(autosaveNow, AUTOSAVE_IDLE_MS);
}

function autosaveNow() {
  clearTimeout(autosaveTimer);
  // A numbered quote is already owned by the normal save path; a draft with no
  // name or no items is not yet a quotation, just an empty form.
  if ($('printDoc').dataset.quoteNo) return;
  const name = ($('clientName').value || '').trim();
  if (!name || !State.cart.length) return;

  if (!State.draftId) State.draftId = 'DRAFT-' + Date.now().toString(36).toUpperCase();
  const rec = collectQuote(State.draftId);
  rec.isDraft = true;
  try {
    CDATA.saveQuotation(rec);
    showAutosaved();
  } catch (e) { /* a full disk must never block typing */ }
}

/* Promote the draft once the quote earns a real number, so the same quotation
   does not sit in the list twice. */
function clearDraft() {
  if (!State.draftId) return;
  try { CDATA.deleteQuotation(State.draftId); } catch (e) {}
  State.draftId = null;
}

function showAutosaved() {
  const el = $('quoteContext');
  if (!el) return;
  let tag = el.querySelector('.qc-autosave');
  if (!tag) {
    tag = document.createElement('span');
    tag.className = 'qc-autosave';
    el.appendChild(tag);
  }
  tag.textContent = 'Draft saved';
  tag.classList.remove('flash');
  void tag.offsetWidth;
  tag.classList.add('flash');
}

function markSavedContext(quoteNo) {
  State.draftId = null;
  const q = CDATA.getQuotation(idOf(quoteNo));
  State.revisionOf = (q && q.revisionOf) || State.revisionOf || '';
  State.quoteCtx = { mode: 'existing', quoteNo, status: (q && q.status) || 'pending' };
  renderQuoteContext();
}

// Load a saved quote's client + items + settings into the editor (shared by open/revise/duplicate).
function applyQuoteToEditor(q) {
  fillClient(q.client);
  // Re-attach each saved line to its catalogue entry. Matching on sku alone is
  // ambiguous when variants share one (all the gloves do), so prefer the saved
  // uid, then sku+name, and guarantee the restored lines end up with distinct
  // uids — otherwise reopening a quote would merge them back together.
  const usedUids = Object.create(null);
  State.cart = (q.items || []).map((i, idx) => {
    const cat = (i.uid && State.catalog.find(c => c.uid === i.uid))
      || State.catalog.find(c => c.sku === i.sku && c.name === i.name)
      || State.catalog.find(c => c.sku === i.sku)
      || {};
    let uid = i.uid || cat.uid || (i.sku || 'item');
    if (usedUids[uid]) uid = uid + '#' + idx;
    usedUids[uid] = true;
    return { ...cat, ...i, uid };
  });
  State.quoteDateISO = q.dateISO || CDATA.isoFrom(q.date, q.createdAt || q.savedAt) || '';
  State.overall = q.overall || { value: 0, type: 'percent' };
  State.gst = q.gst || State.gst;
  State.showTotals = q.showTotals !== false;
  $('overallDiscValue').value = State.overall.value; $('overallDiscType').value = State.overall.type;
  $('gstEnabled').checked = State.gst.enabled; $('gstPercent').value = State.gst.percent;
  $('showTotals').checked = State.showTotals;
  renderCatalog(); renderCart(); recalc();
}

function loadQuote(id) {
  const q = CDATA.getQuotation(id);
  if (!q) return;
  applyQuoteToEditor(q);
  if (q.isDraft) {
    /* A draft carries a provisional id, not a quotation number. Reopening it
       has to resume it AS a draft: put the pointer back and leave the number
       empty, or auto-save would stop (it skips numbered quotes) and the next
       save would stamp "DRAFT-MXDM..." on the document as its number. */
    State.draftId = q.id;
    $('printDoc').dataset.quoteNo = '';
    State.revisionOf = q.revisionOf || '';
    State.quoteCtx = { mode: 'new' };
  } else {
    State.draftId = null;
    $('printDoc').dataset.quoteNo = q.quoteNo || '';
    State.revisionOf = q.revisionOf || '';
    State.quoteCtx = { mode: 'existing', quoteNo: q.quoteNo, status: q.status || 'pending' };
  }
  renderQuoteContext(); closeModals();
  // Whatever tab you were on, editing happens on the catalogue page. Without
  // this the quote loads into an editor that body.dash-mode (or pay-/inv-)
  // is hiding, so the work is there but invisible.
  setView('catalog');
  $('quotePanel').classList.add('open');
}

function reviseQuote(id) {
  const q = CDATA.getQuotation(id);
  if (!q) return;
  applyQuoteToEditor(q);
  const newNo = nextRevisionNo(q.quoteNo);
  $('printDoc').dataset.quoteNo = newNo;
  State.quoteDateISO = '';        // a revision is issued today, not on the original's date
  State.revisionOf = baseQuoteNo(q.quoteNo);
  State.quoteCtx = { mode: 'revision', quoteNo: newNo, sourceNo: q.quoteNo };
  renderQuoteContext(); closeModals();
  // Whatever tab you were on, editing happens on the catalogue page. Without
  // this the quote loads into an editor that body.dash-mode (or pay-/inv-)
  // is hiding, so the work is there but invisible.
  setView('catalog');
  $('quotePanel').classList.add('open');
}

function duplicateQuote(id) {
  const q = CDATA.getQuotation(id);
  if (!q) return;
  applyQuoteToEditor(q);
  $('printDoc').dataset.quoteNo = '';
  State.quoteDateISO = '';        // a duplicate is a fresh quotation, dated today
  State.revisionOf = '';
  State.quoteCtx = { mode: 'duplicate', sourceNo: q.quoteNo };
  renderQuoteContext(); closeModals();
  // Whatever tab you were on, editing happens on the catalogue page. Without
  // this the quote loads into an editor that body.dash-mode (or pay-/inv-)
  // is hiding, so the work is there but invisible.
  setView('catalog');
  $('quotePanel').classList.add('open');
}

function openSaved() {
  State.savedFilter = 'all';
  State.savedQuery = '';
  $('savedModal').classList.add('open');
  renderSaved();
  setTimeout(() => { const el = $('savedSearch'); if (el) el.focus(); }, 60);
}

/* Match a quote on anything the operator is likely to remember: who it was
   for, its number, the date as printed ("14 Mar 2026") as well as the ISO form
   they'd type ("2026-03"), the status, and the items on it - searching for a
   product should find the quotes that offered it. */
function quoteHaystack(q) {
  if (q._hay) return q._hay;
  const parts = [
    q.quoteNo, q.id, q.client, q.status,
    q.dateISO, q.date, CDATA.displayDate(q.dateISO, 'long'),
    q.followUp,
  ];
  q._hay = parts.filter(Boolean).join(' ').toLowerCase();
  return q._hay;
}

/* Every word must match something, in any order and anywhere: "apollo mar"
   finds the March quote for Apollo without caring which was typed first. */
function quoteMatches(q, query) {
  const terms = String(query || '').toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return true;
  const hay = quoteHaystack(q);
  return terms.every(t => hay.includes(t));
}

function renderSaved() {
  const box = $('savedList');
  // Ordered by the quotation's own date, so the list reads as a history of when
  // quotes were issued rather than when they were last touched.
  const allQuotes = CDATA.listQuotations().slice().sort((a, b) =>
    String(b.dateISO || '').localeCompare(String(a.dateISO || '')) || (b.savedAt || 0) - (a.savedAt || 0));
  const query = (State.savedQuery || '').trim();
  const all = allQuotes.filter(q => quoteMatches(q, query));
  const counts = { all: all.length, pending: 0, won: 0, lost: 0, due: 0 };
  all.forEach(q => { counts[q.status] = (counts[q.status] || 0) + 1; if (isFollowDue(q)) counts.due++; });

  const f = State.savedFilter || 'all';
  let list = all;
  if (f === 'due') list = all.filter(isFollowDue);
  else if (f !== 'all') list = all.filter(q => q.status === f);

  const chip = (key, label) => `<button class="sf-chip ${f === key ? 'active' : ''}" data-filter="${key}">${label}${key !== 'all' && counts[key] ? ` <span class="sf-n">${counts[key]}</span>` : ''}</button>`;
  const toolbar = `<div class="saved-toolbar">
      <div class="saved-search">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="7"/><path d="M21 21l-4.3-4.3"/></svg>
        <input id="savedSearch" type="search" autocomplete="off" value="${esc(query)}"
               placeholder="Search by client, quote number, date or status…"/>
        ${query ? '<button class="saved-clear" id="savedClear" title="Clear search">×</button>' : ''}
      </div>
      <div class="saved-summary">${query
          ? `<b>${counts.all}</b> of ${allQuotes.length} match “${esc(query)}”`
          : `${counts.all} saved · <b>${counts.pending}</b> pending`}${counts.due ? ` · <b class="due-text">${counts.due} follow-up${counts.due > 1 ? 's' : ''} due</b>` : ''}</div>
      <div class="saved-filters">${chip('all', 'All')}${chip('pending', 'Pending')}${chip('due', 'Follow-ups due')}${chip('won', 'Won')}${chip('lost', 'Lost')}</div>
    </div>`;

  if (!allQuotes.length) {
    box.innerHTML = toolbar + `<p style="color:var(--sub)">No saved quotations yet.</p>`;
    restoreSavedSearch(); return;
  }
  if (!all.length) {
    box.innerHTML = toolbar + `<p style="color:var(--sub)">Nothing matches “${esc(query)}”. Try a client name, a quote number, or a month such as “Mar 2026”.</p>`;
    restoreSavedSearch(); return;
  }
  if (!list.length) {
    box.innerHTML = toolbar + `<p style="color:var(--sub)">No quotations match this filter.</p>`;
    restoreSavedSearch(); return;
  }

  box.innerHTML = toolbar + list.map(q => {
    const st = q.status || 'pending';
    const opt = (v, l) => `<option value="${v}" ${st === v ? 'selected' : ''}>${l}</option>`;
    return `<div class="quote-card" data-id="${esc(q.id)}">
      <div class="qc-top">
        <div class="qc-idline"><b>${q.isDraft ? 'Unsent draft' : esc(q.quoteNo || q.id)}</b>${q.isDraft ? '<span class="qc-draft">Draft</span>' : ''}<span class="qc-badge s-${st}">${statusLabel(st)}</span>${isFollowDue(q) ? `<span class="qc-due">⏰ Follow-up due</span>` : ''}</div>
        <div class="qc-metaline">${esc(q.client || '—')} · ${esc(q.date || '')} · ${fmt(q.total || 0)}</div>
        ${originLine(q)}
      </div>
      <div class="qc-controls">
        <label class="qc-field">Quotation date<input type="date" data-qdate="${esc(q.id)}" value="${esc(q.dateISO || '')}" title="The date printed on the document. Change it to match when the quotation was actually issued."/></label>
        <label class="qc-field">Status<select data-status="${esc(q.id)}">${opt('pending', 'Pending')}${opt('partial', 'Part bought')}${opt('won', 'Won')}${opt('lost', 'Lost')}</select></label>
        <label class="qc-field">Follow-up date<input type="date" data-follow="${esc(q.id)}" value="${esc(q.followUp || '')}" ${st === 'pending' ? '' : 'disabled title="Follow-up applies to pending quotes only"'}/></label>
      </div>
      <div class="qc-actions">
        <button class="qc-btn primary" data-open="${esc(q.id)}">Open</button>
        <button class="qc-btn buy" data-purchase="${esc(q.id)}" title="Tick the items the customer actually bought">Record purchase</button>
        <button class="qc-btn" data-revise="${esc(q.id)}" title="New version for the same client (keeps the original)">Revise</button>
        <button class="qc-btn" data-duplicate="${esc(q.id)}" title="Copy items into a brand-new quote">Duplicate</button>
        <button class="qc-btn danger" data-delquote="${esc(q.id)}">Delete</button>
      </div>
    </div>`;
  }).join('');

  // Every path through this function replaces the search box, so focus has to
  // be put back on all of them - not just the empty ones, or typing a query
  // that matches something drops every character after the first.
  restoreSavedSearch();
}

/* The list re-renders on every keystroke, which would throw focus away and
   leave the operator typing into nothing. Put the caret back where it was. */
let savedCaret = null;
function restoreSavedSearch() {
  const el = $('savedSearch');
  if (!el) return;
  if (savedCaret !== null && document.activeElement !== el) {
    el.focus();
    try { el.setSelectionRange(savedCaret, savedCaret); } catch (err) {}
  }
}

function onSavedInput(e) {
  const el = e.target.closest('#savedSearch');
  if (!el) return;
  savedCaret = el.selectionStart;
  State.savedQuery = el.value;
  renderSaved();
}

function onSavedClick(e) {
  const clr = e.target.closest('#savedClear');
  if (clr) { State.savedQuery = ''; savedCaret = 0; renderSaved(); return; }
  const fb = e.target.closest('[data-filter]'); if (fb) { State.savedFilter = fb.dataset.filter; renderSaved(); return; }
  const op = e.target.closest('[data-open]'); if (op) { loadQuote(op.dataset.open); return; }
  const pu = e.target.closest('[data-purchase]'); if (pu) { openPurchase(pu.dataset.purchase); return; }
  const rv = e.target.closest('[data-revise]'); if (rv) { reviseQuote(rv.dataset.revise); return; }
  const du = e.target.closest('[data-duplicate]'); if (du) { duplicateQuote(du.dataset.duplicate); return; }
  const dl = e.target.closest('[data-delquote]'); if (dl) { deleteSavedQuote(dl.dataset.delquote); return; }
}
function onSavedChange(e) {
  const st = e.target.closest('[data-status]'); if (st) { CDATA.updateQuotationMeta(st.dataset.status, { status: st.value }); renderSaved(); return; }
  const fo = e.target.closest('[data-follow]'); if (fo) { CDATA.updateQuotationMeta(fo.dataset.follow, { followUp: fo.value }); renderSaved(); return; }
  const qd = e.target.closest('[data-qdate]');
  if (qd) {
    if (!qd.value) { renderSaved(); return; }   // a cleared box means no change, not "no date"
    CDATA.updateQuotationMeta(qd.dataset.qdate, { dateISO: qd.value });
    // If this quote is the one open in the editor, keep the document in step.
    const open = CDATA.getQuotation(qd.dataset.qdate);
    if (open && State.quoteCtx && State.quoteCtx.quoteNo === open.quoteNo) State.quoteDateISO = qd.value;
    renderSaved();
    return;
  }
}
/* ----- Record purchase: which quoted lines did the customer actually buy? ----- */
/* Re-open a recorded purchase for correction. The modal is the same one used
   to record it; only the pre-filled values and the save path differ. */
function openPurchaseEdit(purchaseId) {
  const p = CDATA.listPurchases().find(x => x.id === purchaseId);
  if (!p) return alert('That purchase could not be found.');
  if (!CDATA.getQuotation(p.quoteId)) {
    return alert('The quotation behind this purchase has been deleted, so it cannot be re-edited.');
  }
  State.purchaseQuoteId = p.quoteId;
  State.editingPurchaseId = purchaseId;
  closeModals();
  renderPurchase();
  $('purchaseModal').classList.add('open');
}

function openPurchase(quoteId) {
  State.editingPurchaseId = null;   // a fresh record, not a correction
  const q = CDATA.getQuotation(quoteId);
  if (!q) return alert('That quotation could not be found.');
  State.purchaseQuoteId = quoteId;
  closeModals();               // step out of the saved-quotes list rather than stacking on it
  renderPurchase();
  $('purchaseModal').classList.add('open');
}

function renderPurchase() {
  const q = CDATA.getQuotation(State.purchaseQuoteId);
  if (!q) return;
  const editing = State.editingPurchaseId
    ? CDATA.listPurchases().find(x => x.id === State.editingPurchaseId) : null;
  // When correcting a purchase, its own quantities are not "already taken".
  const already = CDATA.purchasedQtyByLine(q.id, editing ? editing.id : null);
  // A line can be fully taken by a *different* sale against the same quote.
  // Saying only "All recorded" leaves no way to find where it went, so keep
  // the sale that holds it, and what it recorded, to show on the row.
  const holder = {};
  CDATA.purchasesForQuote(q.id).forEach(p => {
    if (p.status === 'cancelled') return;
    if (editing && p.id === editing.id) return;
    (p.items || []).forEach(l => { if (!holder[l.line]) holder[l.line] = { p, l }; });
  });
  // What this purchase currently records, keyed by quotation line.
  const prev = {};
  if (editing) (editing.items || []).forEach(l => { prev[l.line] = l; });
  const items = q.items || [];
  const gstPct = (q.gst && q.gst.enabled) ? (Number(q.gst.percent) || 0) : 0;

  // Prefill the selling price from the quotation via the data layer, so the
  // number offered here is exactly the one that would be saved if untouched.
  const netUnits = CDATA.quotedNetUnits(q);

  const rows = items.map((it, i) => {
    const bought = already[i] || 0;
    const quoted = Number(it.qty) || 0;
    const remaining = Math.max(quoted - bought, 0);
    const was = prev[i];
    const done = remaining <= 0 && !was;
    const quotedNet = netUnits[i] || 0;
    const held = done ? holder[i] : null;
    // On a locked line show what the other sale actually recorded, not the
    // quoted price - the two are often different, and showing the quote here
    // reads as "this is what we charged", which may simply be untrue.
    const shownCost = was ? was.unit_cost : (held ? held.l.unit_cost : null);
    const shownSell = was ? Number(was.unit_price_net)
      : (held ? Number(held.l.unit_price_net) : (quotedNet || null));
    // One row of markup for both layouts. On a phone the CSS turns each row
    // into a card and promotes these data-labels to field labels, so the
    // inputs keep their data-* hooks and the save path never forks.
    return `<tr class="${done ? 'pl-done' : ''}">
      <td class="pl-c-pick"><input type="checkbox" id="plPick${i}" data-pick="${i}" ${done ? 'disabled' : ''} ${was ? 'checked' : ''}/></td>
      <td class="pl-c-item">
        <label class="pl-name" for="plPick${i}">${esc(it.name || '')}</label>
        <div class="pl-sku">List ${fmt(Number(it.price) || 0)}${(Number(it.disc) || 0) ? ` · ${it.disc}% off` : ''} · quoted ${fmt(quotedNet)}/unit</div>
      </td>
      <td class="pl-qty pl-c-qty" data-label="Quantity">
        ${done
          ? `<span class="pl-tag">All recorded</span>${held
              ? `<div class="pl-elsewhere">on <b>${esc(held.p.purchaseNo || '')}</b>
                   <button type="button" class="pl-jump" data-gopurchase="${esc(held.p.id)}"
                     title="Correct this item on the sale that recorded it">Edit there</button></div>`
              : ''}`
          : `<input type="number" min="1" max="${remaining}" inputmode="numeric" enterkeyhint="next"
               value="${was ? was.qty : remaining}" data-qty="${i}"/>
             <span class="pl-of">of ${quoted}${bought ? ` (${bought} done)` : ''}</span>`}
      </td>
      <td class="pl-c-cost" data-label="Cost / unit">
        <input type="number" min="0" step="0.01" inputmode="decimal" enterkeyhint="next"
            placeholder="0.00" data-cost="${i}"
            value="${shownCost !== null && shownCost !== undefined ? shownCost : ''}" ${done ? 'disabled' : ''}/></td>
      <td class="pl-c-sell" data-label="Selling / unit">
        <input type="number" min="0" step="0.01" inputmode="decimal" enterkeyhint="done"
            data-sell="${i}" ${done ? 'disabled' : ''}
            value="${shownSell !== null && shownSell !== undefined ? Number(shownSell).toFixed(2) : ''}"/></td>
    </tr>`;
  }).join('');

  // Say which job this is. Opening a correction under a heading that reads
  // "Record purchase" invites the reader to think they are creating a second
  // sale against the same quotation.
  const title = $('purchaseTitle'), saveBtn = $('btnSavePurchase');
  if (title) title.textContent = editing ? 'Edit recorded purchase' : 'Record purchase';
  if (saveBtn) saveBtn.textContent = editing ? 'Save changes' : 'Record purchase';

  $('purchaseBody').innerHTML = `
    <div class="pl-head">
      <div><b>${esc(q.quoteNo || q.id)}</b> · ${esc((q.client && q.client.name) || '—')}</div>
      ${editing ? `<div class="pl-editing">Correcting <b>${esc(editing.purchaseNo || editing.id)}</b>
        \u00b7 recorded ${esc(editing.date_display || editing.date_iso || '')}. The purchase number,
        its date and any payments already received stay as they are.</div>` : ''}
      <div class="pl-sub">Tick what was bought, then enter <b>both</b> prices per unit, <b>excluding
        GST</b>. Cost is what the supplier charged us; selling price is prefilled from this
        quotation — change it if the final deal differed. Shubh Pulse reads these two figures to
        work out margin, so the catalogue price never decides it.${gstPct ? ` GST ${gstPct}% on the sale.` : ' No GST on this quote.'}</div>
    </div>
    <div class="pl-tablewrap">
      <table class="pl-table">
        <thead><tr>
          <th></th><th>Item</th><th>Quantity bought</th>
          <th>Cost / unit <span class="pl-opt">ex-GST</span></th>
          <th>Selling / unit <span class="pl-opt">ex-GST</span></th>
        </tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
    <div class="pl-extras">
      <label class="pl-field">Date of sale<input type="date" id="plDate"
        value="${editing ? esc(editing.date_iso || CDATA.isoToday()) : CDATA.isoToday()}"
        title="When the sale actually happened. Back-date it and the dashboard counts it in that month."/></label>
      <label class="pl-field">Shipping / freight<input type="number" min="0" step="0.01" id="plShipping"
        value="${editing ? (Number(editing.shipping_cost) || 0) : 0}"/></label>
      <label class="pl-field">Fulfilment hub<input type="text" id="plHub" placeholder="e.g. Ahmedabad HQ"
        value="${editing ? esc(editing.fulfilment_hub || '') : ''}"/></label>
    </div>
    <div class="pl-total" id="plTotal"></div>`;

  updatePurchaseTotal();
}

function collectPurchaseSelections() {
  const out = [];
  document.querySelectorAll('#purchaseBody [data-pick]').forEach(cb => {
    if (!cb.checked || cb.disabled) return;
    const i = cb.dataset.pick;
    const qty = Number((document.querySelector(`#purchaseBody [data-qty="${i}"]`) || {}).value) || 0;
    const cost = (document.querySelector(`#purchaseBody [data-cost="${i}"]`) || {}).value;
    const sell = (document.querySelector(`#purchaseBody [data-sell="${i}"]`) || {}).value;
    out.push({ line: Number(i), qty, cost, sell });
  });
  return out;
}

function updatePurchaseTotal() {
  // Ask the data layer, so the preview can never disagree with what gets saved.
  const p = CDATA.previewPurchase(State.purchaseQuoteId, collectPurchaseSelections(), {
    shipping: Number(($('plShipping') || {}).value) || 0,
    exceptId: State.editingPurchaseId || null,
  });
  if (!p) return;
  if (!p.count) {
    $('plTotal').innerHTML = `<span class="pl-empty">Nothing selected yet</span>`;
    return;
  }
  // Show the margin these two typed figures imply, so a mistyped cost is
  // obvious here rather than three weeks later on the dashboard.
  const margin = p.noCost === p.count
    ? `<span class="pl-warn">No cost entered — margin unknown</span>`
    : `<span class="pl-margin">Margin ${p.marginPct === null ? '—' : p.marginPct.toFixed(1) + '%'}
         <small>${fmt(p.grossProfit)} on ${fmt(p.pricedNet)}</small></span>`
      + (p.noCost ? `<span class="pl-warn">${p.noCost} line${p.noCost > 1 ? 's' : ''} without a cost, left out of that</span>` : '');
  $('plTotal').innerHTML =
    `<span>${p.count} line${p.count > 1 ? 's' : ''} selected</span>${margin}<b>${fmt(p.total)}</b>`;
}

async function savePurchaseFromModal() {
  const picks = collectPurchaseSelections();
  if (!picks.length) return alert('Tick at least one item first.');

  if (State.editingPurchaseId) return savePurchaseEdit(picks);

  const res = await CDATA.recordPurchase(State.purchaseQuoteId, picks, {
    date: ($('plDate') || {}).value || CDATA.isoToday(),
    shipping: Number(($('plShipping') || {}).value) || 0,
    hub: (($('plHub') || {}).value || '').trim(),
    by: (window.Cloud && Cloud.user && Cloud.user.email) || '',
  });
  if (!res.ok) return alert(res.error || 'Could not record that purchase.');
  $('purchaseModal').classList.remove('open');
  renderSaved();
  renderCatalog();                       // stock badges on the cards have moved
  if (document.body.classList.contains('inv-mode')) {
    renderInvChips();
    renderInventory($('invSearch').value);
  }

  // Say what left the shelf. A silent deduction is how stock quietly drifts
  // away from reality, and a shortfall is worth knowing about immediately.
  const applied = res.stockApplied || {};
  const short = res.stockShort || {};
  const movedSkus = Object.keys(applied);
  const shortSkus = Object.keys(short);
  let note = '';
  if (movedSkus.length) {
    const units = movedSkus.reduce((n, k) => n + applied[k], 0);
    note += `\n\nStock reduced: ${units} unit${units > 1 ? 's' : ''} across ` +
            `${movedSkus.length} item${movedSkus.length > 1 ? 's' : ''}.`;
  }
  if (shortSkus.length) {
    note += `\n\nNot enough stock for ${shortSkus.length} item` +
            `${shortSkus.length > 1 ? 's' : ''}:\n` +
            shortSkus.map(k => `  • ${k} — ${short[k]} short`).join('\n') +
            `\n\nThe sale is recorded in full; only the stock count was capped at zero.`;
  }
  alert(`Purchase ${res.purchaseNo} recorded — ${res.lines} line${res.lines > 1 ? 's' : ''}, ${fmt(res.total)}.` + note);
}

/* Deleting a purchase puts its stock back; say so, because the shelf count
   changing without explanation is worse than it not changing at all. */
function noteStockRestored(res) {
  const n = res && res.stockRestored;
  if (!n) return '';
  return `\n\n${n} unit${n > 1 ? 's' : ''} returned to stock.`;
}

/* Saving a correction. Same reporting as a new purchase, because the stock
   moved either way and a silent change to a recorded sale is worse than none. */
function savePurchaseEdit(picks) {
  const res = CDATA.updatePurchase(State.editingPurchaseId, picks, {
    date: ($('plDate') || {}).value || undefined,
    shipping: Number(($('plShipping') || {}).value) || 0,
    hub: (($('plHub') || {}).value || '').trim(),
  });
  if (!res.ok) return alert(res.error || 'Could not update that purchase.');

  State.editingPurchaseId = null;
  $('purchaseModal').classList.remove('open');
  renderSaved();
  renderCatalog();
  if (State.view === 'payments') renderPayments();
  if (State.view === 'inventory') { renderInvChips(); renderInventory($('invSearch').value); }
  if (State.view === 'dashboard') renderDashboard();

  const short = Object.keys(res.stockShort || {});
  const note = short.length
    ? `\n\nNot enough stock for ${short.length} item${short.length > 1 ? 's' : ''}:\n`
      + short.map(k => `  \u2022 ${k} \u2014 ${res.stockShort[k]} short`).join('\n')
    : '';
  alert(`${res.purchaseNo} updated \u2014 ${res.lines} line${res.lines > 1 ? 's' : ''}, ${fmt(res.total)}.`
    + `\n\nStock has been corrected to match. ${res.outstanding > 0
        ? fmt(res.outstanding) + ' still outstanding.' : 'Nothing outstanding.'}` + note);
}

function deleteSavedQuote(id) {
  const q = CDATA.getQuotation(id);
  if (!q) return;
  // A recorded sale is rebuilt from its quotation whenever it is corrected, so
  // deleting the quotation locks those sales for good while their revenue
  // still counts on the dashboard. Say so before it happens rather than
  // letting the operator find out weeks later.
  const sales = CDATA.purchasesForQuote(id).filter(p => p.status !== 'cancelled');
  if (sales.length) {
    const list = sales.map(p => p.purchaseNo || p.id).join(', ');
    if (!confirm(`${sales.length} recorded sale${sales.length === 1 ? '' : 's'} (${list}) `
      + `came off quotation ${q.quoteNo || id}.\n\n`
      + `Deleting it does NOT delete ${sales.length === 1 ? 'that sale' : 'those sales'} — `
      + `${sales.length === 1 ? 'it' : 'they'} will keep counting on the dashboard, but `
      + `${sales.length === 1 ? 'it' : 'they'} can never be edited again, because a correction `
      + `is rebuilt from the quotation.\n\nDelete the quotation anyway?`)) return;
  }
  if (!confirm(`Delete quotation ${q.quoteNo || id} for ${(q.client && q.client.name) || '—'}? This cannot be undone.`)) return;
  CDATA.deleteQuotation(id);
  renderSaved();
}

/* ---------------- Customer directory ---------------- */
function currentClient() {
  return {
    name: $('clientName').value, contact: $('clientContact').value, phone: $('clientPhone').value,
    email: $('clientEmail').value, address: $('clientAddress').value,
  };
}
function fillClient(c) {
  c = c || {};
  $('clientName').value = c.name || ''; $('clientContact').value = c.contact || '';
  $('clientPhone').value = c.phone || ''; $('clientEmail').value = c.email || '';
  $('clientAddress').value = c.address || '';
}

function openCustomers() {
  $('custSearch').value = '';
  $('customersModal').classList.add('open');
  renderCustomersList('');
  setTimeout(() => $('custSearch').focus(), 50);
}

function renderCustomersList(query) {
  const box = $('customersList');
  const q = (query || '').toLowerCase().trim();
  let list = CDATA.listCustomers();
  if (q) list = list.filter(c => [c.name, c.contact, c.phone, c.email, c.address].join(' ').toLowerCase().includes(q));
  if (!CDATA.listCustomers().length) {
    box.innerHTML = `<p style="color:var(--sub)">No saved customers yet. Fill in the client details, then click <b>＋ Save customer</b>.</p>`;
    return;
  }
  if (!list.length) { box.innerHTML = `<p style="color:var(--sub)">No customers match your search.</p>`; return; }
  box.innerHTML = list.map(c => {
    const bits = [c.contact, c.phone, c.email, c.address].filter(Boolean).map(esc).join(' · ');
    return `<div class="saved-item">
      <div><b>${esc(c.name)}</b><br><span style="color:var(--sub);font-size:12px;">${bits || '—'}</span></div>
      <div class="cust-btns">
        <button class="load" data-use="${esc(c.id)}">Use</button>
        <button class="cust-del" data-delcust="${esc(c.id)}" title="Delete customer">Delete</button>
      </div>
    </div>`;
  }).join('');
  box.querySelectorAll('[data-use]').forEach(b => b.addEventListener('click', () => useCustomer(b.dataset.use)));
  box.querySelectorAll('[data-delcust]').forEach(b => b.addEventListener('click', () => deleteCustomerById(b.dataset.delcust)));
}

function useCustomer(id) {
  const c = CDATA.getCustomer(id);
  if (!c) return;
  fillClient(c);
  closeModals();
}

function deleteCustomerById(id) {
  const c = CDATA.getCustomer(id);
  if (!c) return;
  if (!confirm(`Delete saved customer "${c.name}"? This won't affect any saved quotations.`)) return;
  CDATA.deleteCustomer(id);
  renderCustomersList($('custSearch').value);
}

function saveCurrentCustomer() {
  const c = currentClient();
  if (!c.name.trim()) return alert('Enter the client / hospital / lab name first, then save the customer.');
  const existing = CDATA.getCustomer(c.name.trim().toLowerCase().replace(/\s+/g, ' '));
  if (existing && !confirm(`"${c.name.trim()}" is already saved. Update their details?`)) return;
  const res = CDATA.saveCustomer(c);
  if (!res.ok) return alert(res.error || 'Could not save customer.');
  alert(`Customer "${c.name.trim()}" saved. You can pick them any time from 📇 Customers.`);
}

/* ---------------- Inventory ---------------- */
/* ---------------- Inventory view ----------------
   A full view rather than a modal: stock is browsed and counted the same way
   the catalogue is, so it shows photos, category chips and search, and has
   room for them. State.invCat mirrors State.category for the catalogue. */

function openInventory() {
  State.invCat = State.invCat || 'All';
  $('invSearch').value = '';
  setView('inventory');
  setTimeout(() => { const el = $('invSearch'); if (el) el.focus(); }, 50);
}

function closeInventory() { setView('catalog'); }

/* Only categories that actually have stock tracked — a chip leading to an
   empty grid is a dead end. */
function renderInvChips() {
  const box = $('invChips');
  if (!box) return;
  const tracked = CDATA.listInventory();
  const cats = {};
  tracked.forEach(r => {
    const it = State.catalog.find(c => c.sku === r.sku);
    const c = (it && it.category) || 'Other';
    cats[c] = (cats[c] || 0) + 1;
  });
  const names = Object.keys(cats).sort();
  box.innerHTML = [`<button class="chip ${State.invCat === 'All' ? 'active' : ''}" data-invcat="All">All (${tracked.length})</button>`]
    .concat(names.map(c =>
      `<button class="chip ${State.invCat === c ? 'active' : ''}" data-invcat="${esc(c)}">${esc(c)} (${cats[c]})</button>`))
    .join('');
}

function invStatsHTML(rows) {
  let out = 0, low = 0, units = 0, value = 0;
  rows.forEach(r => {
    const n = Number(r.qty) || 0;
    units += n;
    if (n === 0) out++; else if (n <= 5) low++;
    const it = State.catalog.find(c => c.sku === r.sku);
    value += n * ((it && Number(it.price)) || 0);
  });
  const stat = (label, val, cls) =>
    `<div class="inv-stat ${cls || ''}"><span class="isv">${val}</span><span class="isl">${label}</span></div>`;
  return stat('items tracked', rows.length)
       + stat('units on hand', units.toLocaleString('en-IN'))
       + stat('out of stock', out, out ? 'bad' : '')
       + stat('low (5 or fewer)', low, low ? 'warn' : '')
       + stat('stock value at list', fmt(value));
}

function renderInventory(query) {
  const box = $('inventoryList');
  if (!box) return;
  const q = (query || '').toLowerCase().trim();
  const tracked = CDATA.listInventory();

  const statsBox = $('invStats');
  if (statsBox) statsBox.innerHTML = invStatsHTML(tracked);

  if (!tracked.length) {
    box.innerHTML = `<div class="empty" style="grid-column:1/-1">
      <div>No stock recorded yet. Use <b>+ Add items</b> to pick products from the catalogue.</div></div>`;
    return;
  }

  let rows = tracked.map(r => {
    const it = State.catalog.find(c => c.sku === r.sku)
            || { name: r.sku, sku: r.sku, brand: '', category: 'Other', image: '', price: 0 };
    return { rec: r, item: it };
  });

  if (State.invCat && State.invCat !== 'All') {
    rows = rows.filter(x => (x.item.category || 'Other') === State.invCat);
  }
  if (q) {
    rows = rows.filter(x => [x.item.name, x.item.sku, x.item.brand, x.item.category]
      .join(' ').toLowerCase().includes(q));
  }

  if (!rows.length) {
    box.innerHTML = `<div class="empty" style="grid-column:1/-1"><div>No tracked stock matches that.</div></div>`;
    return;
  }

  box.innerHTML = rows.map(x => invCard(x.item, x.rec.qty)).join('');
}

/* Same shape as a catalogue card, so the two views read as one product list.
   The stepper and the remove control replace the Add button. */
function invCard(item, qty) {
  const q = Number(qty) || 0;
  const cls = q === 0 ? 'out' : q <= 5 ? 'low' : 'ok';
  const label = q === 0 ? 'Out of stock' : q + ' in stock';
  const thumb = item.image
    ? `<img src="${imgURL(item.image)}" alt="${esc(item.name)}" loading="lazy" onerror="imgFail(this)"/>`
    : NOIMG;
  return `
  <div class="card inv-card ${cls}" data-sku="${esc(item.sku)}">
    <div class="thumb">${thumb}</div>
    <div class="body">
      <div class="name" title="${esc(item.name)}">${esc(item.name)}</div>
      <div class="meta">${esc(item.brand || item.category || '')}</div>
      <div class="sku">${esc(item.sku)}</div>
      <div class="card-stock ${cls}">${label}</div>
    </div>
    <div class="inv-card-foot">
      <div class="stepper">
        <button data-dec="${esc(item.sku)}" title="Decrease">−</button>
        <input type="number" min="0" value="${q}" data-qty="${esc(item.sku)}"/>
        <button data-inc="${esc(item.sku)}" title="Increase">+</button>
      </div>
      <button class="inv-remove" data-untrack="${esc(item.sku)}" title="Stop tracking this item">Remove</button>
    </div>
  </div>`;
}

/* The stepper, the quantity box and Remove on each stock card. Delegated from
   #inventoryList, so cards re-rendering never leaves a dead control behind. */
function onInventoryClick(e) {
  const inc = e.target.closest('[data-inc]');
  if (inc) { CDATA.adjustStock(inc.dataset.inc, 1); afterInventoryChange(); return; }
  const dec = e.target.closest('[data-dec]');
  if (dec) { CDATA.adjustStock(dec.dataset.dec, -1); afterInventoryChange(); return; }
  const rm = e.target.closest('[data-untrack]');
  if (rm) {
    if (confirm('Stop tracking this item? Its stock count is forgotten, but the product stays in the catalogue.')) {
      CDATA.untrackStock(rm.dataset.untrack);
      afterInventoryChange();
    }
  }
}

function onInventoryChange(e) {
  const qt = e.target.closest('[data-qty]');
  if (qt) { CDATA.setStock(qt.dataset.qty, qt.value); afterInventoryChange(); }
}

/* ---------------- History ----------------
   Who recorded or changed what, and when. Append-only: the app writes entries
   and never edits or deletes them, because a history that can be quietly
   rewritten is not a history. It syncs like everything else, so the record is
   the same on every device rather than per-laptop. */

const HIST_FILTERS = [
  { key: 'all',       label: 'Everything' },
  { key: 'quote',     label: 'Quotations' },
  { key: 'purchase',  label: 'Sales' },
  { key: 'payment',   label: 'Payments' },
  { key: 'customer',  label: 'Customers' },
  { key: 'stock',     label: 'Stock' },
  { key: 'settings',  label: 'Settings' },
  { key: 'auth',      label: 'Sign-ins' },
  { key: 'deleted',   label: 'Deletions' },
];

const ACTION_LABEL = {
  'quote.created':     'Quotation created',
  'quote.edited':      'Quotation edited',
  'quote.status':      'Quotation status',
  'quote.deleted':     'Quotation deleted',
  'purchase.recorded': 'Sale recorded',
  'purchase.edited':   'Sale re-recorded',
  'purchase.deleted':  'Sale deleted',
  'payment.received':  'Payment received',
  'payment.removed':   'Receipt removed',
  'customer.created':  'Customer added',
  'customer.edited':   'Customer edited',
  'customer.deleted':  'Customer removed',
  'stock.created':     'Stock tracked',
  'stock.edited':      'Stock changed',
  'stock.deleted':     'Stock untracked',
  'settings.changed':  'Settings changed',
  'auth.signin':       'Signed in',
  'auth.signout':      'Signed out',
};

function openHistory() { setView('history'); }
function closeHistory() { setView('catalog'); }

function histMatchesFilter(r, key) {
  if (key === 'all') return true;
  if (key === 'deleted') return /deleted|removed/.test(r.action || '');
  return String(r.action || '').startsWith(key);
}

/* "Who changed this" is only answerable if you can isolate one person, so the
   people are listed and any one of them can be singled out. */
function histMatchesWho(r, who) {
  return !who || String(r.actor || '') === who;
}

function renderHistory() {
  const box = $('historyList');
  if (!box) return;
  State.histFilter = State.histFilter || 'all';
  const q = ($('histSearch') && $('histSearch').value) || '';

  const chips = $('histChips');
  if (chips) chips.innerHTML = HIST_FILTERS.map(f =>
    `<button class="chip ${State.histFilter === f.key ? 'active' : ''}" data-histf="${f.key}">${f.label}</button>`).join('');

  const all = CDATA.listAudit('');
  const rows = CDATA.listAudit(q)
    .filter(r => histMatchesFilter(r, State.histFilter))
    .filter(r => histMatchesWho(r, State.histWho));

  // One button per person who has touched the data, so a single operator's
  // work can be read on its own.
  const people = [...new Set(all.map(r => r.actor).filter(Boolean))].sort();
  const whoBar = $('histWho');
  if (whoBar) {
    whoBar.innerHTML = people.length < 2 ? '' :
      `<span class="hw-label">Who</span>` +
      `<button class="chip ${!State.histWho ? 'active' : ''}" data-histwho="">Everyone</button>` +
      people.map(p => `<button class="chip ${State.histWho === p ? 'active' : ''}" data-histwho="${esc(p)}">${esc(p)}</button>`).join('');
  }

  const stats = $('histStats');
  if (stats) {
    const people = new Set(all.map(r => r.actor).filter(Boolean));
    const last = all[0];
    const stat = (l, v, cls) =>
      `<div class="inv-stat ${cls || ''}"><span class="isv">${v}</span><span class="isl">${l}</span></div>`;
    stats.innerHTML = stat('entries', all.length)
      + stat(people.size === 1 ? 'person' : 'people', people.size)
      + stat('showing', rows.length)
      + stat('last change', last ? esc(String(last.at_display || '').split(',')[0]) : '\u2014');
  }

  if (!all.length) {
    box.innerHTML = `<div class="empty"><div>Nothing recorded yet. Recording a sale, correcting one
      or taking a payment will appear here, with who did it and when.</div></div>`;
    return;
  }
  if (!rows.length) {
    box.innerHTML = `<div class="empty"><div>No entries match that.</div></div>`;
    return;
  }

  // Grouped by day, so the ledger reads as a diary rather than a flat list.
  const byDay = {};
  rows.forEach(r => { (byDay[r.at_iso] = byDay[r.at_iso] || []).push(r); });

  box.innerHTML = Object.keys(byDay).sort().reverse().map(day => `
    <div class="hist-day">
      <div class="hist-date">${esc(CDATA.displayDate(day, 'long') || day)}
        <span>${byDay[day].length} change${byDay[day].length === 1 ? '' : 's'}</span></div>
      ${byDay[day].map(r => {
        const kind = /deleted|removed/.test(r.action) ? 'del'
                   : /edited/.test(r.action) ? 'edit'
                   : /payment/.test(r.action) ? 'pay' : 'new';
        const time = String(r.at_display || '').split(', ').slice(1).join(', ') || '';
        return `<div class="hist-row ${kind}">
          <div class="hr-when">${esc(time)}</div>
          <div class="hr-main">
            <div class="hr-top"><span class="hr-act">${esc(ACTION_LABEL[r.action] || r.action)}</span>
              ${r.ref ? `<b>${esc(r.ref)}</b>` : ''}</div>
            <div class="hr-sum">${esc(r.summary || '')}</div>
            ${(r.changes && r.changes.length) ? `<div class="hr-diff">${r.changes.map(c =>
                `<span class="hd"><em>${esc(c.label)}</em><s>${esc(c.from)}</s><i>\u2192</i><b>${esc(c.to)}</b></span>`
              ).join('')}</div>` : ''}
          </div>
          <div class="hr-who" title="${esc(r.actor || '')}${r.uploaded_by ? ' \u00b7 uploaded by ' + esc(r.uploaded_by) : ''}">
            ${esc(r.actor || 'unknown')}${r.derived ? '<span class="hr-auto" title="Done by the app, not typed by anyone">auto</span>' : ''}
          </div>
        </div>`;
      }).join('')}
    </div>`).join('');
}

function onHistClick(e) {
  const w = e.target.closest('[data-histwho]');
  if (w) { State.histWho = w.dataset.histwho || ''; renderHistory(); return; }
  const f = e.target.closest('[data-histf]');
  if (!f) return;
  State.histFilter = f.dataset.histf;
  renderHistory();
}

/* A printable history sheet, same pattern as the stock sheet. */
function exportHistory() {
  const rows = CDATA.listAudit(($('histSearch') && $('histSearch').value) || '')
    .filter(r => histMatchesFilter(r, State.histFilter))
    .filter(r => histMatchesWho(r, State.histWho));
  if (!rows.length) return alert('Nothing in the history to export yet.');
  const s = State.settings;
  const today = CDATA.displayDate(CDATA.isoToday(), 'long');
  const body = rows.map(r => `<tr>
      <td class="mono">${esc(r.at_display || '')}</td>
      <td>${esc(ACTION_LABEL[r.action] || r.action)}</td>
      <td class="mono">${esc(r.ref || '')}</td>
      <td>${esc(r.summary || '')}</td>
      <td>${esc(r.actor || '')}</td>
    </tr>`).join('');

  const html = `<!doctype html><html><head><meta charset="utf-8"/>
<title>History \u2014 ${esc(s.company || 'Shubh Enterprise')} \u2014 ${esc(today)}</title>
<style>
  @page { size: A4 landscape; margin: 13mm; }
  *{box-sizing:border-box}
  body{font-family:'Figtree',Arial,sans-serif;color:#1A1410;margin:0;font-size:10.5px;}
  h1{font-family:'EB Garamond',Georgia,serif;color:#C00000;margin:0 0 2px;font-size:21px;}
  .sub1{color:#6b6253;font-size:11px;margin-bottom:10px;}
  .head{border-bottom:2px solid #C00000;padding-bottom:8px;margin-bottom:11px;}
  table{width:100%;border-collapse:collapse;}
  th{background:#C00000;color:#fff;text-align:left;padding:5px 7px;font-size:9px;
     text-transform:uppercase;letter-spacing:.04em;}
  td{padding:4px 7px;border-bottom:1px solid #EFE8D8;vertical-align:top;}
  tr:nth-child(even) td{background:#FFFCF0;}
  .mono{font-family:ui-monospace,Consolas,monospace;font-size:9.5px;white-space:nowrap;}
  .foot{margin-top:10px;color:#6b6253;font-size:9px;}
  @media print{.noprint{display:none}tr{page-break-inside:avoid}}
</style></head><body>
  <div class="head"><h1>${esc(s.company || 'Shubh Enterprise')}</h1>
    <div class="sub1">History \u00b7 ${rows.length} entries \u00b7 ${esc(today)}</div></div>
  <table><thead><tr><th style="width:130px">When</th><th style="width:118px">Action</th>
    <th style="width:96px">Reference</th><th>What changed</th><th style="width:170px">By</th>
  </tr></thead><tbody>${body}</tbody></table>
  <p class="foot">Entries are written when a sale is recorded, re-recorded or deleted, and when a
    payment is received or removed. The app never edits or deletes an entry.</p>
  <p class="noprint" style="margin-top:12px;color:#6b6253;font-size:11px;">
    Press Ctrl&nbsp;+&nbsp;P (or Cmd&nbsp;+&nbsp;P) to print, or save as PDF.</p>
</body></html>`;

  const blob = new Blob([html], { type: 'text/html' });
  const url = URL.createObjectURL(blob);
  if (!window.open(url, '_blank')) {
    CDATA.downloadBlob(html, 'History - ' + CDATA.isoToday() + '.html', 'text/html');
  }
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

/* ---------------- Views ----------------
   Catalogue, Inventory, Payments and Dashboard are one exclusive choice, so
   they are set through one function rather than each toggling its own class.
   The previous code added a body class per view and never removed the others:
   Payments then Dashboard left "pay-mode dash-mode" set, each view's CSS hid
   the other with !important, and the result was a blank page that the next
   click could only make worse. A single writer makes that state unreachable. */

const VIEW_CLASS = { catalog: '', inventory: 'inv-mode', payments: 'pay-mode',
                     dashboard: 'dash-mode', history: 'hist-mode' };

function setView(name) {
  if (!(name in VIEW_CLASS)) name = 'catalog';
  const b = document.body;
  Object.values(VIEW_CLASS).forEach(c => { if (c) b.classList.remove(c); });
  if (VIEW_CLASS[name]) b.classList.add(VIEW_CLASS[name]);
  State.view = name;

  // Mark where we are, so the topbar answers "which page am I on?"
  [['catalog', null], ['inventory', 'btnInventory'], ['payments', 'btnPayments'],
   ['dashboard', 'btnDashboard'], ['history', 'btnHistory']].forEach(([v, id]) => {
    if (!id) return;
    const el = $(id);
    if (el) el.classList.toggle('view-active', State.view === v);
  });

  // Re-run the entry animation even when re-entering the same view.
  const host = { inventory: 'inventoryView', payments: 'paymentsView',
                 dashboard: 'dashboardView', history: 'historyView' }[name];
  if (host) {
    const el = $(host);
    if (el) { el.classList.remove('view-enter'); void el.offsetWidth; el.classList.add('view-enter'); }
  }

  if (name === 'inventory') { renderInvChips(); renderInventory($('invSearch').value); }
  else if (name === 'payments') renderPayments();
  else if (name === 'dashboard') renderDashboard();
  else if (name === 'history') renderHistory();
  else renderCatalog();

  // A view switch is a new page as far as reading position goes.
  const main = document.querySelector('.main');
  if (main && main.scrollTop) main.scrollTop = 0;
  if (host) { const el = $(host); if (el) el.scrollTop = 0; }
}

/* ---------------- Dashboard ----------------
   A bento grid of small, single-purpose cards. Every number is computed from
   recorded sales, inventory and payments - the same data Shubh Pulse reads -
   and the formulas mirror engine.py, because two places showing the same
   figure differently is worse than showing it once.

   Margin is measured against costedNet, the revenue whose cost we actually
   know, so a line with no cost entered is left out of profit rather than
   counted as free stock.

   Two series only, and both come from the existing palette: brand red for
   money in, gold for the second measure. No new colours were invented. */

const DASH_RANGES = [
  { key: '7',   label: '7 days' },
  { key: '30',  label: '30 days' },
  { key: '90',  label: '3 months' },
  { key: '365', label: '12 months' },
  { key: 'all', label: 'All time' },
];

const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
                     'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const C_RED = '#C00000', C_GOLD = '#B8892B';

function monthLabel(ym) {
  const [y, m] = String(ym).split('-');
  return (MONTH_NAMES[Number(m) - 1] || ym) + ' ' + String(y).slice(2);
}
function isoOf(d) {
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0')
       + '-' + String(d.getDate()).padStart(2, '0');
}

function openDashboard() {
  State.dashRange = State.dashRange || '90';
  if (!State.dashCal) {
    const t = new Date();
    State.dashCal = t.getFullYear() + '-' + String(t.getMonth() + 1).padStart(2, '0');
  }
  setView('dashboard');
}
function closeDashboard() { State.dashDay = null; setView('catalog'); }

function dashCutoff(key) {
  if (key === 'all') return '0000-01-01';
  const d = new Date();
  d.setDate(d.getDate() - Number(key));
  // Local parts, not toISOString(): that converts to UTC and at half past
  // midnight in IST reports yesterday, shifting the window by a day.
  return isoOf(d);
}

/* ---------- the numbers ---------- */
function computeDashboard(range) {
  const cutoff = dashCutoff(range);
  const q = (State.dashClient || '').trim().toLowerCase();
  const live = CDATA.listPurchases().filter(p => p.status !== 'cancelled');
  const inWindow = live.filter(p => (p.date_iso || '') >= cutoff);
  const sales = q
    ? inWindow.filter(p => ((p.customer && p.customer.name) || '').toLowerCase().includes(q))
    : inWindow;

  // The window immediately before this one, for the change arrows.
  let prior = [];
  if (range !== 'all') {
    const n = Number(range);
    const start = new Date(); start.setDate(start.getDate() - n * 2);
    const end = new Date();   end.setDate(end.getDate() - n);
    const a = isoOf(start), b = isoOf(end);
    prior = live.filter(p => (p.date_iso || '') >= a && (p.date_iso || '') < b)
                .filter(p => !q || ((p.customer && p.customer.name) || '').toLowerCase().includes(q));
  }

  const roll = (list) => {
    let net = 0, costedNet = 0, cogs = 0, gst = 0, uncosted = 0;
    list.forEach(p => (p.items || []).forEach(l => {
      const qty = Number(l.qty) || 0;
      const v = (Number(l.unit_price_net) || 0) * qty;
      net += v;
      if (l.unit_cost !== null && l.unit_cost !== undefined) {
        costedNet += v; cogs += (Number(l.unit_cost) || 0) * qty;
      } else uncosted++;
      gst += 0;
    }));
    list.forEach(p => { gst += Number(p.gst_total) || 0; });
    return { net, costedNet, cogs, gst, uncosted, profit: costedNet - cogs };
  };

  const now = roll(sales), was = roll(prior);
  const pct = (a, b) => (b > 0 ? ((a - b) / b) * 100 : null);

  const byClient = {}, bySku = {}, byCat = {}, byMonth = {}, byDow = [0,0,0,0,0,0,0], byDowN = [0,0,0,0,0,0,0];
  const byDay = {};
  sales.forEach(p => {
    // Names are retyped on every quote, so "Balaji Pathology Lab" and
    // "balaji  pathology lab" are one account, not two. Group on the same key
    // the customer sheet uses, and show the longest spelling seen - the one
    // most likely to be the full, properly-cased name.
    const client = ((p.customer && p.customer.name) || '-').trim().replace(/\s+/g, ' ') || '-';
    const ck = custKey(client) || '-';
    const c = byClient[ck] || (byClient[ck] = { client, key: ck, revenue: 0, orders: 0 });
    if (nameScore(client) > nameScore(c.client)) c.client = client;
    c.revenue += Number(p.net_total) || 0; c.orders++;

    const m = (p.date_iso || '').slice(0, 7);
    if (m) {
      const mm = byMonth[m] || (byMonth[m] = { key: m, label: monthLabel(m), value: 0, paid: 0, due: 0 });
      mm.value += Number(p.net_total) || 0;
      const paid = CDATA.paidTotal(p);
      mm.paid += Math.min(paid, Number(p.total_amount) || 0);
      mm.due += Math.max(0, CDATA.outstandingOf(p));
    }
    if (p.date_iso) {
      byDay[p.date_iso] = (byDay[p.date_iso] || 0) + (Number(p.net_total) || 0);
      const wd = new Date(p.date_iso + 'T00:00:00').getDay();
      byDow[wd] += Number(p.net_total) || 0; byDowN[wd]++;
    }

    (p.items || []).forEach(l => {
      const v = (Number(l.unit_price_net) || 0) * (Number(l.qty) || 0);
      const sku = l.sku || '-';
      const s = bySku[sku] || (bySku[sku] = { sku, name: l.name || sku, qty: 0, revenue: 0 });
      s.qty += Number(l.qty) || 0; s.revenue += v;
      const it = State.catalog.find(x => x.sku === sku);
      const cat = (it && it.category) || 'Other';
      byCat[cat] = (byCat[cat] || 0) + v;
    });
  });

  // Money owed is a standing position, not a windowed one.
  const owing = CDATA.listReceivables();
  const today = CDATA.isoToday();
  const outstanding = owing.reduce((n, p) => n + CDATA.outstandingOf(p), 0);
  const overdue = owing.filter(p => CDATA.isPaymentOverdue(p, today));
  const overdueAmt = overdue.reduce((n, p) => n + CDATA.outstandingOf(p), 0);

  const billed = sales.reduce((n, p) => n + (Number(p.total_amount) || 0), 0);
  const collected = sales.reduce((n, p) => n + Math.min(CDATA.paidTotal(p), Number(p.total_amount) || 0), 0);

  const invMap = CDATA.inventoryMap();
  let stockValue = 0, stockUnits = 0, inStock = 0, lowStock = 0, outStock = 0;
  Object.keys(invMap).forEach(sku => {
    const n = invMap[sku];
    const it = State.catalog.find(c => c.sku === sku);
    stockUnits += n; stockValue += n * ((it && Number(it.price)) || 0);
    if (n === 0) outStock++; else if (n <= 5) lowStock++; else inStock++;
  });

  const months = Object.keys(byMonth).sort().map(k => byMonth[k]);

  return {
    orders: sales.length, allOrders: inWindow.length,
    net: now.net, profit: now.profit, costedNet: now.costedNet, cogs: now.cogs,
    gst: now.gst, uncosted: now.uncosted,
    marginPct: now.costedNet > 0 ? (now.profit / now.costedNet) * 100 : null,
    coveragePct: now.net > 0 ? (now.costedNet / now.net) * 100 : 100,
    netChange: pct(now.net, was.net), profitChange: pct(now.profit, was.profit),
    priorNet: was.net,
    outstanding, overdueAmt, overdueCount: overdue.length,
    billed, collected,
    collectionPct: billed > 0 ? (collected / billed) * 100 : null,
    stockValue, stockUnits, inStock, lowStock, outStock,
    clients: Object.values(byClient).sort((a, b) => b.revenue - a.revenue),
    skus: Object.values(bySku).sort((a, b) => b.revenue - a.revenue),
    cats: Object.entries(byCat).map(([name, value]) => ({ name, value }))
             .sort((a, b) => b.value - a.value),
    months, byDay, byDow, byDowN,
  };
}

function computeDaySales(iso) {
  const q = (State.dashClient || '').trim().toLowerCase();
  return CDATA.listPurchases().filter(p =>
    p.status !== 'cancelled' && p.date_iso === iso &&
    (!q || ((p.customer && p.customer.name) || '').toLowerCase().includes(q)));
}

/* ---------- small SVG builders ----------
   Inline SVG throughout: no chart library to fetch, so the dashboard works
   offline in the desktop build and needs no change to the security policy. */

function svgDonut(pct, color, label, sub) {
  const r = 52, c = 2 * Math.PI * r, p = Math.max(0, Math.min(100, pct || 0));
  const dash = (p / 100) * c;
  return `<svg viewBox="0 0 140 140" class="donut" role="img" aria-label="${esc(label + ' ' + p.toFixed(0) + '%')}">
    <circle cx="70" cy="70" r="${r}" fill="none" stroke="var(--muted)" stroke-width="15"/>
    <circle class="donut-arc" cx="70" cy="70" r="${r}" fill="none" stroke="${color}" stroke-width="15"
            stroke-linecap="round" stroke-dasharray="${dash.toFixed(1)} ${(c - dash).toFixed(1)}"
            transform="rotate(-90 70 70)"/>
    <text x="70" y="68" text-anchor="middle" class="donut-v">${p.toFixed(0)}%</text>
    <text x="70" y="86" text-anchor="middle" class="donut-l">${esc(sub || '')}</text>
  </svg>`;
}

function svgSplitDonut(a, b, labelA, labelB) {
  const total = a + b, r = 52, c = 2 * Math.PI * r;
  const pa = total > 0 ? a / total : 0;
  const da = pa * c;
  return `<svg viewBox="0 0 140 140" class="donut" role="img"
       aria-label="${esc(labelA)} ${(pa * 100).toFixed(0)}%, ${esc(labelB)} ${((1 - pa) * 100).toFixed(0)}%">
    <circle cx="70" cy="70" r="${r}" fill="none" stroke="${C_GOLD}" stroke-width="18"/>
    <circle class="donut-arc" cx="70" cy="70" r="${r}" fill="none" stroke="${C_RED}" stroke-width="18"
            stroke-dasharray="${da.toFixed(1)} ${(c - da).toFixed(1)}" transform="rotate(-90 70 70)"/>
    <text x="70" y="66" text-anchor="middle" class="donut-v">${(pa * 100).toFixed(0)}%</text>
    <text x="70" y="84" text-anchor="middle" class="donut-l">${esc(labelA)}</text>
  </svg>`;
}

/* A two-series line chart with a shared crosshair readout. */
function svgLines(points, opts) {
  const o = opts || {};
  const W = 560, H = 190, padL = 6, padR = 6, padB = 24, padT = 12;
  if (!points.length) return '<p class="dash-none">No sales in this period.</p>';
  const max = Math.max(1, ...points.map(p => Math.max(p.a || 0, p.b || 0)));
  const n = points.length;
  const stepX = n > 1 ? (W - padL - padR) / (n - 1) : 0;
  const X = i => padL + stepX * i;
  const Y = v => H - padB - ((v || 0) / max) * (H - padT - padB);

  const path = key => points.map((p, i) => `${i ? 'L' : 'M'}${X(i).toFixed(1)},${Y(p[key]).toFixed(1)}`).join('');
  const area = key => `${path(key)}L${X(n - 1).toFixed(1)},${H - padB}L${X(0).toFixed(1)},${H - padB}Z`;
  const dots = key => points.map((p, i) =>
    `<circle class="pt" data-s="${key}" cx="${X(i).toFixed(1)}" cy="${Y(p[key]).toFixed(1)}" r="3.5"/>`).join('');
  const hits = points.map((p, i) =>
    `<rect class="hit" data-i="${i}" x="${(X(i) - stepX / 2).toFixed(1)}" y="${padT}"
       width="${(stepX || W).toFixed(1)}" height="${(H - padT - padB + padB).toFixed(1)}"/>`).join('');
  const labels = points.map((p, i) => (n <= 12 || i % Math.ceil(n / 8) === 0)
    ? `<text x="${X(i).toFixed(1)}" y="${H - 7}" text-anchor="middle" class="ax">${esc(p.label)}</text>` : '').join('');

  return `<div class="chart-wrap" data-chart="lines">
    <svg viewBox="0 0 ${W} ${H}" class="flex-svg" preserveAspectRatio="none" role="img"
         aria-label="${esc(o.aria || 'Revenue and profit by month')}">
      <defs>
        <linearGradient id="gRed" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="${C_RED}" stop-opacity=".22"/>
          <stop offset="100%" stop-color="${C_RED}" stop-opacity="0"/>
        </linearGradient>
      </defs>
      <path d="${area('a')}" fill="url(#gRed)"/>
      <path d="${path('b')}" fill="none" stroke="${C_GOLD}" stroke-width="2.5"
            stroke-linejoin="round" vector-effect="non-scaling-stroke"/>
      <path d="${path('a')}" fill="none" stroke="${C_RED}" stroke-width="2.5"
            stroke-linejoin="round" vector-effect="non-scaling-stroke"/>
      <g class="pts b">${dots('b')}</g>
      <g class="pts a">${dots('a')}</g>
      ${labels}
      <line class="cross" x1="0" y1="${padT}" x2="0" y2="${H - padB}" stroke="var(--border-strong)"
            stroke-dasharray="3 3" vector-effect="non-scaling-stroke" style="display:none"/>
      ${hits}
    </svg>
    <div class="chart-tip" hidden><b></b><span></span></div>
  </div>`;
}

/* Horizontal stacked bars: paid against still owed, per month. */
function svgStack(months) {
  if (!months.length) return '<p class="dash-none">Nothing yet.</p>';
  const rows = months.slice(-5).reverse();
  const max = Math.max(1, ...rows.map(m => m.paid + m.due));
  return `<div class="stack-rows">${rows.map((m, i) => {
    const w1 = (m.paid / max) * 100, w2 = (m.due / max) * 100;
    return `<div class="stack-row" data-tip="${esc(m.label)}: ${esc(fmt(m.paid))} collected, ${esc(fmt(m.due))} owed">
      <span class="sr-label">${esc(m.label)}</span>
      <span class="sr-track">
        <i class="sr-a" style="width:${w1.toFixed(1)}%;--d:${i * 50}ms"></i>
        <i class="sr-b" style="width:${w2.toFixed(1)}%;--d:${i * 50 + 60}ms"></i>
      </span>
    </div>`;
  }).join('')}</div>`;
}

/* Grouped vertical bars by weekday - which days actually sell. */
function svgDow(byDow, byDowN) {
  const max = Math.max(1, ...byDow);
  const W = 300, H = 140, padB = 20, padT = 8;
  const slot = W / 7, bw = Math.min(26, slot * 0.5);
  return `<div class="chart-wrap" data-chart="dow">
    <svg viewBox="0 0 ${W} ${H}" class="flex-svg" preserveAspectRatio="none" role="img"
         aria-label="Revenue by day of week">
      ${byDow.map((v, i) => {
        const h = v > 0 ? Math.max(2, (v / max) * (H - padT - padB)) : 0;
        const x = slot * i + (slot - bw) / 2;
        return `<g class="bar" data-i="${i}">
          ${h ? `<rect class="bar-fill" x="${x.toFixed(1)}" y="${(H - padB - h).toFixed(1)}"
                 width="${bw.toFixed(1)}" height="${h.toFixed(1)}" rx="3" style="--d:${i * 40}ms"/>` : ''}
          <text x="${(x + bw / 2).toFixed(1)}" y="${H - 6}" text-anchor="middle" class="ax">${DOW[i]}</text>
          <rect class="hit" data-i="${i}" x="${(slot * i).toFixed(1)}" y="${padT}"
                width="${slot.toFixed(1)}" height="${(H - padT - padB).toFixed(1)}"/>
        </g>`;
      }).join('')}
    </svg>
    <div class="chart-tip" hidden><b></b><span></span></div>
  </div>`;
}

/* A month of sales as a calendar, shaded by how much each day took. */
function calendarHTML(ym, byDay) {
  const [y, m] = ym.split('-').map(Number);
  const first = new Date(y, m - 1, 1);
  const days = new Date(y, m, 0).getDate();
  const lead = first.getDay();
  const vals = [];
  for (let d = 1; d <= days; d++) vals.push(byDay[`${y}-${String(m).padStart(2,'0')}-${String(d).padStart(2,'0')}`] || 0);
  const max = Math.max(1, ...vals);
  const today = CDATA.isoToday();

  let cells = '';
  for (let i = 0; i < lead; i++) cells += '<span class="cal-cell empty"></span>';
  for (let d = 1; d <= days; d++) {
    const iso = `${y}-${String(m).padStart(2,'0')}-${String(d).padStart(2,'0')}`;
    const v = byDay[iso] || 0;
    const lvl = v === 0 ? 0 : Math.min(4, Math.ceil((v / max) * 4));
    const sel = State.dashDay === iso ? ' sel' : '';
    cells += `<button class="cal-cell lv${lvl}${sel}${iso === today ? ' today' : ''}"
      data-day="${iso}" ${v ? `title="${esc(CDATA.displayDate(iso) || iso)} — ${esc(fmt(v))}"` : ''}>${d}</button>`;
  }
  return `<div class="cal">
    <div class="cal-head">
      <button class="cal-nav" data-cal="-1" title="Previous month">‹</button>
      <b>${esc(monthLabel(ym))}</b>
      <button class="cal-nav" data-cal="1" title="Next month">›</button>
    </div>
    <div class="cal-grid">
      ${DOW.map(d => `<span class="cal-dow">${d[0]}</span>`).join('')}
      ${cells}
    </div>
  </div>`;
}

/* ---------- readouts ---------- */
function dashTipShow(wrap, title, value) {
  const tip = wrap.querySelector('.chart-tip');
  if (!tip) return;
  tip.querySelector('b').textContent = value;
  tip.querySelector('span').textContent = title;
  tip.hidden = false;
}
function dashTipMove(wrap, clientX) {
  const tip = wrap.querySelector('.chart-tip');
  if (!tip || tip.hidden) return;
  const r = wrap.getBoundingClientRect();
  const tw = tip.offsetWidth || 120;
  let x = clientX - r.left;
  x = Math.max(tw / 2 + 4, Math.min(r.width - tw / 2 - 4, x));
  tip.style.transform = `translate(${(x - tw / 2).toFixed(1)}px,0)`;
}
function dashTipHide(wrap) {
  const tip = wrap.querySelector('.chart-tip');
  if (tip) tip.hidden = true;
  wrap.querySelectorAll('.bar.on').forEach(b => b.classList.remove('on'));
  const cross = wrap.querySelector('.cross');
  if (cross) cross.style.display = 'none';
  wrap.querySelectorAll('.pt.on').forEach(p => p.classList.remove('on'));
}

function onDashMove(e) {
  const wrap = e.target.closest('.chart-wrap');
  if (!wrap) {
    const row = e.target.closest('[data-tip]');
    if (row) { showRowTip(row, e.clientX, e.clientY); } else { hideRowTip(); }
    return;
  }
  const hit = e.target.closest('.hit');
  if (!hit) { dashTipHide(wrap); return; }
  const i = Number(hit.dataset.i);
  const kind = wrap.dataset.chart;

  if (kind === 'lines') {
    const p = (State.dashLinePts || [])[i];
    if (!p) return;
    const svg = wrap.querySelector('svg');
    const cross = wrap.querySelector('.cross');
    const x = hit.getAttribute('x'), w = hit.getAttribute('width');
    const cx = Number(x) + Number(w) / 2;
    if (cross) { cross.setAttribute('x1', cx); cross.setAttribute('x2', cx); cross.style.display = ''; }
    wrap.querySelectorAll('.pt').forEach(pt => pt.classList.remove('on'));
    wrap.querySelectorAll('.pts.a .pt')[i] && wrap.querySelectorAll('.pts.a .pt')[i].classList.add('on');
    wrap.querySelectorAll('.pts.b .pt')[i] && wrap.querySelectorAll('.pts.b .pt')[i].classList.add('on');
    dashTipShow(wrap, p.label, `${fmt(p.a)} · ${fmt(p.b)} profit`);
  } else if (kind === 'dow') {
    const d = State.dashData;
    if (!d) return;
    wrap.querySelectorAll('.bar').forEach(b => b.classList.toggle('on', Number(b.dataset.i) === i));
    const n = d.byDowN[i];
    dashTipShow(wrap, DOW[i] + (n ? ` · ${n} sale${n === 1 ? '' : 's'}` : ''), fmt(d.byDow[i]));
  }
  dashTipMove(wrap, e.clientX);
}

function onDashLeave(e) {
  const wrap = e.target.closest('.chart-wrap');
  if (wrap) dashTipHide(wrap);
  hideRowTip();
}

let rowTipEl = null;
function showRowTip(row, x, y) {
  if (!rowTipEl) {
    rowTipEl = document.createElement('div');
    rowTipEl.className = 'row-tip';
    document.body.appendChild(rowTipEl);
  }
  rowTipEl.textContent = row.dataset.tip;
  rowTipEl.style.transform = `translate(${x + 12}px, ${y - 34}px)`;
  rowTipEl.hidden = false;
}
function hideRowTip() { if (rowTipEl) rowTipEl.hidden = true; }

/* ---------- the grid ---------- */
function renderDashboard() {
  const box = $('dashboardBody');
  if (!box) return;
  // Defaults live here, not only in openDashboard: any other caller of
  // setView('dashboard') would otherwise land in calendarHTML with no month
  // and throw, taking the whole view down.
  State.dashRange = State.dashRange || '90';
  if (!State.dashCal) {
    const t = new Date();
    State.dashCal = t.getFullYear() + '-' + String(t.getMonth() + 1).padStart(2, '0');
  }

  const chips = $('dashRange');
  if (chips) chips.innerHTML = DASH_RANGES.map(r =>
    `<button class="chip ${State.dashRange === r.key ? 'active' : ''}" data-dashrange="${r.key}">${r.label}</button>`).join('');

  const d = computeDashboard(State.dashRange);
  State.dashData = d;
  State.dashLinePts = d.months.map(m => ({ label: m.label, a: m.value, b: 0 }));
  // Profit per month, on the same costed basis as the headline figure.
  const pm = {};
  CDATA.listPurchases().filter(p => p.status !== 'cancelled').forEach(p => {
    const k = (p.date_iso || '').slice(0, 7);
    if (!k) return;
    (p.items || []).forEach(l => {
      if (l.unit_cost === null || l.unit_cost === undefined) return;
      const qty = Number(l.qty) || 0;
      pm[k] = (pm[k] || 0) + ((Number(l.unit_price_net) || 0) - (Number(l.unit_cost) || 0)) * qty;
    });
  });
  State.dashLinePts.forEach((p, i) => { p.b = pm[d.months[i].key] || 0; });

  const arrow = (v) => v === null ? '<span class="chg flat">no prior period</span>'
    : `<span class="chg ${v >= 0 ? 'up' : 'down'}">${v >= 0 ? '↑' : '↓'} ${Math.abs(v).toFixed(1)}%</span>`;

  const catTotal = d.cats.reduce((n, c) => n + c.value, 0) || 1;
  const cats = d.cats.slice(0, 4);

  const daySales = State.dashDay ? computeDaySales(State.dashDay) : null;

  box.innerHTML = `
  <div class="bento">

    <section class="bx bx-move">
      <div class="bx-head"><h3>Movement</h3><span class="bx-sub">vs previous period</span></div>
      <div class="move">
        <div class="move-v">${fmt(d.net)}</div>
        <div class="move-l">Net revenue ${arrow(d.netChange)}</div>
      </div>
      <div class="move sep">
        <div class="move-v gold">${fmt(d.profit)}</div>
        <div class="move-l">Gross profit ${arrow(d.profitChange)}</div>
      </div>
    </section>

    <section class="bx bx-cal">
      ${calendarHTML(State.dashCal, d.byDay)}
      <div class="cal-foot">${daySales
        ? `<b>${esc(CDATA.displayDate(State.dashDay) || State.dashDay)}</b> ·
           ${daySales.length} sale${daySales.length === 1 ? '' : 's'} ·
           ${fmt(daySales.reduce((n, p) => n + (Number(p.net_total) || 0), 0))}
           <button class="linkish" id="calClear">clear</button>`
        : 'Shaded by revenue. Pick a day to see it.'}</div>
    </section>

    <section class="bx bx-cats">
      <div class="bx-head"><h3>Revenue by category</h3></div>
      ${cats.length ? cats.map((c, i) => `
        <div class="prog" data-tip="${esc(c.name)}: ${esc(fmt(c.value))}">
          <div class="prog-top"><span>${esc(c.name)}</span><b>${((c.value / catTotal) * 100).toFixed(0)}%</b></div>
          <div class="prog-track"><i style="width:${((c.value / catTotal) * 100).toFixed(1)}%;--d:${i * 70}ms"></i></div>
        </div>`).join('') : '<p class="dash-none">Nothing yet.</p>'}
    </section>

    <section class="bx bx-search">
      <div class="dash-find">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="7"/><path d="M21 21l-4.3-4.3"/></svg>
        <input id="dashClient" type="search" autocomplete="off" value="${esc(State.dashClient || '')}"
               placeholder="Filter the whole dashboard by customer…"/>
        ${State.dashClient ? '<button class="dash-findclear" id="dashClientClear" title="Clear">×</button>' : ''}
      </div>
      ${State.dashClient ? `<div class="find-note">Showing <b>${d.orders}</b> of ${d.allOrders} sales</div>` : ''}
    </section>

    <section class="bx bx-trend">
      <div class="bx-head">
        <h3>Revenue &amp; profit</h3>
        <span class="legend"><i class="k-red"></i>Revenue <i class="k-gold"></i>Profit</span>
      </div>
      ${svgLines(State.dashLinePts)}
    </section>

    <section class="bx bx-coll">
      <div class="bx-head"><h3>Collection rate</h3></div>
      ${svgDonut(d.collectionPct === null ? 0 : d.collectionPct, C_RED, 'Collection rate', 'collected')}
      <p class="bx-note">${d.collectionPct === null
        ? 'Nothing billed in this period.'
        : `${fmt(d.collected)} in of ${fmt(d.billed)} billed.`}</p>
      <button class="bx-cta" id="goPayments">${d.overdueCount
        ? `${d.overdueCount} overdue · ${fmt(d.overdueAmt)}` : 'Open Payments'}</button>
    </section>

    <section class="bx bx-stock">
      <div class="bx-head"><h3>Stock health</h3></div>
      <div class="stock-bar">
        <i class="s-ok"   style="flex:${d.inStock || 0}"></i>
        <i class="s-low"  style="flex:${d.lowStock || 0}"></i>
        <i class="s-out"  style="flex:${d.outStock || 0}"></i>
      </div>
      <div class="stock-keys">
        <span><i class="s-ok"></i>${d.inStock} healthy</span>
        <span><i class="s-low"></i>${d.lowStock} low</span>
        <span><i class="s-out"></i>${d.outStock} out</span>
      </div>
      <p class="bx-note">${fmt(d.stockValue)} on the shelf · ${d.stockUnits.toLocaleString('en-IN')} units</p>
      <button class="bx-cta ghost" id="goInventory">Open Inventory</button>
    </section>

    <section class="bx bx-paid">
      <div class="bx-head"><h3>Collected vs owed</h3>
        <span class="legend"><i class="k-red"></i>In <i class="k-gold"></i>Owed</span></div>
      ${svgStack(d.months)}
    </section>

    <section class="bx bx-dow">
      <div class="bx-head"><h3>Busiest days</h3></div>
      ${svgDow(d.byDow, d.byDowN)}
    </section>

    <section class="bx bx-split">
      <div class="bx-head"><h3>Where the money goes</h3></div>
      ${svgSplitDonut(d.profit, d.cogs, 'Margin', 'Cost')}
      <div class="split-keys">
        <span><i class="k-red"></i>Gross profit ${fmt(d.profit)}</span>
        <span><i class="k-gold"></i>Cost of goods ${fmt(d.cogs)}</span>
      </div>
    </section>

    <section class="bx bx-cust">
      <div class="bx-head"><h3>Customers</h3><span class="bx-sub">${d.clients.length} in this period</span></div>
      ${d.clients.length ? `<table class="dash-table"><tbody>${
        (State.dashAllClients ? d.clients : d.clients.slice(0, 5)).map(c =>
          `<tr class="clickable" data-csclient="${esc(c.client)}" tabindex="0" role="button"
             title="See every quotation, sale and payment for ${esc(c.client)}">
           <td>${esc(c.client)}</td><td class="dash-n">${c.orders}</td>
           <td class="dash-r">${fmt(c.revenue)}</td></tr>`).join('')}</tbody></table>
        ${d.clients.length > 5 ? `<button class="linkish" id="dashMoreClients">${
          State.dashAllClients ? 'Show fewer' : `Show all ${d.clients.length}`}</button>` : ''}`
        : '<p class="dash-none">Nothing yet.</p>'}
    </section>

    <section class="bx bx-prod">
      <div class="bx-head"><h3>Top products</h3>
        <button class="mini-btn" id="btnDashPdf" title="Printable sales report with charts">Export PDF</button></div>
      ${d.skus.length ? `<table class="dash-table"><tbody>${d.skus.slice(0, 6).map(s =>
        `<tr><td title="${esc(s.name)}">${esc(s.name)}</td><td class="dash-n">${s.qty}</td>
         <td class="dash-r">${fmt(s.revenue)}</td></tr>`).join('')}</tbody></table>`
        : '<p class="dash-none">Nothing yet.</p>'}
    </section>

  </div>

  ${d.uncosted ? `<div class="dash-warn">${d.uncosted === 1
      ? '1 sold line has no cost recorded, so it is left out of profit and margin. Its revenue still counts.'
      : d.uncosted + ' sold lines have no cost recorded, so they are left out of profit and margin. Their revenue still counts.'}</div>` : ''}
  <p class="dash-foot">Computed from recorded sales, stock and payments — the same data Shubh Pulse reads.
    Monthly overheads, EBITDA and tax stay in Pulse.</p>`;

  const on = (id, fn) => { const el = $(id); if (el) el.addEventListener('click', fn); };
  on('goPayments', openPayments);
  on('goInventory', openInventory);
  on('btnDashPdf', exportDashboardPDF);
  on('dashMoreClients', () => { State.dashAllClients = !State.dashAllClients; renderDashboard(); });
  on('calClear', () => { State.dashDay = null; renderDashboard(); });
  on('dashClientClear', () => { State.dashClient = ''; renderDashboard(); });
}

function onDashRangeClick(e) {
  const b = e.target.closest('[data-dashrange]');
  if (!b) return;
  State.dashRange = b.dataset.dashrange;
  renderDashboard();
}

function onDashBodyClick(e) {
  const cust = e.target.closest('[data-csclient]');
  if (cust) { openCustomerSheet(cust.dataset.csclient, cust); return; }

  const nav = e.target.closest('[data-cal]');
  if (nav) {
    const [y, m] = State.dashCal.split('-').map(Number);
    const d = new Date(y, m - 1 + Number(nav.dataset.cal), 1);
    State.dashCal = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
    renderDashboard();
    return;
  }
  const day = e.target.closest('[data-day]');
  if (day) {
    State.dashDay = State.dashDay === day.dataset.day ? null : day.dataset.day;
    renderDashboard();
  }
}

let dashFindCaret = null;
function onDashInput(e) {
  const el = e.target.closest('#dashClient');
  if (!el) return;
  dashFindCaret = el.selectionStart;
  State.dashClient = el.value;
  renderDashboard();
  // The grid is rebuilt on every keystroke, so focus has to be put back or
  // only the first character ever lands.
  const again = $('dashClient');
  if (again) {
    again.focus();
    try { again.setSelectionRange(dashFindCaret, dashFindCaret); } catch (err) {}
  }
}

/* ---------------- Sales report PDF ----------------
   Opened as a blob in a new tab like the quotation, so Ctrl+P finishes the
   job. The charts go in as inline SVG rather than images: they stay crisp at
   any print resolution and need nothing fetched. */
function exportDashboardPDF() {
  const d = State.dashData || computeDashboard(State.dashRange);
  if (!d.orders) return alert('No sales in this period, so there is no report to export.');

  const s = State.settings;
  const rangeLabel = (DASH_RANGES.find(r => r.key === State.dashRange) || {}).label || '';
  const today = CDATA.displayDate(CDATA.isoToday(), 'long');

  const printChart = (points, title) => {
    if (!points.length) return '';
    const W = 740, H = 200, padX = 8, padB = 22, padT = 8;
    const max = Math.max(...points.map(p => p.value), 1);
    const slot = (W - padX * 2) / points.length;
    const bw = Math.max(3, Math.min(40, slot * 0.6));
    const every = Math.ceil(points.length / Math.max(1, Math.floor((W - padX * 2) / 42)));
    const bars = points.map((p, i) => {
      const h = p.value > 0 ? Math.max(1.5, (p.value / max) * (H - padT - padB)) : 0;
      const x = padX + slot * i + (slot - bw) / 2;
      return `${h ? `<rect x="${x.toFixed(1)}" y="${(H - padB - h).toFixed(1)}"
          width="${bw.toFixed(1)}" height="${h.toFixed(1)}" rx="2" fill="#C00000"/>` : ''}
        ${(i % every === 0 || points.length <= 14)
          ? `<text x="${(x + bw / 2).toFixed(1)}" y="${H - 7}" text-anchor="middle"
               font-size="9" fill="#6b6253">${esc(p.label)}</text>` : ''}`;
    }).join('');
    return `<div class="rp-panel"><h3>${esc(title)}</h3>
      <svg viewBox="0 0 ${W} ${H}" style="width:100%;height:auto">
        <line x1="${padX}" y1="${H - padB}" x2="${W - padX}" y2="${H - padB}" stroke="#E7DFCB"/>
        ${bars}</svg></div>`;
  };

  const money = (n) => '₹' + Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 });
  const monthRows = d.months.map(m =>
    `<tr><td>${esc(m.label)}</td><td class="r">${money(m.value)}</td></tr>`).join('');

  const dayBlock = State.dashMonth ? (() => {
    const day = computeDaily(State.dashMonth);
    return printChart(day.points, 'Net revenue by day · ' + monthLabel(State.dashMonth));
  })() : '';

  const html = `<!doctype html><html><head><meta charset="utf-8"/>
<title>Sales report — ${esc(s.company || 'Shubh Enterprise')} — ${esc(today)}</title>
<style>
  @page { size: A4; margin: 13mm; }
  *{box-sizing:border-box}
  body{font-family:'Figtree',Arial,sans-serif;color:#1A1410;margin:0;font-size:11px;}
  h1{font-family:'EB Garamond',Georgia,serif;color:#C00000;margin:0 0 2px;font-size:22px;letter-spacing:-.01em;}
  .sub1{color:#6b6253;font-size:11px;margin-bottom:10px;}
  .head{border-bottom:2px solid #C00000;padding-bottom:8px;margin-bottom:11px;}
  .kpis{display:flex;gap:10px;flex-wrap:wrap;margin-bottom:12px;}
  .kpi{border:1px solid #E7DFCB;border-radius:7px;padding:7px 13px;background:#FFFCF0;min-width:122px;}
  .kpi b{display:block;font-size:16px;color:#C00000;font-family:'EB Garamond',Georgia,serif;
    font-variant-numeric:tabular-nums;letter-spacing:-.01em;}
  .kpi span{font-size:9px;color:#6b6253;text-transform:uppercase;letter-spacing:.05em;}
  .rp-panel{border:1px solid #E7DFCB;border-radius:7px;padding:10px 12px;margin-bottom:12px;}
  .rp-panel h3{margin:0 0 7px;font-size:10px;text-transform:uppercase;letter-spacing:.05em;color:#6b6253;}
  .cols{display:flex;gap:12px;align-items:flex-start;}
  .cols>*{flex:1;}
  table{width:100%;border-collapse:collapse;}
  th{background:#C00000;color:#fff;text-align:left;padding:4px 7px;font-size:9.5px;
     text-transform:uppercase;letter-spacing:.04em;}
  td{padding:3.5px 7px;border-bottom:1px solid #EFE8D8;}
  .r{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap;}
  .n{text-align:center;color:#6b6253;}
  tfoot td{font-weight:800;border-top:1.5px solid #C00000;}
  .foot{margin-top:10px;color:#6b6253;font-size:9px;}
  @media print{.noprint{display:none}.rp-panel,tr{page-break-inside:avoid}}
</style></head><body>
  <div class="head">
    <h1>${esc(s.company || 'Shubh Enterprise')}</h1>
    <div class="sub1">Sales report · ${esc(rangeLabel)} · ${esc(today)}</div>
  </div>
  <div class="kpis">
    <div class="kpi"><b>${money(d.netRevenue)}</b><span>net revenue</span></div>
    <div class="kpi"><b>${money(d.grossProfit)}</b><span>gross profit</span></div>
    <div class="kpi"><b>${d.marginPct === null ? '—' : d.marginPct.toFixed(1) + '%'}</b><span>margin</span></div>
    <div class="kpi"><b>${money(d.outstanding)}</b><span>outstanding</span></div>
    <div class="kpi"><b>${d.orders}</b><span>sales</span></div>
  </div>
  ${printChart(d.months, 'Net revenue by month')}
  ${dayBlock}
  <div class="cols">
    <div class="rp-panel"><h3>Customers (${d.clients.length})</h3>
      <table><thead><tr><th>Customer</th><th style="text-align:center">Sales</th>
        <th style="text-align:right">Revenue</th></tr></thead>
        <tbody>${d.clients.map(c => `<tr><td>${esc(c.client)}</td>
          <td class="n">${c.orders}</td><td class="r">${money(c.revenue)}</td></tr>`).join('')}</tbody>
        <tfoot><tr><td>Total</td><td class="n">${d.orders}</td>
          <td class="r">${money(d.netRevenue)}</td></tr></tfoot></table></div>
    <div class="rp-panel"><h3>Top products</h3>
      <table><thead><tr><th>Product</th><th style="text-align:center">Qty</th>
        <th style="text-align:right">Revenue</th></tr></thead>
        <tbody>${d.topSkus.map(p => `<tr><td>${esc(p.name)}</td>
          <td class="n">${p.qty}</td><td class="r">${money(p.revenue)}</td></tr>`).join('')}</tbody></table></div>
  </div>
  ${d.uncostedLines ? `<p class="foot">${d.uncostedLines} sold line(s) have no cost recorded and are
    excluded from profit and margin; their revenue is still counted.</p>` : ''}
  <p class="foot">Revenue is net of discounts and excludes GST. Monthly overheads, EBITDA and tax are not included.</p>
  <p class="noprint" style="margin-top:12px;color:#6b6253;font-size:11px;">
    Press Ctrl&nbsp;+&nbsp;P (or Cmd&nbsp;+&nbsp;P) to print, or save as PDF.</p>
</body></html>`;

  const blob = new Blob([html], { type: 'text/html' });
  const url = URL.createObjectURL(blob);
  const win = window.open(url, '_blank');
  if (!win) CDATA.downloadBlob(html, 'Sales report - ' + CDATA.isoToday() + '.html', 'text/html');
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}


/* ---------------- Payments ----------------
   Money owed on sales already recorded. Nothing here is a second source of
   truth: the amount comes from the purchase, and paid / part paid / unpaid is
   derived from the receipts, so a status can never drift from the money. */

/* The id is optional: the topbar passes an Event, a hand-off from elsewhere
   passes the sale to land on. */
function openPayments(focusId) {
  setView('payments');
  if (typeof focusId === 'string' && focusId) focusPayCard(focusId);
}

function focusPayCard(id) {
  const el = document.querySelector('#paymentsList [data-pid="' + String(id).replace(/"/g, '') + '"]');
  if (!el) return;
  const still = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  el.scrollIntoView({ block: 'center', behavior: still ? 'auto' : 'smooth' });
  el.classList.add('pay-focus');
  setTimeout(() => el.classList.remove('pay-focus'), 1800);
  const amt = el.querySelector('[data-payamt]');
  if (amt) amt.focus({ preventScroll: true });
}

function closePayments() { setView('catalog'); }

function renderPayments() {
  const box = $('paymentsList');
  if (!box) return;
  const owing = CDATA.listReceivables();
  const today = CDATA.isoToday();

  const stats = $('payStats');
  if (stats) {
    const total = owing.reduce((n, p) => n + CDATA.outstandingOf(p), 0);
    const overdue = owing.filter(p => CDATA.isPaymentOverdue(p, today));
    const overdueAmt = overdue.reduce((n, p) => n + CDATA.outstandingOf(p), 0);
    const stat = (label, val, cls) =>
      `<div class="inv-stat ${cls || ''}"><span class="isv">${val}</span><span class="isl">${label}</span></div>`;
    stats.innerHTML = stat('sales awaiting payment', owing.length)
      + stat('total outstanding', fmt(total))
      + stat('overdue', overdue.length, overdue.length ? 'bad' : '')
      + stat('overdue value', fmt(overdueAmt), overdueAmt ? 'bad' : '');
  }

  if (!owing.length) {
    box.innerHTML = `<div class="empty"><div>Nothing outstanding. Every recorded sale has been paid in full.</div></div>`;
    return;
  }

  box.innerHTML = owing.map(p => {
    const out = CDATA.outstandingOf(p);
    const paid = CDATA.paidTotal(p);
    const od = CDATA.isPaymentOverdue(p, today);
    const days = p.due_date ? daysBetween(p.due_date, today) : null;
    const when = !p.due_date ? '<span class="pay-nodue">no due date set</span>'
      : od ? `<span class="pay-late">${days} day${days === 1 ? '' : 's'} overdue</span>`
      : days === 0 ? `<span class="pay-today">due today</span>`
      : `<span class="pay-soon">due in ${-days} day${days === -1 ? '' : 's'}</span>`;

    const receipts = (p.payments || []).map(r =>
      `<li>${esc(CDATA.displayDate(r.date) || r.date)} — <b>${fmt(r.amount)}</b>${r.method ? ' · ' + esc(r.method) : ''}
        <button class="pay-del" data-delpay="${esc(p.id)}|${esc(r.id)}" title="Remove this receipt">×</button></li>`).join('');

    return `<div class="pay-card ${od ? 'overdue' : ''}" data-pid="${esc(p.id)}">
      <div class="pay-top">
        <div>
          <div class="pay-id"><b>${esc(p.purchaseNo || p.id)}</b>
            <span class="pay-badge ${out <= 0 ? 'ok' : paid > 0 ? 'part' : 'none'}">
              ${out <= 0 ? 'Paid' : paid > 0 ? 'Part paid' : 'Unpaid'}</span>${when}</div>
          <div class="pay-client">${esc((p.customer && p.customer.name) || '—')} · ${esc(p.date_display || p.date_iso || '')}</div>
        </div>
        <div class="pay-amounts">
          <div class="pay-out">${fmt(out)}</div>
          <div class="pay-of">outstanding of ${fmt(p.total_amount || 0)}</div>
        </div>
      </div>
      ${receipts ? `<ul class="pay-receipts">${receipts}</ul>` : ''}
      <div class="pay-controls">
        <label class="qc-field">Due date
          <input type="date" data-paydue="${esc(p.id)}" value="${esc(p.due_date || '')}"/></label>
        <label class="qc-field">Amount received
          <input type="number" min="0" step="0.01" placeholder="${out.toFixed(2)}" data-payamt="${esc(p.id)}"/></label>
        <label class="qc-field">Method
          <input type="text" placeholder="NEFT / cheque / cash" data-paymethod="${esc(p.id)}"/></label>
        <button class="qc-btn primary" data-paysave="${esc(p.id)}">Record payment</button>
        <button class="qc-btn" data-payremind="${esc(p.id)}" title="Add a reminder to your phone calendar">Remind me</button>
        <button class="qc-btn" data-payedit="${esc(p.id)}" title="Correct what was bought, the cost or the selling price">Edit sale</button>
      </div>
    </div>`;
  }).join('');
}

/* Whole days from `to` back to `from`: negative when the due date is ahead. */
function daysBetween(fromISO, toISO) {
  const a = new Date(fromISO + 'T00:00:00');
  const b = new Date(toISO + 'T00:00:00');
  return Math.round((b - a) / 86400000);
}

function onPaymentsClick(e) {
  const save = e.target.closest('[data-paysave]');
  if (save) {
    const id = save.dataset.paysave;
    const amt = (document.querySelector(`[data-payamt="${CSS.escape(id)}"]`) || {}).value;
    const method = (document.querySelector(`[data-paymethod="${CSS.escape(id)}"]`) || {}).value || '';
    const res = CDATA.recordPayment(id, { amount: amt, method: method.trim() });
    if (!res.ok) return alert(res.error || 'Could not record that payment.');
    renderPayments();
    alert(res.status === 'paid'
      ? 'Payment recorded. This sale is now settled in full.'
      : `Payment recorded. ${fmt(res.outstanding)} still outstanding.`);
    return;
  }
  const rm = e.target.closest('[data-delpay]');
  if (rm) {
    const [pid, payid] = rm.dataset.delpay.split('|');
    if (!confirm('Remove this receipt? The balance owed goes back up.')) return;
    CDATA.deletePayment(pid, payid);
    renderPayments();
    return;
  }
  const rem = e.target.closest('[data-payremind]');
  if (rem) { remindPayment(rem.dataset.payremind); return; }
  const ed = e.target.closest('[data-payedit]');
  if (ed) { openPurchaseEdit(ed.dataset.payedit); return; }
}

function onPaymentsChange(e) {
  const due = e.target.closest('[data-paydue]');
  if (due) { CDATA.setPaymentDue(due.dataset.paydue, due.value); renderPayments(); }
}

/* ---------------- Calendar reminder ----------------
   An .ics file rather than a web push. A static site has no server awake on
   the due date to send anything, so the phone's own calendar does the
   reminding: it syncs, it works offline, and it costs nothing.

   The UID is derived from the sale, so re-sending the reminder after changing
   the due date updates that calendar entry instead of adding a second one. */
function remindPayment(purchaseId) {
  const p = CDATA.listPurchases().find(x => x.id === purchaseId);
  if (!p) return alert('That sale could not be found.');
  if (!p.due_date) return alert('Set a due date first, then add the reminder.');

  const out = CDATA.outstandingOf(p);
  const client = (p.customer && p.customer.name) || 'customer';
  const stamp = (iso) => String(iso || '').replace(/-/g, '');
  const utc = new Date().toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z';

  // Day after the due date: an all-day VEVENT's DTEND is exclusive.
  const end = new Date(p.due_date + 'T00:00:00');
  end.setDate(end.getDate() + 1);
  const endISO = end.getFullYear() + String(end.getMonth() + 1).padStart(2, '0')
               + String(end.getDate()).padStart(2, '0');

  // Fold at 75 octets and escape per RFC 5545, or Apple Calendar rejects the file.
  const esc5545 = (t) => String(t).replace(/\\/g, '\\\\').replace(/;/g, '\\;')
                                  .replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
  /* RFC 5545 counts OCTETS, not characters, and the rupee sign is three bytes
     each. Folding on string length let a long client name reach 77 octets,
     which a strict parser is entitled to reject. Split on encoded length and
     never mid-codepoint. */
  const fold = (line) => {
    const enc = new TextEncoder();
    const out = [];
    let cur = '', used = 0;            // 73 octets + '\r\n' per line
    for (const ch of line) {
      const n = enc.encode(ch).length;
      if (used + n > 73) { out.push(cur); cur = ' ' + ch; used = 1 + n; }
      else { cur += ch; used += n; }
    }
    out.push(cur);
    return out.join('\r\n');
  };

  const summary = `Payment due: ${client} — ${fmt(out)}`;
  const desc = `${p.purchaseNo || p.id} for ${client}.\n`
             + `Outstanding ${fmt(out)} of ${fmt(p.total_amount || 0)}.\n`
             + `Recorded ${p.date_display || p.date_iso || ''}.`;

  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Shubh Enterprise//Quotation App//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'BEGIN:VEVENT',
    `UID:payment-${esc5545(p.id)}@shubhenterprise`,
    `DTSTAMP:${utc}`,
    // A bump each time, so an updated due date replaces the old entry.
    `SEQUENCE:${Math.floor(Date.now() / 1000)}`,
    `DTSTART;VALUE=DATE:${stamp(p.due_date)}`,
    `DTEND;VALUE=DATE:${endISO}`,
    fold(`SUMMARY:${esc5545(summary)}`),
    fold(`DESCRIPTION:${esc5545(desc)}`),
    'STATUS:CONFIRMED',
    'BEGIN:VALARM',
    'ACTION:DISPLAY',
    fold(`DESCRIPTION:${esc5545(summary)}`),
    // All-day events start at midnight, so +9h lands the alert at 9am.
    'TRIGGER:PT9H',
    'END:VALARM',
    'END:VEVENT',
    'END:VCALENDAR',
  ];
  const ics = lines.join('\r\n') + '\r\n';

  const name = 'Payment reminder - ' + String(p.purchaseNo || p.id).replace(/[^\w\-]/g, '_') + '.ics';
  CDATA.downloadBlob(ics, name, 'text/calendar;charset=utf-8');
  alert('Calendar reminder downloaded.\n\nOpen it on your phone and your calendar will '
      + 'add it, with an alert at 9am on ' + (CDATA.displayDate(p.due_date) || p.due_date)
      + '.\n\nRe-adding it after changing the due date updates the same entry rather than '
      + 'creating a second one.');
}

/* ---------------- Inventory export ----------------
   One printable page: every tracked item, grouped by category, with counts and
   value. Opened as a blob in a new tab like the quotation PDF, with the same
   pop-up fallback, so Ctrl+P or "Save as PDF" finishes the job. */
function exportInventory() {
  const tracked = CDATA.listInventory();
  if (!tracked.length) return alert('Nothing is being tracked yet, so there is no stock sheet to export.');

  const s = State.settings;
  const rows = tracked.map(r => {
    const it = State.catalog.find(c => c.sku === r.sku)
            || { name: r.sku, sku: r.sku, brand: '', category: 'Other', price: 0, unit: '' };
    const qty = Number(r.qty) || 0;
    const price = Number(it.price) || 0;
    return { sku: it.sku, name: it.name, brand: it.brand || '', category: it.category || 'Other',
             unit: it.unit || '', qty, price, value: qty * price };
  }).sort((a, b) => (a.category || '').localeCompare(b.category || '')
                 || (a.name || '').localeCompare(b.name || ''));

  const groups = {};
  rows.forEach(r => { (groups[r.category] = groups[r.category] || []).push(r); });

  const totUnits = rows.reduce((n, r) => n + r.qty, 0);
  const totValue = rows.reduce((n, r) => n + r.value, 0);
  const nOut = rows.filter(r => r.qty === 0).length;
  const nLow = rows.filter(r => r.qty > 0 && r.qty <= 5).length;

  const money = (n) => '\u20b9' + Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 });
  const today = CDATA.displayDate(CDATA.isoToday(), 'long');

  const body = Object.keys(groups).sort().map(cat => {
    const g = groups[cat];
    const sub = g.reduce((n, r) => n + r.value, 0);
    return `
      <tr class="cat"><td colspan="6">${esc(cat)} <span>(${g.length})</span></td></tr>
      ${g.map(r => `
        <tr class="${r.qty === 0 ? 'out' : r.qty <= 5 ? 'low' : ''}">
          <td>${esc(r.name)}</td>
          <td class="mono">${esc(r.sku)}</td>
          <td>${esc(r.brand)}</td>
          <td class="c">${esc(r.unit)}</td>
          <td class="r b">${r.qty}</td>
          <td class="r">${money(r.value)}</td>
        </tr>`).join('')}
      <tr class="sub"><td colspan="5">${esc(cat)} subtotal</td><td class="r">${money(sub)}</td></tr>`;
  }).join('');

  const html = `<!doctype html><html><head><meta charset="utf-8"/>
<title>Stock Sheet \u2014 ${esc(s.company || 'Shubh Enterprise')} \u2014 ${esc(today)}</title>
<style>
  @page { size: A4; margin: 14mm; }
  * { box-sizing: border-box; }
  body { font-family: 'Figtree', Arial, sans-serif; color:#1A1410; margin:0; font-size:11px; }
  h1 { font-family:'EB Garamond', Georgia, serif; color:#C00000; margin:0 0 2px; font-size:22px; }
  .sub1 { color:#6b6253; font-size:11px; margin-bottom:10px; }
  .head { border-bottom:2px solid #C00000; padding-bottom:8px; margin-bottom:10px; }
  .stats { display:flex; gap:18px; flex-wrap:wrap; margin:0 0 12px; }
  .stat { border:1px solid #E7DFCB; border-radius:6px; padding:6px 12px; background:#FFFCF0; }
  .stat b { display:block; font-size:15px; color:#C00000; font-family:'EB Garamond',Georgia,serif; }
  .stat span { font-size:9.5px; color:#6b6253; text-transform:uppercase; letter-spacing:.04em; }
  table { width:100%; border-collapse:collapse; }
  th { background:#C00000; color:#fff; text-align:left; padding:5px 7px; font-size:10px;
       text-transform:uppercase; letter-spacing:.04em; }
  td { padding:4px 7px; border-bottom:1px solid #EFE8D8; vertical-align:top; }
  tr.cat td { background:#F5EFE0; font-weight:800; padding-top:7px; font-size:11.5px; }
  tr.cat span { font-weight:500; color:#6b6253; }
  tr.sub td { font-weight:700; background:#FCFAF3; border-bottom:1.5px solid #E7DFCB; }
  tr.out td { background:#FDECEA; }
  tr.low td { background:#FFF6E5; }
  .r { text-align:right; } .c { text-align:center; } .b { font-weight:800; }
  .mono { font-family: ui-monospace, Consolas, monospace; font-size:10px; }
  tfoot td { font-weight:800; border-top:2px solid #C00000; font-size:12px; padding-top:7px; }
  .foot { margin-top:12px; color:#6b6253; font-size:9.5px; }
  @media print { .noprint { display:none; } tr { page-break-inside: avoid; } }
</style></head><body>
  <div class="head">
    <h1>${esc(s.company || 'Shubh Enterprise')}</h1>
    <div class="sub1">Stock Sheet \u00b7 ${esc(today)}</div>
  </div>
  <div class="stats">
    <div class="stat"><b>${rows.length}</b><span>items tracked</span></div>
    <div class="stat"><b>${totUnits.toLocaleString('en-IN')}</b><span>units on hand</span></div>
    <div class="stat"><b>${nOut}</b><span>out of stock</span></div>
    <div class="stat"><b>${nLow}</b><span>low</span></div>
    <div class="stat"><b>${money(totValue)}</b><span>value at list price</span></div>
  </div>
  <table>
    <thead><tr>
      <th>Product</th><th>SKU</th><th>Brand</th><th style="text-align:center">Pack Size</th>
      <th style="text-align:right">Qty</th><th style="text-align:right">Value</th>
    </tr></thead>
    <tbody>${body}</tbody>
    <tfoot><tr><td colspan="4">Total</td><td class="r">${totUnits.toLocaleString('en-IN')}</td>
      <td class="r">${money(totValue)}</td></tr></tfoot>
  </table>
  <p class="foot">Value is counted at catalogue list price, not at cost.</p>
  <p class="noprint" style="margin-top:14px;color:#6b6253;font-size:11px;">
    Press Ctrl&nbsp;+&nbsp;P (or Cmd&nbsp;+&nbsp;P) to print, or save as PDF.</p>
</body></html>`;

  const blob = new Blob([html], { type: 'text/html' });
  const url = URL.createObjectURL(blob);
  const win = window.open(url, '_blank');
  if (!win) {
    // Pop-up blocked: download it instead of doing nothing.
    CDATA.downloadBlob(html, 'Stock Sheet - ' + CDATA.isoToday() + '.html', 'text/html');
  }
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

/* ---------------- Add items to inventory ---------------- */
function openInvAdd() {
  $('invAddSearch').value = '';
  $('invAddModal').classList.add('open');
  renderInvAdd('');
  setTimeout(() => { const el = $('invAddSearch'); if (el) el.focus(); }, 50);
}

function renderInvAdd(query) {
  const box = $('invAddList');
  if (!box) return;
  const q = (query || '').toLowerCase().trim();
  const invMap = CDATA.inventoryMap();
  if (!q) {
    box.innerHTML = `<p style="color:var(--sub)">Search the catalogue to find products to track.</p>`;
    return;
  }
  const matches = State.catalog
    .filter(i => [i.name, i.sku, i.brand, i.category].join(' ').toLowerCase().includes(q))
    .slice(0, 60);
  if (!matches.length) {
    box.innerHTML = `<p style="color:var(--sub)">No products match that.</p>`;
    return;
  }
  box.innerHTML = `<div class="inv-hint">Set a quantity to start tracking an item.</div>` +
    matches.map(i => {
      const isTracked = i.sku in invMap;
      return `<div class="inv-row">
        <div class="inv-info">
          <div class="inv-name">${esc(i.name)}</div>
          <div class="inv-sku">${esc(i.sku)}${i.brand ? ' \u00b7 ' + esc(i.brand) : ''}</div>
        </div>
        <div class="inv-stock">
          ${isTracked ? `<span class="inv-badge ok">tracked</span>` : ''}
          <input type="number" min="0" placeholder="0" value="${isTracked ? invMap[i.sku] : ''}"
                 data-addqty="${esc(i.sku)}" style="width:84px"/>
        </div>
      </div>`;
    }).join('');
}

function onInvAddChange(e) {
  const el = e.target.closest('[data-addqty]');
  if (!el) return;
  const sku = el.dataset.addqty;
  const v = String(el.value).trim();
  // Clearing the box stops tracking; a number (including 0) starts it. Zero is
  // a real answer — "we stock this and have none" is not the same as untracked.
  if (v === '') CDATA.untrackStock(sku); else CDATA.setStock(sku, v);
  renderInvChips();
  renderInventory($('invSearch').value);
  renderCatalog();
}

function afterInventoryChange() {
  renderInvChips();
  renderInventory($('invSearch').value);
  renderCatalog();
}

/* ---------------- Cloud sync UI ---------------- */
function agoText(ms) {
  if (!ms) return '';
  const s = Math.round((Date.now() - ms) / 1000);
  if (s < 10) return 'just now';
  if (s < 60) return s + 's ago';
  const m = Math.round(s / 60);
  if (m < 60) return m + ' min ago';
  const h = Math.round(m / 60);
  return h < 24 ? h + ' hr ago' : Math.round(h / 24) + ' d ago';
}

/* The header indicator answers one question: is what I just did on the other
   devices yet? So it reports two facts it can actually prove - how many
   changes are still waiting to go up, and when the server last answered -
   rather than a cheerful "Synced" that was true whether or not anything
   worked. */
function updateSyncUI() {
  const b = $('btnSync');
  if (!b || !window.Cloud || !Cloud.configured()) { if (b) b.style.display = 'none'; return; }
  b.style.display = '';

  if (!Cloud.user) {
    b.className = 'sync-btn';
    b.innerHTML = '<i class="sync-dot"></i>Sign in';
    b.title = 'Sign in to sync customers, quotes and history across your devices';
    return;
  }

  // A browser can cache app.js and cloud.js separately, so it is possible to
  // be running a new one against an old one. Say so rather than sitting on
  // "Connecting..." forever, which is what that mismatch used to look like.
  if (!Cloud.stats || !Cloud.pending) {
    b.className = 'sync-btn s-warn';
    b.innerHTML = '<i class="sync-dot"></i>Reload needed';
    b.title = 'This page loaded a mix of old and new app files.\n'
            + 'Press Ctrl+Shift+R (or Cmd+Shift+R) to reload fully.';
    return;
  }
  const st = Cloud.stats || {};
  const waiting = Cloud.pending ? Cloud.pending() : 0;
  const online = navigator.onLine;
  const who = 'Signed in as ' + Cloud.user.email;
  const last = st.lastSyncAt
    ? 'Server last answered ' + agoText(st.lastSyncAt) + '.'
    : 'No reply from the server yet.';
  let state, label, tip;

  if (!online) {
    state = 'off';
    label = waiting ? 'Offline · ' + waiting : 'Offline';
    tip = who + '\nOffline. ' + (waiting
      ? waiting + ' change' + (waiting === 1 ? '' : 's') + ' will upload when the connection returns.'
      : 'Nothing is waiting to upload.') + '\n' + last;
  } else if (waiting) {
    state = 'busy';
    label = 'Saving · ' + waiting;
    tip = who + '\n' + waiting + ' change' + (waiting === 1 ? '' : 's')
        + ' still going up. Keep this tab open until it clears.\n' + last;
  } else if (CDATA.storageState && CDATA.storageState().full) {
    state = 'warn';
    label = 'Storage full';
    tip = who + '\nThis device has run out of local storage, so new records cannot be '
        + 'saved here. Open Sync -> diagnostics for details.';
  } else if (st.lastError) {
    state = 'warn';
    label = 'Sync problem';
    tip = who + '\nThe cloud refused the last request (' + st.lastError
        + '). Your work is safe on this device.\n' + last;
  } else if (!st.lastSyncAt) {
    state = 'busy';
    label = 'Connecting…';
    tip = who + '\nWaiting for the first reply from the server.';
  } else if (/polling/.test(st.transport || '')) {
    state = 'ok';
    label = 'Synced · ' + agoText(st.lastSyncAt);
    tip = who + '\nUp to date, but this network blocks the live connection, so '
        + 'this device checks every 30 seconds instead of updating instantly.\n' + last;
  } else {
    state = 'ok';
    label = 'Synced · ' + agoText(st.lastSyncAt);
    tip = who + '\nEverything on this device is up on the cloud.\n' + last
        + '\n\nOther devices see it only while they have the app open.';
  }

  b.className = 'sync-btn s-' + state;
  b.innerHTML = '<i class="sync-dot"></i>' + esc(label);
  b.title = tip + '\n\nClick to manage.';
}

function openSync() { renderSyncBody(); $('syncModal').classList.add('open'); }

function friendlyAuthError(e) {
  const code = (e && e.code) || '';
  // user-not-found is folded in deliberately: telling the difference between
  // "wrong password" and "no such account" lets anyone test whether an address
  // is registered here.
  if (/wrong-password|invalid-credential|invalid-login|user-not-found/.test(code)) return 'Wrong email or password.';
  if (/user-disabled/.test(code)) return 'This account has been disabled.';
  if (/invalid-email/.test(code)) return 'That email address looks invalid.';
  if (/too-many-requests/.test(code)) return 'Too many attempts — please wait a minute and try again.';
  if (/configuration-not-found|operation-not-allowed/.test(code)) return 'Email sign-in isn\'t enabled in Firebase yet (finish the console setup).';
  if (/unauthorized-domain/.test(code)) return 'This web address isn\'t authorised in Firebase yet (add it under Auth → Settings → Authorized domains).';
  if (/network/.test(code)) return 'Network problem — check your internet and try again.';
  return 'Could not sign in. Please try again.';
}

function renderSyncBody() {
  const box = $('syncBody');
  if (!box) return;
  if (!window.Cloud || !Cloud.configured()) { box.innerHTML = '<p style="color:var(--sub)">Cloud sync is not configured.</p>'; return; }
  if (Cloud.user) {
    box.innerHTML = `
      <p>Signed in as <b>${esc(Cloud.user.email)}</b>.</p>
      <p style="color:var(--sub);font-size:13px;">Your customers and saved quotes sync automatically across every signed-in device. Changes made offline upload as soon as you're back online.</p>
      <button class="qc-btn" id="btnSignOut">Sign out of this device</button>
      <div class="diag-wrap">
        <button class="qc-btn ghost" id="btnDiag" type="button">Show sync diagnostics</button>
        <pre id="diagBox" class="diag-box" hidden></pre>
        <button class="qc-btn ghost" id="btnDiagCopy" type="button" hidden>Copy to clipboard</button>
      </div>`;
    const diagText = () => {
      const d = (window.Cloud && Cloud.diagnostics) ? Cloud.diagnostics() : { error: 'unavailable' };
      return Object.keys(d).map(k => k.replace(/([A-Z])/g, ' $1').toLowerCase().padEnd(20) + ': ' + d[k]).join('\n');
    };
    $('btnDiag').addEventListener('click', () => {
      const box = $('diagBox');
      const open = box.hidden;
      box.textContent = diagText();
      box.hidden = !open;
      $('btnDiagCopy').hidden = !open;
      $('btnDiag').textContent = open ? 'Hide sync diagnostics' : 'Show sync diagnostics';
    });
    $('btnDiagCopy').addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(diagText()); $('btnDiagCopy').textContent = 'Copied'; }
      catch (e) { $('btnDiagCopy').textContent = 'Select the text above and copy'; }
      setTimeout(() => { $('btnDiagCopy').textContent = 'Copy to clipboard'; }, 2500);
    });
    $('btnSignOut').addEventListener('click', async () => {
      if (!confirm('Sign out on this device? Your data stays safe in the cloud and on your other devices.')) return;
      try { await Cloud.signOut(); } catch (e) {}
      renderSyncBody(); updateSyncUI();
    });
  } else {
    box.innerHTML = `
      <p style="color:var(--sub);font-size:13px;">Sign in to keep your customers and quotes synced across all your devices.</p>
      <div class="field"><label>Email</label><input id="syncEmail" type="email" autocomplete="username" placeholder="you@business.com"/></div>
      <div class="field"><label>Password</label><input id="syncPass" type="password" autocomplete="current-password" placeholder="Password"/></div>
      <div id="syncErr" style="color:var(--primary);font-size:13px;min-height:18px;margin:4px 0;"></div>
      <button class="qc-btn primary" id="btnDoSignIn">Sign in</button>
      <button class="link-btn" id="btnForgotPass">Forgot password?</button>`;
    $('btnDoSignIn').addEventListener('click', doSignIn);
    $('btnForgotPass').addEventListener('click', doPasswordReset);
    $('syncPass').addEventListener('keydown', e => { if (e.key === 'Enter') doSignIn(); });
    setTimeout(() => { const el = $('syncEmail'); if (el) el.focus(); }, 50);
  }
}

async function doSignIn() {
  const email = $('syncEmail').value, pass = $('syncPass').value;
  const err = $('syncErr');
  err.style.color = 'var(--primary)';   // may have been recoloured by a reset notice
  if (!email.trim() || !pass) { err.textContent = 'Enter your email and password.'; return; }
  err.textContent = 'Signing in…';
  try { await Cloud.signIn(email, pass); renderSyncBody(); updateSyncUI(); }
  catch (e) { $('syncErr').textContent = friendlyAuthError(e); }
}

/* Email a reset link. Deliberately says the same thing whether or not the
   address has an account: anything else turns this box into a way of finding
   out who is registered. Firebase owns the link's lifetime. */
let resetsSent = 0;
const MAX_RESETS = 3;

async function doPasswordReset() {
  const email = ($('syncEmail').value || '').trim();
  const err = $('syncErr');
  if (!email) { err.textContent = 'Enter your email address first.'; $('syncEmail').focus(); return; }
  if (resetsSent >= MAX_RESETS) {
    err.textContent = 'Too many reset emails requested. Reload the page to try again.';
    return;
  }
  resetsSent++;
  err.textContent = 'Sending…';
  try {
    await Cloud.sendPasswordReset(email);
  } catch (e) {
    const code = (e && e.code) || '';
    // An unknown or malformed address must look exactly like a real one.
    if (!/user-not-found|invalid-email/.test(code)) {
      err.textContent = friendlyAuthError(e);
      return;
    }
  }
  err.style.color = 'var(--sub)';
  err.textContent = 'If ' + email + ' has an account, a reset link is on its way. '
    + 'It expires, so use it soon — and check your spam folder.';
}

/* Build the document options with images fetched + embedded as data URIs (self-contained files) */
async function buildInlineOpts(quoteNo) {
  const s = State.settings; const t = computeTotals();
  const c = { name: $('clientName').value, contact: $('clientContact').value, phone: $('clientPhone').value, email: $('clientEmail').value, address: $('clientAddress').value };
  // Print the quotation's own date, not the day it happens to be reprinted.
  const today = CDATA.displayDate(State.quoteDateISO || CDATA.isoToday(), 'long');
  const { map, dims } = await CDATA.buildImageMap(s, State.cart);
  const imgURLd = (src) => src ? (map[CDATA.assetUrl(src)] || '') : '';
  const descURLd = (src) => src ? (map[CDATA.descUrl(src)] || '') : '';
  const opts = {
    settings: s, items: State.cart, client: c, totals: t,
    overall: State.overall, gst: State.gst, quoteNo, today, validity: s.quoteValidityDays,
    showTotals: State.showTotals !== false,
    imgURL: imgURLd, descURL: descURLd,
    imgDim: (uri) => (uri && dims[uri]) || null,   // true pixel size, for undistorted Word images
  };
  return { opts, clientName: c.name || 'Unnamed Client' };
}
/* A quotation with no client name prints "To," and nothing under it, so block
   the two customer-facing exports. Save stays permissive — unnamed drafts are
   legitimate work in progress. */
function requireClientName(verb) {
  const el = $('clientName');
  if ((el.value || '').trim()) return true;
  alert('Enter the client / hospital / lab name before ' + verb + ' — it is printed at the top of the quotation.');
  el.focus();
  return false;
}

function safeFileBase(quoteNo, clientName) {
  const q = String(quoteNo || 'Quotation').replace(/[^\w\-]/g, '_');
  const cn = String(clientName || '').replace(/[^\w\- ]/g, '').trim().slice(0, 40);
  return cn ? (q + ' - ' + cn) : q;
}

/* ---------------- Print / PDF (opens a printable copy in a new tab) ---------------- */
async function printQuote() {
  if (!State.cart.length) return alert('Add at least one item before printing.');
  if (!requireClientName('printing')) return;
  let quoteNo = $('printDoc').dataset.quoteNo;
  if (!quoteNo) { quoteNo = (await CDATA.nextQuoteNo()).quoteNo; $('printDoc').dataset.quoteNo = quoteNo; }
  const { opts } = await buildInlineOpts(quoteNo);
  const standalone = QuoteDoc.buildStandalone(opts);
  try { CDATA.saveQuotation(collectQuote(quoteNo)); clearDraft(); markSavedContext(quoteNo); } catch (e) {}
  const blob = new Blob([standalone], { type: 'text/html' });
  const url = URL.createObjectURL(blob);
  const win = window.open(url, '_blank');
  if (!win) {
    // pop-up blocked — render on this page and print it
    $('printDoc').innerHTML = QuoteDoc.buildFallback(opts);
    window.print();
  }
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

/* ---------------- Word (.doc) export (downloads an editable file) ---------------- */
async function saveWord() {
  if (!State.cart.length) return alert('Add at least one item before exporting.');
  if (!requireClientName('exporting')) return;
  let quoteNo = $('printDoc').dataset.quoteNo;
  if (!quoteNo) { quoteNo = (await CDATA.nextQuoteNo()).quoteNo; $('printDoc').dataset.quoteNo = quoteNo; }
  const { opts, clientName } = await buildInlineOpts(quoteNo);
  const html = '﻿' + QuoteDoc.buildWordDoc(opts);
  try { CDATA.saveQuotation(collectQuote(quoteNo)); clearDraft(); markSavedContext(quoteNo); } catch (e) {}
  const fname = safeFileBase(quoteNo, clientName) + '.doc';
  CDATA.downloadBlob(html, fname, 'application/msword');
  alert('Editable Word document downloaded:\n\n' + fname + '\n\nOpen it in Microsoft Word to edit before sending.');
}

// Register the service worker (PWA install) and auto-reload once when a new version deploys
if ('serviceWorker' in navigator) {
  let refreshing = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (refreshing) return; refreshing = true; location.reload();
  });
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('sw.js').then(reg => {
      reg.update && reg.update();
      reg.addEventListener('updatefound', () => {
        const nw = reg.installing;
        if (nw) nw.addEventListener('statechange', () => {
          if (nw.state === 'installed' && navigator.serviceWorker.controller) nw.postMessage && null;
        });
      });
    }).catch(() => {});
  });
}

init();

/* ===================== CUSTOMER HISTORY SHEET =====================
   Tapping a customer on the dashboard opens their whole dealing history:
   every quotation sent, every sale recorded off those quotations, and every
   payment taken against them. Read-only by design - it answers "where do we
   stand with this account", and the buttons hand off to the screens that
   actually change things. */

/* Names are typed by hand on every quote, so "Balaji Pathology  Lab" and
   "balaji pathology lab" are the same account. Purchases already store this
   normalisation as customerId; derive it the same way for quotes. */
const custKey = (s) => String(s == null ? '' : s).trim().toLowerCase().replace(/\s+/g, ' ');

/* When the same account was typed several ways, show the one that looks like
   it was written with care: properly capitalised first, longer second. */
function nameScore(s) {
  const caps = (String(s).match(/[A-Z]/g) || []).length;
  return caps * 1000 + String(s).length;
}

function customerHistory(name) {
  const key = custKey(name);

  const quotes = CDATA.listQuotations()
    .filter(q => custKey(q.client) === key)
    .sort((a, b) => String(b.dateISO || '').localeCompare(String(a.dateISO || '')));

  const sales = CDATA.listPurchases()
    .filter(p => p.status !== 'cancelled'
      && custKey(p.customerId || (p.customer && p.customer.name) || '') === key)
    .sort((a, b) => String(b.date_iso || '').localeCompare(String(a.date_iso || '')));

  const payments = [];
  sales.forEach(s => (s.payments || []).forEach(pay => payments.push({
    id: pay.id, iso: pay.date || '', amount: Number(pay.amount) || 0,
    method: pay.method || '', note: pay.note || '',
    ref: s.purchaseNo || '', saleId: s.id,
  })));
  payments.sort((a, b) => String(b.iso).localeCompare(String(a.iso)));

  const today = CDATA.isoToday();
  const gross = sales.reduce((n, s) => n + (Number(s.total_amount) || 0), 0);
  const net = sales.reduce((n, s) => n + (Number(s.net_total) || 0), 0);
  const paid = sales.reduce((n, s) => n + Math.min(CDATA.paidTotal(s), Number(s.total_amount) || 0), 0);
  const outstanding = sales.reduce((n, s) => n + CDATA.outstandingOf(s), 0);
  const overdue = sales.filter(s => CDATA.isPaymentOverdue(s, today));

  // Converted from the data, not from the status anyone remembered to set:
  // a quotation counts as converted when a sale was actually recorded off it.
  const soldQuoteIds = new Set(sales.map(s => s.quoteId).filter(Boolean));
  const converted = quotes.filter(q => soldQuoteIds.has(q.id)).length;
  const quotedValue = quotes.reduce((n, q) => n + (Number(q.total) || 0), 0);

  // The display name and contact details come from the most recent document,
  // which is the most likely to be right.
  const latest = sales[0] || null;
  const contact = (latest && latest.customer)
    || (quotes[0] ? (CDATA.getQuotation(quotes[0].id) || {}).client : null) || {};
  // The same account may have been typed several ways; show the best-written
  // of them, not just whichever document happened to be most recent.
  const display = []
    .concat(sales.map(x => (x.customer && x.customer.name) || ''))
    .concat(quotes.map(x => x.client || ''))
    .concat([contact.name || '', name || ''])
    .map(x => String(x).trim().replace(/\s+/g, ' '))
    .filter(Boolean)
    .sort((x, y) => nameScore(y) - nameScore(x))[0] || String(name || '');

  const dates = sales.map(s => s.date_iso).filter(Boolean).sort();

  const events = []
    .concat(quotes.map(q => ({ kind: 'quote', iso: q.dateISO || '', data: q })))
    .concat(sales.map(s => ({ kind: 'sale', iso: s.date_iso || '', data: s })))
    .concat(payments.map(p => ({ kind: 'payment', iso: p.iso || '', data: p })))
    .sort((a, b) => String(b.iso).localeCompare(String(a.iso)));

  return {
    key, display, contact, quotes, sales, payments, events,
    gross, net, paid, outstanding, quotedValue, converted,
    overdueCount: overdue.length,
    overdueAmt: overdue.reduce((n, s) => n + CDATA.outstandingOf(s), 0),
    firstISO: dates[0] || '', lastISO: dates[dates.length - 1] || '',
    avgOrder: sales.length ? gross / sales.length : 0,
  };
}

/* The sheet grows out of the row that was tapped rather than the middle of
   the screen, so the link between what was pressed and what appeared is
   obvious. The origin is read from the row's position at click time. */
function openCustomerSheet(name, originEl) {
  State.custSheet = { name: String(name || ''), tab: 'all', open: {} };
  const sheet = document.querySelector('#customerSheet .cs-sheet');
  if (sheet) {
    if (originEl && originEl.getBoundingClientRect) {
      const r = originEl.getBoundingClientRect();
      sheet.style.setProperty('--ox', (r.left + r.width / 2) + 'px');
      sheet.style.setProperty('--oy', (r.top + r.height / 2) + 'px');
    } else {
      sheet.style.removeProperty('--ox'); sheet.style.removeProperty('--oy');
    }
  }
  $('customerSheet').classList.add('open');
  renderCustomerSheet();
  const close = document.querySelector('#customerSheet .close');
  if (close) close.focus();
}

function renderCustomerSheet() {
  const st = State.custSheet;
  if (!st) return;
  const h = customerHistory(st.name);
  const box = $('customerSheetBody');
  if (!box) return;

  $('csName').textContent = h.display || '—';
  $('csName').title = h.display || '';
  const bits = [];
  if (h.contact.contact) bits.push(esc(h.contact.contact));
  if (h.contact.phone) bits.push(esc(h.contact.phone));
  if (h.contact.email) bits.push(esc(h.contact.email));
  if (h.firstISO) {
    bits.push('Customer since ' + esc(CDATA.displayDate(h.firstISO) || h.firstISO));
  }
  $('csSub').innerHTML = bits.join(' · ')
    || (h.quotes.length ? 'Quoted, nothing bought yet.' : 'No history yet.');
  $('csSub').title = $('csSub').textContent;

  const stat = (label, value, cls) =>
    `<div class="cs-stat ${cls || ''}"><b>${value}</b><span>${label}</span></div>`;

  const conv = h.quotes.length
    ? Math.round((h.converted / h.quotes.length) * 100) + '%' : '—';

  const stats = `<div class="cs-stats">
    ${stat('Order value', fmt(h.gross))}
    ${stat(h.sales.length === 1 ? 'Order' : 'Orders', h.sales.length)}
    ${stat('Quotes converted', conv)}
    ${stat('Outstanding', fmt(h.outstanding), h.outstanding > 0.005 ? 'warn' : 'good')}
  </div>`;

  const seg = (key, label, n) =>
    `<button data-cstab="${key}" class="${st.tab === key ? 'active' : ''}">${label}${
      n == null ? '' : `<span class="cs-segn">${n}</span>`}</button>`;
  const segs = `<div class="cs-seg" role="tablist">
    ${seg('all', 'Timeline')}${seg('quotes', 'Quotes', h.quotes.length)}
    ${seg('sales', 'Sales', h.sales.length)}${seg('payments', 'Payments', h.payments.length)}
  </div>`;

  let rows;
  if (st.tab === 'quotes') rows = h.quotes.map(q => quoteRowHTML(q));
  else if (st.tab === 'sales') rows = h.sales.map(s => saleRowHTML(s, st));
  else if (st.tab === 'payments') rows = h.payments.map(p => payRowHTML(p));
  else rows = h.events.map(ev => ev.kind === 'quote' ? quoteRowHTML(ev.data, true)
    : ev.kind === 'sale' ? saleRowHTML(ev.data, st, true) : payRowHTML(ev.data, true));

  const empty = { all: 'Nothing recorded for this customer yet.',
    quotes: 'No quotations saved for this customer.',
    sales: 'No sales recorded for this customer yet.',
    payments: 'No payments taken from this customer yet.' }[st.tab];

  const note = h.overdueCount
    ? `<p class="cs-none" style="color:var(--primary);font-weight:700;margin:0">⏰ ${
        h.overdueCount} ${h.overdueCount === 1 ? 'sale is' : 'sales are'} past the due date — ${
        fmt(h.overdueAmt)} overdue.</p>` : '';

  const foot = `<p class="cs-none" style="margin:2px 0 0">${
    h.quotes.length} quotation${h.quotes.length === 1 ? '' : 's'} worth ${fmt(h.quotedValue)} ·
    ${fmt(h.net)} net of GST billed · ${fmt(h.paid)} collected${
    h.sales.length > 1 ? ` · ${fmt(h.avgOrder)} average order` : ''}.</p>`;

  box.innerHTML = stats + segs + note
    + `<div class="cs-group">${rows.length ? rows.join('') : `<p class="cs-none">${empty}</p>`}</div>`
    + (h.sales.length || h.quotes.length ? foot : '');

  // A row the operator had already expanded stays expanded across a re-render,
  // and gets there without replaying the animation.
  box.querySelectorAll('.cs-row.open .cs-items').forEach(el => { el.style.height = 'auto'; });
}

function quoteRowHTML(q, showKind) {
  const st = q.status || 'pending';
  const cls = st === 'won' ? 't-paid' : st === 'lost' ? 't-due' : st === 'partial' ? 't-part' : '';
  return `<div class="cs-row k-quote">
    <div class="cs-rowtop">
      <div class="cs-rowid">${showKind ? '<span class="cs-tag t-quote">Quotation</span>' : ''}
        ${q.isDraft ? '<span class="cs-tag t-draft">Draft</span>' : esc(q.quoteNo || q.id)}
        <span class="cs-tag ${cls}">${statusLabel(st)}</span></div>
      <div class="cs-amt">${fmt(q.total || 0)}</div>
    </div>
    <div class="cs-rowmeta">${esc(q.date || CDATA.displayDate(q.dateISO) || '')}${
      q.followUp ? ' · follow up ' + esc(CDATA.displayDate(q.followUp) || q.followUp) : ''}</div>
    <div class="cs-acts"><button class="cs-btn" data-csopenquote="${esc(q.id)}">Open quotation</button></div>
  </div>`;
}

function saleRowHTML(s, st, showKind) {
  const paid = CDATA.paidTotal(s);
  const owed = CDATA.outstandingOf(s);
  const over = CDATA.isPaymentOverdue(s, CDATA.isoToday());
  const tag = owed <= 0.005 ? '<span class="cs-tag t-paid">Paid</span>'
    : paid > 0.005 ? '<span class="cs-tag t-part">Part paid</span>'
    : `<span class="cs-tag ${over ? 't-due' : ''}">${over ? 'Overdue' : 'Unpaid'}</span>`;
  const items = (s.items || []).map(l => {
    const unit = Number(l.unit_price_net) || 0;
    const qty = Number(l.qty) || 0;
    return `<tr><td>${esc(l.name || l.sku || '')}<br><span style="color:var(--sub)">${
      esc(l.sku || '')}</span></td>
      <td class="n c-qty">${qty}</td><td class="n c-unit">${fmt(unit)}</td>
      <td class="n c-line">${fmt(unit * qty)}</td></tr>`;
  }).join('');
  const open = st && st.open && st.open[s.id];
  return `<div class="cs-row k-sale ${open ? 'open' : ''}" data-csrow="${esc(s.id)}">
    <div class="cs-rowtop">
      <div class="cs-rowid">${showKind ? '<span class="cs-tag t-sale">Sale</span>' : ''}
        ${esc(s.purchaseNo || s.id)}${tag}</div>
      <div class="cs-amt">${fmt(s.total_amount || 0)}</div>
    </div>
    <div class="cs-rowmeta">${esc(s.date_display || CDATA.displayDate(s.date_iso) || '')}${
      s.quoteNo ? ' · from ' + esc(s.quoteNo) : ''} · ${fmt(s.net_total || 0)} net + ${
      fmt(s.gst_total || 0)} GST${Number(s.shipping_cost) ? ' + ' + fmt(s.shipping_cost) + ' freight' : ''}${
      owed > 0.005 ? ` · <b style="color:var(--primary)">${fmt(owed)} due${
        s.due_date ? ' by ' + esc(CDATA.displayDate(s.due_date) || s.due_date) : ''}</b>` : ''}</div>
    ${items ? `<button class="cs-disc" data-cstoggle="${esc(s.id)}"
        aria-expanded="${open ? 'true' : 'false'}"><span class="cs-chev">›</span>${
        (s.items || []).length} item${(s.items || []).length === 1 ? '' : 's'}</button>
      <div class="cs-items"><div class="cs-itemsinner"><table class="cs-itable">
        <thead><tr><th>Item</th><th class="n c-qty">Qty</th><th class="n c-unit">Unit</th>
        <th class="n c-line">Line</th></tr></thead><tbody>${items}</tbody></table>
      </div></div>` : ''}
    <div class="cs-acts">
      <button class="cs-btn" data-cseditsale="${esc(s.id)}">Edit sale</button>
      ${owed > 0.005 ? '<button class="cs-btn primary" data-cspay="' + esc(s.id) + '">Record payment</button>' : ''}
    </div>
  </div>`;
}

function payRowHTML(p, showKind) {
  return `<div class="cs-row k-payment">
    <div class="cs-rowtop">
      <div class="cs-rowid">${showKind ? '<span class="cs-tag t-payment">Payment</span>' : ''}
        ${esc(p.ref || '')}${p.method ? `<span class="cs-tag">${esc(p.method)}</span>` : ''}</div>
      <div class="cs-amt" style="color:#1F7A4D">+${fmt(p.amount)}</div>
    </div>
    <div class="cs-rowmeta">${esc(CDATA.displayDate(p.iso) || p.iso || '')}${
      p.note ? ' · ' + esc(p.note) : ''}</div>
  </div>`;
}

/* Animate from whatever height is on screen right now to the height the
   content actually settles at, so a toggle mid-movement continues smoothly
   instead of snapping. The target is measured with the clip lifted: measuring
   it while the panel is collapsed reads a stale table layout and the panel
   stops short. WAAPI rather than a CSS transition, because cancelling a
   half-finished run is explicit here and transitionend is not. */
function reduceMotion() {
  return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
}

function slideDisclosure(el, open) {
  if (!el || !el.firstElementChild) return;
  if (el._discAnim) { el._discAnim.cancel(); el._discAnim = null; }

  const from = el.getBoundingClientRect().height;
  el.style.height = 'auto';
  const natural = el.getBoundingClientRect().height;
  el.style.height = from + 'px';
  const to = open ? natural : 0;

  if (reduceMotion() || !el.animate) { el.style.height = open ? 'auto' : '0px'; return; }

  const a = el.animate([{ height: from + 'px' }, { height: to + 'px' }],
    { duration: 300, easing: 'cubic-bezier(.32,.72,0,1)' });
  el._discAnim = a;
  a.finished.then(() => {
    if (el._discAnim !== a) return;        // a later toggle already took over
    el._discAnim = null;
    el.style.height = open ? 'auto' : '0px';
  }).catch(() => {});
}

function onCustomerSheetClick(e) {
  const tab = e.target.closest('[data-cstab]');
  if (tab) { State.custSheet.tab = tab.dataset.cstab; renderCustomerSheet(); return; }

  const tog = e.target.closest('[data-cstoggle]');
  if (tog) {
    const id = tog.dataset.cstoggle;
    const o = State.custSheet.open;
    o[id] = !o[id];
    // Toggle the class in place rather than re-rendering, so the disclosure
    // animates instead of being replaced mid-movement.
    const row = tog.closest('[data-csrow]');
    if (row) {
      row.classList.toggle('open', !!o[id]);
      tog.setAttribute('aria-expanded', o[id] ? 'true' : 'false');
      slideDisclosure(row.querySelector('.cs-items'), !!o[id]);
    }
    return;
  }

  const oq = e.target.closest('[data-csopenquote]');
  if (oq) { closeModals(); loadQuote(oq.dataset.csopenquote); return; }

  const es = e.target.closest('[data-cseditsale]');
  if (es) { closeModals(); openPurchaseEdit(es.dataset.cseditsale); return; }

  const pp = e.target.closest('[data-cspay]');
  if (pp) { closeModals(); openPayments(pp.dataset.cspay); return; }
}
