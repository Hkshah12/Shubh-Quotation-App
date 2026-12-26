/* Client-side data layer — lets the app run with NO server (e.g. GitHub Pages).
   Reads catalog/settings from static files; stores changes & saved quotes in localStorage. */
(function () {
  'use strict';

  const LS = {
    settings: 'shubh_settings',
    counter: 'shubh_counter',
    quotes: 'shubh_quotes',
    customers: 'shubh_customers',
    inventory: 'shubh_inventory',
    purchases: 'shubh_purchases',
    purchaseCounter: 'shubh_purchase_counter',
    audit: 'shubh_audit',
  };

  // ---------- cloud-sync bridge ----------
  // cloud.js registers a single hook here; every local mutation notifies it so the change
  // can be mirrored up to the cloud. Remote changes come back via applyRemote* (which write
  // straight to localStorage WITHOUT firing the hook, so there is no echo loop).
  //
  // cloud.js cannot register that hook until the Firebase SDK has loaded and
  // auth has resolved, which takes seconds. Every save in that window used to
  // notify a hook that was still null and vanish - written locally, never sent
  // up, and never seen by the other devices. So changes raised before the hook
  // exists are held here and handed over the moment it registers.
  let changeHook = null;
  const pending = [];
  const PENDING_CAP = 500;

  function onLocalChange(fn) {
    changeHook = fn;
    while (pending.length) {
      const c = pending.shift();
      try { fn(c.collection, c.op, c.id, c.data); } catch (e) {}
    }
  }

  // How many changes are still waiting for the cloud hook - the header
  // indicator shows this so "not synced yet" is visible rather than guessed.
  // localStorage throws when the device is out of room, and a quote carrying a
  // description photo is not small. An unguarded throw here used to escape all
  // the way out of the Firestore snapshot handler, killing the sync callback
  // before it could record that the server had answered - which looked exactly
  // like a connection that never came up. Writes now fail loudly in one place.
  const storage = { full: false, lastError: '' };
  function put(key, value) {
    try {
      localStorage.setItem(key, value);
      storage.full = false;
      return true;
    } catch (e) {
      storage.full = /quota|exceeded|full/i.test(String((e && e.name) || e));
      storage.lastError = String((e && e.name) || e);
      return false;
    }
  }
  function storageState() { return { full: storage.full, lastError: storage.lastError }; }

  function pendingCount() { return pending.length; }

  function notify(collection, op, id, data) {
    if (!changeHook) {
      // Keep only the latest state of any one record; a quote saved five times
      // before sign-in should go up once.
      const at = pending.findIndex(c => c.collection === collection && c.id === id);
      if (at >= 0) pending.splice(at, 1);
      pending.push({ collection, op, id, data });
      while (pending.length > PENDING_CAP) pending.shift();
      return;
    }
    try { changeHook(collection, op, id, data); } catch (e) {}
  }

  const DEFAULT_SETTINGS = {
    company: 'Shubh Enterprise',
    tagline: 'Medical Lab Instruments & Equipment',
    address: 'K-30/360, Shiv Shakti Apt., Opp. Akhabarnagar, Nava Wadaj, Ahmedabad – 380013',
    phone: '+91 99791 49048', email: 'kinnarmshah@gmail.com', gstin: '',
    logo: 'logo.png', signature: 'signature.png', proprietorName: 'Kinnar Shah', proprietorTitle: 'Proprietor',
    currency: '₹', gstPercent: 18, gstEnabled: true, gstExclusiveNote: true,
    showGrandTotal: false, showPhotos: true, quoteValidityDays: '',   // blank = no validity line on the document
    introLine: 'We are pleased to submit our quotation for the following items for your kind consideration:',
    termsText: '1. Prices are exclusive of GST unless stated otherwise.\n2. Delivery within 2-3 weeks of confirmed order.\n3. Payment: 50% advance, balance before dispatch.\n4. Warranty as per manufacturer terms.',
    quoteCounter: 1,
  };

  // ---------- CSV ----------
  function parseCSV(text) {
    const rows = []; let row = [], field = '', inQ = false;
    text = text.replace(/^﻿/, '');
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (inQ) {
        if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else inQ = false; }
        else field += c;
      } else {
        if (c === '"') inQ = true;
        else if (c === ',') { row.push(field); field = ''; }
        else if (c === '\r') { /* skip */ }
        else if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
        else field += c;
      }
    }
    if (field.length > 0 || row.length > 0) { row.push(field); rows.push(row); }
    return rows.filter(r => r.length > 1 || (r.length === 1 && r[0].trim() !== ''));
  }

  function parseCatalog(text) {
    const rows = parseCSV(text);
    if (!rows.length) return { headers: [], items: [] };
    const headers = rows[0].map(h => h.trim().toLowerCase());
    const items = rows.slice(1).map((r, idx) => {
      const obj = {};
      headers.forEach((h, i) => { obj[h] = (r[i] || '').trim(); });
      const get = (...keys) => { for (const k of keys) if (obj[k] !== undefined && obj[k] !== '') return obj[k]; return ''; };
      return {
        sku: get('sku', 'code', 'item code', 'item_code') || 'SKU-' + (idx + 1),
        name: get('name', 'item', 'item name', 'item_name', 'product', 'description') || 'Unnamed item',
        description: get('description', 'desc', 'details') || '',
        category: get('category', 'type', 'group') || 'General',
        brand: get('brand', 'make', 'manufacturer') || '',
        unit: get('unit', 'uom', 'pack size', 'pack_size', 'packsize', 'pack') || 'unit',
        price: parseFloat(String(get('price', 'unit_price', 'unit price', 'rate', 'mrp', 'amount')).replace(/[^0-9.\-]/g, '')) || 0,
        image: get('image', 'image_path', 'image path', 'img', 'photo', 'picture') || '',
        descImage: get('descimage', 'desc_image', 'description_image', 'description image', 'descphoto', 'desc photo', 'desc image') || '',
        hsn: get('hsn', 'hsn_code', 'hsn code') || '',
      };
    });

    // SKUs are NOT unique in the catalogue — every face mask is "Face Mask",
    // every glove is "Gloves", and so on. The app needs one stable handle per
    // product line, or picking one variant would act on all of them. The first
    // occurrence keeps the bare SKU so anything already stored against it
    // (inventory, saved quotes) still lines up.
    const seenSku = Object.create(null);
    items.forEach(it => {
      const base = it.sku || 'item';
      seenSku[base] = (seenSku[base] || 0) + 1;
      it.uid = seenSku[base] === 1 ? base : base + '~' + seenSku[base];
    });
    return { headers, items };
  }

  async function catalog() {
    const res = await fetch('data/catalog.csv', { cache: 'no-store' });
    if (!res.ok) throw new Error('Could not load data/catalog.csv');
    return parseCatalog(await res.text());
  }

  // ---------- settings ----------
  let fileSettings = null;
  async function fileDefaults() {
    if (fileSettings) return fileSettings;
    try {
      const r = await fetch('data/settings.json', { cache: 'no-store' });
      fileSettings = r.ok ? Object.assign({}, DEFAULT_SETTINGS, await r.json()) : Object.assign({}, DEFAULT_SETTINGS);
    } catch (e) { fileSettings = Object.assign({}, DEFAULT_SETTINGS); }
    return fileSettings;
  }
  async function getSettings() {
    const base = await fileDefaults();
    let over = {};
    try { over = JSON.parse(localStorage.getItem(LS.settings) || '{}'); } catch (e) {}
    return Object.assign({}, base, over);
  }
  async function saveSettings(patch) {
    const before = await getSettings();
    let over = {};
    try { over = JSON.parse(localStorage.getItem(LS.settings) || '{}'); } catch (e) {}
    const merged = Object.assign(over, patch);
    put(LS.settings, JSON.stringify(merged));
    const after = await getSettings();
    // Company details, the GST rate and the terms all print on the document a
    // customer receives, so a change to them belongs in the history as much as
    // a change to a price does.
    const changes = diffFields(before, after, Object.keys(patch || {}))
      .filter(c => c.field !== 'logo');
    if (changes.length) {
      logAudit('settings.changed', {
        entity: 'settings', entityId: 'settings', ref: 'Settings',
        summary: diffText(changes), changes: changes,
      });
    } else if ((patch || {}).logo !== undefined && before.logo !== after.logo) {
      logAudit('settings.changed', {
        entity: 'settings', entityId: 'settings', ref: 'Settings',
        summary: 'Changed the company logo',
      });
    }
    return after;
  }

  // ---------- quote number ----------
  // The highest number already spoken for this year, counting both saved
  // quotations and the quote ids on the sales ledger. A deleted quotation
  // leaves its sales behind, so its number must stay retired: handing it out
  // again would make a brand-new quote inherit that sale.
  function highestQuoteNo(year) {
    const re = new RegExp('^SE[\\/_]' + year + '[\\/_](\\d+)');
    let max = 0;
    const look = (v) => {
      const m = re.exec(String(v || ''));
      if (m) max = Math.max(max, parseInt(m[1], 10) || 0);
    };
    readQuotes().forEach(q => { look(q.quoteNo); look(q.id); });
    readPurchases().forEach(p => look(p.quoteId));
    return max;
  }

  async function nextQuoteNo() {
    let n = parseInt(localStorage.getItem(LS.counter) || '', 10);
    if (!n || isNaN(n)) { const s = await fileDefaults(); n = s.quoteCounter || 1; }
    const year = new Date().getFullYear();
    // The counter lives in this browser only - it is never synced. Quotations
    // and sales are. So a number this device has not issued can already be in
    // use: raised on the phone, or on a quote deleted here whose sale is still
    // on the ledger. A quotation's id is its number, so reissuing one would
    // overwrite that quotation and adopt its recorded sales. Never go back.
    n = Math.max(n, highestQuoteNo(year) + 1);
    const num = `SE/${year}/${String(n).padStart(4, '0')}`;
    localStorage.setItem(LS.counter, String(n + 1));
    return { quoteNo: num };
  }

  // ---------- dates ----------
  // Quotes carry both a display date ("16 Sep 2026", what prints on the
  // document) and an ISO one ("2026-09-16", what sorts and compares). The ISO
  // field is the source of truth; the display string is derived from it.
  function pad(n) { return String(n).padStart(2, '0'); }
  function toISO(d) { return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; }
  function isoToday() { return toISO(new Date()); }
  function isoFrom(value, fallbackMs) {
    if (value) {
      const d = new Date(value);
      if (!isNaN(d.getTime())) return toISO(d);
    }
    if (fallbackMs) {
      const d = new Date(fallbackMs);
      if (!isNaN(d.getTime())) return toISO(d);
    }
    return '';
  }
  // Built from explicit Y/M/D so a plain "YYYY-MM-DD" is never pulled a day
  // backwards by being parsed as UTC.
  function displayDate(iso, style) {
    if (!iso) return '';
    const parts = String(iso).split('-').map(Number);
    if (parts.length !== 3 || parts.some(isNaN)) return String(iso);
    return new Date(parts[0], parts[1] - 1, parts[2]).toLocaleDateString('en-IN', {
      year: 'numeric', month: style === 'long' ? 'long' : 'short', day: 'numeric',
    });
  }

  // ---------- saved quotations (per-device) ----------
  // 'partial' is set automatically when only some lines of a quote are bought.
  const QUOTE_STATUSES = ['pending', 'won', 'lost', 'partial'];
  function readQuotes() { try { return JSON.parse(localStorage.getItem(LS.quotes) || '[]'); } catch (e) { return []; } }
  function writeQuotes(a) { return put(LS.quotes, JSON.stringify(a)); }
  function saveQuotation(data) {
    const id = (data.quoteNo || 'quote').replace(/[^\w\-]/g, '_');
    const all = readQuotes();
    const prev = all.find(q => q.id === id);
    // Merge over any existing record so re-saving (e.g. re-print) never drops lifecycle data.
    const rec = Object.assign({}, prev || {}, data, { id });
    rec.status = QUOTE_STATUSES.indexOf(rec.status) >= 0 ? rec.status : 'pending';
    rec.followUp = rec.followUp || '';
    rec.revisionOf = data.revisionOf || (prev && prev.revisionOf) || '';
    rec.savedAt = Date.now();
    rec.createdAt = (prev && prev.createdAt) || rec.savedAt;
    /* Who and where, captured at the moment of writing. The created* fields
       are set once and then carried forward untouched, so a later edit from
       another device or another person can never rewrite the origin. */
    const clk = clockContext(), actor = currentActor();
    rec.createdTZ     = (prev && prev.createdTZ)     || clk.tz;
    rec.createdOffset = (prev && prev.createdOffset !== undefined) ? prev.createdOffset : clk.offset;
    rec.createdBy     = (prev && prev.createdBy)     || actor.name;
    rec.savedTZ = clk.tz; rec.savedOffset = clk.offset; rec.savedBy = actor.name;
    // An edited date must survive a re-save, so an explicit one always wins;
    // otherwise keep what the quote already had rather than stamping today.
    rec.dateISO = data.dateISO || (prev && prev.dateISO) || isoFrom(data.date, rec.createdAt) || isoToday();
    rec.date = displayDate(rec.dateISO) || rec.date || '';
    const arr = all.filter(q => q.id !== id);
    arr.push(rec);
    writeQuotes(arr);
    notify('quotes', 'put', id, rec);
    // A draft autosaves on a timer; logging each keystroke pass would bury the
    // real history under noise, so drafts are recorded only once they become a
    // numbered quotation.
    if (!rec.isDraft) {
      const flat = (r) => r && ({
        client: (r.client && r.client.name) || '',
        grandTotal: (r.totals && r.totals.grandTotal) || 0,
        lines: (r.items || []).length,
        dateISO: r.dateISO || '',
      });
      const changes = prev && !prev.isDraft
        ? diffFields(flat(prev), flat(rec), ['client', 'lines', 'grandTotal', 'dateISO'])
        : [];
      const who = (rec.client && rec.client.name) || 'no customer yet';
      if (!prev || prev.isDraft) {
        logAudit('quote.created', {
          entity: 'quote', entityId: id, ref: rec.quoteNo,
          summary: 'Quotation for ' + who + ' \u2014 ' + (rec.items || []).length
                 + ' line' + ((rec.items || []).length === 1 ? '' : 's') + ', total '
                 + Number((rec.totals && rec.totals.grandTotal) || 0).toFixed(2),
          total: (rec.totals && rec.totals.grandTotal) || 0,
        });
      } else if (changes.length) {
        logAudit('quote.edited', {
          entity: 'quote', entityId: id, ref: rec.quoteNo,
          summary: 'Quotation for ' + who + ': ' + diffText(changes),
          changes: changes,
          total: (rec.totals && rec.totals.grandTotal) || 0,
        });
      }
    }
    return { ok: true, id };
  }
  function listQuotations() {
    return readQuotes().map(d => ({
      id: d.id, quoteNo: d.quoteNo, client: d.client && d.client.name,
      date: d.date, total: d.totals && d.totals.grandTotal,
      // Older quotes predate dateISO — derive it on read so they sort and
      // filter correctly without needing a migration.
      dateISO: d.dateISO || isoFrom(d.date, d.createdAt || d.savedAt),
      status: QUOTE_STATUSES.indexOf(d.status) >= 0 ? d.status : 'pending',
      followUp: d.followUp || '', revisionOf: d.revisionOf || '',
      savedAt: d.savedAt || 0, createdAt: d.createdAt || 0,
      // The saved-quotes list shows the origin stamp, so it needs the zone and
      // the author, not just the instant.
      createdTZ: d.createdTZ || '', createdOffset: d.createdOffset,
      createdBy: d.createdBy || '',
      savedTZ: d.savedTZ || '', savedOffset: d.savedOffset, savedBy: d.savedBy || '',
      // The list needs to tell a draft from a numbered quotation, so this has
      // to survive the summary rather than being dropped with the rest.
      isDraft: !!d.isDraft,
    }));
  }
  function getQuotation(id) { return readQuotes().find(q => q.id === id) || null; }
  // Update only the lifecycle fields (status / follow-up) of a saved quote, in place.
  function updateQuotationMeta(id, patch, opts) {
    opts = opts || {};
    const arr = readQuotes();
    const q = arr.find(x => x.id === id);
    if (!q) return { ok: false };
    const before = { status: q.status, followUp: q.followUp, dateISO: q.dateISO };
    if (patch.status !== undefined && QUOTE_STATUSES.indexOf(patch.status) >= 0) q.status = patch.status;
    if (patch.followUp !== undefined) q.followUp = patch.followUp || '';
    if (patch.dateISO) {
      q.dateISO = patch.dateISO;
      q.date = displayDate(patch.dateISO) || q.date;   // keep the printed date in step
    }
    writeQuotes(arr);
    notify('quotes', 'put', id, q);
    const changes = diffFields(before, q, ['status', 'followUp', 'dateISO']);
    if (changes.length && !opts.silent) {
      logAudit('quote.status', {
        entity: 'quote', entityId: id, ref: q.quoteNo,
        summary: ((q.client && q.client.name) || 'Quotation') + ': ' + diffText(changes),
        changes: changes,
      });
    }
    return { ok: true };
  }
  function deleteQuotation(id) {
    const gone = getQuotation(id);
    writeQuotes(readQuotes().filter(q => q.id !== id));
    notify('quotes', 'del', id);
    if (gone && !gone.isDraft) {
      logAudit('quote.deleted', {
        entity: 'quote', entityId: id, ref: gone.quoteNo,
        summary: 'Deleted the quotation for ' + ((gone.client && gone.client.name) || 'a customer')
               + ', total ' + Number((gone.totals && gone.totals.grandTotal) || 0).toFixed(2),
        total: (gone.totals && gone.totals.grandTotal) || 0,
      });
    }
    return { ok: true };
  }

  // ---------- purchases: the order log ----------
  // A purchase records which lines of a quotation the customer actually bought.
  // Prices are COPIED off the quotation line, never looked up again, so a later
  // catalogue edit can never rewrite the value of a completed sale.
  const PURCHASE_STATUSES = ['confirmed', 'delivered', 'cancelled'];
  function readPurchases() { try { return JSON.parse(localStorage.getItem(LS.purchases) || '[]'); } catch (e) { return []; } }
  function writePurchases(a) { return put(LS.purchases, JSON.stringify(a)); }

  async function nextPurchaseNo() {
    let n = parseInt(localStorage.getItem(LS.purchaseCounter) || '', 10);
    if (!n || isNaN(n)) n = 1;
    const num = `PO/${new Date().getFullYear()}/${String(n).padStart(4, '0')}`;
    localStorage.setItem(LS.purchaseCounter, String(n + 1));
    return { purchaseNo: num };
  }

  function savePurchase(data) {
    const id = (data.purchaseNo || 'purchase').replace(/[^\w\-]/g, '_');
    const all = readPurchases();
    const prev = all.find(p => p.id === id);
    const rec = Object.assign({}, prev || {}, data, { id });
    rec.status = PURCHASE_STATUSES.indexOf(rec.status) >= 0 ? rec.status : 'confirmed';
    rec.savedAt = Date.now();
    rec.createdAt = (prev && prev.createdAt) || rec.savedAt;
    writePurchases(all.filter(p => p.id !== id).concat([rec]));
    notify('purchases', 'put', id, rec);
    return { ok: true, id };
  }

  function listPurchases() {
    return readPurchases().slice().sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0));
  }
  function getPurchase(id) { return readPurchases().find(p => p.id === id) || null; }
  function purchasesForQuote(quoteId) { return readPurchases().filter(p => p.quoteId === quoteId); }
  function deletePurchase(id) {
    // Put the stock back first: once the record is gone, what it took is gone
    // with it and the shelf count stays wrong for good.
    const rec = readPurchases().find(p => p.id === id);
    const restored = rec ? revertStockForPurchase(rec) : 0;
    const quoteId = rec && rec.quoteId;
    writePurchases(readPurchases().filter(p => p.id !== id));
    notify('purchases', 'del', id);
    if (rec) {
      logAudit('purchase.deleted', {
        entity: 'purchase', entityId: id, ref: rec.purchaseNo,
        summary: 'Deleted a sale of ' + (Number(rec.total_amount) || 0).toFixed(2)
               + ' dated ' + (rec.date_display || rec.date_iso || '')
               + (restored ? '; ' + restored + ' unit(s) returned to stock' : ''),
        total: rec.total_amount,
      });
    }
    // Without this the quotation stays marked won after its only sale is gone.
    if (quoteId) syncQuoteFromPurchases(quoteId);
    return { ok: true, stockRestored: restored };
  }

  /* ---------- payments against a recorded sale ----------
     A sale is unpaid, part paid or paid. Rather than storing that as a flag
     somebody has to remember to update, it is derived from the receipts
     themselves, so the status can never disagree with the money. */
  const PAYMENT_TERMS_DAYS = 30;

  function paidTotal(rec) {
    return ((rec && rec.payments) || [])
      .reduce((n, p) => n + (Number(p.amount) || 0), 0);
  }

  function outstandingOf(rec) {
    const total = Number(rec && rec.total_amount) || 0;
    // Rounded to paise: floating point leaves 0.0000001 behind on a sale that
    // was in fact settled, which would show as permanently part paid.
    return Math.round((total - paidTotal(rec)) * 100) / 100;
  }

  function paymentStatusOf(rec) {
    const paid = paidTotal(rec);
    if (paid <= 0) return 'unpaid';
    return outstandingOf(rec) <= 0 ? 'paid' : 'partial';
  }

  // Overdue means money still owed past the due date, not merely a date gone by.
  function isPaymentOverdue(rec, today) {
    if (!rec || !rec.due_date) return false;
    if (outstandingOf(rec) <= 0) return false;
    return rec.due_date < (today || isoToday());
  }

  function recordPayment(purchaseId, payment) {
    const all = readPurchases();
    const rec = all.find(p => p.id === purchaseId);
    if (!rec) return { ok: false, error: 'That sale could not be found.' };

    const amount = Number(payment && payment.amount) || 0;
    if (amount <= 0) return { ok: false, error: 'Enter an amount above zero.' };

    const owed = outstandingOf(rec);
    if (amount - owed > 0.005) {
      return { ok: false, error: 'That is more than the ' + owed.toFixed(2)
               + ' still outstanding on this sale.' };
    }

    rec.payments = (rec.payments || []).concat([{
      id: 'pay-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7),
      date: (payment && payment.date) || isoToday(),
      amount,
      method: (payment && payment.method) || '',
      note: (payment && payment.note) || '',
    }]);
    rec.amount_paid = paidTotal(rec);
    rec.payment_status = paymentStatusOf(rec);
    writePurchases(all);
    notify('purchases', 'put', rec.id, rec);
    logAudit('payment.received', {
      entity: 'purchase', entityId: rec.id, ref: rec.purchaseNo,
      summary: 'Payment of ' + amount.toFixed(2)
             + (payment && payment.method ? ' by ' + payment.method : '')
             + '; ' + outstandingOf(rec).toFixed(2) + ' still outstanding',
      total: amount,
    });
    return { ok: true, outstanding: outstandingOf(rec), status: rec.payment_status };
  }

  function deletePayment(purchaseId, paymentId) {
    const all = readPurchases();
    const rec = all.find(p => p.id === purchaseId);
    if (!rec) return { ok: false, error: 'That sale could not be found.' };
    const gone = (rec.payments || []).find(p => p.id === paymentId);
    rec.payments = (rec.payments || []).filter(p => p.id !== paymentId);
    rec.amount_paid = paidTotal(rec);
    rec.payment_status = paymentStatusOf(rec);
    writePurchases(all);
    notify('purchases', 'put', rec.id, rec);
    logAudit('payment.removed', {
      entity: 'purchase', entityId: rec.id, ref: rec.purchaseNo,
      summary: 'Removed a receipt of ' + ((gone && Number(gone.amount)) || 0).toFixed(2)
             + '; ' + outstandingOf(rec).toFixed(2) + ' now outstanding',
      total: (gone && gone.amount) || 0,
    });
    return { ok: true, outstanding: outstandingOf(rec) };
  }

  function setPaymentDue(purchaseId, iso) {
    const all = readPurchases();
    const rec = all.find(p => p.id === purchaseId);
    if (!rec) return { ok: false };
    rec.due_date = iso || '';
    writePurchases(all);
    notify('purchases', 'put', rec.id, rec);
    return { ok: true };
  }

  /* Every sale with money still owed, soonest due first. Sales with no due
     date sort last rather than being treated as overdue. */
  function listReceivables() {
    return readPurchases()
      .filter(p => p.status !== 'cancelled' && outstandingOf(p) > 0)
      .sort((a, b) => (a.due_date || '9999-12-31').localeCompare(b.due_date || '9999-12-31'));
  }

  /* ---------- history ----------
     An append-only record of who changed what, and when. Entries are never
     edited or deleted by the app: a history that can be quietly rewritten is
     not a history. Trimming only ever drops the OLDEST entries, and only to
     stop one device's storage filling up.

     actor_uid is left blank on a device that is signed out; cloud.js stamps
     the real uid as it pushes, which is what the Firestore rule checks. */
  const AUDIT_CAP = 2000;

  function readAudit() {
    try { return JSON.parse(localStorage.getItem(LS.audit) || '[]'); } catch (e) { return []; }
  }
  function writeAudit(a) { return put(LS.audit, JSON.stringify(a)); }

  function currentActor() {
    try {
      const u = window.Cloud && Cloud.user;
      if (u && u.email) return { name: u.email, uid: u.uid || '' };
    } catch (e) {}
    return { name: 'this device (not signed in)', uid: '' };
  }

  /* The wall-clock context of the device that did the writing.

     An epoch stamp alone is not enough to answer "when was this made?",
     because every device renders it in ITS own zone: a quote written at
     4:30pm in Ahmedabad reads 11:00am to anyone opening it from London, and
     the two people then disagree about a record neither can check. So the
     writing device records its own zone alongside the instant, and the
     quote is always shown back in the zone it was actually written in. */
  function clockContext() {
    let tz = '';
    try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (e) {}
    return { tz: tz, offset: -new Date().getTimezoneOffset() };   // minutes east of UTC
  }

  // ---------- what actually changed ----------
  // "Customer edited" tells you nothing a week later. The point of a history
  // is the field and the two values, so every edit entry carries a diff and
  // the row reads "phone 98250 11111 -> 98250 22222".
  const FIELD_LABEL = {
    name: 'name', contact: 'contact', phone: 'phone', email: 'email/GSTIN',
    address: 'address', status: 'status', followUp: 'follow-up', qty: 'quantity',
    unit_cost: 'cost/unit', unit_price_net: 'selling/unit', date_iso: 'date',
    sku: 'SKU', price: 'price', reorder: 'reorder level', gstPercent: 'GST %',
    gstEnabled: 'GST', company: 'company', tagline: 'tagline', terms: 'terms',
    quoteNo: 'quotation no.', client: 'customer', grandTotal: 'total',
  };

  function shown(v) {
    if (v === null || v === undefined || v === '') return '(empty)';
    if (v === true) return 'on';
    if (v === false) return 'off';
    if (typeof v === 'number') return String(Math.round(v * 100) / 100);
    return String(v);
  }

  // Compares only the fields named, so an internal bookkeeping field such as
  // savedAt never shows up as a change the operator made.
  function diffFields(before, after, fields) {
    const out = [];
    (fields || []).forEach(f => {
      const a = before ? before[f] : undefined;
      const b = after ? after[f] : undefined;
      if (shown(a) === shown(b)) return;
      out.push({ field: f, label: FIELD_LABEL[f] || f, from: shown(a), to: shown(b) });
    });
    return out;
  }

  function diffText(changes) {
    return (changes || []).map(c => c.label + ' ' + c.from + ' \u2192 ' + c.to).join('; ');
  }

  function logAudit(action, entry) {
    const who = currentActor();
    const now = Date.now();
    const rec = Object.assign({
      id: 'AUD-' + now.toString(36).toUpperCase() + '-' + Math.random().toString(36).slice(2, 7),
      ts: now,
      at_iso: isoToday(),
      // Stamped on the writing device, in its own wall clock, and now labelled
      // with the zone - an unlabelled "8:19 pm" is not evidence of anything
      // once two people work from two places.
      at_display: new Date(now).toLocaleString('en-IN',
        { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit',
          timeZoneName: 'short' }),
      at_tz: clockContext().tz, at_offset: clockContext().offset,
      actor: who.name,
      actor_uid: who.uid,
      action,
    }, entry || {});

    const all = readAudit();
    all.push(rec);
    // Oldest first out, so the newest history is the part that always survives.
    while (all.length > AUDIT_CAP) all.shift();
    writeAudit(all);
    notify('audit_logs', 'put', rec.id, rec);
    return rec;
  }

  function listAudit(filter) {
    const f = (filter || '').toLowerCase().trim();
    const all = readAudit().slice().sort((a, b) => (b.ts || 0) - (a.ts || 0));
    if (!f) return all;
    const terms = f.split(/\s+/).filter(Boolean);
    return all.filter(r => {
      const hay = [r.actor, r.action, r.ref, r.summary, r.at_display, r.at_iso]
        .filter(Boolean).join(' ').toLowerCase();
      return terms.every(t => hay.includes(t));
    });
  }

  function auditForEntity(entityId) {
    return readAudit().filter(r => r.entityId === entityId).sort((a, b) => (b.ts || 0) - (a.ts || 0));
  }

  // How much of each quotation line has already been recorded as bought.
  function purchasedQtyByLine(quoteId, exceptId) {
    const tally = {};
    purchasesForQuote(quoteId).forEach(p => {
      if (p.status === 'cancelled') return;
      // Re-editing a purchase must not count its own quantities as already
      // taken, or a sale of 5 out of 5 leaves nothing to edit.
      if (exceptId && p.id === exceptId) return;
      (p.items || []).forEach(l => { tally[l.line] = (tally[l.line] || 0) + (Number(l.qty) || 0); });
    });
    return tally;
  }

  // A money field the operator may legitimately leave empty. Blank means "not
  // known", which is different from zero, so it must not collapse to 0.
  function moneyOrNull(v) {
    if (v === '' || v === null || v === undefined) return null;
    const n = Number(v);
    return (isNaN(n) || n < 0) ? null : n;
  }

  // Net unit price for every line of a quote: list price less the line discount
  // and that line's fair share of the overall discount, ex-GST. The purchase
  // modal prefills the selling price from this and a recorded line falls back
  // to it, so the preview can never drift from what gets saved.
  //
  // Per unit this is independent of how many units a partial purchase takes:
  // both the line value and its share of the overall discount scale with qty.
  function quotedNetUnits(q) {
    const items = (q && q.items) || [];
    let afterItem = 0;
    items.forEach(it => {
      afterItem += (Number(it.price) || 0) * (Number(it.qty) || 0) * (1 - (Number(it.disc) || 0) / 100);
    });
    const overall = (q && q.overall) || { type: 'percent', value: 0 };
    return items.map(it => {
      const unit = (Number(it.price) || 0) * (1 - (Number(it.disc) || 0) / 100);
      let cut = 0;
      if (overall.type === 'percent') {
        cut = unit * ((Number(overall.value) || 0) / 100);
      } else if (afterItem > 0) {
        const pot = Math.min(afterItem, Number(overall.value) || 0);
        cut = pot * (unit / afterItem);
      }
      return Math.max(0, unit - cut);
    });
  }

  // Build the purchase lines for a selection. Shared by the live preview in the
  // modal and by the actual save, so the figure shown is the figure recorded.
  //
  // Cost and selling price are both typed per line, ex-GST. The catalogue price
  // is only ever the list price we quote from -- it is neither what we paid the
  // supplier nor necessarily what the customer finally paid, so Shubh Pulse
  // reads the two typed figures and never the catalogue.
  // selections: [{ line: <index into quote.items>, qty, cost, sell }]
  function buildPurchaseLines(q, selections, already) {
    const items = q.items || [];
    const netUnits = quotedNetUnits(q);
    const gstPct = (q.gst && q.gst.enabled) ? (Number(q.gst.percent) || 0) : 0;

    const lines = [];
    (selections || []).filter(s => (Number(s.qty) || 0) > 0).forEach(sel => {
      const idx = Number(sel.line);
      const it = items[idx];
      if (!it) return;
      const remaining = (Number(it.qty) || 0) - ((already && already[idx]) || 0);
      const qty = Math.min(Number(sel.qty) || 0, Math.max(remaining, 0));
      if (qty <= 0) return;

      const quotedNet = netUnits[idx] || 0;
      const sell = moneyOrNull(sel.sell);
      const unitSell = sell === null ? quotedNet : sell;
      const cost = moneyOrNull(sel.cost);

      lines.push({
        line: idx,
        sku: it.sku || '', name: it.name || '', hsn: it.hsn || '',
        qty,
        unit_price: Number(it.price) || 0,      // catalogue list price of record
        disc: Number(it.disc) || 0,
        unit_price_quoted_net: quotedNet,       // what the quotation worked out to
        unit_price_net: unitSell,               // what it actually sold for, ex-GST
        price_overridden: Math.abs(unitSell - quotedNet) > 0.005,
        gst_percent: gstPct,
        unit_cost: cost,                        // what we paid the supplier, ex-GST
      });
    });
    return { lines, gstPct };
  }

  // Totals for a selection without saving anything — what the modal displays.
  // extra.exceptId is the purchase being corrected: without it its own
  // quantities count as already taken, every line comes back with nothing
  // left to record, and the modal reads "Nothing selected yet" while the save
  // underneath works fine. The preview has to exclude exactly what
  // updatePurchase excludes or the two disagree.
  function previewPurchase(quoteId, selections, extra) {
    const q = getQuotation(quoteId);
    if (!q) return null;
    const { lines, gstPct } = buildPurchaseLines(q, selections,
      purchasedQtyByLine(quoteId, (extra && extra.exceptId) || null));
    const net = lines.reduce((s, l) => s + l.unit_price_net * l.qty, 0);
    const gst = net * (gstPct / 100);
    const shipping = Number(extra && extra.shipping) || 0;
    // Margin on the same ex-GST basis Shubh Pulse uses. Lines with no cost yet
    // are counted separately rather than as zero cost, which would read as pure
    // profit and overstate the margin.
    const priced = lines.filter(l => l.unit_cost !== null);
    const noCost = lines.length - priced.length;
    const cogs = priced.reduce((s, l) => s + l.unit_cost * l.qty, 0);
    const pricedNet = priced.reduce((s, l) => s + l.unit_price_net * l.qty, 0);
    const grossProfit = pricedNet - cogs;
    const marginPct = pricedNet > 0 ? (grossProfit / pricedNet) * 100 : null;
    return {
      lines, count: lines.length, net, gst, shipping, total: net + gst + shipping,
      cogs, grossProfit, marginPct, noCost, pricedNet,
    };
  }

  /* A quotation's status follows how much of it was actually bought, so it is
     recomputed whenever purchases change - a new one, an edit, or a deletion. */
  function syncQuoteFromPurchases(quoteId) {
    const tally = purchasedQtyByLine(quoteId);
    const arr = readQuotes();
    const quote = arr.find(x => x.id === quoteId);
    if (!quote) return;
    let anyOpen = false, anyBought = false;
    (quote.items || []).forEach((it, i) => {
      const bought = tally[i] || 0;
      it.purchasedQty = bought;
      if (bought > 0) anyBought = true;
      if (bought < (Number(it.qty) || 0)) anyOpen = true;
    });
    const was = quote.status;
    quote.status = anyBought ? (anyOpen ? 'partial' : 'won') : quote.status;
    writeQuotes(arr);
    notify('quotes', 'put', quoteId, quote);
    // Recording a sale moves the quotation to won or part-bought on its own.
    // Nobody typed that, so it is logged as derived rather than left to look
    // like someone changed the status by hand.
    if (was !== quote.status) {
      logAudit('quote.status', {
        entity: 'quote', entityId: quoteId, ref: quote.quoteNo, derived: true,
        summary: ((quote.client && quote.client.name) || 'Quotation')
               + ': status ' + shown(was) + ' \u2192 ' + shown(quote.status)
               + ' (automatically, from the sales recorded against it)',
        changes: [{ field: 'status', label: 'status', from: shown(was), to: shown(quote.status) }],
      });
    }
  }

  /* Re-record an existing purchase.

     Three things move together or the books drift:
       stock    - put back exactly what the old version took, then take the new
                  amounts, so the shelf reflects a correction, not both runs;
       receipts - payments already taken are kept, and the edit is refused if
                  it would drop the total below what has been paid, because
                  that is a refund, not a correction;
       identity - the purchase number, its date and who recorded it do not
                  change. This is the same sale, corrected. */
  function updatePurchase(purchaseId, selections, extra) {
    const all = readPurchases();
    const rec = all.find(p => p.id === purchaseId);
    if (!rec) return { ok: false, error: 'That purchase could not be found.' };
    const q = getQuotation(rec.quoteId);
    if (!q) return { ok: false, error: 'The quotation behind this purchase is gone, so it cannot be re-edited.' };
    if (!(selections || []).some(s => (Number(s.qty) || 0) > 0)) {
      return { ok: false, error: 'Keep at least one line, with a quantity above zero.' };
    }

    const built = buildPurchaseLines(q, selections, purchasedQtyByLine(rec.quoteId, rec.id));
    const lines = built.lines, gstPct = built.gstPct;
    if (!lines.length) return { ok: false, error: 'Nothing left to record on those lines.' };

    const netTotal = lines.reduce((s, l) => s + l.unit_price_net * l.qty, 0);
    const gstTotal = netTotal * (gstPct / 100);
    const shipping = Number(extra && extra.shipping) || 0;
    const newTotal = netTotal + gstTotal + shipping;

    const paid = paidTotal(rec);
    if (paid - newTotal > 0.005) {
      return { ok: false, error: 'This sale already has ' + paid.toFixed(2)
        + ' received against it, which is more than the new total of ' + newTotal.toFixed(2)
        + '. Remove a receipt first if money is going back.' };
    }

    const beforeTotal = Number(rec.total_amount) || 0;
    const beforeLines = (rec.items || []).length;
    const beforeDate = rec.date_iso || '';
    // Keep each line's figures, not just the totals. Correcting a cost from
    // 120 to 130 leaves the sale total untouched, and the old summary called
    // that "figures unchanged" - which is the opposite of what a history is
    // for, since cost is exactly the number someone might quietly alter.
    const beforeByLine = {};
    (rec.items || []).forEach(l => {
      beforeByLine[l.line] = { name: l.name, qty: l.qty,
                               unit_cost: l.unit_cost, unit_price_net: l.unit_price_net };
    });

    revertStockForPurchase(rec);
    const moved = applyStockForPurchase(lines);

    if (extra && extra.date) {
      rec.date_iso = extra.date;
      rec.date_display = displayDate(extra.date) || extra.date;
    }
    rec.items = lines;
    rec.gst_percent = gstPct;
    rec.shipping_cost = shipping;
    rec.net_total = netTotal;
    rec.gst_total = gstTotal;
    rec.total_amount = newTotal;
    if (extra && extra.hub !== undefined) rec.fulfilment_hub = extra.hub;
    rec.stock_applied = moved.applied;
    rec.stock_short = moved.short;
    rec.amount_paid = paid;
    rec.payment_status = paymentStatusOf(rec);
    rec.editedAt = Date.now();

    writePurchases(all);
    notify('purchases', 'put', rec.id, rec);

    const changes = [];
    const fieldChanges = [];
    lines.forEach(l => {
      const was = beforeByLine[l.line];
      const label = (l.name || ('line ' + (l.line + 1))).slice(0, 28);
      if (!was) { changes.push('added ' + label); return; }
      diffFields(was, l, ['qty', 'unit_cost', 'unit_price_net']).forEach(c => {
        fieldChanges.push({ field: c.field, label: label + ' ' + c.label, from: c.from, to: c.to });
      });
    });
    Object.keys(beforeByLine).forEach(k => {
      if (!lines.some(l => String(l.line) === String(k))) {
        changes.push('removed ' + (beforeByLine[k].name || ('line ' + (Number(k) + 1))).slice(0, 28));
      }
    });
    changes.push.apply(changes, fieldChanges.map(c => c.label + ' ' + c.from + ' \u2192 ' + c.to));
    if (beforeLines !== lines.length) changes.push(beforeLines + ' \u2192 ' + lines.length + ' lines');
    if (Math.abs(beforeTotal - newTotal) > 0.005) {
      changes.push('total ' + beforeTotal.toFixed(2) + ' \u2192 ' + newTotal.toFixed(2));
    }
    if (beforeDate !== rec.date_iso) {
      changes.push('dated ' + (displayDate(beforeDate) || beforeDate || 'unset')
                 + ' \u2192 ' + (displayDate(rec.date_iso) || rec.date_iso));
    }
    logAudit('purchase.edited', {
      entity: 'purchase', entityId: rec.id, ref: rec.purchaseNo,
      summary: changes.length ? ('Re-recorded: ' + changes.join(', ')) : 'Re-recorded, figures unchanged',
      changes: fieldChanges,
      total: newTotal, date_iso: rec.date_iso,
    });

    syncQuoteFromPurchases(rec.quoteId);

    return { ok: true, id: rec.id, purchaseNo: rec.purchaseNo, total: newTotal,
             lines: lines.length, stockApplied: moved.applied, stockShort: moved.short,
             outstanding: outstandingOf(rec) };
  }

  async function recordPurchase(quoteId, selections, extra) {
    const q = getQuotation(quoteId);
    if (!q) return { ok: false, error: 'That quotation could not be found.' };
    if (!(selections || []).some(s => (Number(s.qty) || 0) > 0)) {
      return { ok: false, error: 'Tick at least one item, with a quantity above zero.' };
    }

    const { lines, gstPct } = buildPurchaseLines(q, selections, purchasedQtyByLine(quoteId));
    if (!lines.length) return { ok: false, error: 'Those lines have already been fully recorded.' };

    const netTotal = lines.reduce((s, l) => s + l.unit_price_net * l.qty, 0);
    const gstTotal = netTotal * (gstPct / 100);
    const shipping = Number(extra && extra.shipping) || 0;
    const { purchaseNo } = await nextPurchaseNo();
    // A sale can be entered long after it happened, so the date is the
    // operator's to set. Without this every back-entered sale lands in the
    // current month and the dashboard's trend is wrong.
    const dateISO = (extra && extra.date) || isoToday();
    const today = new Date(dateISO + 'T00:00:00');

    const rec = {
      purchaseNo,
      quoteId, quoteNo: q.quoteNo || '',
      date_iso: dateISO,
      date_display: displayDate(dateISO) || dateISO,
      customer: Object.assign({}, q.client || {}),
      customerId: ((q.client && q.client.name) || '').trim().toLowerCase().replace(/\s+/g, ' '),
      items: lines,
      gst_percent: gstPct,
      shipping_cost: shipping,
      fulfilment_hub: (extra && extra.hub) || '',
      net_total: netTotal,
      gst_total: gstTotal,
      total_amount: netTotal + gstTotal + shipping,
      status: 'confirmed',
      recordedBy: (extra && extra.by) || '',
      // Money owed, kept on the sale itself because that is where the amount
      // lives. Default terms are 30 days and the date is editable per sale.
      due_date: isoFrom(null, today.getTime() + PAYMENT_TERMS_DAYS * 86400000) || '',
      payments: [],
      amount_paid: 0,
      payment_status: 'unpaid',
    };

    // Deduct before saving, so the record carries the movement it caused.
    // Only this device deducts: the stock change syncs to the others on its
    // own, and deducting again when the purchase arrives there would double it.
    const moved = applyStockForPurchase(lines);
    rec.stock_applied = moved.applied;
    rec.stock_short = moved.short;

    savePurchase(rec);

    logAudit('purchase.recorded', {
      entity: 'purchase', entityId: rec.id, ref: purchaseNo,
      summary: 'Recorded ' + lines.length + ' line' + (lines.length > 1 ? 's' : '')
             + ' for ' + ((q.client && q.client.name) || 'a customer')
             + ', dated ' + (displayDate(dateISO) || dateISO)
             + ', total ' + rec.total_amount.toFixed(2),
      total: rec.total_amount, date_iso: dateISO,
    });

    syncQuoteFromPurchases(quoteId);

    return { ok: true, id: rec.id, purchaseNo, total: rec.total_amount, lines: lines.length,
             stockApplied: moved.applied, stockShort: moved.short };
  }

  // ---------- customer directory (per-device) ----------
  // Repeat clients you can pick from a list instead of retyping their details each time.
  function custId(name) { return String(name || '').trim().toLowerCase().replace(/\s+/g, ' '); }
  function readCustomers() { try { return JSON.parse(localStorage.getItem(LS.customers) || '[]'); } catch (e) { return []; } }
  function writeCustomers(a) { return put(LS.customers, JSON.stringify(a)); }
  function listCustomers() {
    return readCustomers().slice().sort((a, b) => (a.name || '').localeCompare(b.name || ''));
  }
  function getCustomer(id) { return readCustomers().find(c => c.id === id) || null; }
  // Save (or update) a customer keyed by their normalized name. Returns {ok, id}.
  function saveCustomer(cust) {
    const name = (cust && cust.name || '').trim();
    if (!name) return { ok: false, error: 'A customer name is required.' };
    const id = custId(name);
    const rec = {
      id, name,
      contact: (cust.contact || '').trim(), phone: (cust.phone || '').trim(),
      email: (cust.email || '').trim(), address: (cust.address || '').trim(),
    };
    const prev = getCustomer(id);
    const arr = readCustomers().filter(c => c.id !== id);
    arr.push(rec);
    writeCustomers(arr);
    notify('customers', 'put', id, rec);
    const FIELDS = ['name', 'contact', 'phone', 'email', 'address'];
    if (!prev) {
      logAudit('customer.created', {
        entity: 'customer', entityId: id, ref: name,
        summary: 'Added ' + name + (rec.phone ? ' \u00b7 ' + rec.phone : ''),
      });
    } else {
      const changes = diffFields(prev, rec, FIELDS);
      if (changes.length) {
        logAudit('customer.edited', {
          entity: 'customer', entityId: id, ref: name,
          summary: name + ': ' + diffText(changes),
          changes: changes,
        });
      }
    }
    return { ok: true, id };
  }
  function deleteCustomer(id) {
    const gone = getCustomer(id);
    writeCustomers(readCustomers().filter(c => c.id !== id));
    notify('customers', 'del', id);
    if (gone) {
      logAudit('customer.deleted', {
        entity: 'customer', entityId: id, ref: gone.name,
        summary: 'Removed ' + gone.name + ' from the customer list'
               + (gone.phone ? ' (' + gone.phone + ')' : ''),
      });
    }
    return { ok: true };
  }

  // ---------- inventory (stock levels, per-device + cloud-synced) ----------
  // Simple stock list: one record per SKU. Storing a record = "this item is tracked".
  function readInventory() { try { return JSON.parse(localStorage.getItem(LS.inventory) || '[]'); } catch (e) { return []; } }
  function writeInventory(a) { return put(LS.inventory, JSON.stringify(a)); }
  function inventoryMap() { const m = {}; readInventory().forEach(r => { m[r.sku] = Number(r.qty) || 0; }); return m; }
  function getStock(sku) { const r = readInventory().find(x => x.id === sku); return r ? (Number(r.qty) || 0) : 0; }
  function hasStock(sku) { return readInventory().some(x => x.id === sku); }
  function listInventory() { return readInventory().slice().sort((a, b) => (a.sku || '').localeCompare(b.sku || '')); }
  // opts.silent is for stock a sale moved on its own: the sale entry already
  // records what came off the shelf, and a second line per SKU would bury it.
  function setStock(sku, qty, opts) {
    if (!sku) return { ok: false };
    opts = opts || {};
    const id = sku;
    const q = Math.max(0, Math.floor(Number(qty) || 0));
    const had = hasStock(sku) ? getStock(sku) : null;
    const rec = { id, sku, qty: q, updatedAt: Date.now() };
    const arr = readInventory().filter(x => x.id !== id);
    arr.push(rec);
    writeInventory(arr);
    notify('inventory', 'put', id, rec);
    if (!opts.silent && had !== q) {
      logAudit(had === null ? 'stock.created' : 'stock.edited', {
        entity: 'inventory', entityId: id, ref: sku,
        summary: had === null
          ? 'Started tracking ' + sku + ' at ' + q + ' in stock'
          : sku + ': stock ' + had + ' \u2192 ' + q
            + ' (' + (q > had ? '+' : '') + (q - had) + ')',
        changes: had === null ? [] : [{ field: 'qty', label: 'stock', from: String(had), to: String(q) }],
      });
    }
    return { ok: true, id, qty: q };
  }
  function adjustStock(sku, delta, opts) { return setStock(sku, getStock(sku) + (Number(delta) || 0), opts); }

  /* Take stock off the shelf for a purchase.

     Only SKUs that are actually being tracked move: setting stock on an item
     you have never counted would invent an opening balance of zero and then
     report it as oversold, which is noise rather than information.

     What is deducted is written onto the purchase record, so reversing it
     later subtracts exactly what was added and not whatever the catalogue
     happens to say by then. */
  function applyStockForPurchase(lines) {
    const applied = {}, short = {};
    (lines || []).forEach(l => {
      const sku = l.sku;
      const want = Math.max(0, Math.floor(Number(l.qty) || 0));
      if (!sku || !want || !hasStock(sku)) return;
      const have = getStock(sku);
      const take = Math.min(have, want);
      if (take > 0) {
        setStock(sku, have - take, { silent: true });
        applied[sku] = (applied[sku] || 0) + take;
      }
      if (want > take) short[sku] = (short[sku] || 0) + (want - take);
    });
    return { applied, short };
  }

  /* Put back exactly what a purchase took, for a cancellation or a deletion.
     Driven by the record's own stock_applied map, so an item untracked since
     the sale stays untracked rather than springing back into the list. */
  function revertStockForPurchase(rec) {
    const applied = (rec && rec.stock_applied) || {};
    let restored = 0;
    Object.keys(applied).forEach(sku => {
      if (!hasStock(sku)) return;
      const n = Number(applied[sku]) || 0;
      if (n > 0) { setStock(sku, getStock(sku) + n, { silent: true }); restored += n; }
    });
    return restored;
  }
  function untrackStock(sku) {
    const had = hasStock(sku) ? getStock(sku) : null;
    writeInventory(readInventory().filter(x => x.id !== sku));
    notify('inventory', 'del', sku);
    if (had !== null) {
      logAudit('stock.deleted', {
        entity: 'inventory', entityId: sku, ref: sku,
        summary: 'Stopped tracking ' + sku + ' (was ' + had + ' in stock)',
      });
    }
    return { ok: true };
  }

  // ---------- apply remote (cloud) changes into the local store ----------
  // Called by cloud.js when a change streams down from Firestore. Writes directly to
  // localStorage and does NOT fire the change hook (so it never bounces back to the cloud).
  function applyRemote(collection, id, data) {
    if (!id) return;
    if (collection === 'customers') {
      const arr = readCustomers().filter(c => c.id !== id);
      arr.push(Object.assign({}, data, { id }));
      writeCustomers(arr);
    } else if (collection === 'quotes') {
      const arr = readQuotes().filter(q => q.id !== id);
      arr.push(Object.assign({}, data, { id }));
      writeQuotes(arr);
    } else if (collection === 'inventory') {
      const arr = readInventory().filter(x => x.id !== id);
      arr.push(Object.assign({}, data, { id }));
      writeInventory(arr);
    } else if (collection === 'audit_logs') {
      // History arrives from other devices. Never replace an entry that is
      // already here - the ledger only ever grows.
      const arr = readAudit();
      if (!arr.some(r => r.id === id)) {
        arr.push(Object.assign({}, data, { id }));
        arr.sort((a, b) => (a.ts || 0) - (b.ts || 0));
        while (arr.length > AUDIT_CAP) arr.shift();
        writeAudit(arr);
      }
    } else if (collection === 'purchases') {
      const arr = readPurchases().filter(p => p.id !== id);
      arr.push(Object.assign({}, data, { id }));
      writePurchases(arr);
    }
  }
  function applyRemoteDelete(collection, id) {
    if (collection === 'customers') writeCustomers(readCustomers().filter(c => c.id !== id));
    else if (collection === 'quotes') writeQuotes(readQuotes().filter(q => q.id !== id));
    else if (collection === 'inventory') writeInventory(readInventory().filter(x => x.id !== id));
    else if (collection === 'purchases') writePurchases(readPurchases().filter(p => p.id !== id));
  }

  // ---------- assets ----------
  function assetUrl(src) {
    if (!src) return '';
    if (/^(https?:|data:)/i.test(src)) return src;
    if (/^[A-Za-z]:\\/.test(src) || src.startsWith('/')) return src; // absolute path — leave as-is
    return encodeURI(src.includes('/') ? src : 'images/' + src);      // encode spaces etc.
  }
  function descUrl(src) {
    if (!src) return '';
    if (/^(https?:|data:)/i.test(src)) return src;
    if (/^[A-Za-z]:\\/.test(src) || src.startsWith('/')) return src;
    return encodeURI(src.includes('/') ? src : 'images/descriptions/' + src);
  }

  const inlineCache = {};
  async function toDataURI(url) {
    if (!url) return '';
    if (inlineCache[url] !== undefined) return inlineCache[url];
    try {
      const r = await fetch(url, { cache: 'force-cache' });
      if (!r.ok) throw new Error('404');
      const blob = await r.blob();
      const dataURI = await new Promise((resolve, reject) => {
        const fr = new FileReader();
        fr.onload = () => resolve(fr.result);
        fr.onerror = reject;
        fr.readAsDataURL(blob);
      });
      inlineCache[url] = dataURI;
      return dataURI;
    } catch (e) { inlineCache[url] = ''; return ''; }
  }

  // Natural pixel size of an image (from its data URI). Used so the Word export can
  // size images with explicit width+height and never distort them. Resolves null on error.
  function imageDims(dataURI) {
    return new Promise(resolve => {
      if (!dataURI) return resolve(null);
      const im = new Image();
      im.onload = () => resolve({ w: im.naturalWidth, h: im.naturalHeight });
      im.onerror = () => resolve(null);
      im.src = dataURI;
    });
  }

  // Fetch+embed every image a quote needs; returns { map:{originalUrl:dataURI},
  // dims:{dataURI:{w,h}} } so callers get both the inlined image and its true size.
  async function buildImageMap(settings, items) {
    const urls = new Set();
    if (settings.logo) urls.add(assetUrl(settings.logo));
    if (settings.signature) urls.add(assetUrl(settings.signature));
    (items || []).forEach(it => {
      if (settings.showPhotos !== false && it.image) urls.add(assetUrl(it.image));
      if (it.includeDesc && it.descImage) urls.add(descUrl(it.descImage));
    });
    const list = [...urls].filter(Boolean);
    const map = {};
    await Promise.all(list.map(async u => { map[u] = await toDataURI(u); }));
    const dims = {};
    await Promise.all(Object.values(map).filter(Boolean).map(async uri => {
      if (dims[uri] === undefined) dims[uri] = await imageDims(uri);
    }));
    return { map, dims };
  }

  function downloadBlob(content, filename, mime) {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    return url;
  }

  window.CDATA = {
    catalog, getSettings, saveSettings, nextQuoteNo,
    saveQuotation, listQuotations, getQuotation, updateQuotationMeta, deleteQuotation,
    recordPurchase, previewPurchase, listPurchases, getPurchase, savePurchase, deletePurchase,
    purchasesForQuote, purchasedQtyByLine, nextPurchaseNo, quotedNetUnits,
    recordPayment, deletePayment, setPaymentDue, listReceivables, updatePurchase,
    logAudit, listAudit, auditForEntity, readAudit,
    paidTotal, outstandingOf, paymentStatusOf, isPaymentOverdue, PAYMENT_TERMS_DAYS,
    listCustomers, getCustomer, saveCustomer, deleteCustomer,
    getStock, hasStock, setStock, adjustStock, untrackStock, listInventory, inventoryMap,
    applyStockForPurchase, revertStockForPurchase,
    onLocalChange, applyRemote, applyRemoteDelete, pendingCount, storageState,
    isoToday, isoFrom, displayDate,
    assetUrl, descUrl, toDataURI, buildImageMap, downloadBlob,
  };
})();
