/* ============================================================
   /api/ai : calls Google Gemini for the admin's AI features
   ("Write with AI", the AI Product Generator's product finder and listing).
   Runs on the server (Vercel), so the Gemini keys are never sent to browsers.
   Only signed-in admins can use it: Firebase custom claim admin:true AND,
   when ADMIN_EMAILS is set, an email on that list.

     POST /api/ai   {prompt, images?, json?, schema?} -> {text, ai}
     GET  /api/ai   -> {ai}   key status only (labels like "Key 2", never a key)

   Environment variables (Vercel > Project > Settings > Environment Variables):
     GEMINI_API_KEY_1, _2, _3  Gemini keys, used in this order (Key 1 is the primary).
                               Also accepted: GEMINI_API_KEY (comes first), GEMINI_API_KEY2, ...
     GEMINI_MODEL              optional, e.g. gemini-3.6-flash (check AI Studio for current names)
     ADMIN_EMAILS              optional extra check, comma separated
     FIREBASE_SERVICE_ACCOUNT  the whole service-account JSON, pasted as one line
     GEMINI_API_BASE           tests only: point at a mock server instead of Google

   Key rotation: a key that answers 429 (quota) is set aside and the same request is sent
   with the next key, so the admin's photo and form are untouched. A per-minute limit sets the
   key aside for about a minute; a daily limit until Google says it resets. Temporary 500/503
   errors are retried on the same key with growing waits. Bad requests and rejected keys are
   never rotated: they are reported. Key state lives in this server instance's memory, so a
   fresh Vercel instance re-learns it with one extra 429 at most.
   Gemini quotas are per Google Cloud project: keys from the same project share one quota.

   geminiGenerate() is also used by the local test server (scripts/local/server.mjs),
   so there is one Gemini implementation.
   ============================================================ */
import crypto from "node:crypto";
import { cert, getApps, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";

const TIMEOUT_MS = 45_000;
const BACKOFF_MS = [1_000, 3_000];            // 500/503/network: two more tries on the same key
const BUDGET_MS = 110_000;                    // no new attempt after this (keeps under the function time limit)
const MINUTE_COOLDOWN_MS = 60_000;            // per-minute limit without a retry hint
const DAILY_FALLBACK_MS = 60 * 60_000;        // daily limit without a reset hint: look again in an hour
const MAX_IMAGES = 3;
const MAX_IMAGE_B64 = 6_800_000;              // about 5 MB of image data
const MAX_PROMPT = 30_000;
const MAX_SCHEMA = 20_000;

export class AiError extends Error {
  constructor(status, code, message, ai) { super(message); this.status = status; this.code = code; this.ai = ai; }
}

/* ---------- keys ---------- */
const fingerprint = key => crypto.createHash("sha256").update(key).digest("hex").slice(0, 16);

/* All configured keys in order: GEMINI_API_KEY first, then GEMINI_API_KEY_1 / GEMINI_API_KEY1, 2, 3...
   The same key under two names is used once. Returned objects hold the key for this module only. */
export function geminiKeys(env = process.env) {
  const found = [];
  for (const [name, value] of Object.entries(env || {})) {
    const m = /^GEMINI_API_KEY(?:_?(\d{1,2}))?$/.exec(name);
    const key = String(value || "").trim();
    if (m && key) found.push({ name, order: m[1] === undefined ? 0 : +m[1], key });
  }
  found.sort((a, b) => a.order - b.order || a.name.localeCompare(b.name));
  const seen = new Set();
  return found.filter(k => !seen.has(k.key) && seen.add(k.key)).slice(0, 9)
    .map((k, i) => ({ key: k.key, name: k.name, label: "Key " + (i + 1), id: fingerprint(k.key) }));
}

/* id -> { status: "rate_limited" | "unavailable" | "invalid", until, reason } (missing = active) */
const KEY_STATE = new Map();

function stateOf(k, now = Date.now()) {
  const s = KEY_STATE.get(k.id);
  if (!s) return { status: "active" };
  if (s.until <= now) { KEY_STATE.delete(k.id); return { status: "active" }; }
  return s;
}

/* What the admin may see: labels, setting names and states. Never a key. */
export function keyStatus(env = process.env) {
  const now = Date.now(), keys = geminiKeys(env);
  const list = keys.map(k => { const s = stateOf(k, now); return { label: k.label, name: k.name, status: s.status, until: s.until ? new Date(s.until).toISOString() : null, reason: s.reason || "" }; });
  const active = list.find(k => k.status === "active");
  return { active: active ? active.label : null, keys: list, total: list.length };
}

/* Test helper: forget every key's state. */
export function resetKeyState() { KEY_STATE.clear(); }

function quotaInfo(data) {
  const details = (data && data.error && data.error.details) || [];
  const daily = details.some(d => (d.violations || []).some(v => /PerDay/i.test(String(v.quotaId || ""))));
  const delay = details.map(d => d.retryDelay).find(Boolean);
  return { daily, retryMs: delay ? Math.max(1_000, (parseFloat(delay) || 0) * 1000) : 0 };
}

function markLimited(k, data) {
  const q = quotaInfo(data);
  const until = Date.now() + (q.retryMs || (q.daily ? DAILY_FALLBACK_MS : MINUTE_COOLDOWN_MS));
  const s = q.daily ? { status: "unavailable", until, reason: "daily limit reached" } : { status: "rate_limited", until, reason: "per-minute limit reached" };
  KEY_STATE.set(k.id, s);
  console.info(`[ai] ${k.label} (${k.name}): ${s.reason}, set aside until ${new Date(until).toISOString()}`);
  return s;
}

const hoursUntil = iso => { const h = (new Date(iso) - Date.now()) / 3_600_000; return h < 1 ? Math.max(1, Math.ceil(h * 60)) + " min" : "about " + Math.ceil(h) + " h"; };

function allLimitedError(env, switched) {
  const st = keyStatus(env), n = st.total;
  const ai = { key: null, switched, ...st };
  const allDaily = st.keys.every(k => k.status === "unavailable" || k.status === "invalid");
  const when = st.keys.filter(k => k.until).map(k => `${k.label} ${k.status === "unavailable" ? "resets" : "is free again"} in ${hoursUntil(k.until)}`).join(", ");
  if (allDaily) return new AiError(429, "quota_exhausted", `All ${n} Gemini key${n === 1 ? " has" : "s have"} reached today's limit${when ? " (" + when + ")" : ""}. Until then, write the listing yourself, or raise the limit in Google AI Studio.`, ai);
  return new AiError(429, "rate_limited", `All ${n} Gemini key${n === 1 ? " is" : "s are"} at their per-minute limit${when ? " (" + when + ")" : ""}. Trying again shortly.`, ai);
}

/* ---------- one call, with backoff for temporary errors ---------- */
async function callKey(k, url, request, started) {
  for (let attempt = 0; ; attempt++) {
    if (Date.now() - started > BUDGET_MS) throw new AiError(504, "upstream_error", "Gemini took too long to answer");
    let r, data;
    try {
      r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", "x-goog-api-key": k.key }, body: request, signal: AbortSignal.timeout(TIMEOUT_MS) });
      data = await r.json().catch(() => ({}));
    } catch (e) {
      if (attempt < BACKOFF_MS.length) { await sleep(BACKOFF_MS[attempt]); continue; }
      throw new AiError(504, "upstream_error", e && e.name === "TimeoutError" ? "Gemini took too long to answer" : "Could not reach Gemini");
    }
    if (r.status >= 500 && attempt < BACKOFF_MS.length) { await sleep(BACKOFF_MS[attempt]); continue; }
    return { r, data };
  }
}
const sleep = ms => new Promise(s => setTimeout(s, ms));

/* Validates the request and calls Gemini, rotating keys on quota errors.
   Returns { text, ai } where ai = { key, keyName, switched: [{from, to, reason}], active, keys, total }. Throws AiError. */
export async function geminiGenerate(body, env = process.env) {
  const keys = geminiKeys(env);
  if (!keys.length) throw new AiError(500, "upstream_error", "No Gemini API key is set on the server");
  const prompt = typeof body?.prompt === "string" ? body.prompt : "";
  if (!prompt || prompt.length > MAX_PROMPT) throw new AiError(400, "invalid_request", "Prompt missing or too long");
  const images = Array.isArray(body.images) ? body.images : [];
  if (images.length > MAX_IMAGES) throw new AiError(400, "image_rejected", `At most ${MAX_IMAGES} photos per request`);

  const parts = [{ text: prompt }];
  for (const im of images) {
    if (!im || !/^image\/(jpeg|png|webp)$/.test(im.mime) || typeof im.data !== "string" || !/^[A-Za-z0-9+/=]+$/.test(im.data)) {
      throw new AiError(400, "image_rejected", "Photos must be JPG, PNG or WebP");
    }
    if (im.data.length > MAX_IMAGE_B64) throw new AiError(413, "image_rejected", "Photo is larger than about 5 MB");
    parts.push({ inline_data: { mime_type: im.mime, data: im.data } });
  }

  const generationConfig = body.json ? { responseMimeType: "application/json", temperature: 0.4 } : { temperature: 0.7 };
  if (body.json && body.schema && typeof body.schema === "object") {
    if (JSON.stringify(body.schema).length > MAX_SCHEMA) throw new AiError(400, "invalid_request", "Schema too large");
    generationConfig.responseJsonSchema = body.schema;
  }

  const model = env.GEMINI_MODEL || "gemini-3.6-flash";
  const base = String(env.GEMINI_API_BASE || "https://generativelanguage.googleapis.com").replace(/\/+$/, "");
  const url = base + "/v1beta/models/" + encodeURIComponent(model) + ":generateContent";
  const request = JSON.stringify({ contents: [{ role: "user", parts }], generationConfig });

  const started = Date.now(), switched = [];
  /* keys that are limited or refused wait (they are retried later); every other key is tried in order */
  const usable = keys.filter(k => stateOf(k).status === "active");
  if (!usable.length) throw keys.every(x => stateOf(x).status === "invalid") ? new AiError(502, "key_invalid", "Every Gemini key was refused by Google. Check the keys in the server settings.", { key: null, switched, ...keyStatus(env) }) : allLimitedError(env, switched);
  let lastKeyError = null;
  const moveOn = (k, i, reason) => {
    const next = usable[i + 1];
    if (next) { switched.push({ from: k.label, to: next.label, reason }); console.info(`[ai] switched from ${k.label} to ${next.label} (${reason})`); }
    return !!next;
  };

  for (let i = 0; i < usable.length; i++) {
    const k = usable[i];
    const { r, data } = await callKey(k, url, request, started);
    const info = () => ({ key: k.label, keyName: k.name, switched, ...keyStatus(env) });

    const reason = String(data?.error?.details?.map(d => d.reason).filter(Boolean)[0] || data?.error?.status || "");
    /* quota: set the key aside and use the next one */
    if (r.status === 429 || reason === "RESOURCE_EXHAUSTED" || /quota/i.test(String(data?.error?.message || "")) && r.status !== 400) {
      const s = markLimited(k, data);
      if (moveOn(k, i, s.reason)) continue;
      throw lastKeyError && !keys.some(x => stateOf(x).status === "unavailable" || stateOf(x).status === "rate_limited") ? lastKeyError : allLimitedError(env, switched);
    }
    /* this key is refused (revoked, blocked, no access): set it aside for 10 minutes and use the next one */
    if (r.status === 401 || r.status === 403 || /API_KEY_INVALID|API_KEY_SERVICE_BLOCKED|PERMISSION_DENIED|UNAUTHENTICATED/.test(reason)) {
      KEY_STATE.set(k.id, { status: "invalid", until: Date.now() + 10 * 60_000, reason: "refused by Google" });
      console.info(`[ai] ${k.label} (${k.name}) refused by Google (${r.status} ${reason})`);
      lastKeyError = new AiError(502, "key_invalid", `${k.label} (${k.name}) was refused by Google. Check that key in the server settings.`, info());
      if (moveOn(k, i, "refused by Google")) continue;
      throw usable.length > 1 && keys.some(x => ["unavailable", "rate_limited"].includes(stateOf(x).status)) ? allLimitedError(env, switched) : lastKeyError;
    }
    /* Gemini overloaded even after retries: try another key before giving up */
    if (r.status >= 500) {
      lastKeyError = new AiError(r.status === 503 ? 503 : 502, "upstream_error", r.status === 503 ? "Gemini is busy right now, try again shortly" : "Gemini error " + r.status, info());
      if (moveOn(k, i, "Gemini error " + r.status)) continue;
      throw lastKeyError;
    }
    if (r.status === 400 || r.status === 404) throw new AiError(400, "invalid_request", "Gemini could not accept this request" + (r.status === 404 ? " (model not found: check GEMINI_MODEL)" : ""), info());
    if (!r.ok) throw new AiError(502, "upstream_error", "Gemini error " + r.status, info());
    if (data.promptFeedback?.blockReason) throw new AiError(422, "refused", "Gemini declined this request", info());

    const cand = (data.candidates || [])[0] || {};
    if (["SAFETY", "RECITATION", "PROHIBITED_CONTENT", "BLOCKLIST", "SPII", "IMAGE_SAFETY"].includes(cand.finishReason)) {
      throw new AiError(422, "refused", "Gemini declined this request", info());
    }
    const text = (cand.content?.parts || []).map(p => (p.thought ? "" : p.text || "")).join("");
    if (!text.trim()) throw new AiError(502, "empty_completion", "Gemini returned no text", info());
    KEY_STATE.delete(k.id);   /* it works: clear any old "refused" mark */
    return { text, ai: info() };
  }
  throw allLimitedError(env, switched);
}

function initAdmin() {
  if (getApps().length) return;
  initializeApp({ credential: cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
}

const errorBody = e => ({ code: e.code, message: e.message, ...(e.ai ? { ai: e.ai } : {}) });

export default async function handler(req, res) {
  if (req.method !== "POST" && req.method !== "GET") return res.status(405).json({ code: "invalid_request", message: "Use POST" });
  if (!geminiKeys(process.env).length) return res.status(500).json({ code: "upstream_error", message: "No Gemini API key is set on the server" });

  try {
    initAdmin();
  } catch (e) {
    return res.status(500).json({ code: "upstream_error", message: "FIREBASE_SERVICE_ACCOUNT is missing or invalid on the server" });
  }

  /* who is asking? */
  try {
    const token = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
    const who = await getAuth().verifyIdToken(token);
    const list = String(process.env.ADMIN_EMAILS || "").toLowerCase().split(",").map(s => s.trim()).filter(Boolean);
    if (who.admin !== true || (list.length && !list.includes(String(who.email || "").toLowerCase()))) {
      return res.status(403).json({ code: "not_granted", message: "Not an admin" });
    }
  } catch (e) {
    return res.status(401).json({ code: "not_granted", message: "Sign in again" });
  }

  if (req.method === "GET") return res.status(200).json({ ai: keyStatus(process.env) });

  let body;
  try {
    body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : (req.body || {});
  } catch (e) {
    return res.status(400).json({ code: "invalid_request", message: "The request was not valid JSON" });
  }

  try {
    return res.status(200).json(await geminiGenerate(body));
  } catch (e) {
    if (e instanceof AiError) return res.status(e.status).json(errorBody(e));
    return res.status(500).json({ code: "upstream_error", message: "Unexpected server error" });
  }
}
