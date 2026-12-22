/* ============================================================
   Local test server: run the complete store on this computer before
   Firebase exists.

     npm run local

   The real index.html, admin.html and sss-backend.js run unchanged. This
   server swaps the four Firebase scripts for firebase-shim.js in memory
   and enforces firestore.rules and storage.rules here, on the server.
   If you change those rules files, change the rules section below too.

   Settings: PORT (default 3000), SSS_LOCAL_DATA (default .local-data).
   Node built-ins only. Listens on this computer only (127.0.0.1).

     npm run local:firebase      (node scripts/local/server.mjs --firebase)

   Real-Firebase mode: the pages run against your real Firebase project, exactly
   as on Vercel: real firebase-config.js and Firebase scripts, real sign-in,
   real Firestore/Storage rules. /api/ai runs the real Vercel function
   (api/ai.js, with token + admin-claim check) using .env.local, and
   /_blob/<id> is passed through to your Storage bucket like vercel.json does.
   No local database is used in this mode.
   ============================================================ */
import http from "node:http";
import crypto from "node:crypto";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";

import aiHandler, { AiError, aiGenerate, geminiKeys, keyStatus } from "../../api/ai.js";
import mediaHandler, { createMediaHandler, cloudinaryConfig, cloudinaryAccounts, accountForId, deliveryUrl } from "../../api/media.js";

const FIREBASE_MODE = process.argv.includes("--firebase");

const scrypt = promisify(crypto.scrypt);

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..", "..");
const DATA = process.env.SSS_LOCAL_DATA ? resolve(process.env.SSS_LOCAL_DATA) : join(ROOT, ".local-data");
const BLOBS = join(DATA, "blobs");
const DB_FILE = join(DATA, "db.json");
const AUTH_FILE = join(DATA, "auth.json");
const LOGIN_FILE = join(DATA, "admin-login.txt");
const PORT = Number(process.env.PORT || (FIREBASE_MODE ? 3001 : 3000));

const ADMIN_EMAIL = "admin@local.test";
const MB = 1024 * 1024;
const MAX_DOC_BODY = 1.1 * MB;
const MAX_UPLOAD_DRAIN = 64 * MB;
const MAX_LOGIN_FAILURES = 8;
const LOGIN_BLOCK_MS = 5 * 60 * 1000;

const FIREBASE_TAGS = /[ \t]*<script src="https:\/\/www\.gstatic\.com\/firebasejs\/[^"]+\/firebase-(?:app|auth|firestore|storage)-compat\.js"><\/script>\r?\n?/g;
const SHIM_TAG = '<script src="/__local/firebase-shim.js"></script>\n';
const LOCAL_CONFIG = `window.SSS_FIREBASE_CONFIG = {
  apiKey: "local-dev-key",
  authDomain: "localhost",
  projectId: "local-dev",
  storageBucket: "local-dev.local",
  appId: "local-dev"
};
window.SSS_USE_AI_BG = false;
window.SSS_AI_WORKER_URL = "http://127.0.0.1:8765";
`;
const SEED = {
  products: {},
  orders: {},
  aiJobs: {},
  settings: {
    store: {
      delivery: 450,
      whatsapp: "923185619382",
      accountName: "Saim Shahzad",
      accountNumber: "0318 5619382",
      bankTitle: "",
      bankName: "",
      bankAccount: "",
      bankIban: ""
    }
  }
};
const CONTENT_TYPES = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif",
  svg: "image/svg+xml", ico: "image/x-icon", mp4: "video/mp4", webm: "video/webm",
  css: "text/css; charset=utf-8", js: "text/javascript; charset=utf-8", woff2: "font/woff2"
};

class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
const denied = () => new ApiError(403, "permission-denied", "Missing or insufficient permissions.");
const invalid = message => new ApiError(400, "invalid-argument", message);
const storageDenied = () => new ApiError(403, "storage/unauthorized", "User does not have permission to access this object.");

/* ---------- rules: mirrors firestore.rules and storage.rules ---------- */
const ORDER_KEYS = new Set(["no", "at", "status", "name", "phone", "city", "area", "address", "note", "method", "paid", "codDue", "total", "senderName", "senderPhone", "items", "screenshot"]);
const ORDER_METHODS = new Set(["cod", "easypaisa", "jazzcash", "bank"]);
const isAdmin = who => who?.admin === true;
const isText = (v, max) => typeof v === "string" && [...v].length <= max;
const isNumber = v => typeof v === "number";

function validOrder(d, id) {
  const keys = Object.keys(d);
  return keys.length === ORDER_KEYS.size && keys.every(k => ORDER_KEYS.has(k))
    && d.no === id
    && d.status === "payment-to-verify"
    && isText(d.at, 40)
    && isText(d.name, 200) && d.name.length > 0
    && isText(d.phone, 30)
    && isText(d.city, 120)
    && isText(d.area, 300)
    && isText(d.address, 1000)
    && isText(d.note, 2000)
    && isText(d.senderName, 120)
    && isText(d.senderPhone, 20)
    && ORDER_METHODS.has(d.method)
    && isNumber(d.paid) && d.paid >= 0
    && isNumber(d.codDue) && d.codDue >= 0
    && isNumber(d.total) && d.total > 0
    && Array.isArray(d.items) && d.items.length > 0 && d.items.length <= 50
    && (d.screenshot === null || (typeof d.screenshot === "string" && /^[0-9a-f]{32}$/.test(d.screenshot)));
}

const ADMIN_ONLY_READ = new Set(["orders", "aiJobs"]);
const canRead = (collection, who) => !ADMIN_ONLY_READ.has(collection) || isAdmin(who);

function canWrite(collection, op, who, id, data) {
  if (collection === "orders" && op === "create") return validOrder(data, id);
  return isAdmin(who);
}

function canUpload({ exists, who, size, contentType }) {
  if (exists) return isAdmin(who);
  return (isAdmin(who) && size < 20 * MB)
    || (size < 8 * MB && /^image\/(png|jpeg|webp)$/.test(contentType));
}

/* ---------- storage on disk ---------- */
function readJson(file) {
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new Error(`${file} is damaged and could not be read. Fix it, or delete the data folder to start fresh.`);
  }
}
function writeAtomic(file, content) {
  const temp = `${file}.tmp`;
  writeFileSync(temp, content, { mode: 0o600 });
  renameSync(temp, file);
}

mkdirSync(BLOBS, { recursive: true });

let db = readJson(DB_FILE);
if (!db) {
  db = structuredClone(SEED);
  writeAtomic(DB_FILE, JSON.stringify(db, null, 2));
}
for (const name of Object.keys(SEED)) db[name] ??= {};

const bootId = crypto.randomBytes(6).toString("hex");
let changeCount = 0;

/* Applies a change only if it reaches the disk, so memory and the file cannot disagree. */
function commit(change) {
  const before = JSON.stringify(db);
  change();
  try {
    writeAtomic(DB_FILE, JSON.stringify(db, null, 2));
  } catch (e) {
    db = JSON.parse(before);
    throw e;
  }
  changeCount++;
}

const blobFile = id => join(BLOBS, id);
const blobMetaFile = id => join(BLOBS, `${id}.json`);

/* ---------- accounts and sessions ---------- */
const sessions = new Map();
const loginFailures = new Map();
const dummySalt = crypto.randomBytes(16);
const dummyHash = await scrypt(crypto.randomBytes(16), dummySalt, 64);

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = await scrypt(password, salt, 64);
  return { salt: salt.toString("hex"), hash: hash.toString("hex") };
}
async function passwordMatches(password, account) {
  const salt = account ? Buffer.from(account.salt, "hex") : dummySalt;
  const expected = account ? Buffer.from(account.hash, "hex") : dummyHash;
  const actual = await scrypt(password, salt, 64);
  return crypto.timingSafeEqual(actual, expected) && Boolean(account);
}

function readSavedPassword() {
  if (!existsSync(LOGIN_FILE)) return null;
  return /^Password: (.+)$/m.exec(readFileSync(LOGIN_FILE, "utf8"))?.[1]?.trim() ?? null;
}

/* The saved password must still match its hash, otherwise the one printed at startup would not work. */
async function loadAccounts() {
  const store = readJson(AUTH_FILE) ?? { accounts: [] };
  const existing = store.accounts.find(a => a.email === ADMIN_EMAIL);
  const saved = readSavedPassword();
  if (existing && saved && await passwordMatches(saved, existing)) return { accounts: store.accounts, password: saved };

  const password = crypto.randomBytes(18).toString("base64url");
  const admin = { uid: existing?.uid ?? crypto.randomBytes(14).toString("hex"), email: ADMIN_EMAIL, admin: true, ...await hashPassword(password) };
  const accounts = [...store.accounts.filter(a => a.email !== ADMIN_EMAIL), admin];
  writeAtomic(AUTH_FILE, JSON.stringify({ accounts }, null, 2));
  writeAtomic(LOGIN_FILE, `SSS Wardrobe local test admin. Works only on the local test server.\nEmail: ${ADMIN_EMAIL}\nPassword: ${password}\n`);
  return { accounts, password };
}

const { accounts, password: adminPassword } = await loadAccounts();

function sessionFor(req) {
  const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
  return token ? sessions.get(token) ?? null : null;
}

function isLoginBlocked(email) {
  const entry = loginFailures.get(email);
  if (!entry) return false;
  if (Date.now() > entry.until) {
    loginFailures.delete(email);
    return false;
  }
  return entry.count >= MAX_LOGIN_FAILURES;
}
function recordLoginFailure(email) {
  const now = Date.now();
  for (const [key, value] of loginFailures) if (now > value.until) loginFailures.delete(key);
  const count = (loginFailures.get(email)?.count ?? 0) + 1;
  loginFailures.set(email, { count, until: now + LOGIN_BLOCK_MS });
}

async function login(body) {
  const email = typeof body?.email === "string" ? body.email.trim().toLowerCase().slice(0, 320) : "";
  const password = typeof body?.password === "string" ? body.password.slice(0, 1024) : "";
  if (isLoginBlocked(email)) throw new ApiError(429, "auth/too-many-requests", "Too many attempts.");
  const account = accounts.find(a => a.email === email);
  if (!await passwordMatches(password, account)) {
    recordLoginFailure(email);
    throw new ApiError(400, "auth/invalid-credential", "Invalid credential.");
  }
  loginFailures.delete(email);
  const token = crypto.randomBytes(32).toString("hex");
  sessions.set(token, { uid: account.uid, email: account.email, admin: account.admin === true });
  return { token, uid: account.uid, email: account.email, displayName: null };
}

/* ---------- http helpers ---------- */
const headerRules = JSON.parse(readFileSync(join(ROOT, "vercel.json"), "utf8")).headers
  .map(rule => ({ pattern: new RegExp(`^${rule.source}$`), headers: rule.headers }));

function applyHostingHeaders(res, pathname) {
  for (const rule of headerRules) {
    if (rule.pattern.test(pathname)) for (const { key, value } of rule.headers) res.setHeader(key, value);
  }
}

function sendJson(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}
function notFound(res) {
  res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
  res.end("Not found");
}
function sendContent(req, res, content, contentType) {
  res.writeHead(200, { "Content-Type": contentType, "Content-Length": Buffer.byteLength(content), "Cache-Control": "no-store" });
  res.end(req.method === "HEAD" ? undefined : content);
}
function sendFile(req, res, file, contentType) {
  if (!existsSync(file)) return notFound(res);
  sendContent(req, res, readFileSync(file), contentType);
}

function sendPage(req, res, name) {
  if (FIREBASE_MODE) return sendFile(req, res, join(ROOT, name), "text/html; charset=utf-8");
  let tags = 0;
  const html = readFileSync(join(ROOT, name), "utf8").replace(FIREBASE_TAGS, () => (++tags === 1 ? SHIM_TAG : ""));
  if (tags !== 4) throw new Error(`${name}: expected 4 Firebase script tags, found ${tags}`);
  sendContent(req, res, html, "text/html; charset=utf-8");
}

/* Keeps reading past the limit so the browser can receive our answer, but only up to a hard cap. */
function readBody(req, limit) {
  return new Promise((done, fail) => {
    const chunks = [];
    let size = 0;
    req.on("data", chunk => {
      size += chunk.length;
      if (size > MAX_UPLOAD_DRAIN) return req.destroy();
      if (size <= limit) chunks.push(chunk);
    });
    req.on("end", () => done({ buffer: Buffer.concat(chunks), size, tooLarge: size > limit }));
    req.on("error", fail);
  });
}

async function readJsonBody(req) {
  const { buffer, tooLarge } = await readBody(req, MAX_DOC_BODY);
  if (tooLarge) throw invalid("The document is too large.");
  if (!buffer.length) return {};
  try {
    return JSON.parse(buffer.toString("utf8"));
  } catch {
    throw invalid("The request was not valid JSON.");
  }
}

function decodeSegment(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw invalid("Invalid path.");
  }
}

/* ---------- database ---------- */
function assertValidDocId(id) {
  const valid = id.length > 0 && Buffer.byteLength(id) <= 1500 && id !== "." && id !== ".." && !id.includes("/") && !/^__.*__$/.test(id);
  if (!valid) throw invalid("Invalid document id.");
}

function assertFirestoreValue(value, depth = 0, insideArray = false) {
  if (depth > 20) throw invalid("The document is nested too deeply.");
  if (Array.isArray(value)) {
    if (insideArray) throw invalid("Nested arrays are not supported.");
    value.forEach(item => assertFirestoreValue(item, depth + 1, true));
  } else if (value && typeof value === "object") {
    Object.values(value).forEach(item => assertFirestoreValue(item, depth + 1, false));
  }
}

function documentData(body) {
  const data = body?.data;
  if (!data || typeof data !== "object" || Array.isArray(data)) throw invalid("A document must be an object.");
  assertFirestoreValue(data);
  return data;
}

async function handleDb(req, res, who, match) {
  const collection = decodeSegment(match[1]);
  const id = match[2] === undefined ? null : decodeSegment(match[2]);
  const docs = Object.hasOwn(SEED, collection) ? db[collection] : null;
  if (!docs) throw denied();

  if (id === null) {
    if (req.method !== "GET") throw new ApiError(405, "unimplemented", "Method not allowed.");
    if (!canRead(collection, who)) throw denied();
    const ids = Object.keys(docs).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return sendJson(res, 200, { docs: ids.map(docId => ({ id: docId, data: docs[docId] })) });
  }

  assertValidDocId(id);
  const exists = Object.hasOwn(docs, id);

  if (req.method === "GET") {
    if (!canRead(collection, who)) throw denied();
    return sendJson(res, 200, { exists, data: exists ? docs[id] : null });
  }

  if (req.method === "PUT") {
    const data = documentData(await readJsonBody(req));
    if (!canWrite(collection, Object.hasOwn(docs, id) ? "update" : "create", who, id, data)) throw denied();
    commit(() => { db[collection][id] = data; });
    return sendJson(res, 200, {});
  }

  if (req.method === "PATCH") {
    const data = documentData(await readJsonBody(req));
    if (!canWrite(collection, "update", who, id, data)) throw denied();
    if (!Object.hasOwn(docs, id)) throw new ApiError(404, "not-found", "No document to update.");
    commit(() => { db[collection][id] = { ...db[collection][id], ...data }; });
    return sendJson(res, 200, {});
  }

  if (req.method === "DELETE") {
    if (!canWrite(collection, "delete", who, id, null)) throw denied();
    commit(() => { delete db[collection][id]; });
    return sendJson(res, 200, {});
  }

  throw new ApiError(405, "unimplemented", "Method not allowed.");
}

/* ---------- file storage ---------- */
async function handleStorage(req, res, who, pathname) {
  if (pathname === "/__local/storage/assets" && req.method === "GET") {
    if (!isAdmin(who)) throw storageDenied();
    const ids = readdirSync(BLOBS).filter(name => /^[0-9a-f]{32}$/.test(name));
    return sendJson(res, 200, { items: ids });
  }

  const id = /^\/__local\/storage\/assets\/([0-9a-f]{32})$/.exec(pathname)?.[1];

  if (req.method === "PUT") {
    const limit = isAdmin(who) ? 20 * MB : 8 * MB;
    const { buffer, size, tooLarge } = await readBody(req, limit);
    if (!id || tooLarge) throw storageDenied();
    const contentType = req.headers["content-type"] ?? "application/octet-stream";
    if (!canUpload({ exists: existsSync(blobMetaFile(id)), who, size, contentType })) throw storageDenied();
    writeAtomic(blobFile(id), buffer);
    writeAtomic(blobMetaFile(id), JSON.stringify({ contentType, size }));
    return sendJson(res, 200, { name: `assets/${id}`, size, contentType });
  }

  if (req.method === "DELETE") {
    if (!isAdmin(who) || !id) throw storageDenied();
    if (!existsSync(blobMetaFile(id))) throw new ApiError(404, "storage/object-not-found", "No object exists at this path.");
    rmSync(blobMetaFile(id));
    rmSync(blobFile(id), { force: true });
    return sendJson(res, 200, {});
  }

  throw storageDenied();
}

function serveBlob(req, res, id) {
  const meta = readJson(blobMetaFile(id));
  if (!meta || !existsSync(blobFile(id))) return notFound(res);
  const contentType = /^[\w.+-]+\/[\w.+-]+(;[ -~]*)?$/.test(meta.contentType) ? meta.contentType : "application/octet-stream";
  const total = meta.size;
  let start = 0;
  let end = total - 1;
  let status = 200;
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "");
  if (range && (range[1] || range[2])) {
    if (range[1]) {
      start = Number(range[1]);
      if (range[2]) end = Math.min(Number(range[2]), end);
    } else {
      start = Math.max(total - Number(range[2]), 0);
    }
    if (start > end || start >= total) {
      res.writeHead(416, { "Content-Range": `bytes */${total}` });
      return res.end();
    }
    status = 206;
    res.setHeader("Content-Range", `bytes ${start}-${end}/${total}`);
  }
  res.writeHead(status, {
    "Content-Type": contentType,
    "Content-Length": total === 0 ? 0 : end - start + 1,
    "Accept-Ranges": "bytes",
    "Cache-Control": "no-cache"
  });
  if (req.method === "HEAD" || total === 0) return res.end();
  createReadStream(blobFile(id), { start, end }).on("error", () => res.destroy()).pipe(res);
}

/* ---------- AI: the same Gemini code as api/ai.js, for the local admin only ---------- */
function loadEnvLocal() {
  const file = join(ROOT, ".env.local");
  if (!existsSync(file)) return {};
  const env = {};
  for (const line of readFileSync(file, "utf8").replace(/^﻿/, "").split(/\r?\n/)) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(line);
    if (m) env[m[1]] = m[2].trim().replace(/^["']|["']$/g, "");
  }
  return env;
}
/* Gemini settings for the AI: every GEMINI_* value. Keys set in the shell (e.g. fake keys for a test) replace the
   keys in .env.local completely, so real keys are never sent to a test server. */
const AI_ENV = (() => {
  const file = loadEnvLocal(), pick = src => Object.fromEntries(Object.entries(src).filter(([k, v]) => /^(GEMINI_|GROQ_)/.test(k) && v));
  const fromFile = pick(file), fromShell = pick(process.env);
  const shellHasKeys = Object.keys(fromShell).some(k => /^GEMINI_API_KEY/.test(k));
  const base = shellHasKeys ? Object.fromEntries(Object.entries(fromFile).filter(([k]) => !/^GEMINI_API_KEY/.test(k))) : fromFile;
  return { ...base, ...fromShell };
})();

/* ---------- photo storage: Cloudinary (window.SSS_MEDIA in firebase-config.js) or the local disk ---------- */
const MEDIA_CLOUDINARY = FIREBASE_MODE
  ? /SSS_MEDIA\s*=\s*["']cloudinary["']/.test(readFileSync(join(ROOT, "firebase-config.js"), "utf8"))
  : process.argv.includes("--cloudinary");
if (MEDIA_CLOUDINARY) {
  const env = loadEnvLocal();
  for (const k of Object.keys(env)) if ((/^CLOUDINARY_/.test(k) || k === "FIREBASE_SERVICE_ACCOUNT" || k === "ADMIN_EMAILS") && !process.env[k] && env[k]) process.env[k] = env[k];
}
/* real-Firebase mode checks Firebase admin tokens (like Vercel); local mode checks its own sessions */
const localMedia = createMediaHandler({ isAdmin: async req => isAdmin(sessionFor(req)) });
async function handleMedia(req, res) {
  const { buffer, tooLarge } = req.method === "POST" ? await readBody(req, 64 * 1024) : { buffer: Buffer.alloc(0) };
  if (tooLarge) return sendJson(res, 413, { code: "invalid_request", message: "Request too large" });
  req.body = buffer.toString("utf8");
  let status = 200;
  const vres = { status(n) { status = n; return vres; }, json(obj) { sendJson(res, status, obj); return vres; } };
  await (FIREBASE_MODE ? mediaHandler : localMedia)(req, vres);
}
/* Same as the vercel.json rewrites: /_img/<w>/<id>, /_blob/<id> and /_vid/<id> -> Cloudinary, served from this origin. */
async function proxyCloud(req, res, kind, id, width) {
  const accounts = cloudinaryAccounts(process.env), cfg = accounts.length ? accountForId(accounts, id) : cloudinaryConfig(process.env);
  if (!cfg.cloud) return notFound(res);
  let r;
  const reqHeaders = {};
  if (req.headers.range) reqHeaders.Range = req.headers.range;
  if (req.headers.accept && kind === "image") reqHeaders.Accept = req.headers.accept;
  try { r = await fetch(deliveryUrl(cfg, kind, id, width), { headers: reqHeaders }); } catch { return notFound(res); }
  if (!r.ok && r.status !== 206) return notFound(res);
  const headers = { "Content-Type": r.headers.get("content-type") || "application/octet-stream", "Cache-Control": width ? "public, max-age=31536000, immutable" : "no-cache" };
  for (const h of ["content-length", "content-range", "accept-ranges"]) if (r.headers.get(h)) headers[h] = r.headers.get(h);
  res.writeHead(r.status, headers);
  if (req.method === "HEAD") return res.end();
  res.end(Buffer.from(await r.arrayBuffer()));
}
function serveMedia(req, res, kind, id, width) {
  if (!FIREBASE_MODE && existsSync(blobMetaFile(id))) return serveBlob(req, res, id);   /* files saved before the switch */
  if (MEDIA_CLOUDINARY) return proxyCloud(req, res, kind, id, width);
  return FIREBASE_MODE ? proxyBlob(req, res, id) : serveBlob(req, res, id);
}

/* ---------- real-Firebase mode helpers ---------- */
if (FIREBASE_MODE) {
  /* api/ai.js reads its settings from process.env, like on Vercel */
  const env = loadEnvLocal();
  for (const k of Object.keys(env)) if ((/^(GEMINI_|GROQ_)/.test(k) || k === "ADMIN_EMAILS" || k === "FIREBASE_SERVICE_ACCOUNT") && !process.env[k] && env[k]) process.env[k] = env[k];
}
const BUCKET = (/storageBucket:\s*"([^"]+)"/.exec(readFileSync(join(ROOT, "firebase-config.js"), "utf8")) || [])[1] || "";

/* Runs the real Vercel function with a tiny Vercel-style req/res. */
async function handleAiFirebase(req, res) {
  const { buffer, tooLarge } = req.method === "POST" ? await readBody(req, 8 * MB) : { buffer: Buffer.alloc(0) };
  if (tooLarge) return sendJson(res, 413, { code: "image_rejected", message: "Request too large" });
  req.body = buffer.toString("utf8");
  let status = 200;
  const vres = { status(n) { status = n; return vres; }, json(obj) { sendJson(res, status, obj); return vres; } };
  await aiHandler(req, vres);
}

/* Same as the vercel.json rewrite: /_blob/<id> -> Firebase Storage assets/<id>, served from this origin. */
async function proxyBlob(req, res, id) {
  if (!BUCKET || /your-project/.test(BUCKET)) return notFound(res);
  const r = await fetch(`https://firebasestorage.googleapis.com/v0/b/${BUCKET}/o/assets%2F${id}?alt=media`, { headers: req.headers.range ? { Range: req.headers.range } : {} });
  if (!r.ok && r.status !== 206) return notFound(res);
  const headers = { "Content-Type": r.headers.get("content-type") || "application/octet-stream", "Cache-Control": "no-cache" };
  for (const h of ["content-length", "content-range", "accept-ranges"]) if (r.headers.get(h)) headers[h] = r.headers.get(h);
  res.writeHead(r.status, headers);
  if (req.method === "HEAD") return res.end();
  res.end(Buffer.from(await r.arrayBuffer()));
}

async function handleAi(req, res) {
  if (req.method !== "POST" && req.method !== "GET") {
    req.resume();
    return sendJson(res, 405, { code: "invalid_request", message: "Use POST" });
  }
  const who = sessionFor(req);
  if (!who) {
    req.resume();
    return sendJson(res, 401, { code: "not_granted", message: "Sign in again" });
  }
  if (!isAdmin(who)) {
    req.resume();
    return sendJson(res, 403, { code: "not_granted", message: "Not an admin" });
  }
  if (!geminiKeys(AI_ENV).length) {
    req.resume();
    return sendJson(res, 503, { code: "local_test_mode", message: "Put GEMINI_API_KEY_1 (and _2, _3) in .env.local to use AI writing in local test mode" });
  }
  if (req.method === "GET") { req.resume(); return sendJson(res, 200, { ai: keyStatus(AI_ENV) }); }
  const { buffer, tooLarge } = await readBody(req, 8 * MB);
  if (tooLarge) return sendJson(res, 413, { code: "image_rejected", message: "Request too large" });
  let body;
  try {
    body = JSON.parse(buffer.toString("utf8") || "{}");
  } catch {
    return sendJson(res, 400, { code: "invalid_request", message: "The request was not valid JSON" });
  }
  try {
    return sendJson(res, 200, await aiGenerate(body, AI_ENV));
  } catch (e) {
    if (e instanceof AiError) return sendJson(res, e.status, { code: e.code, message: e.message, ...(e.ai ? { ai: e.ai } : {}) });
    throw e;
  }
}

/* ---------- routes ---------- */
async function handleLocalApi(req, res, pathname) {
  const who = sessionFor(req);

  if (pathname === "/__local/version" && req.method === "GET") return sendJson(res, 200, { version: `${bootId}-${changeCount}` });

  if (pathname === "/__local/auth/login" && req.method === "POST") return sendJson(res, 200, await login(await readJsonBody(req)));
  if (pathname === "/__local/auth/logout" && req.method === "POST") {
    const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
    if (token) sessions.delete(token);
    req.resume();
    return sendJson(res, 200, {});
  }
  if (pathname === "/__local/auth/me" && req.method === "GET") {
    if (!who) throw new ApiError(401, "auth/user-token-expired", "Sign in again.");
    return sendJson(res, 200, { uid: who.uid, email: who.email, claims: who.admin ? { admin: true } : {} });
  }

  const dbMatch = /^\/__local\/db\/([^/]+)(?:\/([^/]+))?$/.exec(pathname);
  if (dbMatch) return handleDb(req, res, who, dbMatch);
  if (pathname.startsWith("/__local/storage/")) return handleStorage(req, res, who, pathname);

  req.resume();
  notFound(res);
}

const PAGES = new Map([["/", "index.html"], ["/index.html", "index.html"], ["/admin", "admin.html"], ["/admin/", "admin.html"], ["/admin.html", "admin.html"], ["/admin/login", "admin.html"], ["/admin/login/", "admin.html"]]);
/* the same redirects as vercel.json */
const REDIRECTS = new Map([["/dashboard", "/admin#dashboard"], ["/dashboard/", "/admin#dashboard"]]);
const ASSET_PATH = /^\/assets\/([A-Za-z0-9][A-Za-z0-9._-]*)$/;

function handleStatic(req, res, requested) {
  if (REDIRECTS.has(requested)) { res.writeHead(302, { Location: REDIRECTS.get(requested) }); return res.end(); }
  const page = PAGES.get(requested);
  if (page) return sendPage(req, res, page);

  /* A page opened at /admin/ asks for its relative files under /admin/, so those map back to the site root. */
  const pathname = requested.startsWith("/admin/") ? requested.slice("/admin".length) : requested;
  if (requested === "/admin/index.html") {
    res.writeHead(302, { Location: "/index.html" });
    return res.end();
  }

  if (requested === "/__local/firebase-shim.js") return sendFile(req, res, join(HERE, "firebase-shim.js"), CONTENT_TYPES.js);
  if (pathname === "/firebase-config.js") return FIREBASE_MODE ? sendFile(req, res, join(ROOT, "firebase-config.js"), CONTENT_TYPES.js) : sendContent(req, res, LOCAL_CONFIG + (MEDIA_CLOUDINARY ? '\nwindow.SSS_MEDIA = "cloudinary";\n' : ""), CONTENT_TYPES.js);
  if (pathname === "/sss-backend.js") return sendFile(req, res, join(ROOT, "sss-backend.js"), CONTENT_TYPES.js);
  if (pathname === "/robots.txt") return sendFile(req, res, join(ROOT, "robots.txt"), "text/plain; charset=utf-8");
  if (pathname === "/sitemap.xml") return sendFile(req, res, join(ROOT, "sitemap.xml"), "application/xml; charset=utf-8");
  if (pathname === "/SSS_Wardrobe_Bulk_Import_Sample.xlsx") {
    return sendFile(req, res, join(ROOT, "SSS_Wardrobe_Bulk_Import_Sample.xlsx"), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  }

  const asset = ASSET_PATH.exec(pathname)?.[1];
  if (asset) {
    const extension = asset.split(".").pop().toLowerCase();
    return sendFile(req, res, join(ROOT, "assets", asset), CONTENT_TYPES[extension] ?? "application/octet-stream");
  }

  const img = /^\/_img\/(160|320|480|640|960|1280)\/([0-9a-f]{32})$/.exec(requested);
  if (img) return serveMedia(req, res, "image", img[2], Number(img[1]));

  const media = /^\/_(blob|vid)\/([0-9a-f]{32})$/.exec(requested);
  if (media) return serveMedia(req, res, media[1] === "vid" ? "video" : "image", media[2]);

  notFound(res);
}

/* Blocks other websites from reaching this server through the visitor's browser. */
function isTrustedRequest(req) {
  const hostname = (req.headers.host ?? "").replace(/:\d+$/, "").toLowerCase();
  if (hostname !== "localhost" && hostname !== "127.0.0.1") return false;
  const { origin } = req.headers;
  const reads = req.method === "GET" || req.method === "HEAD";
  return reads || !origin || origin === `http://${req.headers.host}`;
}

async function handle(req, res) {
  let pathname;
  try {
    pathname = new URL(`http://local${req.url}`).pathname;
  } catch {
    res.writeHead(400);
    return res.end();
  }
  applyHostingHeaders(res, pathname);

  if (!isTrustedRequest(req)) {
    req.resume();
    return sendJson(res, 403, { code: "permission-denied", message: "This request is not allowed." });
  }
  if (pathname === "/api/ai") return FIREBASE_MODE ? handleAiFirebase(req, res) : handleAi(req, res);
  if (pathname === "/api/media") return handleMedia(req, res);
  if (FIREBASE_MODE && pathname.startsWith("/__local/")) { req.resume(); return notFound(res); }   /* no local database in real-Firebase mode */
  if (pathname.startsWith("/__local/") && pathname !== "/__local/firebase-shim.js") return handleLocalApi(req, res, pathname);
  if (req.method !== "GET" && req.method !== "HEAD") {
    req.resume();
    res.writeHead(405, { Allow: "GET, HEAD" });
    return res.end();
  }
  return handleStatic(req, res, pathname);
}

const server = http.createServer((req, res) => {
  handle(req, res).catch(error => {
    if (error instanceof ApiError) {
      req.resume();
      return sendJson(res, error.status, { code: error.code, message: error.message });
    }
    console.error(error);
    if (res.headersSent) return res.destroy();
    sendJson(res, 500, { code: "internal", message: "The local test server hit an error." });
  });
});

server.on("error", error => {
  if (error.code === "EADDRINUSE") console.error(`Port ${PORT} is already in use. Close the other program, or set a different PORT.`);
  else console.error(error);
  process.exit(1);
});

function stop() {
  server.close(() => process.exit(0));
  server.closeAllConnections();
}
process.on("SIGINT", stop);
process.on("SIGTERM", stop);

server.listen(PORT, "127.0.0.1", () => {
  const base = `http://localhost:${server.address().port}`;
  if (FIREBASE_MODE) return console.log(`
SSS Wardrobe local server: REAL FIREBASE mode (project data is live!)

  Store:     ${base}/
  Admin:     ${base}/admin   (sign in with your Firebase admin account)
  Storage:   ${MEDIA_CLOUDINARY ? "Cloudinary (" + (cloudinaryAccounts(process.env).length ? cloudinaryAccounts(process.env).map(a => "account " + a.n + ": cloud " + a.cloud).join(", ") : "CLOUDINARY_URL missing in .env.local") + ")" : BUCKET || "not set in firebase-config.js"}
  /api/ai:   ${process.env.FIREBASE_SERVICE_ACCOUNT ? "real function, admin token checked" : "FIREBASE_SERVICE_ACCOUNT missing in .env.local"}

  Stop with Ctrl+C.
`);
  console.log(`
SSS Wardrobe local test server

  Store:     ${base}/
  Admin:     ${base}/admin

  Email:     ${ADMIN_EMAIL}
  Password:  ${adminPassword}

  Data:      ${DATA}
  Photos:    ${MEDIA_CLOUDINARY ? "Cloudinary (" + (cloudinaryAccounts(process.env).length ? cloudinaryAccounts(process.env).map(a => "account " + a.n + ": cloud " + a.cloud).join(", ") : "CLOUDINARY_URL missing in .env.local") + ")" : "this computer (.local-data/blobs)"}
  Stop with Ctrl+C.
`);
});
