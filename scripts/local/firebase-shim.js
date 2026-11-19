/* ============================================================
   Local test mode only. Stands in for the four Firebase scripts when
   the site runs on scripts/local/server.mjs, so the real sss-backend.js,
   index.html and admin.html run unchanged. Every permission decision is
   made by the server; this file only carries requests and reports the
   same error codes Firebase would.
   ============================================================ */
(function () {
  "use strict";
  var SESSION_KEY = "sss-local-session";

  function fbError(code, message) {
    var e = new Error(message || code);
    e.name = "FirebaseError";
    e.code = code;
    return e;
  }

  function loadSession() {
    try { return JSON.parse(sessionStorage.getItem(SESSION_KEY)); } catch (e) { return null; }
  }
  function saveSession(s) {
    try {
      if (s) sessionStorage.setItem(SESSION_KEY, JSON.stringify(s));
      else sessionStorage.removeItem(SESSION_KEY);
    } catch (e) {}
  }

  var session = loadSession();

  /* Sends one request. Rejects with the server's Firebase error code, or networkCode if it cannot be reached. */
  function request(method, url, options) {
    options = options || {};
    var headers = Object.assign({}, options.headers);
    if (session) headers.Authorization = "Bearer " + session.token;
    var body = options.body;
    if (options.json !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(options.json);
    }
    return fetch(url, { method: method, headers: headers, body: body, cache: "no-store" }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (b) {
        if (!r.ok) throw fbError(b.code || "unknown", b.message || "HTTP " + r.status);
        return b;
      });
    }, function () {
      throw fbError(options.networkCode || "unavailable", "Could not reach the local test server.");
    });
  }

  /* ---------- auth ---------- */
  var AUTH_NET = "auth/network-request-failed";
  var authListeners = [];

  function fetchMe() { return request("GET", "/__local/auth/me", { networkCode: AUTH_NET }); }

  function makeUser(s) {
    return {
      uid: s.uid,
      email: s.email,
      displayName: s.displayName || null,
      getIdToken: function (force) {
        return force ? fetchMe().then(function () { return s.token; }) : Promise.resolve(s.token);
      },
      getIdTokenResult: function () {
        return fetchMe().then(function (me) { return { token: s.token, claims: me.claims }; });
      }
    };
  }

  var auth = {
    currentUser: null,
    onAuthStateChanged: function (cb) {
      var alive = true;
      var listener = function (u) { if (alive) cb(u); };
      authReady.then(function () {
        if (!alive) return;
        authListeners.push(listener);
        cb(auth.currentUser);
      });
      return function () {
        alive = false;
        authListeners = authListeners.filter(function (l) { return l !== listener; });
      };
    },
    setPersistence: function (type) {
      var known = Object.keys(Persistence).some(function (k) { return Persistence[k] === type; });
      return known ? Promise.resolve() : Promise.reject(fbError("auth/invalid-persistence-type", "Unknown persistence type."));
    },
    signInWithEmailAndPassword: function (email, password) {
      return request("POST", "/__local/auth/login", { json: { email: email, password: password }, networkCode: AUTH_NET })
        .then(function (s) {
          setSession(s);
          return { user: auth.currentUser };
        });
    },
    /* Firebase emails a reset link. The local server has no email, so it only says so in the console. */
    sendPasswordResetEmail: function (email) {
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email || ""))) return Promise.reject(fbError("auth/invalid-email", "Invalid email."));
      console.info("[local] Password reset requested. Local test mode sends no email; the local admin password is in .local-data/admin-login.txt.");
      return Promise.resolve();
    },
    signOut: function () {
      return request("POST", "/__local/auth/logout", { json: {}, networkCode: AUTH_NET })
        .catch(function () {})
        .then(function () { setSession(null); });
    }
  };

  function setSession(s) {
    session = s;
    saveSession(s);
    auth.currentUser = s ? makeUser(s) : null;
    authListeners.slice().forEach(function (l) { l(auth.currentUser); });
  }

  /* A saved token dies when the server restarts. If the server cannot be reached, keep the user: their token check then fails, and admin stays closed. */
  var authReady = !session ? Promise.resolve() : fetchMe().then(function () {
    auth.currentUser = makeUser(session);
  }, function (e) {
    if (e.code === AUTH_NET) { auth.currentUser = makeUser(session); return; }
    session = null;
    saveSession(null);
  });

  var Persistence = { LOCAL: "local", SESSION: "session", NONE: "none" };
  function authFactory() { return auth; }
  authFactory.Auth = { Persistence: Persistence };

  /* ---------- firestore ---------- */
  var POLL_MS = 1500;
  var listeners = [];
  var lastVersion = null;

  function clone(v) { return JSON.parse(JSON.stringify(v)); }
  function encodePath(path) { return path.split("/").map(encodeURIComponent).join("/"); }

  function segments(path, wantEven) {
    var parts = String(path).split("/");
    var valid = parts.every(Boolean) && (parts.length % 2 === 0) === wantEven;
    if (!valid) throw fbError("invalid-argument", "Invalid path: " + path);
    return parts;
  }

  /* Firestore refuses undefined, and JSON would silently drop it, hiding a bug that would appear in production. */
  function rejectUndefined(value) {
    if (value === undefined) throw fbError("invalid-argument", "Unsupported field value: undefined");
    if (value && typeof value === "object") {
      Object.keys(value).forEach(function (k) { rejectUndefined(value[k]); });
    }
  }

  function docSnapshot(path, body) {
    return {
      id: path.split("/").pop(),
      ref: docRef(path),
      exists: body.exists,
      data: function () { return body.exists ? clone(body.data) : undefined; }
    };
  }
  function querySnapshot(path, body) {
    var docs = body.docs.map(function (d) {
      return docSnapshot(path + "/" + d.id, { exists: true, data: d.data });
    });
    return {
      docs: docs,
      size: docs.length,
      empty: docs.length === 0,
      forEach: function (fn) { docs.forEach(fn); }
    };
  }

  function refreshListener(l) {
    var seq = ++l.seq;
    return request("GET", l.url).then(function (body) {
      if (seq !== l.seq || !l.alive) return;
      var text = JSON.stringify(body);
      if (text === l.last) return;
      l.last = text;
      l.cb(l.toSnapshot(body));
    }, function (e) {
      if (e.code === "unavailable" || !l.alive) return;
      l.alive = false;
      listeners = listeners.filter(function (x) { return x !== l; });
      if (l.errCb) l.errCb(e);
    }).catch(function (e) { console.error("[local] snapshot listener failed", e); });
  }
  function refreshAll() { return Promise.all(listeners.map(refreshListener)); }

  function listen(url, toSnapshot, cb, errCb) {
    var l = { url: url, toSnapshot: toSnapshot, cb: cb, errCb: errCb, last: null, seq: 0, alive: true };
    listeners.push(l);
    refreshListener(l);
    return function () {
      l.alive = false;
      listeners = listeners.filter(function (x) { return x !== l; });
    };
  }

  /* Firestore has already told listeners about a write by the time its promise resolves. */
  function write(method, path, json) {
    return request(method, "/__local/db/" + encodePath(path), { json: json }).then(refreshAll).then(function () {});
  }

  function docRef(path) {
    var parts = segments(path, true);
    return {
      id: parts[parts.length - 1],
      path: path,
      onSnapshot: function (cb, errCb) {
        return listen("/__local/db/" + encodePath(path), function (b) { return docSnapshot(path, b); }, cb, errCb);
      },
      set: function (data) {
        rejectUndefined(data);
        return write("PUT", path, { data: data });
      },
      update: function (data) {
        rejectUndefined(data);
        return write("PATCH", path, { data: data });
      },
      delete: function () { return write("DELETE", path); }
    };
  }

  function collectionRef(path) {
    var parts = segments(path, false);
    return {
      id: parts[parts.length - 1],
      path: path,
      doc: function (id) { return docRef(path + "/" + id); },
      onSnapshot: function (cb, errCb) {
        return listen("/__local/db/" + encodePath(path), function (b) { return querySnapshot(path, b); }, cb, errCb);
      }
    };
  }

  var firestore = { doc: docRef, collection: collectionRef };

  setInterval(function () {
    if (!listeners.length) return;
    request("GET", "/__local/version").then(function (b) {
      if (b.version === lastVersion) return;
      lastVersion = b.version;
      return refreshAll();
    }, function () {});
  }, POLL_MS);

  /* ---------- storage ---------- */
  var STORAGE_NET = "storage/retry-limit-exceeded";

  function thenable(promise) {
    return { then: promise.then.bind(promise), catch: promise.catch.bind(promise) };
  }

  var storage = {
    ref: function (path) {
      var url = "/__local/storage/" + encodePath(path);
      return {
        fullPath: path,
        name: path.split("/").pop(),
        put: function (blob, meta) {
          var type = (meta && meta.contentType) || blob.type || "application/octet-stream";
          return thenable(request("PUT", url, { body: blob, headers: { "Content-Type": type }, networkCode: STORAGE_NET }));
        },
        /* like Firebase: storage/object-not-found when nothing is stored at the path */
        getMetadata: function () {
          return request("GET", url, { networkCode: STORAGE_NET }).then(function () { return { fullPath: path }; });
        },
        delete: function () {
          return request("DELETE", url, { networkCode: STORAGE_NET }).then(function () {});
        }
      };
    }
  };

  window.firebase = {
    apps: [],
    initializeApp: function (config) {
      var app = { name: "[DEFAULT]", options: config };
      window.firebase.apps.push(app);
      return app;
    },
    firestore: function () { return firestore; },
    storage: function () { return storage; },
    auth: authFactory
  };
})();
