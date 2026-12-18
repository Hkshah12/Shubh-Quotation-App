/* Cloud sync (Firebase Firestore) — layered ON TOP of the existing local store so the app
   NEVER breaks: signed-out or offline, everything works exactly as before (localStorage).
   When signed in, every local save mirrors up to Firestore and remote changes stream back
   in real time, keeping customers + quotes in sync across every device.

   Robustness principles:
     - Dormant unless configured. No config -> window.Cloud stays a no-op, app = local-only.
     - All cloud calls are wrapped so a failure can never throw into the app.
     - Firestore's own persistent cache queues writes offline and syncs them automatically.
     - Remote docs are written straight to localStorage (via CDATA.applyRemote*) so the rest
       of the app keeps reading from one place. */
(function () {
  'use strict';

  const CFG = window.FIREBASE_CONFIG;
  const SDK = 'https://www.gstatic.com/firebasejs/10.12.5';
  const COLLECTIONS = ['customers', 'quotes', 'inventory', 'purchases', 'audit_logs'];

  // Public surface — always exists so app.js can call it safely.
  const Cloud = {
    ready: false,
    user: null,
    _booted: false,
    _dataCbs: [],
    _authCbs: [],
    _statusCbs: [],
    // What the header indicator reads. inflight is writes handed to Firestore
    // but not yet acknowledged by the server; lastSyncAt is the last time the
    // server actually answered, which is the only honest proof the link is up.
    stats: { inflight: 0, lastSyncAt: 0, lastError: '' },
    configured() { return !!(CFG && CFG.apiKey); },
    onData(fn) { if (typeof fn === 'function') this._dataCbs.push(fn); },
    onStatus(fn) { if (typeof fn === 'function') this._statusCbs.push(fn); },
    // Queued locally (cloud not ready yet) plus handed over but unacknowledged.
    pending() {
      let q = 0;
      try { q = (window.CDATA && CDATA.pendingCount) ? CDATA.pendingCount() : 0; } catch (e) {}
      return q + this.stats.inflight;
    },
    onAuth(fn) { if (typeof fn === 'function') { this._authCbs.push(fn); if (this._booted) safe(fn, this.user); } },
    async signIn() { throw new Error('Cloud not configured'); },
    async signOut() {},
    async sendPasswordReset() { throw new Error('Cloud not configured'); },
  };
  window.Cloud = Cloud;

  function safe(fn, arg) { try { fn(arg); } catch (e) {} }
  function fireData() { Cloud._dataCbs.forEach(fn => safe(fn)); }
  function fireAuth() { Cloud._authCbs.forEach(fn => safe(fn, Cloud.user)); }
  function fireStatus() { Cloud._statusCbs.forEach(fn => safe(fn)); }

  if (!Cloud.configured()) return; // dormant — the app runs local-only, unchanged

  let fb = {};              // imported SDK functions + refs
  let db = null, auth = null;
  let hooked = false;
  const unsub = {};                                  // per-collection snapshot unsubscribers
  const remoteIds = {}; COLLECTIONS.forEach(c => remoteIds[c] = new Set());

  // Firestore doc ids can't contain / . # $ [ ] — the real id is always stored in data.id.
  function safeKey(id) { return String(id || '').replace(/[\/.#$\[\]]/g, '_') || '_'; }

  async function boot() {
    try {
      const [appMod, authMod, fsMod] = await Promise.all([
        import(`${SDK}/firebase-app.js`),
        import(`${SDK}/firebase-auth.js`),
        import(`${SDK}/firebase-firestore.js`),
      ]);
      Object.assign(fb, appMod, authMod, fsMod);
      const app = fb.initializeApp(CFG);
      // Offline-first: a persistent local cache survives reloads and works across tabs.
      try {
        db = fb.initializeFirestore(app, {
          localCache: fb.persistentLocalCache({ tabManager: fb.persistentMultipleTabManager() }),
        });
      } catch (e) {
        db = fb.getFirestore(app); // fall back to memory cache if persistence is unavailable
      }
      auth = fb.getAuth(app);
      try { await fb.setPersistence(auth, fb.browserLocalPersistence); } catch (e) {}

      Cloud.signIn = (email, password) => fb.signInWithEmailAndPassword(auth, String(email || '').trim(), password);
      Cloud.signOut = () => fb.signOut(auth);
      // Firebase decides how long the emailed link lives (one hour by default,
      // under Authentication -> Templates). Nothing here needs admin rights.
      Cloud.sendPasswordReset = (email) =>
        fb.sendPasswordResetEmail(auth, String(email || '').trim());

      fb.onAuthStateChanged(auth, (u) => {
        Cloud.user = u ? { email: u.email, uid: u.uid } : null;
        if (u) startSync(); else stopSync();
        Cloud._booted = true;
        fireAuth();
      });
      Cloud.ready = true;
    } catch (e) {
      console.warn('[cloud] init failed — the app continues local-only.', e);
      Cloud._booted = true;
      fireAuth();
    }
  }

  // A write is only "sent" once the server has acknowledged it. Counting the
  // promises is what lets the header say "2 waiting" truthfully.
  function track(p) {
    Cloud.stats.inflight++;
    fireStatus();
    const done = (err) => {
      Cloud.stats.inflight = Math.max(0, Cloud.stats.inflight - 1);
      if (err) Cloud.stats.lastError = (err && err.code) || 'write-failed';
      fireStatus();
    };
    try { p.then(() => done(null), done); } catch (e) { done(e); }
    return p;
  }

  // Mirror one local change up to Firestore. Offline writes are queued by Firestore itself.
  function pushChange(collection, op, id, data) {
    if (!db || !Cloud.user || COLLECTIONS.indexOf(collection) < 0 || !id) return;
    try {
      const ref = fb.doc(db, collection, safeKey(id));
      if (op === 'del') {
        // History is append-only by rule; a delete would be rejected anyway.
        if (collection === 'audit_logs') return;
        track(fb.deleteDoc(ref));
      } else {
        const payload = Object.assign({}, data, { id });
        // The audit rule checks actor_uid against the signed-in user, so stamp
        // it at push time: the entry may have been written while signed out.
        if (collection === 'audit_logs') payload.actor_uid = Cloud.user.uid;
        track(fb.setDoc(ref, payload));
      }
    } catch (e) {}
  }

  function startSync() {
    if (!db) return;
    // 1) Register the single local->cloud mirror hook (once).
    if (!hooked && window.CDATA && CDATA.onLocalChange) { CDATA.onLocalChange(pushChange); hooked = true; }
    // 2) Stream cloud->local for each collection.
    COLLECTIONS.forEach(collection => {
      if (unsub[collection]) return;
      try {
        unsub[collection] = fb.onSnapshot(fb.collection(db, collection),
          (snap) => {
            snap.docChanges().forEach(ch => {
              const data = ch.doc.data() || {};
              const id = data.id || ch.doc.id;
              if (ch.type === 'removed') { remoteIds[collection].delete(id); CDATA.applyRemoteDelete(collection, id); }
              else { remoteIds[collection].add(id); CDATA.applyRemote(collection, id, data); }
            });
            fireData();
            // Every server snapshot, not just the first: a record written while
            // offline or signed out has no other way back up.
            if (!snap.metadata.fromCache) {
              Cloud.stats.lastSyncAt = Date.now();
              Cloud.stats.lastError = '';
              reconcile(collection);
            }
            fireStatus();
          },
          (err) => {
            Cloud.stats.lastError = (err && err.code) || 'listen-failed';
            fireStatus();
            console.warn('[cloud] snapshot error:', collection, err && err.code);
          });
      } catch (e) {}
    });
  }

  // Push anything this device holds that the cloud does not.
  //
  // This used to run once per collection per session, which meant a quote
  // saved while offline, or before sign-in, or during the seconds the SDK
  // takes to load, stayed on this laptop for good - it was already past the
  // one migration, and nothing looked again. Running it on every server
  // snapshot costs a Set lookup per record and makes stranding impossible:
  // reconnect, sign in, or simply leave the tab open, and the gap closes.
  function localRecords(collection) {
    try {
      if (collection === 'customers') return CDATA.listCustomers().map(i => CDATA.getCustomer(i.id));
      if (collection === 'quotes') return CDATA.listQuotations().map(i => CDATA.getQuotation(i.id));
      if (collection === 'inventory') return CDATA.listInventory();
      if (collection === 'purchases') return CDATA.listPurchases();
      if (collection === 'audit_logs') return CDATA.readAudit();
    } catch (e) {}
    return [];
  }

  function reconcile(collection) {
    if (!Cloud.user) return;
    let sent = 0;
    (localRecords(collection) || []).forEach(rec => {
      // A record the cloud already has is left alone, so a copy edited on
      // another device is never clobbered by this device's older one. An
      // audit entry especially: the rules forbid updating one, so re-sending
      // it would only earn a permission error.
      if (!rec || !rec.id || remoteIds[collection].has(rec.id)) return;
      remoteIds[collection].add(rec.id);
      pushChange(collection, 'put', rec.id, rec);
      sent++;
    });
    if (sent) Cloud.lastPushed = { collection: collection, count: sent, at: Date.now() };
  }

  function stopSync() {
    COLLECTIONS.forEach(collection => {
      if (unsub[collection]) { try { unsub[collection](); } catch (e) {} }
      unsub[collection] = null;
      remoteIds[collection] = new Set();
    });
  }

  window.addEventListener('online', () => { fireAuth(); fireStatus(); });
  window.addEventListener('offline', () => { fireAuth(); fireStatus(); });

  boot();
})();
