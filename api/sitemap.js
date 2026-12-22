/* ============================================================
   /api/sitemap: Dynamic XML sitemap for SS Wardrobe (SSS Wardrobe Official).
   Rewritten from /sitemap.xml in vercel.json.
   Lists core storefront URLs plus all published products from Firestore
   when FIREBASE_SERVICE_ACCOUNT is configured.
   ============================================================ */
import { cert, getApps, initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";

const DEFAULT_SITE_URL = "https://ssswardrobeofficial.vercel.app";

function escXml(s) {
  return String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&apos;" }[c]));
}

function resolveOrigin(req) {
  const envUrl = String(process.env.SITE_URL || "").trim().replace(/\/+$/, "");
  if (envUrl) return envUrl;
  const host = String(req.headers["x-forwarded-host"] || req.headers.host || "").trim();
  const proto = String(req.headers["x-forwarded-proto"] || "https").split(",")[0].trim();
  if (host && !/^(localhost|127\.0\.0\.1)(:|$)/i.test(host)) return `${proto}://${host}`;
  return DEFAULT_SITE_URL;
}

async function fetchPublishedProducts() {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!raw) return [];
  try {
    if (!getApps().length) initializeApp({ credential: cert(JSON.parse(raw)) });
    const snap = await getFirestore().collection("products").get();
    const out = [];
    snap.forEach(doc => {
      const d = doc.data() || {};
      if (d.status === "draft") return;
      const id = String(d.sku || doc.id || "").toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-|-$/g, "");
      if (!id) return;
      const lastmod = String(d.updatedAt || d.createdAt || "").slice(0, 10);
      out.push({ id, lastmod: /^\d{4}-\d{2}-\d{2}$/.test(lastmod) ? lastmod : "" });
    });
    return out;
  } catch (e) {
    return [];
  }
}

export default async function handler(req, res) {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.setHeader("Allow", "GET, HEAD");
    return res.status(405).end();
  }
  const base = resolveOrigin(req);
  const today = new Date().toISOString().slice(0, 10);
  const urls = [
    { loc: `${base}/`, lastmod: today, changefreq: "daily", priority: "1.0" },
    { loc: `${base}/#collection`, lastmod: today, changefreq: "daily", priority: "0.9" },
    { loc: `${base}/#about-ss-wardrobe`, lastmod: today, changefreq: "monthly", priority: "0.7" },
    { loc: `${base}/#faq`, lastmod: today, changefreq: "monthly", priority: "0.7" }
  ];

  const products = await fetchPublishedProducts();
  for (const p of products) {
    urls.push({
      loc: `${base}/#product-${p.id}`,
      lastmod: p.lastmod || today,
      changefreq: "weekly",
      priority: "0.8"
    });
  }

  const xml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ...urls.map(u => [
      "  <url>",
      `    <loc>${escXml(u.loc)}</loc>`,
      u.lastmod ? `    <lastmod>${escXml(u.lastmod)}</lastmod>` : "",
      `    <changefreq>${u.changefreq}</changefreq>`,
      `    <priority>${u.priority}</priority>`,
      "  </url>"
    ].filter(Boolean).join("\n")),
    "</urlset>",
    ""
  ].join("\n");

  res.setHeader("Content-Type", "application/xml; charset=utf-8");
  res.setHeader("Cache-Control", "public, s-maxage=3600, stale-while-revalidate=86400");
  res.status(200);
  return req.method === "HEAD" ? res.end() : res.end(xml);
}
