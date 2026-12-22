/* ============================================================
   SSS Wardrobe Official: settings for your own hosting.
   These Firebase web values are meant to be public; your data is
   protected by the rules in firestore.rules and storage.rules, NOT by
   hiding these values. This file is loaded as a plain <script>, so it
   must not use "import" (the Firebase console's sample code does).
   Never put your Gemini API key or service account here. They live on
   the server only (.env.local / Vercel settings).
   Admins are not listed here: they carry the Firebase custom claim
   admin:true, set with scripts/set-admin.mjs.
   ============================================================ */
window.SSS_FIREBASE_CONFIG = {
  apiKey: "AIzaSyDsU-1tCEkzNNt1q3jo_6LFtfg37rgJe0w",
  authDomain: "sss-wardrobe-official.firebaseapp.com",
  projectId: "sss-wardrobe-official",
  storageBucket: "sss-wardrobe-official.firebasestorage.app",
  messagingSenderId: "343659291685",
  appId: "1:343659291685:web:792970a84e91e4b924cbcc"
};

/* Canonical live website URL for SEO metadata, Open Graph tags, and JSON-LD structured data.
   Update this if you connect a custom domain (e.g. "https://sswardrobe.pk"). */
window.SSS_SITE_URL = "https://ssswardrobeofficial.vercel.app";

/* Where photos, videos and payment screenshots are stored.
   "cloudinary": Cloudinary's free plan (works on Firebase's free Spark plan). The keys live on the
                 server only (CLOUDINARY_URL in .env.local / Vercel); see README, Photo storage.
   "firebase":   Firebase Storage (needs the paid Blaze plan). */
window.SSS_MEDIA = "cloudinary";

/* AI photo worker (BiRefNet background removal) running on the admin's laptop: start it with
   "npm run worker". To move AI processing to the cloud later, point this at a cloud service
   that implements the same /health and /v1/cutout contract (see ai-worker/server.py).
   "" turns it off; the built-in remover is then used. */
window.SSS_AI_WORKER_URL = "http://127.0.0.1:8765";

/* Fast background removal on Cloudinary (a few seconds instead of 30 to 90 s on the laptop worker).
   Each photo uses Cloudinary transformation credits. false = skip it and use the laptop worker. */
window.SSS_CLOUDINARY_BG = true;

/* Admin is signed out after this many minutes without activity (minimum 5). Never while AI jobs run. */
window.SSS_ADMIN_IDLE_MINUTES = 30;

/* AI background remover (@imgly/background-removal, runs in the browser, ~40 MB model on first use).
   It is licensed AGPL-3.0: read its licence (or buy their commercial licence) before turning it on
   for a business site. false = built-in remover, which works on plain backgrounds only. */
window.SSS_USE_AI_BG = false;
