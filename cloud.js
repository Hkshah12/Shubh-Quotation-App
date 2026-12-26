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
    stats: { inflight: 0, lastSyncAt: 0, lastError: '',
             applyErrors: 0, listening: {}, docs: {}, staffDoc: 'unchecked', lastWake: 0, lastWakeReason: '',
             transport: 'connecting' },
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
  let watchdog = null, pollTimer = null;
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
      //
      // experimentalAutoDetectLongPolling matters more than it looks. Firestore
      // listeners ride a streaming WebChannel, while a one-off getDoc is an
      // ordinary HTTPS request. Plenty of networks - office proxies, some
      // antivirus and VPN clients, a few ISPs - pass the request and silently
      // break the stream. The symptom is precise and baffling: reads succeed,
      // onSnapshot never delivers and never errors, so the app waits forever
      // for a first reply that cannot arrive. This makes the SDK probe the
      // connection and drop to long polling when the stream will not hold.
      try {
        db = fb.initializeFirestore(app, {
          localCache: fb.persistentLocalCache({ tabManager: fb.persistentMultipleTabManager() }),
          experimentalAutoDetectLongPolling: true,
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
        const was = Cloud.user && Cloud.user.email;
        Cloud.user = u ? { email: u.email, uid: u.uid } : null;
        // Who was at the keyboard is half of "who changed this", so the
        // sessions themselves are part of the history.
        try {
          if (u && !was) {
            CDATA.logAudit('auth.signin', {
              entity: 'session', entityId: u.uid, ref: u.email,
              summary: u.email + ' signed in on this device',
            });
          } else if (!u && was) {
            CDATA.logAudit('auth.signout', {
              entity: 'session', entityId: 'session', ref: was,
              summary: was + ' signed out on this device',
            });
          }
        } catch (e) {}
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
        // When that re-stamps somebody else's entry - an offline change now
        // being uploaded by whoever signed in next - say so, rather than
        // quietly reassigning the act to the uploader. The actor name itself
        // is never touched.
        if (collection === 'audit_logs') {
          if (payload.actor_uid && payload.actor_uid !== Cloud.user.uid) {
            payload.recorded_uid = payload.actor_uid;
            payload.uploaded_by = Cloud.user.email || Cloud.user.uid;
          }
          payload.actor_uid = Cloud.user.uid;
        }
        track(fb.setDoc(ref, payload));
      }
    } catch (e) {}
  }

  // Every collection rule is gated on a staff/{uid} document existing. When it
  // is missing, nothing syncs and nothing explains why, so check it outright
  // and say so in plain words.
  async function checkStaffDoc() {
    if (!db || !Cloud.user) return;
    Cloud.stats.staffDoc = 'checking';
    try {
      const snap = await fb.getDoc(fb.doc(db, 'staff', Cloud.user.uid));
      if (!snap.exists()) Cloud.stats.staffDoc = 'MISSING - this account is not on the staff list';
      else if (snap.data() && snap.data().active === false) Cloud.stats.staffDoc = 'INACTIVE - access was revoked';
      else Cloud.stats.staffDoc = 'ok';
    } catch (e) {
      Cloud.stats.staffDoc = 'unreadable (' + ((e && e.code) || 'error') + ')';
    }
    fireStatus();
  }

  // A plain object describing exactly what sync is doing, for the Sync panel.
  Cloud.diagnostics = function () {
    const st = Cloud.stats;
    let store = {};
    try { store = (window.CDATA && CDATA.storageState) ? CDATA.storageState() : {}; } catch (e) {}
    let bytes = 0;
    try { for (const k in localStorage) if (k.indexOf('shubh_') === 0) bytes += (localStorage[k] || '').length; } catch (e) {}
    return {
      appVersion: (window.APP_VERSION || '?'),
      signedInAs: Cloud.user ? Cloud.user.email : '(not signed in)',
      uid: Cloud.user ? Cloud.user.uid : '-',
      staffRecord: st.staffDoc,
      transport: st.transport,
      online: navigator.onLine,
      lastServerReply: st.lastSyncAt ? new Date(st.lastSyncAt).toLocaleString('en-IN') : 'never',
      lastResync: st.lastWake
        ? new Date(st.lastWake).toLocaleString('en-IN') + ' (' + (st.lastWakeReason || '') + ')'
        : 'not since this page loaded',
      listening: COLLECTIONS.map(c => c + (st.listening[c] ? '=' + (st.docs[c] != null ? st.docs[c] : '?') : '=no')).join('  '),
      waitingToUpload: Cloud.pending(),
      writesRejected: st.applyErrors,
      lastError: st.lastError || 'none',
      localStorageUsed: Math.round(bytes / 1024) + ' KB' + (store.full ? '  (FULL)' : ''),
      storageError: store.lastError || 'none',
    };
  };

  // If the live stream never comes up, fetch the collections outright.
  //
  // Auto-detection handles most blocked networks, but not all, and a listener
  // that silently never connects used to mean the device simply never saw the
  // others' work. A plain getDocs uses the same ordinary request that already
  // succeeds on this network, so the data always lands - every 30s rather
  // than instantly, which is far better than never.
  async function pollOnce() {
    if (!db || !Cloud.user) return;
    for (const collection of COLLECTIONS) {
      try {
        const snap = await fb.getDocs(fb.collection(db, collection));
        snap.forEach(d => {
          try {
            const data = d.data() || {};
            const id = data.id || d.id;
            remoteIds[collection].add(id);
            CDATA.applyRemote(collection, id, data);
          } catch (e) { Cloud.stats.applyErrors++; }
        });
        Cloud.stats.docs[collection] = snap.size;
        Cloud.stats.lastSyncAt = Date.now();
        try { reconcile(collection); } catch (e) {}
      } catch (e) {
        Cloud.stats.lastError = 'poll-failed: ' + ((e && e.code) || e);
      }
    }
    safe(fireData);
    fireStatus();
  }

  function startFallbackPolling() {
    if (pollTimer) return;
    Cloud.stats.transport = 'polling (live stream blocked on this network)';
    pollOnce();
    pollTimer = setInterval(pollOnce, 30000);
    fireStatus();
  }

  // Give the stream a fair chance before deciding it will not arrive.
  function armWatchdog() {
    clearTimeout(watchdog);
    watchdog = setTimeout(() => {
      if (Cloud.user && !Cloud.stats.lastSyncAt) startFallbackPolling();
    }, 12000);
  }

  function startSync() {
    if (!db) return;
    checkStaffDoc();
    armWatchdog();
    // 1) Register the single local->cloud mirror hook (once).
    if (!hooked && window.CDATA && CDATA.onLocalChange) { CDATA.onLocalChange(pushChange); hooked = true; }
    // 2) Stream cloud->local for each collection.
    COLLECTIONS.forEach(collection => {
      if (unsub[collection]) return;
      try {
        unsub[collection] = fb.onSnapshot(fb.collection(db, collection),
          (snap) => {
            // Record the round-trip FIRST. Anything below can throw - a full
            // disk, one malformed record - and when it did, the handler died
            // before reaching this line, so a working connection reported
            // itself as one that had never come up.
            const live = !snap.metadata.fromCache;
            if (live) {
              if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
              clearTimeout(watchdog);
              Cloud.stats.transport = 'live stream';
              Cloud.stats.lastSyncAt = Date.now();
              Cloud.stats.docs[collection] = snap.size;
              if (!Cloud.stats.listening[collection]) Cloud.stats.listening[collection] = true;
            }
            // One unusable document must not stop the other hundred applying.
            snap.docChanges().forEach(ch => {
              try {
                const data = ch.doc.data() || {};
                const id = data.id || ch.doc.id;
                if (ch.type === 'removed') { remoteIds[collection].delete(id); CDATA.applyRemoteDelete(collection, id); }
                else { remoteIds[collection].add(id); CDATA.applyRemote(collection, id, data); }
              } catch (e) {
                Cloud.stats.applyErrors++;
                Cloud.stats.lastError = 'apply-failed: ' + ((e && e.name) || e);
              }
            });
            safe(fireData);
            // Every server snapshot, not just the first: a record written while
            // offline or signed out has no other way back up.
            if (live) { try { reconcile(collection); } catch (e) {} }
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
    clearTimeout(watchdog);
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    Cloud.stats.transport = 'connecting';
    COLLECTIONS.forEach(collection => {
      if (unsub[collection]) { try { unsub[collection](); } catch (e) {} }
      unsub[collection] = null;
      remoteIds[collection] = new Set();
    });
  }

  /* Coming back to the app.

     On a phone this is the difference between live sync and no sync at all.
     Lock the screen or switch apps and the browser freezes the tab: the
     Firestore stream dies with it. Returning fires no 'online' event, because
     the network never went away, so nothing noticed the listener was dead and
     the device sat there showing stale figures.

     So on every return to the foreground: catch up immediately with a direct
     read, and if the listeners are gone, start them again. */
  let lastWake = 0;
  function resync(why) {
    if (!Cloud.user || !db) return;
    const now = Date.now();
    if (now - lastWake < 1500) return;      // debounce paired visibility/focus events
    lastWake = now;
    Cloud.stats.lastWake = now;
    Cloud.stats.lastWakeReason = why;
    const dead = COLLECTIONS.some(c => !unsub[c]);
    if (dead) startSync();
    else { pollOnce(); armWatchdog(); }
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') resync('foreground');
    fireStatus();
  });
  // iOS restoring a page from the back-forward cache fires neither of the above.
  window.addEventListener('pageshow', (e) => { if (e.persisted) resync('restored'); });
  window.addEventListener('focus', () => resync('focus'));

  window.addEventListener('online', () => { fireAuth(); resync('back online'); fireStatus(); });
  window.addEventListener('offline', () => { fireAuth(); fireStatus(); });

  boot();
})();
