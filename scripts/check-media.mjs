/* Checks the Cloudinary photo storage end to end with the keys in .env.local (or the shell):
     npm run check:media
   1. the keys are accepted (ping)
   2. a tiny test photo uploads with a signature made the same way as /api/media
   3. it can be fetched at the address the site uses (/_blob/<id> -> .../image/upload/sss/<id>)
   4. it is deleted again
   Then it writes your cloud name into vercel.json (replacing YOUR_CLOUD_NAME). Never prints the API secret. */
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import crypto from "node:crypto";
import { cloudinaryConfig, signParams, deliveryUrl } from "../api/media.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const env = { ...process.env };
const file = join(ROOT, ".env.local");
if (existsSync(file)) for (const line of readFileSync(file, "utf8").replace(/^﻿/, "").split(/\r?\n/)) {
  const m = /^\s*(CLOUDINARY_[A-Z_]+)\s*=(.*)$/.exec(line);
  if (m && !env[m[1]]) env[m[1]] = m[2].trim().replace(/^["']|["']$/g, "");
}
const cfg = cloudinaryConfig(env);
const step = (ok, text) => { console.log(`${ok ? "OK  " : "FAIL"} ${text}`); if (!ok) process.exitCode = 1; return ok; };
const mask = s => s ? s.slice(0, 3) + "…" + s.slice(-2) : "(missing)";

console.log(`Cloud name: ${cfg.cloud || "(missing)"} | API key: ${mask(cfg.key)} | API secret: ${cfg.secret ? "set" : "(missing)"} | folder: ${cfg.folder}\n`);
if (!step(cfg.ok, "CLOUDINARY_URL (or the three CLOUDINARY_* values) found in .env.local")) {
  console.log("\nAdd this line to .env.local (copy it from the Cloudinary dashboard, API Keys page):\n  CLOUDINARY_URL=cloudinary://<api_key>:<api_secret>@<cloud_name>");
  process.exit(1);
}
const ping = await fetch(`${cfg.api}/v1_1/${cfg.cloud}/ping`, { headers: { Authorization: "Basic " + Buffer.from(cfg.key + ":" + cfg.secret).toString("base64") } }).catch(e => ({ ok: false, status: e.message }));
if (!step(ping.ok, `Cloudinary accepts the key and secret (ping: ${ping.status})`)) process.exit(1);

// 1x1 PNG
const png = Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010806000000" + "1f15c4890000000d49444154789c6360f8cfc0f01f0005000201" + "5cf8a5d40000000049454e44ae426082", "hex");
const id = crypto.randomBytes(16).toString("hex");
const params = { public_id: `${cfg.folder}/${id}`, timestamp: Math.floor(Date.now() / 1000), overwrite: "false", allowed_formats: "jpg,png,webp", tags: "sss,check" };
const fd = new FormData();
for (const [k, v] of Object.entries({ ...params, api_key: cfg.key, signature: signParams(params, cfg.secret) })) fd.append(k, String(v));
fd.append("file", new Blob([png], { type: "image/png" }), "check.png");
const up = await fetch(`${cfg.api}/v1_1/${cfg.cloud}/image/upload`, { method: "POST", body: fd });
const upj = await up.json().catch(() => ({}));
if (!step(up.ok && upj.public_id === params.public_id, `signed upload works (${up.status}${upj.error ? ": " + upj.error.message : ""})`)) process.exit(1);

const url = deliveryUrl(cfg, "image", id);
const get = await fetch(url);
step(get.ok && /^image\//.test(get.headers.get("content-type") || ""), `the photo is served at the address the site uses (${get.status}, ${get.headers.get("content-type")})`);

const dparams = { public_id: `${cfg.folder}/${id}`, timestamp: Math.floor(Date.now() / 1000), invalidate: "true" };
const del = await fetch(`${cfg.api}/v1_1/${cfg.cloud}/image/destroy`, { method: "POST", body: new URLSearchParams({ ...dparams, api_key: cfg.key, signature: signParams(dparams, cfg.secret) }) });
step((await del.json().catch(() => ({}))).result === "ok", "the test photo was deleted again");

const vj = join(ROOT, "vercel.json");
const v = readFileSync(vj, "utf8");
if (v.includes("YOUR_CLOUD_NAME")) { writeFileSync(vj, v.split("YOUR_CLOUD_NAME").join(cfg.cloud)); step(true, `vercel.json now points /_blob and /_vid at cloud "${cfg.cloud}"`); }
else step(v.includes(`res.cloudinary.com/${cfg.cloud}/`), `vercel.json points at cloud "${cfg.cloud}"`);
console.log(process.exitCode ? "\nSomething above failed; nothing else was changed." : "\nAll good. Restart the local server (npm run local:firebase) and photos upload to Cloudinary.");
