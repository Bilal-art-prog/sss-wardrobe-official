/* ============================================================
   /api/media: photo and video storage on Cloudinary (free plan).

   The browser uploads straight to Cloudinary with a one-time signature from here,
   so the Cloudinary API secret never leaves the server.

     GET  /api/media                              -> { ok, code?, message? }   is storage set up and reachable?
     POST /api/media { action:"sign", kind, purpose }
          purpose "admin"   (Firebase admin token required): kind "image" or "video"
          purpose "payment" (anyone, rate limited): kind "image" only, JPG/PNG/WebP
          -> { id, kind, uploadUrl, fields }   the browser POSTs fields + file to uploadUrl
     POST /api/media { action:"delete", id }       (admin) -> { deleted }

   Files are stored as <CLOUDINARY_FOLDER>/<32-hex id> (default folder "sss") and served from this
   site at /_blob/<id> (photos) and /_vid/<id> (videos); see vercel.json.

   Server settings (Vercel > Settings > Environment Variables, or .env.local):
     CLOUDINARY_URL            cloudinary://<api_key>:<api_secret>@<cloud_name>   (from the Cloudinary dashboard)
       or CLOUDINARY_CLOUD_NAME + CLOUDINARY_API_KEY + CLOUDINARY_API_SECRET
     CLOUDINARY_FOLDER         optional, default "sss"
     FIREBASE_SERVICE_ACCOUNT  to check admin sign-in (the same one /api/ai uses)
     ADMIN_EMAILS              optional extra admin check (the same as /api/ai)
   ============================================================ */
import crypto from "node:crypto";
import { cert, getApps, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";

const SIGN_TTL_S = 60 * 60;                 /* Cloudinary accepts a signature for one hour */
const PAYMENT_LIMIT = { max: 12, windowMs: 10 * 60 * 1000 };   /* per visitor IP, best effort per server instance */
const FORMATS = { image: "jpg,png,webp", video: "mp4,webm,mov" };

export function cloudinaryConfig(env = process.env) {
  let cloud = env.CLOUDINARY_CLOUD_NAME, key = env.CLOUDINARY_API_KEY, secret = env.CLOUDINARY_API_SECRET;
  const u = /^cloudinary:\/\/([^:]+):([^@]+)@([^/?#\s]+)/.exec(String(env.CLOUDINARY_URL || "").trim());
  if (u) { key = key || u[1]; secret = secret || u[2]; cloud = cloud || u[3]; }
  cloud = String(cloud || "").trim(); key = String(key || "").trim(); secret = String(secret || "").trim();
  return {
    cloud, key, secret,
    folder: String(env.CLOUDINARY_FOLDER || "sss").replace(/[^A-Za-z0-9_-]/g, "") || "sss",
    api: String(env.CLOUDINARY_API_BASE || "https://api.cloudinary.com").replace(/\/+$/, ""),          /* tests only */
    delivery: String(env.CLOUDINARY_DELIVERY_BASE || "https://res.cloudinary.com").replace(/\/+$/, ""), /* tests only */
    ok: !!(cloud && key && secret)
  };
}

/* Cloudinary's signature: the signed parameters sorted by name, joined as a=1&b=2, the API secret
   appended, SHA-1 in hex. file, cloud_name, resource_type and api_key are never signed. */
export function signParams(params, secret) {
  const s = Object.keys(params).filter(k => params[k] !== undefined && params[k] !== null && params[k] !== "")
    .sort().map(k => k + "=" + params[k]).join("&");
  return crypto.createHash("sha1").update(s + secret).digest("hex");
}

/* ---------- several Cloudinary accounts (free-quota fallback) ----------
   Account 1 = CLOUDINARY_URL, account 2 = CLOUDINARY_URL2 (or CLOUDINARY_URL_2), and so on up to 4.
   New uploads go to the first account under CLOUDINARY_SWITCH_AT_PERCENT (default 95) of its monthly credits;
   an account whose upload was refused for its quota is skipped for 30 minutes.
   A file's id says where it lives: ids of account n > 1 start with "a<n>a<n>" (e.g. a2a2…); every other id
   is account 1, so files uploaded before the switch keep working. vercel.json routes /_blob and /_vid the same way. */
export function cloudinaryAccounts(env = process.env) {
  const out = [], first = cloudinaryConfig(env);
  if (first.ok) out.push({ ...first, n: 1 });
  for (let n = 2; n <= 4; n++) {
    const url = env["CLOUDINARY_URL" + n] || env["CLOUDINARY_URL_" + n];
    if (!url) continue;
    const c = cloudinaryConfig({ ...env, CLOUDINARY_URL: url, CLOUDINARY_CLOUD_NAME: "", CLOUDINARY_API_KEY: "", CLOUDINARY_API_SECRET: "" });
    if (c.ok) out.push({ ...c, n });
  }
  return out;
}
export const idMarker = n => (n > 1 ? `a${n}a${n}` : "");
export function accountForId(accounts, id) {
  return accounts.find(a => a.n > 1 && String(id).startsWith(idMarker(a.n))) || accounts.find(a => a.n === 1) || accounts[0];
}
function newIdFor(n) {
  for (;;) {
    const id = crypto.randomBytes(16).toString("hex");
    if (n > 1) return idMarker(n) + id.slice(4);
    if (!/^a[2-9]a[2-9]/.test(id)) return id;            /* account-1 ids never look like another account's */
  }
}
const usageCache = new Map(), blocked = new Map();
async function usedPercent(a) {
  const hit = usageCache.get(a.cloud);
  if (hit && hit.until > Date.now()) return hit.value;
  let value = null;
  try {
    const r = await fetch(`${a.api}/v1_1/${a.cloud}/usage`, { headers: { Authorization: "Basic " + Buffer.from(a.key + ":" + a.secret).toString("base64") }, signal: AbortSignal.timeout(10000) });
    if (r.ok) { const j = await r.json(); const c = j.credits || {}; value = typeof c.used_percent === "number" ? c.used_percent : (c.limit ? (100 * c.usage) / c.limit : null); }
  } catch (e) { /* unknown: do not switch because of it */ }
  usageCache.set(a.cloud, { value, until: Date.now() + 10 * 60 * 1000 });
  return value;
}
async function pickAccount(accounts, env, avoid) {
  const now = Date.now(), switchAt = Number(env.CLOUDINARY_SWITCH_AT_PERCENT) || 95;
  for (const n of avoid) { const a = accounts.find(x => x.n === n); if (a) blocked.set(a.cloud, now + 30 * 60 * 1000); }
  const open = accounts.filter(a => !(blocked.get(a.cloud) > now));
  if (!open.length) return null;
  const used = await Promise.all(open.map(usedPercent));
  const i = used.findIndex(u => u == null || u < switchAt);
  if (i >= 0) return open[i];
  return open[used.indexOf(Math.min(...used))];        /* all near the limit: the least used one */
}

export function deliveryUrl(cfg, kind, id, width) {
  const tx = kind === "image" && width ? `f_auto,q_auto:good,c_limit,w_${width}/` : "";
  return `${cfg.delivery}/${cfg.cloud}/${kind === "video" ? "video" : "image"}/upload/${tx}${cfg.folder}/${id}`;
}

const NOT_SET = { ok: false, code: "media_not_configured", message: "Photo storage (Cloudinary) is not set up on the server yet. Add CLOUDINARY_URL to the server settings (see README, Photo storage)." };
const ALL_FULL = { ok: false, code: "quota_exhausted", message: "Every Cloudinary account has reached its free monthly limit. Uploads resume when the limit resets (start of the month), or add another account as CLOUDINARY_URL3." };
const BAD_KEYS = { ok: false, code: "media_bad_credentials", message: "Cloudinary refused the server's API key or secret. Copy them again from the Cloudinary dashboard (see README, Photo storage)." };

const healthCache = new Map();
async function health(cfg) {
  if (!cfg.ok) return NOT_SET;
  const hc = healthCache.get(cfg.cloud + cfg.key);
  if (hc && hc.until > Date.now()) return hc.value;
  /* Cloudinary's ping can take a few seconds on a cold connection: one retry with a longer wait.
     Only a definite answer (keys refused) is cached as a failure; a slow or unreachable ping is not. */
  let value;
  for (const ms of [10000, 15000]) {
    try {
      const r = await fetch(`${cfg.api}/v1_1/${cfg.cloud}/ping`, { headers: { Authorization: "Basic " + Buffer.from(cfg.key + ":" + cfg.secret).toString("base64") }, signal: AbortSignal.timeout(ms) });
      value = r.ok ? { ok: true } : (r.status === 401 || r.status === 403 || r.status === 404) ? BAD_KEYS
        : { ok: false, code: "media_unreachable", message: "Cloudinary did not answer (HTTP " + r.status + "). Uploads may fail; try again in a minute." };
    } catch (e) {
      value = { ok: false, code: "media_unreachable", message: "Cloudinary could not be reached from the server just now. Uploads may fail; try again in a minute." };
    }
    if (value.ok || value.code === "media_bad_credentials") break;
  }
  if (value.ok || value.code === "media_bad_credentials") healthCache.set(cfg.cloud + cfg.key, { value, until: Date.now() + (value.ok ? 10 * 60 * 1000 : 60 * 1000) });
  return value;
}
/* ok when at least one account answers; reports which account new uploads go to */
async function healthAll(accounts, env) {
  if (!accounts.length) return NOT_SET;
  const each = await Promise.all(accounts.map(health));
  const okAccounts = accounts.filter((a, i) => each[i].ok);
  if (!okAccounts.length) return each.find(v => v.code === "media_bad_credentials") || each[0];
  const active = await pickAccount(okAccounts, env, []);
  if (!active) return ALL_FULL;
  return { ok: true, accounts: accounts.length, active: active.n };
}

const hits = new Map();
function rateLimited(ip) {
  const now = Date.now(), list = (hits.get(ip) || []).filter(t => now - t < PAYMENT_LIMIT.windowMs);
  if (list.length >= PAYMENT_LIMIT.max) { hits.set(ip, list); return true; }
  list.push(now); hits.set(ip, list);
  if (hits.size > 5000) for (const [k, v] of hits) if (!v.some(t => now - t < PAYMENT_LIMIT.windowMs)) hits.delete(k);
  return false;
}
export function resetMediaState() { hits.clear(); healthCache.clear(); usageCache.clear(); blocked.clear(); }

function clientIp(req) {
  return String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() || req.socket?.remoteAddress || "unknown";
}

/* Default admin check: the same Firebase custom claim (and optional ADMIN_EMAILS list) as /api/ai.
   Resolves true for an admin, false for anyone else (including signed-out visitors). */
async function firebaseAdminCheck(req) {
  const token = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  if (!token) return false;
  if (!getApps().length) initializeApp({ credential: cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
  try {
    const who = await getAuth().verifyIdToken(token);
    const list = String(process.env.ADMIN_EMAILS || "").toLowerCase().split(",").map(s => s.trim()).filter(Boolean);
    return who.admin === true && (!list.length || list.includes(String(who.email || "").toLowerCase()));
  } catch (e) {
    return false;
  }
}

export function createMediaHandler({ isAdmin = firebaseAdminCheck, env = () => process.env } = {}) {
  return async function handler(req, res) {
    const E = env(), accounts = cloudinaryAccounts(E);
    if (req.method === "GET") return res.status(200).json(await healthAll(accounts, E));
    if (req.method !== "POST") return res.status(405).json({ code: "invalid_request", message: "Use GET or POST" });
    if (!accounts.length) return res.status(503).json(NOT_SET);

    let body;
    try { body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : (req.body || {}); }
    catch (e) { return res.status(400).json({ code: "invalid_request", message: "The request was not valid JSON" }); }

    let admin = false;
    try { admin = await isAdmin(req); }
    catch (e) { return res.status(500).json({ code: "upstream_error", message: "FIREBASE_SERVICE_ACCOUNT is missing or invalid on the server" }); }

    if (body.action === "sign") {
      const purpose = body.purpose === "admin" ? "admin" : "payment";
      const kind = body.kind === "video" ? "video" : "image";
      if (purpose === "admin" && !admin) return res.status(403).json({ code: "not_granted", message: "Only a signed-in store admin can upload product photos. Sign in again." });
      if (purpose === "payment") {
        if (kind !== "image") return res.status(400).json({ code: "invalid_request", message: "A payment screenshot must be a photo" });
        if (!admin && rateLimited(clientIp(req))) return res.status(429).json({ code: "rate_limited", message: "Too many uploads from this connection. Wait a few minutes and try again." });
      }
      /* avoid: accounts whose upload the browser just saw refused for quota (retry goes to the next one) */
      const avoid = (Array.isArray(body.avoid) ? body.avoid : []).map(Number).filter(n => n >= 1 && n <= 4).slice(0, 4);
      const cfg = await pickAccount(accounts, E, avoid);
      if (!cfg) return res.status(503).json(ALL_FULL);
      const id = newIdFor(cfg.n);
      const params = {
        public_id: `${cfg.folder}/${id}`,
        timestamp: Math.floor(Date.now() / 1000),
        overwrite: "false",                                   /* a signature can never replace an existing file */
        allowed_formats: FORMATS[kind],
        tags: purpose === "payment" ? "sss,payment" : "sss"
      };
      return res.status(200).json({
        id, kind, account: cfg.n, expiresIn: SIGN_TTL_S,
        uploadUrl: `${cfg.api}/v1_1/${cfg.cloud}/${kind}/upload`,
        fields: { ...params, api_key: cfg.key, signature: signParams(params, cfg.secret) }
      });
    }

    if (body.action === "delete") {
      if (!admin) return res.status(403).json({ code: "not_granted", message: "Only a store admin can delete files" });
      const id = String(body.id || "");
      if (!/^[0-9a-f]{32}$/.test(id)) return res.status(400).json({ code: "invalid_request", message: "Unknown file" });
      const home = accountForId(accounts, id);
      for (const cfg of [home, ...accounts.filter(a => a !== home)]) for (const kind of ["image", "video"]) {
        const params = { public_id: `${cfg.folder}/${id}`, timestamp: Math.floor(Date.now() / 1000), invalidate: "true" };
        const form = new URLSearchParams({ ...params, api_key: cfg.key, signature: signParams(params, cfg.secret) });
        try {
          const r = await fetch(`${cfg.api}/v1_1/${cfg.cloud}/${kind}/destroy`, { method: "POST", body: form, signal: AbortSignal.timeout(15000) });
          const j = await r.json().catch(() => ({}));
          if (j.result === "ok") return res.status(200).json({ deleted: true });
        } catch (e) { /* try the other kind, then report */ }
      }
      return res.status(200).json({ deleted: false });
    }

    return res.status(400).json({ code: "invalid_request", message: "Unknown action" });
  };
}

export default createMediaHandler();
