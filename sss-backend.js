/* ============================================================
   SSS backend bridge
   The store (index.html) and admin (admin.html) were built for Claude's
   artifact runtime, which offers window.claude.use("db" | "assets" | "user" |
   "downloads" | "sample"). On your own hosting this file provides the same
   functions, backed by:
     db        -> Firebase Firestore
     assets    -> Firebase Storage (files served at /_blob/<id>, see vercel.json)
     user      -> Firebase Auth (email + password), admins carry the custom claim admin:true
     downloads -> normal browser download
     sample    -> your server function /api/ai, which calls Gemini with your secret key
   If Firebase is not configured, nothing is defined and the store shows its
   built-in sample products, so you can still preview the design locally.
   ============================================================ */
(function () {
  "use strict";
  var cfg = window.SSS_FIREBASE_CONFIG;
  if (!window.firebase || !cfg || !cfg.projectId || /your-project|PASTE/.test(cfg.projectId + cfg.apiKey)) {
    console.warn("[SSS] Firebase is not configured yet: showing sample products. Fill firebase-config.js.");
    return;
  }
  firebase.initializeApp(cfg);
  var fs = firebase.firestore(), st = firebase.storage(), auth = firebase.auth();
  var adminClaim = false, tokenCheckFailed = false;

  /* Admin = the Firebase custom claim admin:true. A saved token can predate the claim, so refresh once before saying no. */
  var authReady = new Promise(function (res) {
    var un = auth.onAuthStateChanged(function (u) {
      un();
      if (!u) return res(u);
      u.getIdTokenResult().then(function (t) { return t.claims.admin === true ? t : u.getIdTokenResult(true); })
        .then(function (t) { adminClaim = t.claims.admin === true; res(u); }, function () { tokenCheckFailed = true; res(u); });
    });
  });
  function isAdmin() { return adminClaim; }

  /* ---------- db: Firestore's compat API already matches what the pages use ---------- */
  var db = {
    doc: function (path) { return fs.doc(path); },
    collection: function (path) { return fs.collection(path); }
  };

  /* ---------- assets: Firebase Storage under assets/<32-hex id> ----------
     The SDK retries a failed upload for 10 minutes by default. When the bucket does not exist
     (or the network is down) every attempt fails the CORS preflight, so an upload looked stuck
     forever. Give up after 90 s instead and name the real problem. */
  if (typeof st.setMaxUploadRetryTime === "function") { st.setMaxUploadRetryTime(90000); st.setMaxOperationRetryTime(20000); }
  function newId() { var a = new Uint8Array(16); crypto.getRandomValues(a); return Array.prototype.map.call(a, function (b) { return ("0" + b.toString(16)).slice(-2); }).join(""); }
  var BUCKET_HELP = /\.local$/.test(cfg.storageBucket || "")
    ? "Photo storage is not reachable: the local test server did not answer. Check that `npm run local` is still running, then try again."
    : "Photo storage is not reachable. In the Firebase console open Build > Storage and create the bucket \"" + (cfg.storageBucket || "") + "\", then deploy storage.rules (see README 4.1).";
  function storageError(e) {
    var c = String(e && e.code || "");
    if (/unauthorized|unauthenticated/.test(c)) return { code: "not_granted", message: "Only a signed-in store admin can upload. Sign in again." };
    if (/retry-limit-exceeded|unknown|network/.test(c)) return { code: "storage_unreachable", message: BUCKET_HELP };
    if (/canceled/.test(c)) return { code: "cancelled", message: "Upload cancelled" };
    if (/quota-exceeded/.test(c)) return { code: "quota_exhausted", message: "The Storage quota is used up. Check the plan in the Firebase console." };
    return { code: "upstream_error", message: (e && e.message) || "Upload failed" };
  }
  var healthP = null;
  var assets = {
    upload: function (blob, opts) {
      var id = newId(), type = (opts && opts.type) || blob.type || "application/octet-stream";
      if (blob.size > 20 * 1024 * 1024) return Promise.reject({ code: "too_large", message: "Over 20 MB" });
      return st.ref("assets/" + id).put(blob, { contentType: type, cacheControl: "public,max-age=31536000,immutable" })
        .then(function () { return { id: id, url: "/_blob/" + id, sizeBytes: blob.size, contentType: type }; })
        .catch(function (e) { if (/retry-limit-exceeded|unknown|network/.test(String(e && e.code))) healthP = null; throw storageError(e); });
    },
    /* Is the bucket reachable? Asks for the metadata of an object that never exists: "not found" or
       "unauthorized" (with CORS headers) means the bucket answers; a network failure means it does not.
       The answer is cached; pass true to probe again. */
    health: function (again) {
      if (healthP && !again) return healthP;
      var ref = st.ref("assets/00000000000000000000000000000000");
      if (typeof ref.getMetadata !== "function") return (healthP = Promise.resolve({ ok: true }));
      healthP = new Promise(function (res) {
        var t = setTimeout(function () { res({ ok: false, code: "storage_unreachable", message: BUCKET_HELP }); }, 15000);
        ref.getMetadata().then(function () { clearTimeout(t); res({ ok: true }); }, function (e) {
          clearTimeout(t);
          var c = String(e && e.code || "");
          res(/object-not-found|unauthorized|unauthenticated/.test(c) ? { ok: true } : { ok: false, code: "storage_unreachable", message: BUCKET_HELP });
        });
      });
      return healthP;
    },
    list: function () { return Promise.resolve({ assets: [], usage: { files: 0, bytes: 0, maxFiles: 0, maxBytes: 0 } }); },
    delete: function (ref) { var id = String(ref).replace(/^.*\//, ""); return st.ref("assets/" + id).delete().then(function () { return { deleted: true }; }, function () { return { deleted: false }; }); }
  };

  /* ---------- assets on Cloudinary (window.SSS_MEDIA = "cloudinary" in firebase-config.js) ----------
     Firebase Storage needs the paid Blaze plan; Cloudinary's free plan does not. The browser asks
     /api/media for a one-time signature, then uploads straight to Cloudinary (the API secret stays on
     the server). Same ids and addresses as before: photos at /_blob/<id>, videos at /_vid/<id>. */
  if (window.SSS_MEDIA === "cloudinary") assets = (function () {
    var MB = 1024 * 1024, LIMIT = { image: 10 * MB, video: 100 * MB };   /* Cloudinary free plan: photos up to 10 MB, videos up to 100 MB */
    var mediaHealth = null;
    function api(body) {
      var tokenP = auth.currentUser && isAdmin() ? auth.currentUser.getIdToken() : Promise.resolve(null);
      return tokenP.then(function (t) {
        var h = { "Content-Type": "application/json" }; if (t) h.Authorization = "Bearer " + t;
        return fetch("/api/media", { method: "POST", headers: h, body: JSON.stringify(body) });
      }).then(function (r) {
        return r.json().catch(function () { return {}; }).then(function (b) { if (!r.ok) throw { code: b.code || "upstream_error", message: b.message || ("Photo storage answered HTTP " + r.status) }; return b; });
      }, function (e) { throw e && e.code ? e : { code: "storage_unreachable", message: "Could not reach this site's server. Check your connection and try again." }; });
    }
    function cloudError(status, b) {
      var m = String((b && b.error && b.error.message) || "");
      if (status === 420 || status === 402 || /quota|usage limit|limit (has been )?(reached|exceeded)|exceeded|plan limit|account (is )?(temporarily )?(blocked|disabled|suspended)/i.test(m)) return { code: "quota_exhausted", message: "This photo storage account is over its free limit (" + (m || "HTTP " + status) + ")." };
      if (/file size too large|too large/i.test(m)) return { code: "too_large", message: "This file is too large for the photo storage (photos up to 10 MB, videos up to 100 MB). Use a smaller file." };
      if (/format|not allowed/i.test(m)) return { code: "invalid_type", message: "This file type is not accepted. Use JPG, PNG or WebP photos, or MP4/WebM videos." };
      if (/signature|api_key|stale|expired/i.test(m) || status === 401) { mediaHealth = null; return { code: "media_bad_credentials", message: "Photo storage refused the upload (" + (m || "HTTP " + status) + "). Check the Cloudinary settings on the server (README, Photo storage)." }; }
      return { code: "upstream_error", message: "Upload failed (" + (m || "HTTP " + status) + "). Try again." };
    }
    return {
      upload: function (blob, opts) {
        var type = (opts && opts.type) || blob.type || "application/octet-stream", kind = /^video\//.test(type) ? "video" : "image";
        if (blob.size > LIMIT[kind]) return Promise.reject({ code: "too_large", message: kind === "video" ? "Videos can be up to 100 MB." : "Photos can be up to 10 MB on the free photo storage. Use a smaller photo." });
        /* if an account refuses for its quota, sign again on the next account and upload once more */
        var attempt = function (avoid) { return api({ action: "sign", kind: kind, purpose: isAdmin() ? "admin" : "payment", avoid: avoid }).then(function (s) {
          var fd = new FormData();
          Object.keys(s.fields).forEach(function (k) { fd.append(k, s.fields[k]); });
          fd.append("file", blob, "upload." + (kind === "video" ? (/webm/.test(type) ? "webm" : "mp4") : (/png/.test(type) ? "png" : /webp/.test(type) ? "webp" : "jpg")));
          var ctl = new AbortController(), t = setTimeout(function () { ctl.abort(); }, kind === "video" ? 300000 : 90000);
          return fetch(s.uploadUrl, { method: "POST", body: fd, signal: ctl.signal }).then(function (r) {
            clearTimeout(t);
            return r.json().catch(function () { return {}; }).then(function (b) {
              if (!r.ok || !b.public_id) { var ce = cloudError(r.status, b); ce.account = s.account; throw ce; }
              return { id: s.id, url: (kind === "video" ? "/_vid/" : "/_blob/") + s.id, sizeBytes: blob.size, contentType: type, account: s.account, cdn: /^https:\/\/res\.cloudinary\.com\//.test(b.secure_url || "") ? b.secure_url : "" };
            });
          }, function (e) {
            clearTimeout(t);
            throw { code: "storage_unreachable", message: e && e.name === "AbortError" ? "The upload took too long. Check your connection and try again." : "Could not reach the photo storage (Cloudinary). Check your connection and try again." };
          });
        }); };
        return attempt([]).catch(function (e) {
          if (!(e && e.code === "quota_exhausted" && e.account)) throw e;
          return attempt([e.account]);
        });
      },
      /* Only a definite problem (no keys on the server, or keys refused) blocks uploads. A slow or failed
         check does not: the upload is tried and reports its own error if Cloudinary is really down. */
      health: function (again) {
        if (mediaHealth && !again) return mediaHealth;
        var p = fetch("/api/media", { cache: "no-store" }).then(function (r) { return r.json(); })
          .then(function (b) {
            if (b && b.ok) return { ok: true };
            if (b && (b.code === "media_not_configured" || b.code === "media_bad_credentials")) return { ok: false, code: b.code, message: b.message };
            mediaHealth = null; return { ok: true, warn: (b && b.message) || "" };
          }, function () { mediaHealth = null; return { ok: true, warn: "Could not check the photo storage just now." }; });
        mediaHealth = p;
        return p;
      },
      list: function () { return Promise.resolve({ assets: [], usage: { files: 0, bytes: 0, maxFiles: 0, maxBytes: 0 } }); },
      delete: function (ref) { var id = String(ref).replace(/^.*\//, ""); return api({ action: "delete", id: id }).then(function (b) { return { deleted: !!b.deleted }; }, function () { return { deleted: false }; }); }
    };
  })();

  /* ---------- user ---------- */
  function initialsAvatar(name) {
    var t = (name || "?").trim().charAt(0).toUpperCase();
    return "data:image/svg+xml," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" rx="32" fill="#a8784e"/><text x="32" y="41" font-family="Georgia" font-size="28" fill="#fff" text-anchor="middle">' + t + "</text></svg>");
  }
  var user = {
    isOwner: function () { return authReady.then(isAdmin); },
    canEdit: function () { return authReady.then(isAdmin); },
    can: function (n) { return authReady.then(function () { return n === "data.write" || n === "assets.write" || n === "files.write" ? isAdmin() : false; }); },
    id: function () { return authReady.then(function (u) { return u ? u.uid : null; }); },
    me: function () {
      return authReady.then(function (u) {
        var name = u ? (u.displayName || (u.email || "").split("@")[0]) : "";
        return { id: u ? u.uid : null, name: name, avatarUrl: initialsAvatar(name), color: "#a8784e", email: u ? u.email : null, isOwner: isAdmin(), canEdit: isAdmin() };
      });
    },
    profiles: function (ids) { var o = {}; [].concat(ids).forEach(function (i) { o[i] = { id: i, name: "", avatarUrl: initialsAvatar("?"), color: "#a8784e", email: null, isMe: false, guest: false }; }); return Promise.resolve(o); }
  };

  /* ---------- downloads ---------- */
  var downloads = {
    save: function (r) {
      var b = r.data instanceof Blob ? r.data : new Blob([r.data]);
      var a = document.createElement("a"); a.href = URL.createObjectURL(b); a.download = r.filename || "download";
      document.body.appendChild(a); a.click(); setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1500);
      return Promise.resolve({ status: "saved" });
    }
  };

  /* ---------- sample: AI through /api/ai (Gemini) ---------- */
  function toPayload(blob) {
    return new Promise(function (res, rej) {
      var url = URL.createObjectURL(blob), img = new Image();
      img.onload = function () {
        var k = Math.min(1, 1280 / Math.max(img.naturalWidth, img.naturalHeight)), c = document.createElement("canvas");
        c.width = Math.round(img.naturalWidth * k); c.height = Math.round(img.naturalHeight * k);
        var x = c.getContext("2d"); x.fillStyle = "#ffffff"; x.fillRect(0, 0, c.width, c.height); x.drawImage(img, 0, 0, c.width, c.height);
        URL.revokeObjectURL(url);
        var d = c.toDataURL("image/jpeg", .88); res({ mime: "image/jpeg", data: d.slice(d.indexOf(",") + 1) });
      };
      img.onerror = function () { URL.revokeObjectURL(url); rej({ code: "image_rejected" }); };
      img.src = url;
    });
  }
  function ask(input, opts) {
    opts = opts || {};
    if (!auth.currentUser) return Promise.reject({ code: "not_granted", message: "Sign in to the admin first" });
    var prompt = typeof input === "string" ? input : input.map(function (m) { return (m.role === "assistant" ? "Assistant: " : "") + m.content; }).join("\n\n");
    var imgs = opts.images ? Array.prototype.slice.call(opts.images instanceof Blob ? [opts.images] : opts.images).slice(0, 3) : [];
    return Promise.all([auth.currentUser.getIdToken(), Promise.all(imgs.map(toPayload))]).then(function (x) {
      return fetch("/api/ai", {
        method: "POST", signal: opts.signal,
        headers: { "Content-Type": "application/json", "Authorization": "Bearer " + x[0] },
        body: JSON.stringify({ prompt: prompt, images: x[1], json: !!opts._json, schema: opts._json && opts.schema ? opts.schema : undefined, imageOut: !!opts._imageOut || undefined })
      });
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (b) {
        if (b.ai && b.ai.total) aiStatusEvent(b.ai);
        if (r.ok && opts._imageOut && b.image && b.image.data) return { image: b64ToBlob(b.image.data, b.image.mime || "image/png"), ai: b.ai };
        if (r.ok && b.text) return { text: b.text, truncated: false, modelTierApplied: "default", ai: b.ai };
        var code = b.code || (r.status === 401 || r.status === 403 ? "not_granted" : r.status === 429 ? "rate_limited" : "upstream_error");
        throw { code: code, message: b.message || ("HTTP " + r.status) };
      });
    }, function (e) { throw e && e.code ? e : { code: e && e.name === "AbortError" ? "cancelled" : "upstream_error", message: String(e && e.message || e) }; });
  }
  function parseJSON(t) {
    try { return JSON.parse(t); } catch (e) {}
    var m = /```(?:json)?\s*([\s\S]*?)```/.exec(t); if (m) { try { return JSON.parse(m[1]); } catch (e) {} }
    var a = t.search(/[\[{]/), z = Math.max(t.lastIndexOf("}"), t.lastIndexOf("]"));
    if (a >= 0 && z > a) { try { return JSON.parse(t.slice(a, z + 1)); } catch (e) {} }
    throw { code: "invalid_json", message: "The AI reply was not valid JSON", text: t };
  }
  /* Gemini key status from /api/ai (labels like "Key 2" and states only, never a key).
     Every AI answer carries it; pages listen for the "sss-ai-status" event. */
  function aiStatusEvent(ai) {
    try { window.dispatchEvent(new CustomEvent("sss-ai-status", { detail: ai })); } catch (e) {}
  }
  var sample = function (input, opts) { return ask(input, opts); };
  sample.status = function () {
    if (!auth.currentUser) return Promise.resolve(null);
    return auth.currentUser.getIdToken().then(function (t) { return fetch("/api/ai", { headers: { Authorization: "Bearer " + t } }); })
      .then(function (r) { return r.ok ? r.json() : null; }).then(function (b) { if (b && b.ai) aiStatusEvent(b.ai); return b ? b.ai : null; }, function () { return null; });
  };
  /* one photo -> a clean studio photo of the product on white (Gemini image model). Resolves to a Blob. */
  sample.studio = function (photo, prompt, opts) { var o = Object.assign({}, opts || {}, { images: [photo], _imageOut: true }); return ask(prompt, o).then(function (r) { return r.image; }); };
  sample.json = function (input, opts) { var o = Object.assign({}, opts || {}, { _json: true }); return ask(input, o).then(function (r) { return parseJSON(r.text); }); };
  sample.limits = function () { return Promise.resolve({ maxPromptBytes: 262144, images: { maxCount: 3, maxInputBytes: 20 * 1024 * 1024, mediaTypes: ["image/jpeg", "image/png", "image/webp"] } }); };

  /* ---------- the same entry point the pages already use ---------- */
  var caps = { db: db, assets: assets, user: user, downloads: downloads, sample: sample };
  window.claude = { use: function (name) { return Promise.resolve(caps[name] || null); } };

  /* ---------- AI photo worker (BiRefNet background removal, optional Real-ESRGAN) ----------
     Talks to ai-worker/server.py on this laptop (SSS_AI_WORKER_URL). A cloud service with the
     same contract can replace it later by changing only that URL: requests already carry the
     admin's Firebase ID token for it to verify. */
  var WORKER = String(window.SSS_AI_WORKER_URL || "").replace(/\/+$/, "");
  function blobToB64(b) {
    return new Promise(function (res, rej) {
      var fr = new FileReader();
      fr.onload = function () { var s = String(fr.result); res(s.slice(s.indexOf(",") + 1)); };
      fr.onerror = function () { rej({ code: "image_rejected" }); };
      fr.readAsDataURL(b);
    });
  }
  function b64ToBlob(s, type) {
    var bin = atob(s), arr = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    return new Blob([arr], { type: type });
  }
  function timeoutSignal(ms, outer) {
    var c = new AbortController(), t = setTimeout(function () { c.abort(); }, ms);
    if (outer) { if (outer.aborted) c.abort(); else outer.addEventListener("abort", function () { c.abort(); }); }
    c.signal.addEventListener("abort", function () { clearTimeout(t); });
    return c.signal;
  }
  window.SSS_AI_PHOTO = WORKER ? {
    url: WORKER,
    health: function () {
      return fetch(WORKER + "/health", { signal: timeoutSignal(3000) }).then(function (r) { return r.ok ? r.json() : null; }).catch(function () { return null; });
    },
    /* opts: { box:[ymin,xmin,ymax,xmax] 0-1000, enhance:false, signal } -> { cutout:Blob, enhanced:Blob|null, origin:[x,y]|null, notes, timings, cached } */
    cutout: function (blob, opts) {
      opts = opts || {};
      var tokenP = auth.currentUser ? auth.currentUser.getIdToken() : Promise.resolve(null);
      return Promise.all([tokenP, blobToB64(blob)]).then(function (x) {
        var headers = { "Content-Type": "application/json" };
        if (x[0]) headers.Authorization = "Bearer " + x[0];
        return fetch(WORKER + "/v1/cutout", {
          method: "POST", headers: headers, signal: timeoutSignal(240000, opts.signal),
          body: JSON.stringify({ image: x[1], box: opts.box || undefined, enhance: !!opts.enhance })
        });
      }).then(function (r) {
        return r.json().catch(function () { return {}; }).then(function (b) {
          if (!r.ok || !b.cutout) throw { code: b.code || "worker_error", message: b.message || ("AI worker HTTP " + r.status) };
          return { cutout: b64ToBlob(b.cutout, "image/png"), enhanced: b.enhanced ? b64ToBlob(b.enhanced, "image/png") : null, origin: Array.isArray(b.origin) ? b.origin : null, notes: b.notes || [], timings: b.timings || {}, cached: !!b.cached };
        });
      }, function (e) {
        if (opts.signal && opts.signal.aborted) throw { code: "cancelled" };
        throw { code: e && e.name === "AbortError" ? "worker_timeout" : "worker_offline", message: "The AI worker on this laptop is not running" };
      });
    }
  } : null;

  /* ---------- the editor's automatic background removal (fastest first) ----------
     1. Cloudinary AI (e_background_removal on a temporary copy): usually 5 to 20 s. Uses Cloudinary
        credits; turn off with window.SSS_CLOUDINARY_BG = false in firebase-config.js.
     2. The laptop worker (BiRefNet): 30 to 90 s.
     admin.html falls back to its built-in remover whenever this rejects.
     The photo is first shrunk to 1600 px (the store never shows more): smaller uploads, quicker processing. */
  var BG_MAX = 1600, CLD_BG_OFF = window.SSS_CLOUDINARY_BG === false || window.SSS_MEDIA !== "cloudinary";
  function shrink(file, max) {
    return new Promise(function (res) {
      var url = URL.createObjectURL(file), img = new Image();
      img.onload = function () {
        var w = img.naturalWidth, h = img.naturalHeight, k = Math.min(1, max / Math.max(w, h));
        if (k === 1 && file.size < 1.5 * 1024 * 1024) { URL.revokeObjectURL(url); return res(file); }
        var c = document.createElement("canvas"); c.width = Math.round(w * k); c.height = Math.round(h * k);
        var x = c.getContext("2d"); x.fillStyle = "#ffffff"; x.fillRect(0, 0, c.width, c.height); x.drawImage(img, 0, 0, c.width, c.height);
        URL.revokeObjectURL(url);
        c.toBlob(function (b) { res(b || file); }, "image/jpeg", .92);
      };
      img.onerror = function () { URL.revokeObjectURL(url); res(file); };
      img.src = url;
    });
  }
  function cloudinaryCutout(small, signal) {
    if (CLD_BG_OFF) return Promise.reject({ code: "cld_off" });
    return assets.upload(small, { type: small.type || "image/jpeg" }).then(function (u) {
      var drop = function () { assets.delete(u.id).catch(function () {}); };   /* the temporary copy */
      if (!u.cdn) { drop(); CLD_BG_OFF = true; throw { code: "cld_off" }; }
      var src = u.cdn.replace("/image/upload/", "/image/upload/e_background_removal/f_png/"), t0 = Date.now();
      /* Cloudinary answers 423 while it is still working: ask again with growing waits, up to 60 s */
      var poll = function (wait) {
        if (signal && signal.aborted) throw { code: "cancelled" };
        return fetch(src, { signal: timeoutSignal(30000, signal) }).then(function (r) {
          if (r.ok) return r.blob();
          if (r.status === 423 && Date.now() - t0 < 60000) return new Promise(function (s) { setTimeout(s, wait); }).then(function () { return poll(Math.min(4000, wait * 1.4)); });
          if (r.status !== 423 && r.status < 500) CLD_BG_OFF = true;   /* not available on this account: stop trying this session */
          throw { code: "cld_failed", message: "Cloudinary background removal answered HTTP " + r.status };
        }, function (e) {
          if (signal && signal.aborted) throw { code: "cancelled" };
          CLD_BG_OFF = true; throw { code: "cld_failed", message: "Cloudinary could not be reached" };
        });
      };
      return poll(1500).then(function (b) {
        drop();
        if (!b || !b.size || !/png/.test(b.type)) throw { code: "cld_failed" };
        return b;
      }, function (e) { drop(); throw e; });
    });
  }
  window.SSS_BG_ENGINES = function () { return { cloudinary: !CLD_BG_OFF, worker: !!window.SSS_AI_PHOTO }; };
  if (!window.SSS_USE_AI_BG && (window.SSS_AI_PHOTO || !CLD_BG_OFF)) {
    /* o: { signal, onEngine("cloudinary" | "worker") } */
    window.SSS_REMOVE_BG = function (file, o) {
      var signal = o && o.signal, engine = (o && o.onEngine) || function () {};
      var box = o && o.box;
      return shrink(file, BG_MAX).then(function (small) {
        /* we know where the product is: BiRefNet on the laptop cuts out only that, so it goes first */
        if (box && window.SSS_AI_PHOTO) {
          engine("worker");
          return window.SSS_AI_PHOTO.cutout(small, { box: box, signal: signal }).then(function (r) { return r.cutout; }, function (e) {
            if ((e && e.code === "cancelled") || CLD_BG_OFF) throw e;
            engine("cloudinary");
            return cloudinaryCutout(small, signal);
          });
        }
        if (!CLD_BG_OFF) engine("cloudinary");
        return cloudinaryCutout(small, signal).catch(function (e) {
          if ((e && e.code === "cancelled") || !window.SSS_AI_PHOTO) throw e;
          engine("worker");
          return window.SSS_AI_PHOTO.cutout(small, { signal: signal }).then(function (r) { return r.cutout; });
        });
      });
    };
  }

  /* ---------- AI background remover (free, in the browser) ---------- */
  if (window.SSS_USE_AI_BG) {
    var lib = null;
    window.SSS_REMOVE_BG = function (file) {
      lib = lib || import("https://cdn.jsdelivr.net/npm/@imgly/background-removal@1.4.5/+esm");
      return lib.then(function (m) { return m.removeBackground(file, { output: { format: "image/png", quality: .9 } }); });
    };
  }

  /* ================= admin sign-in (the page at /admin) =================
     Access rules live on the server: Firestore/Storage rules and /api/ai only accept the custom
     claim admin:true. This page is the front door: nothing of the admin is shown until the claim
     is confirmed. It also handles password reset, "keep me signed in", sign-out after inactivity,
     and signs out an admin whose access was removed. */
  /* Routes: /admin/login is the sign-in page. /admin (also /admin.html, /admin/) and /dashboard are protected:
     signed out (or not an admin) they go to /admin/login?next=<section>, and after signing in back to that section. */
  var PATH = location.pathname.replace(/\/+$/, "") || "/";
  var onLoginPage = PATH === "/admin/login";
  var onAdmin = onLoginPage || /(^|\/)admin(\.html)?$/.test(PATH) || PATH === "/dashboard";
  var LOGIN_URL = "/admin/login";
  function safeNext(h) { return /^#[A-Za-z0-9-]{1,80}$/.test(h || "") ? h : ""; }       /* only an admin section like #orders */
  function goAdmin() { var n = ""; try { n = new URLSearchParams(location.search).get("next") || ""; } catch (e) {} location.replace("/admin" + safeNext(n)); }
  function goLogin() { var n = PATH === "/dashboard" ? "#dashboard" : safeNext(location.hash); location.replace(LOGIN_URL + (n ? "?next=" + encodeURIComponent(n) : "")); }
  var IDLE_MIN = Math.max(5, +window.SSS_ADMIN_IDLE_MINUTES || 30);   /* sign out after this many idle minutes */
  var RECHECK_MS = 10 * 60 * 1000;                                     /* re-check the admin claim this often */
  var LOGIN_CSS =
    "html.sss-auth-pending body>*:not(.sss-login){visibility:hidden}" +
    ".sss-login{position:fixed;inset:0;z-index:9999;overflow:auto;background:radial-gradient(120% 80% at 50% 0%,#fbf6ee 0%,#f2eadf 60%,#ebe1d3 100%);font:15px/1.5 Inter,system-ui,sans-serif;color:#1e1811;display:grid;place-items:center;padding:24px 16px}" +
    ".sss-login *{box-sizing:border-box}" +
    ".sss-login .sl-card{width:min(420px,100%);background:#fff;border:1px solid #e8e0d3;border-radius:24px;padding:34px 30px 26px;box-shadow:0 40px 80px -40px rgba(30,24,17,.45);display:grid;gap:16px}" +
    ".sss-login .sl-brand{display:grid;justify-items:center;gap:10px;text-align:center}" +
    ".sss-login .sl-brand img{width:78px;height:78px;border-radius:50%;background:#1e1811;padding:4px}" +
    ".sss-login h1{font:500 28px/1.15 Fraunces,Georgia,serif;margin:0}" +
    ".sss-login .sl-sub{margin:0;color:#76695a;font-size:14px}" +
    ".sss-login form{display:grid;gap:14px;margin:0}" +
    ".sss-login label.sl-f{display:grid;gap:6px;font-size:13px;font-weight:600}" +
    ".sss-login .sl-in{width:100%;height:46px;border:1px solid #d8ccba;border-radius:12px;padding:0 14px;font:inherit;color:inherit;background:#fff}" +
    ".sss-login .sl-in:focus{outline:none;border-color:#a8784e;box-shadow:0 0 0 4px rgba(168,120,78,.16)}" +
    ".sss-login .sl-pw{position:relative}.sss-login .sl-pw .sl-in{padding-right:74px}" +
    ".sss-login .sl-eye{position:absolute;right:6px;top:6px;height:34px;padding:0 10px;border:0;border-radius:9px;background:#f2ece2;color:#5d5144;font:600 12.5px Inter,system-ui,sans-serif;cursor:pointer}" +
    ".sss-login .sl-row{display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;font-size:13.5px}" +
    ".sss-login .sl-chk{display:flex;gap:8px;align-items:center;color:#5d5144;cursor:pointer}.sss-login .sl-chk input{width:16px;height:16px;accent-color:#96653f}" +
    ".sss-login .sl-link{background:none;border:0;padding:0;color:#96653f;font:inherit;font-weight:600;cursor:pointer;text-decoration:underline;text-underline-offset:3px}" +
    ".sss-login .sl-go{height:50px;border:0;border-radius:999px;background:linear-gradient(100deg,#b98a5f,#96653f);color:#fff;font:600 15px Inter,system-ui,sans-serif;cursor:pointer}" +
    ".sss-login .sl-go[disabled]{opacity:.65;cursor:wait}" +
    ".sss-login .sl-ghost{height:46px;border:1px solid #d8ccba;border-radius:999px;background:#fff;color:#1e1811;font:600 14px Inter,system-ui,sans-serif;cursor:pointer}" +
    ".sss-login .sl-msg{margin:0;min-height:20px;font-size:13.5px}.sss-login .sl-msg.err{color:#b03a22}.sss-login .sl-msg.ok{color:#2f7d4f}" +
    ".sss-login .sl-note{margin:0;padding:10px 12px;border-radius:12px;background:#fbf0d9;color:#5d4410;font-size:13.5px}" +
    ".sss-login .sl-foot{text-align:center;font-size:13.5px}.sss-login .sl-foot a{color:#76695a}" +
    ".sss-login :focus-visible{outline:2px solid #a8784e;outline-offset:2px}" +
    ".sss-idle{position:fixed;left:50%;bottom:20px;transform:translateX(-50%);z-index:9998;background:#1e1811;color:#efe6d8;border-radius:16px;padding:12px 14px 12px 18px;display:flex;gap:12px;align-items:center;font:14px Inter,system-ui,sans-serif;box-shadow:0 20px 40px -20px rgba(0,0,0,.6);max-width:calc(100% - 32px)}" +
    ".sss-idle button{height:34px;padding:0 14px;border:0;border-radius:999px;background:#eccfa4;color:#1e1811;font:600 13px Inter,system-ui,sans-serif;cursor:pointer}";

  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }
  function domReady() { return new Promise(function (res) { if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", res, { once: true }); else res(); }); }
  function signOutTo(reason) {
    try { if (reason) sessionStorage.setItem("sss-admin-signout", reason); } catch (e) {}
    return auth.signOut().catch(function () {}).then(function () { location.replace(LOGIN_URL); });
  }

  if (onAdmin) {
    document.documentElement.classList.add("sss-auth-pending");
    var loginStyle = document.createElement("style"); loginStyle.textContent = LOGIN_CSS; document.head.appendChild(loginStyle);
    domReady().then(function () { return authReady; }).then(function () {
      if (isAdmin()) {
        if (onLoginPage) return goAdmin();                                    /* already signed in */
        if (PATH === "/dashboard") return location.replace("/admin#dashboard");
        document.documentElement.classList.remove("sss-auth-pending"); addSignOut(); watchSession(); return;
      }
      if (!onLoginPage) return goLogin();                                     /* protected page: nothing is shown or loaded */
      showLogin(auth.currentUser ? "notadmin" : "signin");
    });
  }

  /* Local test server (npm run local): it has its own admin account, not the Firebase one. */
  var LOCAL_MODE = cfg.projectId === "local-dev", LOCAL_ADMIN = "admin@local.test";
  var LOCAL_HINT = "This is the local test server (port 3000). Sign in as " + LOCAL_ADMIN + " with the password in sss-kit/.local-data/admin-login.txt. Your real Firebase admin account works on the real-Firebase server: npm run local:firebase, then http://localhost:3001/admin.";

  /* One message for every bad-credential code, so the form never reveals which accounts exist. */
  function signInMessage(x, email) {
    var code = (x && x.code) || "";
    if (code === "auth/too-many-requests") return "Too many sign-in attempts. Please wait a few minutes and try again.";
    if (code === "auth/network-request-failed") return "Could not reach the sign-in service. Check your connection and try again.";
    if (/wrong-password|invalid-credential|invalid-login|user-not-found|invalid-email|user-disabled|missing-password/.test(code)) {
      return "Wrong email or password." + (LOCAL_MODE && email && email.toLowerCase() !== LOCAL_ADMIN ? " " + LOCAL_HINT : "");
    }
    return "Could not sign in. Please try again.";
  }

  function showLogin(view, prefill) {
    var old = document.querySelector(".sss-login"); if (old) old.remove();
    var reason = ""; try { reason = sessionStorage.getItem("sss-admin-signout") || ""; sessionStorage.removeItem("sss-admin-signout"); } catch (e) {}
    var notice = reason === "idle" ? "You were signed out after " + IDLE_MIN + " minutes without activity, to keep the store safe."
      : reason === "revoked" ? "Your admin access was removed or has expired. Sign in again if you still need it."
      : reason === "signedout" ? "You are signed out." : "";
    var box = document.createElement("div"); box.className = "sss-login";
    var brand = '<div class="sl-brand"><img src="/assets/logo.png" alt=""><h1>' + (view === "reset" ? "Reset your password" : view === "notadmin" ? "No admin access" : "Store admin") + '</h1>';
    var html;
    if (view === "notadmin") {
      html = brand + '<p class="sl-sub"><b>' + esc(auth.currentUser && auth.currentUser.email) + '</b> is signed in, but this account is not a store admin.</p></div>' +
        (tokenCheckFailed ? '<p class="sl-note">We could not verify your access. Check your connection and try again.</p>' : '<p class="sl-note">Ask the store owner to give this account admin access, then sign in again.</p>') +
        '<button type="button" class="sl-go" data-act="other">Sign in with another account</button>' +
        '<button type="button" class="sl-ghost" data-act="out">Sign out</button>';
    } else if (view === "reset") {
      html = brand + '<p class="sl-sub">Enter your admin email. If it has an account, we will email you a link to choose a new password.</p></div>' +
        '<form novalidate><label class="sl-f">Email<input class="sl-in" name="e" type="email" autocomplete="username" required value="' + esc(prefill || "") + '"></label>' +
        '<p class="sl-msg" data-msg role="status" aria-live="polite"></p>' +
        '<button type="submit" class="sl-go">Send reset link</button></form>' +
        '<div class="sl-row" style="justify-content:center"><button type="button" class="sl-link" data-act="back">Back to sign in</button></div>';
    } else {
      html = brand + '<p class="sl-sub">Sign in to manage products, orders and store settings.</p></div>' +
        (notice ? '<p class="sl-note" role="status">' + esc(notice) + '</p>' : '') +
        (LOCAL_MODE ? '<p class="sl-note" role="note"><b>Local test server.</b> ' + esc(LOCAL_HINT) + '</p>' : '') +
        '<form novalidate><label class="sl-f">Email<input class="sl-in" name="e" type="email" autocomplete="username" required autofocus value="' + esc(prefill || "") + '"' + (LOCAL_MODE ? ' placeholder="' + LOCAL_ADMIN + '"' : '') + '></label>' +
        '<label class="sl-f">Password<span class="sl-pw"><input class="sl-in" name="p" type="password" autocomplete="current-password" required><button type="button" class="sl-eye" data-act="eye" aria-label="Show password" aria-pressed="false">Show</button></span></label>' +
        '<div class="sl-row"><label class="sl-chk"><input type="checkbox" name="keep"> Keep me signed in on this device</label><button type="button" class="sl-link" data-act="forgot">Forgot password?</button></div>' +
        '<p class="sl-msg err" data-msg role="alert" aria-live="assertive"></p>' +
        '<button type="submit" class="sl-go">Sign in</button></form>';
    }
    box.innerHTML = '<div class="sl-card" role="main" aria-labelledby="sssLoginTitle">' + html + '<div class="sl-foot"><a href="/">Back to the store</a></div></div>';
    box.querySelector("h1").id = "sssLoginTitle";
    document.body.appendChild(box);
    document.title = (view === "reset" ? "Reset password" : "Sign in") + " · SSS Store Admin";

    var form = box.querySelector("form"), msg = box.querySelector("[data-msg]");
    box.addEventListener("click", function (e) {
      var b = e.target.closest("[data-act]"); if (!b) return;
      var a = b.dataset.act, email = form && form.e ? form.e.value.trim() : "";
      if (a === "eye") { var p = form.p, show = p.type === "password"; p.type = show ? "text" : "password"; b.textContent = show ? "Hide" : "Show"; b.setAttribute("aria-pressed", String(show)); b.setAttribute("aria-label", show ? "Hide password" : "Show password"); p.focus(); }
      if (a === "forgot") showLogin("reset", email);
      if (a === "back") showLogin("signin", email);
      if (a === "out") signOutTo("signedout");
      if (a === "other") auth.signOut().catch(function () {}).then(function () { showLogin("signin"); });
    });
    if (!form) { var first = box.querySelector("button"); if (first) first.focus(); return; }
    var go = form.querySelector(".sl-go");
    if (!form.e.value) form.e.focus(); else if (form.p) form.p.focus();
    form.onsubmit = function (e) {
      e.preventDefault();
      var email = form.e.value.trim();
      if (view === "reset") {
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { msg.className = "sl-msg err"; msg.textContent = "Enter a valid email address."; return; }
        go.disabled = true; go.textContent = "Sending…"; msg.textContent = "";
        auth.sendPasswordResetEmail(email).catch(function (x) { if (x && /too-many-requests|network-request-failed/.test(x.code || "")) throw x; }).then(function () {
          /* the same answer whether or not the account exists */
          msg.className = "sl-msg ok"; msg.textContent = "If " + email + " has an admin account, a reset link is on its way. Check your inbox and spam folder.";
          go.textContent = "Send again"; go.disabled = false;
        }, function (x) { msg.className = "sl-msg err"; msg.textContent = signInMessage(x); go.textContent = "Send reset link"; go.disabled = false; });
        return;
      }
      if (!email || !form.p.value) { msg.textContent = "Enter your email and password."; (email ? form.p : form.e).focus(); return; }
      go.disabled = true; go.textContent = "Signing in…"; msg.textContent = "";
      /* SESSION (default): the sign-in ends when the browser closes. LOCAL: stays on this device. */
      var keep = form.keep.checked ? firebase.auth.Auth.Persistence.LOCAL : firebase.auth.Auth.Persistence.SESSION;
      auth.setPersistence(keep)
        .then(function () { return auth.signInWithEmailAndPassword(email, form.p.value); })
        .then(function () { location.reload(); }, function (x) {
          msg.textContent = signInMessage(x, email); go.disabled = false; go.textContent = "Sign in";
          form.p.value = ""; form.p.focus();
        });
    };
  }

  /* After sign-in: sign out after inactivity (never while AI jobs are processing) and when admin access is removed. */
  function watchSession() {
    var last = Date.now(), bar = null;
    var poke = function () { last = Date.now(); if (bar) { bar.remove(); bar = null; } };
    ["pointerdown", "keydown", "wheel", "touchstart"].forEach(function (ev) { document.addEventListener(ev, poke, { passive: true, capture: true }); });
    setInterval(function () {
      var busy = typeof window.SSS_ADMIN_BUSY === "function" && window.SSS_ADMIN_BUSY();
      if (busy) { poke(); return; }
      var idle = Date.now() - last, limit = IDLE_MIN * 60000;
      if (idle >= limit) { signOutTo("idle"); return; }
      if (idle >= limit - 120000 && !bar) {
        bar = document.createElement("div"); bar.className = "sss-idle"; bar.setAttribute("role", "alert");
        bar.innerHTML = "<span>For safety you will be signed out in 2 minutes.</span><button type=\"button\">Stay signed in</button>";
        bar.querySelector("button").onclick = poke;
        document.body.appendChild(bar);
      }
    }, 15000);
    setInterval(function () {
      var u = auth.currentUser; if (!u) return signOutTo("revoked");
      u.getIdTokenResult(true).then(function (t) { if (t.claims.admin !== true) signOutTo("revoked"); }, function (x) {
        if (x && /user-token-expired|user-disabled|user-not-found|invalid-user-token/.test(x.code || "")) signOutTo("revoked");
      });
    }, RECHECK_MS);
  }

  function addSignOut() {
    var b = document.createElement("button"); b.textContent = "Sign out"; b.type = "button";
    b.setAttribute("style", "height:34px;padding:0 14px;border-radius:999px;border:1px solid rgba(255,255,255,.2);background:#1e1811;color:#efe6d8;font:600 12.5px Inter,system-ui,sans-serif;cursor:pointer");
    b.onclick = function () {
      if (typeof window.SSS_ADMIN_BUSY === "function" && window.SSS_ADMIN_BUSY() && !window.confirm("AI jobs are still processing. Signing out stops them (you can resume later). Sign out anyway?")) return;
      signOutTo("signedout");
    };
    /* The admin draws its sidebar after this runs, so wait for the sidebar footer to exist. */
    function place() { var foot = document.querySelector(".side .foot"); if (foot) foot.appendChild(b); return !!foot; }
    if (place()) return;
    var watch = new MutationObserver(function () { if (place()) watch.disconnect(); });
    watch.observe(document.body, { childList: true, subtree: true });
  }
})();
