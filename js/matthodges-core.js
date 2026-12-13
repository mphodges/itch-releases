/**
 * ============================================================================
 * MHCore (Matt Hodges Core Library)
 * ============================================================================
 * A shared, reusable utility library for Hybrid Web Applications (Canvas, Itch.io, APK).
 * * CORE FEATURES:
 * 1. Environment Detection: Identifies Web, Canvas/Iframe, and APK WebViews.
 * 2. Sovereign Cloud Sync: Total-State Firestore Sync with conflict resolution.
 * 3. Update Checker: Polls GitHub release manifests for APK updates.
 * 4. External Links: Safely routes external URLs depending on the native wrapper.
 * 5. Config/Data Export: Universal JSON file export (Desktop, Native, Mobile Web).
 * 6. Config/Data Import: Universal JSON file ingestion via OS pickers.
 * 7. Safe Storage: Resilient localStorage wrapper (bypasses Incognito/Quota crashes).
 * 8. Backups: Automated and manual localStorage backups with LZ compression.
 * 9. Developer Logging: Internal console wrapper with a circular history buffer.
 * * ⚠️ CRITICAL DEPLOYMENT RULE ⚠️
 * Live production apps (Itch.io, Android APKs) MUST bundle and use a tested local 
 * copy of this file (e.g., `<script src="assets/js/matthodges-core.js"></script>`). 
 * ============================================================================
 */

// Firebase module references. 
// Loaded dynamically in `sync.connect()` so offline apps don't waste bandwidth.
let fbApp, fbAuth, fbFirestore;

(function() {
    // Prevent double-initialization if the script is loaded twice
    if (window.MHCore) return;

    // --- Internal Sync State Variables ---
    let db, auth, user, activeVaultId, activeAppId, unsubscribeSnapshot, _onError;
    let isConnected = false;
    let memLastSynced = 0; // RAM isolation to prevent multi-tab cross-talk
    // 1.3.8: offline safety. `_dirty` (also kept in the trust manifest) means this device has changes
    // the cloud has not confirmed; while it is set, newer cloud data raises the conflict choice instead
    // of overwriting. `_pendingPayload` is the latest state the app handed over, retried on reconnect.
    let _callbacks = {};
    let _refused = false; // 1.3.11: the server refused the latest payload as invalid; not retried until the app pushes again
    let _dirty = false;
    let _pendingPayload = null;
    let _pushSeq = 0;
    let _pushChain = Promise.resolve();
    let _ownPushTimes = [];
    let _conflictOpen = false;
    // 1.3.9: the vault of the last connect attempt, kept when it fails (opened offline), so changes made before
    // a successful connect are still marked as unsynced. Cleared by disconnect().
    let _lastAppId = null, _lastVaultId = null;

    const MHCore = {
        LIB_VERSION: "1.3.11",
        verbosity: 1, // 0 = Critical/Errors, 1 = Standard Sync, 2 = Verbose Engine Diagnostics, 3 = Deep Debug
        
        // --- SHARED UTILS ---
        /**
         * Standardized ISO-like format: YYYY-MM-dd HH:mm:ss
         */
        formatDateTime: function(ts) {
            const d = new Date(ts || Date.now());
            const pad = (n) => String(n).padStart(2, '0');
            return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
        },

        // ====================================================================
        // 1. ENVIRONMENT DETECTION
        // ====================================================================
        
        /**
         * Detects if the app is running as a packaged Android/iOS application.
         * Used to conditionally route external links and alter file I/O behavior, 
         * as WebViews block standard <a> tag downloads and window.open().
         * @returns {boolean} True if running inside Capacitor, Cordova, or a recognized WebView.
         */
        isApk: function() {
            const hasFramework = !!(window.Capacitor || window.cordova || window.location.protocol === 'file:');
            const isAndroidLocalhost = /android/i.test(navigator.userAgent) && (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1');
            const isAndroidWebView = /wv|android.*version\/[\d.]+.*chrome/i.test(navigator.userAgent);
            return hasFramework || isAndroidLocalhost || isAndroidWebView;
        },

        /**
         * Detects if the app is embedded in an iframe (e.g., Itch.io or AI Canvas).
         * Used to disable modern File System APIs (showSaveFilePicker) which throw 
         * security exceptions when called from cross-origin iframes.
         * @returns {boolean} True if embedded in an iframe.
         */
        isCanvas: function() {
            try {
                return window.self !== window.top;
            } catch (e) {
                return true;
            }
        },

        /**
         * Two deliberately separate questions (2026-08-22), lifted from a pattern
         * proven and iterated on across `maze` and several other apps before landing
         * here — do not conflate them into one check:
         *  - isMobileWidth: "how much space is there?" — width-only, matches
         *    Tailwind's `md` breakpoint (768px) exactly. Drives LAYOUT SHAPE
         *    (compact vs wide UI). Live/reactive by nature (a window can resize),
         *    so callers should wrap this in their own matchMedia listener rather
         *    than caching the boolean — see any of maze/anima/epicycle/morphe/
         *    vivarium's App.jsx for the established useState+useEffect pattern.
         *  - isTouchDevice: "can this device press a key?" — capability-based,
         *    via navigator.maxTouchPoints. Drives WHICH CONTROLS show (touch
         *    affordances vs keyboard hints). A static hardware fact, not
         *    reactive — safe to read once.
         * A `(hover: hover)`/`(pointer: coarse)` media-query approach was tried
         * first and rejected: proved unreliable across DevTools device emulation.
         * Without this split, a wide touch device (iPad Pro, 1024px) would get
         * desktop-width treatment and be shown keyboard hints with no way to act
         * on them.
         * @returns {boolean} True if the viewport is at or below the mobile width breakpoint.
         */
        isMobileWidth: function() {
            return typeof window !== 'undefined' && !!window.matchMedia && window.matchMedia('(max-width: 767px)').matches;
        },

        /** @returns {boolean} True if the device reports any touch points (a static hardware fact). */
        isTouchDevice: function() {
            return typeof navigator !== 'undefined' && navigator.maxTouchPoints > 0;
        },

        /**
         * Convenience OR of the two checks above, for callers that genuinely just
         * want "should I show mobile-oriented UI" and don't need the width/touch
         * distinction themselves (e.g. gating whether to show keyboard-shortcut
         * text at all). Prefer the two individual checks directly when layout
         * shape and control affordance need to differ, same as maze's own split.
         * @returns {boolean}
         */
        isMobileDevice: function() {
            return MHCore.isMobileWidth() || MHCore.isTouchDevice();
        },

        // ====================================================================
        // 2. CLOUD SYNC (Sovereign Vault Model)
        // ====================================================================
        
        sync: {
            /** @returns {boolean} Current active connection status. */
            get isConnected() { return isConnected; },
            
            /** @returns {string|null} The currently active Vault ID (Sync Key). */
            get vaultId() { return activeVaultId; },

            /**
             * Connects to Firestore, authenticates anonymously, and performs the Initial Handshake.
             * @param {string} configStr - Stringified Firebase config object (supports raw console snippets).
             * @param {string} appId - The namespace for the app (e.g., 'karta', 'flow').
             * @param {string} vaultId - The user's secret Sync Key.
             * @param {object} localData - The current local state of the app to be merged/pushed.
             * @param {object} callbacks - Object containing onUpdate, onError, onConflict and (optional, 1.3.8) onSynced handlers. onConflict can fire after connecting too, when newer cloud data meets unsynced local changes.
             *   Optional (1.3.10) isEmpty(payload): true when a payload holds none of the app's data (for example no feeds). With it,
             *   an upload of an empty payload over a cloud copy that is not empty is held, and onConflict asks which copy to keep
             *   (without onConflict: disconnect and onError(PUSH_BLOCKED_EMPTY)); and a device whose data is empty by it takes the
             *   cloud copy on connect without asking, as one with no data at all does. Without it, everything behaves as before.
             *   1.3.11: uploads are cleaned as JSON first (undefined values dropped, as the device's own storage does), and an
             *   upload the server refuses as invalid data calls onError(PUSH_REFUSED, with .detail and .code), sets sync.lastError,
             *   keeps the change unsynced and is not retried until the app pushes again.
             * @returns {Promise<boolean>} True if connection and handshake succeed.
             */
            connect: async function(configStr, appId, vaultId, localData, callbacks = {}) {
                callbacks = callbacks || {};
                _onError = callbacks.onError;
                _callbacks = callbacks;

                if (!configStr || !vaultId || !appId) {
                    MHCore.log("[MHCore] Sync aborted: Missing config, appId, or vaultId.", null, 0);
                    return false;
                }

                let firebaseConfig;
                try {
                    // Try Strict JSON
                    firebaseConfig = JSON.parse(configStr);
                } catch (err) {
                    // Fallback for unquoted keys directly copy-pasted from Firebase Console
                    try {
                        firebaseConfig = new Function('return ' + configStr)();
                    } catch (funcErr) {
                        MHCore.log(`[MHCore] Sync Connection Error: Invalid Firebase config format.`, null, 0);
                        if (callbacks.onError) callbacks.onError(new Error("Invalid Firebase config format."));
                        return false;
                    }
                }

                if (!firebaseConfig || !firebaseConfig.apiKey) {
                    MHCore.log("[MHCore] Sync Connection Error: Config missing apiKey.", null, 0);
                    if (callbacks.onError) callbacks.onError(new Error("Config missing apiKey."));
                    return false;
                }

                try {
                    if (!fbApp) {
                        MHCore.log("[MHCore] Downloading Firebase SDKs...", null, 2);
                        const [appMod, authMod, fsMod] = await Promise.all([
                            import('https://www.gstatic.com/firebasejs/11.6.1/firebase-app.js'),
                            import('https://www.gstatic.com/firebasejs/11.6.1/firebase-auth.js'),
                            import('https://www.gstatic.com/firebasejs/11.6.1/firebase-firestore.js')
                        ]);
                        fbApp = appMod; fbAuth = authMod; fbFirestore = fsMod;
                        MHCore.log("[MHCore] Firebase SDKs loaded successfully.", null, 3);
                    }

                    const app = fbApp.getApps().length === 0 ? fbApp.initializeApp(firebaseConfig) : fbApp.getApp();
                    auth = fbAuth.getAuth(app);
                    db = fbFirestore.getFirestore(app);
                    activeVaultId = vaultId;
                    activeAppId = appId;
                    _lastVaultId = vaultId;
                    _lastAppId = appId;

                    MHCore.log("[MHCore] Authenticating with Firebase...", null, 3);
                    await fbAuth.signInAnonymously(auth);
                    user = auth.currentUser;
                    if (!user) throw new Error("Anonymous Auth Failed");

                    // Set isConnected here so `this.push()` can authorize during the handshake
                    isConnected = true; 

                    // THE HANDSHAKE
                    MHCore.log(`[MHCore] Fetching cloud vault state (${vaultId})...`, null, 3);
                    const docRef = fbFirestore.doc(db, 'artifacts', appId, 'public', 'data', 'vaults', vaultId);
                    const cloudSnap = await fbFirestore.getDoc(docRef);
                    const cloudData = cloudSnap.exists() ? cloudSnap.data() : null;
                    
                    // Boot up RAM state from physical storage
                    const localSyncManifest = MHCore.storage.get(`mhcore_sync_${appId}_${vaultId}`, { lastSynced: 0 });
                    memLastSynced = localSyncManifest.lastSynced;
                    _dirty = !!localSyncManifest.dirty;
                    _pendingPayload = localData || null;

                    if (!cloudData) {
                        // Scenario A: Cloud is empty. Push local data immediately.
                        MHCore.log(`[MHCore] Cloud vault empty. Claiming with local data (TS: ${Date.now()}).`, null, 2);
                        await this.push(localData || {});
                        
                    } else if (!localData || Object.keys(localData).length === 0 || this._isEmpty(localData)) {
                        // Scenario B: Local is empty (or has none of the app's data, by its isEmpty check, 1.3.10). Pull cloud data silently.
                        MHCore.log(`[MHCore] Local empty. Pulling from cloud (TS: ${cloudData.lastUpdated}).`, null, 2);
                        if (callbacks.onUpdate) callbacks.onUpdate(cloudData.payload);
                        this._markSynced(cloudData.lastUpdated, false);

                    } else if (memLastSynced) {
                        // Scenario C: Both have data, device is known and trusted.
                        if (cloudData.lastUpdated > memLastSynced && _dirty && callbacks.onConflict) {
                            // Scenario C2: this device has changes the cloud never confirmed, and the cloud moved on too.
                            return new Promise((resolve) => this._raiseConflict(cloudData, () => {
                                this._setupListener(callbacks.onUpdate);
                                this._setupNetworkListeners();
                                resolve(true);
                            }));
                        } else if (cloudData.lastUpdated > memLastSynced) {
                            MHCore.log(`[MHCore] Cloud is newer (Cloud: ${cloudData.lastUpdated} > Local: ${memLastSynced}). Pulling.`, null, 2);
                            if (callbacks.onUpdate) callbacks.onUpdate(cloudData.payload);
                            this._markSynced(cloudData.lastUpdated, false);
                        } else if (_dirty) {
                            MHCore.log(`[MHCore] Local has unsynced changes and the cloud has not moved on. Pushing.`, null, 2);
                            await this.push(localData);
                        } else {
                            MHCore.log(`[MHCore] Local is newer/equal (Cloud: ${cloudData.lastUpdated} <= Local: ${memLastSynced}). Ready to push.`, null, 3);
                        }

                    } else {
                        // Scenario D: Conflict. Local has data, Cloud has data, device is NOT trusted.
                        return new Promise((resolve) => {
                            if (callbacks.onConflict) {
                                this._raiseConflict(cloudData, () => {
                                    this._setupListener(callbacks.onUpdate);
                                    this._setupNetworkListeners();
                                    resolve(true);
                                });
                            } else {
                                MHCore.log("[MHCore] Conflict bypassed (no handler). Assuming Cloud override.", null, 2);
                                if (callbacks.onUpdate) callbacks.onUpdate(cloudData.payload);
                                this._markSynced(cloudData.lastUpdated, false);
                                this._setupListener(callbacks.onUpdate);
                                this._setupNetworkListeners();
                                resolve(true);
                            }
                        });
                    }

                    this._setupListener(callbacks.onUpdate);
                    this._setupNetworkListeners();
                    MHCore.log("[MHCore] Handshake complete. Listening for changes.", null, 3);
                    return true;

                } catch (err) {
                    // Cleanup internal variables in case the handshake fails after auth
                    isConnected = false; 
                    user = null;
                    activeVaultId = null;
                    activeAppId = null;

                    MHCore.log(`[MHCore] Sync Connection Error: ${err.message}`, null, 0);
                    if (callbacks.onError) callbacks.onError(err);
                    return false;
                }
            },

            /**
             * Pushes the current application state to the active Cloud Vault.
             * @param {object} payload - The complete JSON state of the application.
             * @param {boolean} forceOverwrite - Optional flag to bypass timestamp safety blocks.
             * @returns {Promise<boolean>} True if the push was successful.
             */
            push: function(payload, forceOverwrite = false) {
                // 1.3.11: upload exactly what the device's own JSON storage would keep. Firestore refuses any undefined
                // value ("Unsupported field value: undefined") and the whole upload with it; seen in Flow, where an
                // optional field left undefined stopped every upload while the app still showed it was connected.
                payload = MHCore.sync._cleanPayload(payload);
                _refused = false;
                if (!isConnected || !user || !activeVaultId || !activeAppId) {
                    // Not connected, for example the app opened offline and connect failed: remember the change, so
                    // the next connect asks before taking a newer cloud copy, or sends it if the cloud has not moved (1.3.9).
                    if (_lastAppId && _lastVaultId) {
                        _pendingPayload = payload;
                        this._setDirty(true);
                    }
                    return Promise.resolve(false);
                }
                _pendingPayload = payload;
                const seq = ++_pushSeq;
                this._setDirty(true);
                // One upload at a time, in order, so two quick pushes never race each other's check.
                const run = _pushChain.then(() => this._pushNow(payload, forceOverwrite, seq));
                _pushChain = run.catch(() => {});
                return run;
            },

            /**
             * @private
             * The upload itself: one Firestore transaction that reads the vault on the server, checks it has
             * not moved on, and writes. Unlike a plain write, a transaction is never queued offline to land
             * later with an old timestamp; it fails, the device stays dirty, and the upload is retried when
             * the network comes back (1.3.8). The device is marked synced only after the server confirms.
             */
            _pushNow: async function(payload, forceOverwrite, seq) {
                if (!isConnected || !activeVaultId || !activeAppId) return false;
                const docRef = fbFirestore.doc(db, 'artifacts', activeAppId, 'public', 'data', 'vaults', activeVaultId);
                let staleCloud = null;
                let emptyOverCloud = null;
                try {
                    const pushTime = await fbFirestore.runTransaction(db, async (tx) => {
                        staleCloud = null;
                        emptyOverCloud = null;
                        const snap = await tx.get(docRef);
                        const cloudData = snap.exists() ? snap.data() : null;
                        const cloudTime = cloudData ? (cloudData.lastUpdated || 0) : 0;
                        if (cloudTime > memLastSynced && !forceOverwrite) {
                            staleCloud = cloudData;
                            throw new Error("PUSH_BLOCKED_STALE_STATE");
                        }
                        // 1.3.10: never replace a cloud copy that has the app's data with one that has none, unless the
                        // user chose to (forceOverwrite, from the conflict choice). Seen in Fonsai: a reset device uploaded
                        // its empty state and every other device then took it.
                        if (!forceOverwrite && cloudData && this._isEmpty(payload) && !this._isEmpty(cloudData.payload, true)) {
                            emptyOverCloud = cloudData;
                            throw new Error("PUSH_BLOCKED_EMPTY");
                        }
                        // Strictly later than anything this device or the cloud has seen, despite clock drift
                        const t = Math.max(Date.now(), memLastSynced + 1, cloudTime + 1);
                        _ownPushTimes.push(t);
                        if (_ownPushTimes.length > 20) _ownPushTimes.shift();
                        // A true total-state replacement (no merge), so deleted nested items stay deleted.
                        tx.set(docRef, { payload: payload, lastUpdated: t, device: navigator.userAgent });
                        return t;
                    });
                    // Still dirty if a newer push is waiting behind this one
                    this._markSynced(pushTime, seq !== _pushSeq);
                    MHCore.sync.lastError = null;
                    MHCore.log(`[MHCore] Pushed state to vault: ${activeVaultId} (TS: ${pushTime})`, null, 2);
                    // Optional (1.3.8): lets the app clear a "sync problem" state after a retried upload
                    if (_callbacks.onSynced) _callbacks.onSynced(pushTime);
                    return true;
                } catch (err) {
                    if (emptyOverCloud) {
                        MHCore.log(`[MHCore] Push held: this copy is empty and the cloud's is not (cloud TS: ${emptyOverCloud.lastUpdated}).`, null, 0);
                        if (_callbacks.onConflict) {
                            this._raiseConflict(emptyOverCloud);
                        } else {
                            this.disconnect();
                            if (_onError) _onError(new Error("PUSH_BLOCKED_EMPTY"));
                        }
                        return false;
                    }
                    if (staleCloud) {
                        MHCore.log(`[MHCore] Push blocked! Cloud has newer data (${staleCloud.lastUpdated} > ${memLastSynced}).`, null, 0);
                        if (_callbacks.onConflict) {
                            this._raiseConflict(staleCloud);
                        } else {
                            this.disconnect();
                            if (_onError) _onError(new Error("PUSH_BLOCKED_STALE_STATE"));
                        }
                        return false;
                    }
                    if (MHCore.sync._isRefusal(err)) {
                        // 1.3.11: the data itself was refused (for example a list inside a list, or over the 1 MB limit).
                        // Retrying cannot help: keep the change (still dirty), stop retrying it, and tell the app.
                        _refused = true;
                        MHCore.sync.lastError = err.message;
                        MHCore.log(`[MHCore] Push refused by the server: ${err.message}. Not retried until the app pushes again.`, null, 0);
                        if (_onError) { const e = new Error("PUSH_REFUSED"); e.detail = err.message; e.code = err.code; _onError(e); }
                        return false;
                    }
                    MHCore.log(`[MHCore] Sync Push Error: ${err.message}. Kept for retry.`, null, 0);
                    if (!this._isReconnecting) this.reconnectNetwork('failed_push');
                    return false;
                }
            },

            /**
             * @private
             * Asks the app's onConflict handler which copy to keep: this device's latest state or the cloud's.
             * Used on a first join (Scenario D), and since 1.3.8 whenever newer cloud data meets unsynced
             * local changes. `after` runs once the choice is applied.
             */
            _raiseConflict: function(cloudData, after) {
                if (_conflictOpen) return;
                _conflictOpen = true;
                MHCore.log(`[MHCore] Sync Conflict Detected! (Cloud TS: ${cloudData.lastUpdated})`, null, 0);
                _callbacks.onConflict(cloudData.lastUpdated, async (decision) => {
                    _conflictOpen = false;
                    if (decision === 'local') {
                        MHCore.log("[MHCore] User resolved conflict: Pushing Local.", null, 2);
                        await this.push(_pendingPayload || {}, true);
                    } else if (decision === 'cloud') {
                        MHCore.log(`[MHCore] User resolved conflict: Pulling Cloud (TS: ${cloudData.lastUpdated}).`, null, 2);
                        if (_callbacks.onUpdate) _callbacks.onUpdate(cloudData.payload);
                        this._markSynced(cloudData.lastUpdated, false);
                    }
                    if (after) after();
                });
            },

            /**
             * @private
             * The app's isEmpty check (1.3.10), or false when it has none or it throws. `fallback` is the answer when
             * the check throws: a faulty check never holds an upload back.
             */
            _cleanPayload: function(payload) {
                if (payload === undefined || payload === null) return {};
                return JSON.parse(JSON.stringify(payload));
            },

            /**
             * @private
             * True when Firestore refused the data itself rather than the connection failing (1.3.11): invalid data is
             * reported as 'invalid-argument', also thrown before any network call; an oversized document likewise.
             */
            _isRefusal: function(err) {
                const code = String(err?.code ?? '');
                const msg = String(err?.message ?? '');
                return code === 'invalid-argument' || code === 'firestore/invalid-argument' || /invalid data|Unsupported field value|exceeds the maximum allowed size|Nested arrays are not supported/i.test(msg);
            },

            /** Message of the last upload the server refused (1.3.11), or null. Cleared by the next successful upload. */
            lastError: null,

            _isEmpty: function(payload, fallback = false) {
                if (!_callbacks || typeof _callbacks.isEmpty !== 'function') return false;
                try { return !!_callbacks.isEmpty(payload); } catch (e) { return fallback; }
            },

            /**
             * @private
             * Retries the latest unsynced state once the network is back (nothing happens when nothing is waiting).
             */
            _retryPending: function(source) {
                if (!isConnected || !_dirty || !_pendingPayload || _conflictOpen || _refused) return;
                MHCore.log(`[MHCore] Retrying unsynced changes (${source}).`, null, 2);
                this.push(_pendingPayload);
            },

            /**
             * Disconnects the active sync listener, clears active state, and removes
             * the local trust manifest. Removing the manifest guarantees that if sync is 
             * toggled back on later, any drift between local and cloud will safely trigger 
             * the Conflict Resolution prompt instead of silently overwriting data.
             */
            disconnect: function() {
                if (unsubscribeSnapshot) unsubscribeSnapshot();
                if (this._watchdogTimer) {
                    clearInterval(this._watchdogTimer);
                    this._watchdogTimer = null;
                }
                
                // Wipe trust manifest to force a fresh handshake if re-enabled
                if (activeAppId && activeVaultId) {
                    localStorage.removeItem(`mhcore_sync_${activeAppId}_${activeVaultId}`);
                }
                
                isConnected = false;
                user = null;
                activeVaultId = null;
                activeAppId = null;
                memLastSynced = 0; // Wipe RAM state
                _dirty = false;
                _pendingPayload = null;
                _conflictOpen = false;
                _ownPushTimes = [];
                _refused = false;
                MHCore.sync.lastError = null;
                _lastAppId = null;
                _lastVaultId = null;
                MHCore.log("[MHCore] Sync disconnected and trust manifest cleared.", null, 2);
            },

            /**
             * @private
             * Records the exact timestamp of the last successful sync to prevent infinite loops
             * when the snapshot listener fires.
             * @param {number} timestamp - The exact lastUpdated timestamp from the synced payload
             */
            _markSynced: function(timestamp, dirty) {
                memLastSynced = timestamp || Date.now();
                if (dirty !== undefined) _dirty = dirty;
                MHCore.storage.set(`mhcore_sync_${activeAppId}_${activeVaultId}`, { lastSynced: memLastSynced, dirty: _dirty });
            },

            /** @private Records whether this device has changes the cloud has not confirmed (1.3.8). */
            _setDirty: function(dirty) {
                _dirty = dirty;
                // Also before a connect has succeeded (1.3.9): the vault last asked for, keeping its lastSynced as stored
                const appId = activeAppId || _lastAppId, vaultId = activeVaultId || _lastVaultId;
                if (!appId || !vaultId) return;
                const key = `mhcore_sync_${appId}_${vaultId}`;
                const manifest = MHCore.storage.get(key, { lastSynced: 0 });
                MHCore.storage.set(key, { lastSynced: manifest.lastSynced || 0, dirty: _dirty });
            },

            /**
             * @private
             * Attaches the Firestore onSnapshot listener to the active vault.
             * @param {function} onUpdateCallback - Function to call when new cloud data arrives.
             */
            _setupListener: function(onUpdateCallback) {
                if (unsubscribeSnapshot) unsubscribeSnapshot();
                const docRef = fbFirestore.doc(db, 'artifacts', activeAppId, 'public', 'data', 'vaults', activeVaultId);
                
                unsubscribeSnapshot = fbFirestore.onSnapshot(docRef, (docSnap) => {
                    if (docSnap.exists()) {
                        const data = docSnap.data();
                        
                        MHCore.log(`[MHCore] Snapshot Fired. Cloud: ${data.lastUpdated} | RAM: ${memLastSynced}`, null, 3);

                        // Use isolated RAM state, NOT localStorage, to prevent multi-tab crosstalk.
                        if (_ownPushTimes.includes(data.lastUpdated)) {
                            // This device's own upload coming back (the server confirmed it even if the reply was lost)
                            if (data.lastUpdated > memLastSynced) this._markSynced(data.lastUpdated);
                        } else if (data.lastUpdated > memLastSynced && _dirty && _callbacks.onConflict) {
                            // Another device moved on while this one has unconfirmed changes: ask, don't overwrite (1.3.8)
                            this._raiseConflict(data);
                        } else if (data.lastUpdated > memLastSynced) {
                            MHCore.log(`[MHCore] Remote update received (TS: ${data.lastUpdated}).`, null, 2);
                            this._markSynced(data.lastUpdated, false);
                            if (onUpdateCallback) onUpdateCallback(data.payload);
                        } else {
                            MHCore.log(`[MHCore] Remote update ignored (Cloud ${data.lastUpdated} <= RAM ${memLastSynced}).`, null, 3);
                        }
                    }
                }, (err) => {
                    MHCore.log(`[MHCore] Listener Error: ${err.message}`, null, 0);
                });
            },

            _networkListenersAttached: false,
            _isReconnecting: false,
            _lastReconnectStart: 0,
            _watchdogTimer: null,

            /**
             * Safely tears down and reconstructs the Firestore network connection.
             * Used to recover from silent connection drops and OS wake events.
             * @param {string} source - The event that triggered the reconnection.
             */
            reconnectNetwork: async function(source) {
                if (!isConnected || !db) return;
                MHCore.log(`[MHCore] OS Event: ${source}. Verifying network...`, null, 2);
                
                if (MHCore.sync._isReconnecting) {
                    // Prevent permanent freeze if a previous disableNetwork hung indefinitely
                    if (Date.now() - MHCore.sync._lastReconnectStart < 30000) {
                        MHCore.log(`[MHCore] Wake aborted: Reconnection already in progress.`, null, 2);
                        return;
                    }
                    MHCore.log(`[MHCore] Overriding hung network recovery lock.`, null, 2);
                }
                
                MHCore.sync._isReconnecting = true;
                MHCore.sync._lastReconnectStart = Date.now();
                
                setTimeout(async () => {
                    if (!navigator.onLine) {
                        MHCore.log(`[MHCore] Wake aborted: navigator.onLine is false`, null, 2);
                        MHCore.sync._isReconnecting = false;
                        return;
                    }

                    // Physical DNS Pre-Check: Prevents falsely declaring success when WiFi is connected but internet is dead
                    try {
                        const controller = new AbortController();
                        const timeoutId = setTimeout(() => controller.abort(), 3000); 
                        await fetch(`https://raw.githubusercontent.com/mphodges/itch-releases/main/release/flow.json?t=${Date.now()}`, {
                            method: 'HEAD', mode: 'no-cors', signal: controller.signal
                        });
                        clearTimeout(timeoutId);
                    } catch (e) {
                        MHCore.log(`[MHCore] Network reset paused: DNS/Internet physically unreachable.`, null, 2);
                        MHCore.sync._isReconnecting = false;
                        return; // Firebase will natively retry when the physical route restores
                    }

                    MHCore.log("[MHCore] Executing Firestore network reset...", null, 2);
                    
                    // 1. Safely disable with a Promise timeout race so it CANNOT hang forever
                    try {
                        const disablePromise = fbFirestore.disableNetwork(db);
                        const timeoutPromise = new Promise((_, rej) => setTimeout(() => rej(new Error("disableNetwork timeout")), 3000));
                        await Promise.race([disablePromise, timeoutPromise]);
                    } catch (e) {
                        MHCore.log(`[MHCore] Network disable warning: ${e.message}`, null, 2);
                    }

                    // 2. Aggressively re-enable with progressive backoff and Promise timeouts
                    let retries = 0;
                    const maxRetries = 10; // Try for approx 60 seconds total
                    
                    while (retries < maxRetries) {
                        try {
                            const enablePromise = fbFirestore.enableNetwork(db);
                            const timeoutPromise = new Promise((_, rej) => setTimeout(() => rej(new Error("enableNetwork timeout")), 5000));
                            await Promise.race([enablePromise, timeoutPromise]);
                            
                            MHCore.log("[MHCore] Network recovery success. Connection re-enabled.", null, 2);
                            MHCore.sync._retryPending('network_recovered');
                            break; // Success!
                        } catch (e) {
                            retries++;
                            const backoff = Math.min(2000 * retries, 10000); // 2s, 4s, 6s, 8s, 10s...
                            MHCore.log(`[MHCore] Network recovery error: ${e.message}. Retry ${retries}/${maxRetries} in ${backoff/1000}s`, null, 2);
                            if (retries < maxRetries) {
                                await new Promise(r => setTimeout(r, backoff));
                            } else {
                                MHCore.log("[MHCore] Network recovery attempts exhausted. Yielding to Firebase native reconnect.", null, 0);
                            }
                        }
                    }
                    
                    MHCore.sync._isReconnecting = false;
                }, 1500);
            },

            /**
             * @private
             * Hooks into native OS events AND starts a Dashboard Watchdog timer.
             */
            _setupNetworkListeners: function() {
                if (this._networkListenersAttached) return;
                this._networkListenersAttached = true;

                // Fires when the OS network hardware confirms a connection
                window.addEventListener('online', () => this.reconnectNetwork('online'));
                
                // Fires when dismissing the OS notification shade / control center
                window.addEventListener('focus', () => this.reconnectNetwork('focus'));

                // Fires when the screen unlocks or app returns from background (Web Standard)
                document.addEventListener('visibilitychange', () => {
                    if (document.visibilityState === 'visible') this.reconnectNetwork('visibilitychange');
                });

                // Fires when returning from background (Cordova/Capacitor Native Standard)
                document.addEventListener('resume', () => this.reconnectNetwork('resume'), false);

                // Start the active idle watchdog
                this._startWatchdog();
            },

            /**
             * @private
             * Active Dashboard Watchdog.
             * Fires a tiny ping every 45s to keep the carrier NAT connection hot.
             * If the ping fails, we know the carrier silently dropped us, and we force a reconnect.
             */
            _startWatchdog: function() {
                if (this._watchdogTimer) clearInterval(this._watchdogTimer);
                
                this._watchdogTimer = setInterval(async () => {
                    if (!isConnected || !navigator.onLine || MHCore.sync._isReconnecting) return;
                    
                    try {
                        const controller = new AbortController();
                        const timeoutId = setTimeout(() => controller.abort(), 5000); 
                        
                        // Tiny HEAD request to test if the internet route actually exists
                        await fetch(`https://raw.githubusercontent.com/mphodges/itch-releases/main/release/flow.json?t=${Date.now()}`, {
                            method: 'HEAD',
                            mode: 'no-cors', // Bypasses CORS blocks, we just care if the TCP handshake works
                            signal: controller.signal
                        });
                        
                        clearTimeout(timeoutId);
                        // Deliberately hidden from Verbosity 2 to prevent spamming the log screen
                        this._retryPending('watchdog');
                    } catch (e) {
                        MHCore.log(`[MHCore] Watchdog detected dead connection (${e.name}). Triggering recovery...`, null, 0);
                        this.reconnectNetwork('watchdog_timeout');
                    }
                }, 45000); // Check every 45 seconds
            }
        },

        // ====================================================================
        // 3. UPDATE CHECKER
        // ====================================================================
        
        /**
         * Polls the GitHub release manifest to check if a newer APK version is available.
         * Only executes in APK environments (bypassed on web).
         * @param {string} appName - The GitHub project name (e.g., 'karta').
         * @param {string} currentVersion - The running version string (e.g., '1.12.0').
         * @param {object} callbacks - Contains `onUpdateAvailable(url, notes, version, skipFunc)`.
         */
        checkForUpdates: async function(appName, currentVersion, callbacks) {
            if (!this.isApk()) {
                this.log(`[MHCore] Update check bypassed (Not an APK environment)`, null, 1);
                return;
            }

            try {
                const manifestUrl = `https://raw.githubusercontent.com/mphodges/itch-releases/main/release/${appName}.json?t=${Date.now()}`;
                const response = await fetch(manifestUrl);
                
                if (!response.ok) throw new Error(`HTTP error! status: ${response.status}`);
                const data = await response.json();
                
                const skipKey = `${appName}-skipped-version`;
                const skippedVersion = this.storage.get(skipKey, null);

                // Compare semantic versions (e.g. 0.9.92 > 0.9.91) instead of basic string inequality
                const isNewer = data.version && data.version.localeCompare(currentVersion, undefined, { numeric: true, sensitivity: 'base' }) > 0;

                if (isNewer && data.version !== skippedVersion) {
                    this.log(`[MHCore] Update available: ${currentVersion} -> ${data.version}`, null, 1);
                    
                    if (callbacks && typeof callbacks.onUpdateAvailable === 'function') {
                        const skipFunc = () => this.storage.set(skipKey, data.version);
                        callbacks.onUpdateAvailable(data.url, data.notes, data.version, skipFunc);
                    }
                } else {
                    this.log(`[MHCore] App is up to date (${currentVersion}) or update skipped.`, null, 1);
                }
            } catch (err) {
                this.log(`[MHCore] Failed to check for updates: ${err.message}`, null, 0);
            }
        },

        // ====================================================================
        // 4. EXTERNAL LINKS
        // ====================================================================
        
        /**
         * Safely opens an external URL, adapting to the Cordova/Capacitor environment.
         * @param {string} url - The external URL to open.
         */
        openLink: function(url) {
            if (window.cordova) {
                window.open(url, '_system'); // Breaks out of the Cordova WebView
            } else {
                window.open(url, '_blank');  // Standard web tab
            }
        },

        // ====================================================================
        // 5. CONFIG / DATA EXPORT
        // ====================================================================
        
        /**
         * Exports a JSON object to a file, utilizing a 4-step fallback waterfall 
         * to guarantee delivery regardless of device or WebView restrictions.
         * @param {string} filename - Suggested name for the exported file.
         * @param {object} dataObject - The JSON data to serialize and export.
         * @returns {Promise<boolean>} True if the export successfully resolved.
         */
        exportData: async function(filename, dataObject) {
            try {
                const dataStr = JSON.stringify(dataObject, null, 2);

                // STEP 1: Modern Web File System API (Desktop Chrome/Edge)
                if (window.showSaveFilePicker && !this.isCanvas() && !this.isApk()) {
                    try {
                        const handle = await window.showSaveFilePicker({
                            suggestedName: filename,
                            types: [{ description: 'JSON File', accept: {'application/json': ['.json']} }]
                        });
                        const writable = await handle.createWritable();
                        await writable.write(dataStr);
                        await writable.close();
                        this.log(`[MHCore] Exported via native OS picker to ${handle.name}`, null, 1);
                        return true;
                    } catch (err) {
                        if (err.name !== 'AbortError') throw err; 
                        return false; 
                    }
                }

                // STEP 2: Capacitor Native Plugins (Android/iOS APKs)
                if (window.Capacitor && window.Capacitor.Plugins.Filesystem && window.Capacitor.Plugins.Share) {
                    try {
                        const { Filesystem, Share } = window.Capacitor.Plugins;
                        const writeResult = await Filesystem.writeFile({
                            path: filename, data: dataStr, directory: 'CACHE', encoding: 'utf8'
                        });
                        await Share.share({ title: 'Export ' + filename, url: writeResult.uri, dialogTitle: 'Save Export' });
                        this.log(`[MHCore] Exported via Capacitor Share: ${writeResult.uri}`, null, 1);
                        return true;
                    } catch (err) {
                        this.log(`[MHCore] Capacitor File/Share failed: ${err.message}`, null, 0);
                    }
                }

                // STEP 3: Web Share API (Mobile Web Browsers)
                try {
                    if (navigator.share) {
                        const file = new File([dataStr], filename, { type: 'application/json' });
                        if (navigator.canShare && navigator.canShare({ files: [file] })) {
                            await navigator.share({ files: [file], title: filename });
                            this.log(`[MHCore] Exported via native Web Share API (File)`, null, 1);
                            return true;
                        } else if (navigator.canShare && navigator.canShare({ text: dataStr })) {
                            await navigator.share({ title: filename, text: dataStr });
                            this.log(`[MHCore] Exported via native Web Share API (Text)`, null, 1);
                            return true;
                        }
                    }
                } catch (err) {
                    if (err.name === 'AbortError') return false; 
                    this.log(`[MHCore] Web Share failed: ${err.message}`, null, 0);
                }

                // STEP 4: Universal Fallback (Clipboard or <a> tag)
                if (this.isApk()) {
                    try {
                        await navigator.clipboard.writeText(dataStr);
                        this.log(`[MHCore] Exported via clipboard fallback (APK detected)`, null, 1);
                        alert(`File download requires Capacitor plugins to be bundled.\n\nYour export data has been copied to your clipboard instead.`);
                        return true;
                    } catch (e) {
                        alert("Export failed in this environment. Unable to access clipboard.");
                        return false;
                    }
                }

                const blob = new Blob([dataStr], { type: 'application/json' });
                const url = URL.createObjectURL(blob);
                const a = document.createElement('a');
                a.href = url;
                a.download = filename;
                document.body.appendChild(a);
                a.click();
                setTimeout(() => { document.body.removeChild(a); URL.revokeObjectURL(url); }, 0);
                
                this.log(`[MHCore] Exported data via standard web download to ${filename}`, null, 1);
                return true;
            } catch (err) {
                this.log(`[MHCore] Export failed: ${err.message}`, null, 0);
                console.error("Export Error:", err);
                return false;
            }
        },

        // ====================================================================
        // 6. CONFIG / DATA IMPORT
        // ====================================================================
        
        /**
         * Triggers an OS file picker dialog, parses the selected JSON file, 
         * and returns the resulting object.
         * @returns {Promise<object>} The parsed JSON data.
         */
        importData: async function() {
            return new Promise(async (resolve, reject) => {
                
                // 1. Try Modern Web File System API (Desktop Chrome/Edge)
                if (window.showOpenFilePicker && !this.isCanvas() && !this.isApk()) {
                    try {
                        const [handle] = await window.showOpenFilePicker({
                            types: [{ description: 'JSON File', accept: {'application/json': ['.json']} }],
                            multiple: false
                        });
                        const file = await handle.getFile();
                        const text = await file.text();
                        this.log(`[MHCore] Imported via native OS picker: ${file.name}`, null, 1);
                        return resolve(JSON.parse(text));
                    } catch (err) {
                        if (err.name === 'AbortError') return reject(new Error("User cancelled"));
                    }
                }

                // 2. Universal Fallback (Works magically in WebViews, Cordova, and Itch.io)
                const input = document.createElement('input');
                input.type = 'file';
                input.accept = '.json,application/json';
                
                input.onchange = (e) => {
                    const file = e.target.files[0];
                    if (!file) return reject(new Error("No file selected"));
                    
                    const reader = new FileReader();
                    reader.onload = (e) => {
                        try {
                            const parsed = JSON.parse(e.target.result);
                            this.log(`[MHCore] Successfully imported data from ${file.name}`, null, 1);
                            resolve(parsed);
                        } catch (err) {
                            this.log(`[MHCore] Failed to parse JSON from ${file.name}`, null, 0);
                            reject(new Error("Invalid JSON file"));
                        }
                    };
                    reader.onerror = () => reject(new Error("Failed to read file"));
                    reader.readAsText(file);
                };
                
                input.click(); 
            });
        },

        // ====================================================================
        // 7. SAFE LOCAL STORAGE
        // ====================================================================
        
        storage: {
            /**
             * Safely retrieves and parses JSON from localStorage.
             * @param {string} key - The localStorage key.
             * @param {any} defaultValue - Fallback value if key doesn't exist or storage throws.
             * @returns {any} The parsed value or defaultValue.
             */
            get: function(key, defaultValue = null) {
                try {
                    const item = localStorage.getItem(key);
                    return item ? JSON.parse(item) : defaultValue;
                } catch (e) {
                    MHCore.log(`[MHCore] Storage GET failed for ${key} (Likely Incognito Mode)`, null, 0);
                    return defaultValue;
                }
            },
            
            /**
             * Safely stringifies and sets a value in localStorage.
             * Prevents the app from crashing if storage is full or disabled (e.g., iOS Safari Private).
             * @param {string} key - The localStorage key.
             * @param {any} value - The value to store.
             */
            set: function(key, value) {
                try {
                    localStorage.setItem(key, JSON.stringify(value));
                } catch (e) {
                    MHCore.log(`[MHCore] Storage SET failed for ${key} (Quota exceeded or Incognito)`, null, 0);
                }
            }
        },

        // ====================================================================
        // 8. BACKUPS (GFS / Time Machine Architecture)
        // ====================================================================

        backups: {
            _intervals: {},
            // Guards against a read-check-write race in _performBackup: if two
            // calls for the same appId overlap (e.g. startAutoBackup firing its
            // immediate call again from a quick app restart/WebView reload
            // while a previous call is still awaiting getStateFn/compression),
            // both would read the manifest before either writes back, both
            // conclude a "recent" snapshot is needed, and both write one --
            // producing duplicate backups with the identical timestamp. Fixed
            // 2026-07-06: a call bails out immediately if another is already
            // in flight for the same appId, rather than racing it.
            _backupLocks: {},
            _manifestKey: (appId) => `mhcore_backups_manifest_${appId}`,
            _dataKey: (appId, id) => `mhcore_backup_data_${appId}_${id}`,

            _loadLZ: async function() {
                if (window.LZString) return;
                const loadScript = (src) => new Promise((resolve, reject) => {
                    const script = document.createElement('script');
                    script.src = src; script.onload = resolve; script.onerror = reject;
                    document.head.appendChild(script);
                });
                try {
                    await loadScript("assets/js/lz-string.min.js");
                } catch (e) {
                    try {
                        await loadScript("https://cdnjs.cloudflare.com/ajax/libs/lz-string/1.5.0/lz-string.min.js");
                    } catch (err) {
                        throw new Error("No LZ-String library found (Local or CDN)");
                    }
                }
            },

            startAutoBackup: function(appId, options) {
                if (this._intervals[appId]) clearInterval(this._intervals[appId]);
                
                const intervalMs = (options.intervalMinutes || 10) * 60 * 1000;
                
                this._intervals[appId] = setInterval(async () => {
                    await this._performBackup(appId, options);
                }, intervalMs);

                MHCore.log(`[MHCore] Auto-backup engine started for '${appId}'. Heartbeat configured at ${options.intervalMinutes}m.`, null, 2);
                this._performBackup(appId, options); 
            },

            stopAutoBackup: function(appId) {
                if (this._intervals[appId]) {
                    clearInterval(this._intervals[appId]);
                    delete this._intervals[appId];
                    MHCore.log(`[MHCore] Backups stopped for '${appId}'.`, null, 2);
                }
            },

            createManualBackup: async function(appId, options) {
                const manifest = MHCore.storage.get(this._manifestKey(appId), { recent: [], hourly: [], daily: [], manual: [] });
                if (!manifest.manual) manifest.manual = []; 

                const now = Date.now();
                const rawState = await options.getStateFn(); // Added await for async states
                if (!rawState) return false;

                let payload = JSON.stringify(rawState);
                let isCompressed = false;

                if (options.useCompression) {
                    try {
                        await this._loadLZ();
                        payload = window.LZString.compressToUTF16(payload);
                        isCompressed = true;
                    } catch (err) {
                        MHCore.log(`[MHCore] Compression failed: ${err.message}`, null, 0);
                    }
                }

                const backupId = `manual_${now}`;
                const meta = { id: backupId, timestamp: now, type: 'manual', compressed: isCompressed, sizeBytes: payload.length };

                try {
                    localStorage.setItem(this._dataKey(appId, backupId), payload);
                } catch (e) {
                    MHCore.log(`[MHCore] Manual backup failed: Quota exceeded.`, null, 0);
                    return false;
                }

                manifest.manual.unshift(meta);
                MHCore.storage.set(this._manifestKey(appId), manifest);
                MHCore.log(`[MHCore] Created manual backup: ${backupId}`, null, 2);
                return true;
            },

            delete: function(appId, backupId) {
                const manifest = MHCore.storage.get(this._manifestKey(appId), { recent: [], hourly: [], daily: [], manual: [] });
                const filterOut = (list) => list.filter(b => b.id !== backupId);
                
                manifest.recent = filterOut(manifest.recent || []);
                manifest.hourly = filterOut(manifest.hourly || []);
                manifest.daily = filterOut(manifest.daily || []);
                manifest.manual = filterOut(manifest.manual || []);
                
                localStorage.removeItem(this._dataKey(appId, backupId));
                MHCore.storage.set(this._manifestKey(appId), manifest);
                MHCore.log(`[MHCore] Deleted backup: ${backupId}`, null, 2);
            },

            _performBackup: async function(appId, options) {
                // See _backupLocks comment above: bail out rather than race an
                // already-in-flight call for this same appId.
                if (this._backupLocks[appId]) {
                    MHCore.log(`[MHCore] Backup already in progress for '${appId}', skipping overlapping call.`, null, 3);
                    return;
                }
                this._backupLocks[appId] = true;
                try {
                    await this._performBackupLocked(appId, options);
                } finally {
                    delete this._backupLocks[appId];
                }
            },

            // Original _performBackup body, now only ever run one-at-a-time per
            // appId (see the lock wrapper above) -- unchanged otherwise.
            _performBackupLocked: async function(appId, options) {
                // Ensure legacy states map safely to the new GFS schema
                const manifest = MHCore.storage.get(this._manifestKey(appId), { recent: [], hourly: [], daily: [], manual: [] });
                if (!manifest.recent) manifest.recent = [];

                const schedule = options.schedule || { recent: 6, hourly: 24, daily: 7 };
                const now = Date.now();
                const d = new Date(now);
                
                const currentHour = d.getHours();
                const currentDate = d.toDateString(); 
                const current10MinBlock = Math.floor(d.getMinutes() / 10);

                MHCore.log(`[MHCore] Backup heartbeat received. Evaluating schedule payload...`, null, 3);

                let needsRecent = false;
                let needsHourly = false;
                let needsDaily = false;

                // 1. Evaluate Generation Requirements — checked against ALL
                // automated entries (recent+hourly+daily combined), not just
                // manifest.hourly[0]/manifest.daily[0]. The GC sweep at the
                // end of this function (step 3) re-buckets every backup
                // under 1hr old into `recent` purely by age, regardless of
                // which need it originally satisfied — that leaves
                // manifest.hourly/manifest.daily genuinely empty for the
                // entire first hour after any backup. Reading only the
                // per-tier array's own [0] made needsHourly/needsDaily
                // re-trigger on every single call within that first hour
                // (every 10-minute interval tick, and every page load/mount),
                // each producing a fresh duplicate hourly/daily entry even
                // though a functionally-recent one already existed moments
                // earlier — the cluster of near-identical-timestamp entries
                // right at "now" a user could see in the Backup Timeline.
                // Fixed 2026-08-08: search the full pool for the most recent
                // entry that already satisfies each tier's own window,
                // wherever the GC sweep currently has it bucketed.
                const allAutomatedExisting = [...manifest.recent, ...manifest.hourly, ...manifest.daily];

                const lastDaily = allAutomatedExisting
                    .filter(b => new Date(b.timestamp).toDateString() === currentDate)
                    .sort((a, b) => b.timestamp - a.timestamp)[0];
                if (!lastDaily) needsDaily = true;

                const lastHourly = allAutomatedExisting
                    .filter(b => new Date(b.timestamp).getHours() === currentHour && new Date(b.timestamp).toDateString() === currentDate)
                    .sort((a, b) => b.timestamp - a.timestamp)[0];
                if (!lastHourly) needsHourly = true;

                const lastRecent = manifest.recent[0];
                if (!lastRecent || Math.floor(new Date(lastRecent.timestamp).getMinutes() / 10) !== current10MinBlock || new Date(lastRecent.timestamp).getHours() !== currentHour) needsRecent = true;

                // 2. Generate Physical Payload
                if (needsRecent || needsHourly || needsDaily) {
                    const rawState = await options.getStateFn(); // Added await for async states
                    if (!rawState) {
                        MHCore.log("[MHCore] App returned empty state, aborting save.", null, 0);
                        return;
                    }

                    let payload = JSON.stringify(rawState);
                    let isCompressed = false;
                    if (options.useCompression) {
                        try {
                            await this._loadLZ();
                            payload = window.LZString.compressToUTF16(payload);
                            isCompressed = true;
                        } catch (err) {
                            MHCore.log(`[MHCore] Compression failed, falling back to raw JSON: ${err.message}`, null, 0);
                        }
                    }

                    const sizeBytes = payload.length;

                    const saveSnapshot = (type) => {
                        const backupId = `${type}_${now}`;
                        const meta = { id: backupId, timestamp: now, type, compressed: isCompressed, sizeBytes };
                        try {
                            localStorage.setItem(this._dataKey(appId, backupId), payload);
                            manifest[type].unshift(meta);
                            MHCore.log(`[MHCore] Created new snapshot: [${type.toUpperCase()}] ${backupId}`, null, 2);
                        } catch (e) {
                            MHCore.log(`[MHCore] Quota exceeded. Failed to save ${type} snapshot.`, null, 0);
                        }
                    };

                    if (needsDaily) saveSnapshot('daily');
                    if (needsHourly) saveSnapshot('hourly');
                    if (needsRecent) saveSnapshot('recent');
                } else {
                    MHCore.log("[MHCore] Schedule satisfied. Skipping snapshot generation.", null, 3);
                }

                // 3. Dynamic GC & Tier Promotion Sweep (The Time Machine)
                const hr1 = 60 * 60 * 1000;
                const day1 = 24 * hr1;
                const day7 = 7 * day1;

                // Flatten, sort, and re-bucket based strictly on age
                const allAutomated = [...manifest.recent, ...manifest.hourly, ...manifest.daily].sort((a, b) => b.timestamp - a.timestamp);
                
                manifest.recent = [];
                manifest.hourly = [];
                manifest.daily = [];

                for (const b of allAutomated) {
                    const age = now - b.timestamp;
                    let kept = false;

                    // STRICT NESTING: Age brackets must trap the payload before checking capacity
                    if (age <= hr1) {
                        if (manifest.recent.length < schedule.recent) {
                            b.type = 'recent';
                            manifest.recent.push(b);
                            kept = true;
                        }
                    } else if (age <= day1) {
                        if (manifest.hourly.length < schedule.hourly) {
                            // Keep one per hour block dynamically
                            const bHour = new Date(b.timestamp).getHours();
                            const bDate = new Date(b.timestamp).toDateString();
                            if (!manifest.hourly.some(h => new Date(h.timestamp).getHours() === bHour && new Date(h.timestamp).toDateString() === bDate)) {
                                b.type = 'hourly';
                                manifest.hourly.push(b);
                                kept = true;
                            }
                        }
                    } else if (age <= day7) {
                        if (manifest.daily.length < schedule.daily) {
                            // Keep one per day block dynamically
                            const bDate = new Date(b.timestamp).toDateString();
                            if (!manifest.daily.some(d => new Date(d.timestamp).toDateString() === bDate)) {
                                b.type = 'daily';
                                manifest.daily.push(b);
                                kept = true;
                            }
                        }
                    }

                    if (!kept) {
                        localStorage.removeItem(this._dataKey(appId, b.id));
                        MHCore.log(`[MHCore] GC Sweep: Pruned expired or excess snapshot ${b.id}`, null, 2);
                    }
                }

                MHCore.storage.set(this._manifestKey(appId), manifest);
            },

            list: function(appId) {
                const manifest = MHCore.storage.get(this._manifestKey(appId), { recent: [], hourly: [], daily: [], manual: [] });
                return [...(manifest.manual || []), ...(manifest.recent || []), ...(manifest.hourly || []), ...(manifest.daily || [])]
                    .sort((a, b) => b.timestamp - a.timestamp);
            },

            get: async function(appId, backupId) {
                const payload = localStorage.getItem(this._dataKey(appId, backupId));
                if (!payload) {
                    MHCore.log(`[MHCore] Backup missing from disk: ${backupId}`, null, 0);
                    return null;
                }
                try {
                    const manifest = MHCore.storage.get(this._manifestKey(appId), { recent: [], hourly: [], daily: [], manual: [] });
                    const meta = [...(manifest.manual || []), ...(manifest.recent || []), ...(manifest.hourly || []), ...(manifest.daily || [])].find(m => m.id === backupId);
                    
                    if (meta && meta.compressed) {
                        await this._loadLZ();
                        const decompressed = window.LZString.decompressFromUTF16(payload);
                        return JSON.parse(decompressed);
                    }
                    return JSON.parse(payload);
                } catch (err) {
                    MHCore.log(`[MHCore] Failed to parse/decompress backup: ${err.message}`, null, 0);
                    return null;
                }
            }
        },

        // ====================================================================
        // 9. DEVELOPER LOGGING
        // ====================================================================
        
        _logs: [],
        
        /**
         * Standardized internal logger that maintains a history buffer.
         * @param {string} msg - The log message.
         * @param {any} [data] - Optional object to dump to the console alongside the message.
         * @param {number} [level] - Verbosity level of this log (0, 1, or 2). Defaults to 1.
         */
        log: function(msg, data = null, level = 1) {
            if (level > this.verbosity) return;

            const timestamp = this.formatDateTime ? this.formatDateTime() : new Date().toLocaleTimeString();
            const logEntry = `[${timestamp}] ${msg}`;
            this._logs.push(logEntry);
            
            if (this._logs.length > 100) this._logs.shift(); 
            if (data) { console.log(logEntry, data); } else { console.log(logEntry); }
        },

        /** @returns {Array<string>} Array of the last 100 log messages. */
        getLogs: function() { return [...this._logs]; },
        
        /** Clears the internal log buffer. */
        clearLogs: function() { this._logs = []; }
    };

    MHCore.log(`[MHCore] Initialized v${MHCore.LIB_VERSION}`, null, 0);

    window.MHCore = MHCore;
})();
