# SSS Wardrobe Official

The store (`index.html`), the admin panel (`admin.html`) and everything they need:

| Job | Done by |
|---|---|
| Products, settings, orders, AI jobs | Firebase Firestore |
| Photos, videos, payment screenshots | Cloudinary free plan through `api/media.js` (served at `/_blob/<id>` and `/_vid/<id>`) |
| Admin login | Firebase Auth (email + password, custom claim `admin:true`) |
| Write with AI, AI Product Generator (product finder + listing) | Google Gemini through `api/ai.js` (key stays on the server) |
| Background removal | BiRefNet on the AI worker (`ai-worker/`, runs on the admin's laptop) |
| Optional photo enhancement (off by default) | Real-ESRGAN on the AI worker |
| Hosting | Vercel |

`sss-backend.js` connects the pages to Firebase, `/api/ai` and the AI worker.

---

## 1. Run everything locally (no Firebase needed)

The local test server copies the live setup with a local database in `.local-data/` (git-ignored),
the same security rules, and the real `/api/ai` code.

Requirements: Node.js 24, Google Chrome. For the AI worker: Python 3.13 and about 4 GB of free RAM.

```powershell
npm install
copy .env.example .env.local        # then fill GEMINI_API_KEY_1 (and _2, _3) in .env.local (never share them)
npm run local                       # store: http://localhost:3000   admin: http://localhost:3000/admin
```

On first start the server creates a local admin `admin@local.test` and writes its password to
`.local-data/admin-login.txt`. It only works on this computer.

Without a Gemini key the store and admin still work; only the AI buttons say AI is not available.

### 1.1 AI worker (background removal), one-time setup

All code and weights come from the official sources. Nothing here is a paid service.

```powershell
cd ai-worker
py -3.13 -m venv .venv
.venv\Scripts\python.exe -m pip install -r requirements.txt     # CPU build of PyTorch from PyPI

# official code (pinned to the commits that were tested)
git clone https://github.com/ZhengPeng7/BiRefNet.git vendor/BiRefNet;       git -C vendor/BiRefNet checkout f707963
git clone https://github.com/xinntao/Real-ESRGAN.git vendor/Real-ESRGAN;    git -C vendor/Real-ESRGAN checkout a4abfb2
git clone https://github.com/XPixelGroup/BasicSR.git vendor/BasicSR;        git -C vendor/BasicSR checkout 8d56e3a
```

Weights go in `ai-worker/models/`:

| File | From | Size |
|---|---|---|
| `BiRefNet_lite.safetensors` | Hugging Face `ZhengPeng7/BiRefNet_lite`, file `model.safetensors` (MIT) | 177,634,392 bytes |
| `realesr-general-x4v3.pth` | GitHub release `xinntao/Real-ESRGAN` v0.2.5.0 (BSD-3) | 4,885,111 bytes |

The vendor code is used unchanged; `ai-worker/tools/compat.py` adds two small in-memory fixes for Python 3.13.

### 1.2 Start the worker

```powershell
npm run worker          # from the sss-kit folder; listens on http://127.0.0.1:8765
```

Loading takes about 20 seconds. Each photo then takes roughly 35 to 100 seconds on a laptop CPU
(one photo at a time; others wait in a queue). The admin shows "AI worker online" when it is ready.
If the worker is off, the admin falls back to the built-in remover (plain backgrounds only).

Worker settings (shell environment, not `.env.local`):

- `SSS_WORKER_PORT`: default `8765`.
- `SSS_WORKER_ORIGINS`: websites allowed to use the worker, comma separated. The default is
  `http://localhost:3000,http://127.0.0.1:3000`. For the live admin, add your site:
  `$env:SSS_WORKER_ORIGINS="http://localhost:3000,https://www.your-domain.pk"; npm run worker`

The worker only listens on 127.0.0.1, refuses other websites and unknown Host headers, keeps no secrets
and stores nothing on disk.

### 1.3 Tests

```powershell
ai-worker\.venv\Scripts\python.exe ai-worker\tools\test_detect_crop.py   # Gemini box + cut-out on test-photos/, saves comparisons in ai-worker/output/
```

---

## 2. Add product (admin > Add product)

- **Four image slots.** Image 1 is the cover shown on the store card; Images 2 to 4 are the gallery. Add a photo
  to a slot, or drop several on the drop zone and they fill the next empty slots in order. Reorder with the
  arrows, ★ (make cover) or by dragging. More slots appear if a product has more than four photos.
- **Each photo goes through:** background removal (BiRefNet on the AI worker, 30 to 90 s per photo on a laptop;
  the built-in remover when the worker is off), gentle enhancement (levels on the light only, a lift for dark
  photos, light sharpening; colours and texture are not changed), then fitting to the store's 4:5 frame
  (cut-outs are trimmed and keep their transparency; other photos are cropped around the product, or padded
  with the border colour when the product would be cut, never upscaled). The tile shows the current step and
  the time; Cancel stops it. Both switches (background, enhancement) are remembered per browser.
- **Write with AI** fills every field except price, compare-at price and stock: name, description, features,
  material, size class (words only, never measurements), care, product type, specifications, colour, category,
  who it is for, and the SEO fields. With "Fill the listing automatically" on (default), it runs by itself when
  Image 1 of a new product is added; it costs one Gemini request. Undo restores the previous text.
- **Photo storage check.** On opening the form the admin checks that the photo storage answers (Cloudinary keys set
  and accepted). If not, uploads are disabled with a message saying what to fix instead of hanging. Uploads give
  up after 90 s (videos 5 minutes) with a clear message.

## 2b. Photo storage (Cloudinary, free)

Firebase Storage needs the paid Blaze plan, so photos, product videos and payment screenshots are stored on
**Cloudinary's free plan** instead (no card needed). Firebase still does sign-in and the database.

How it works: the browser asks this site's server (`/api/media`) for a one-time signature, then uploads
straight to Cloudinary. The Cloudinary API secret never reaches the browser. Admins can upload photos and
videos; a signed-out customer can only upload one payment screenshot photo (JPG/PNG/WebP), at most 12 per
10 minutes per connection. A signature can never replace an existing file. Files are stored as `sss/<id>`
and shown on the site at `/_blob/<id>` (photos) and `/_vid/<id>` (videos), exactly as before.

Free plan limits (check the current numbers on cloudinary.com/pricing): about 25 monthly credits, where one
credit is 1 GB of storage, 1 GB of bandwidth or 1,000 transformations; photos up to 10 MB, videos up to
100 MB. The admin skips photos over 10 MB with a message (phone photos are usually 2 to 6 MB).

Setup, about 5 minutes:

1. Sign up at https://cloudinary.com (free plan).
2. In the Cloudinary console open **Settings > API Keys** (or the dashboard's "API environment variable").
   Copy the line that looks like `CLOUDINARY_URL=cloudinary://<api_key>:<api_secret>@<cloud_name>`.
3. Paste it into `.env.local` (one line). Never put it in a chat, HTML file or `firebase-config.js`.
4. Run `npm run check:media`. It checks the keys, uploads and deletes a tiny test photo, and writes your
   cloud name into `vercel.json`. Every line should say OK.
5. Restart the local servers. `npm run local:firebase` (http://localhost:3001/admin) now uploads to Cloudinary.
6. For the live site, add the same `CLOUDINARY_URL` in Vercel > Settings > Environment Variables and redeploy.

`npm run local` (port 3000) keeps photos on this computer, so tests never use your Cloudinary quota.
`npm run local -- --cloudinary` uses Cloudinary there too. To go back to Firebase Storage (Blaze plan), set
`window.SSS_MEDIA = "firebase"` in `firebase-config.js` and use the old `/_blob` rewrite to your bucket.

## 2a. AI Product Generator (admin > AI Product Generator)

1. Choose **One product** (1 to 4 photos of the same product) or **Many products** (up to 20 photos, one product each).
2. Optional: pick the category (or let AI choose) and turn on enhancement for small photos (off by default).
3. Start. For each product:
   save the original photo, then Gemini finds the product (and any hands), then BiRefNet removes the
   background, then Gemini writes the listing (name, category, description, features, material, care,
   colour, specs, SEO title, meta description, keywords, alt text, slug).
4. Review each product: pick the photo version (original, background removed, enhanced, touched up),
   use **Touch up** to erase leftover hands or background or restore parts of the original, edit the
   text, then add price and stock.
5. **Approve & save** publishes it. Nothing is ever published without this step.
   **Reject & delete** removes the job and the copies it uploaded.

Safety rules built in:

- Original photos are never changed. Cut-outs, enhancements and touch-ups are saved as new files.
- Duplicate photos are detected by fingerprint (SHA-256): photos already used for a product or in an
  unfinished job trigger a warning.
- Jobs are saved in Firestore `aiJobs/`. A failed, stopped or interrupted job resumes from the step it reached.
- When a hand or arm runs out of the product box, the worker trims it at the box edge. Fingers lying on
  the product can remain, and the admin then shows a warning with the hand area outlined in Touch up.

---

### Gemini keys (automatic switching)

Up to three keys (`GEMINI_API_KEY_1`, `_2`, `_3`; `GEMINI_API_KEY`, `GEMINI_API_KEY3`... also work) are used in
order. When a key answers "quota exceeded" (HTTP 429), the server sends the same request with the next key, so the
photo and form are untouched. The generator shows which key is in use (Key 1/2/3, never the key itself), each key's
state (Active, Rate limited, Daily limit reached) and a notice on every switch. A per-minute limit sets a key aside
for about a minute, a daily limit until Google says it resets. Temporary Gemini errors (500/503) are retried on the
same key with growing waits; a rejected key or a bad request is reported, never rotated. If every key is used up, AI
pauses with a clear message and jobs keep their photos for Retry.

**Quotas are per Google Cloud project:** keys made in the same project share one quota, so three keys from one
project give no extra requests. Google AI Studio > API keys shows each key's project.

## 3. Admin sign-in (`/admin`)

The sign-in page is `/admin/login`. `/admin` (also `/admin.html`, `/admin/`) and `/dashboard` are protected: signed out,
they send you to `/admin/login?next=<section>`, and after signing in you return to that section (for example
`/admin#orders`). Nothing of the admin is drawn or loaded until the account is confirmed as an admin. The real protection is on the server: Firestore/Storage rules and `/api/ai`
only accept accounts with the custom claim `admin:true`.

- Email + password (Firebase Authentication). Wrong email and wrong password give the same message.
- **Forgot password?** sends a Firebase reset email; the answer is the same whether or not the account exists.
  (The local test server cannot send email; the local password is in `.local-data/admin-login.txt`.)
- **Keep me signed in on this device**: off by default, so the sign-in ends when the browser closes.
- Signed out automatically after 30 minutes without activity (2-minute warning first; never while AI jobs
  or uploads are running). Change it with `window.SSS_ADMIN_IDLE_MINUTES` in `firebase-config.js` (minimum 5).
- The admin claim is re-checked every 10 minutes: removing someone's access (`scripts/set-admin.mjs <email> --remove`)
  signs them out.
- An account without the claim sees "No admin access", with Sign out / Sign in with another account.
- Firebase limits repeated wrong passwords itself (`auth/too-many-requests`); the local server locks an email
  for 5 minutes after 8 failures.

Recommended in Firebase console > Authentication > Settings: keep **Email enumeration protection** on,
add your live domain under **Authorized domains**, set a **password policy**, and only create accounts for
people who need the admin.

## 4. Going live

### 4.1 Firebase

1. Create the project and Firestore (production mode, `asia-south1`). This works on the free **Spark** plan:
   photos are stored on Cloudinary (section 2b), so Firebase Storage is not needed.
2. Authentication: enable **Email/Password**, add your admin user.
3. Project settings > Your apps > Web app: copy the config into `firebase-config.js`.
   These web values are public by design; the rules protect the data.
4. Project settings > Service accounts > Generate new private key. Keep the JSON private. Put it on ONE line
   in `.env.local` as `FIREBASE_SERVICE_ACCOUNT=...` (and later in Vercel). Never commit it.
5. Make yourself admin: `node --env-file=.env.local scripts/set-admin.mjs your-email@example.com --create`
   (`--create` makes the account if it does not exist, with a random password nobody sees; then use
   **Forgot password?** on `/admin` to choose your own). Remove access with `--remove`.
   Test against the real project on this laptop with `npm run local:firebase` (http://localhost:3001/admin).
6. Deploy the database rules (review them first): `firebase deploy --only firestore:rules`
   - `firestore.rules`: products and settings are public to read, admin-only to write; orders can be
     created by customers in one exact shape and only admins can read them; `aiJobs` are admin-only.
   - `storage.rules` is only used if you move photos back to Firebase Storage (Blaze plan).

### 4.2 Vercel

1. Push the code to a private GitHub repo and import it in Vercel (or run `vercel` in this folder).
2. Settings > Environment Variables: `GEMINI_API_KEY_1` (`_2`, `_3`), `GEMINI_MODEL`, `FIREBASE_SERVICE_ACCOUNT`,
   `CLOUDINARY_URL`, and optionally `ADMIN_EMAILS` (see `.env.example`). Redeploy after changing them.
3. `vercel.json` must point `/_blob` and `/_vid` at your Cloudinary cloud name instead of `YOUR_CLOUD_NAME`:
   `npm run check:media` does this for you (section 2b).
4. Node.js 24 is set in `package.json`. `/api/ai` makes up to two Gemini calls of 45 s each, so the
   function needs a time limit above 90 s (the current Vercel default is enough; check it under
   Settings > Functions if a plan or project setting lowers it).
5. Photos sent to `/api/ai` are reduced to 1280 px JPEG first, well under Vercel's 4.5 MB request limit.
6. Add your domain in Settings > Domains.

The AI worker stays on the admin's laptop: start it with your live site in `SSS_WORKER_ORIGINS`
(see 1.2). Chrome may ask the admin once to allow the site to reach this computer's local network; allow it.
To move AI processing to the cloud later, deploy a service with the same `/health` and `/v1/cutout`
contract (see `ai-worker/server.py`) and change `SSS_AI_WORKER_URL` in `firebase-config.js`. Requests already
carry the admin's Firebase ID token for that service to verify.

---

## 5. Files

```
index.html            store
admin.html            admin panel (incl. AI Product Generator)
sss-backend.js        bridge: Firebase, /api/ai, AI worker
firebase-config.js    public Firebase web config + AI worker address
api/ai.js             server: Gemini call (the key stays here)
api/media.js          server: signs Cloudinary uploads and deletes (the Cloudinary secret stays here)
vercel.json           /_blob/<id> and /_vid/<id> -> Cloudinary, /admin -> admin.html, security headers
firestore.rules       database security
storage.rules         Firebase Storage security (only if you move back to Firebase Storage)
scripts/check-media.mjs  checks the Cloudinary keys end to end (npm run check:media)
scripts/set-admin.mjs give an account the admin claim
scripts/local/        local test server (npm run local)
ai-worker/            BiRefNet / Real-ESRGAN worker (npm run worker); .venv, models, vendor are git-ignored
.env.example          names of the server settings (copy to .env.local)
```

## 6. Security checklist

- The Gemini key, the Cloudinary URL (it contains the API secret) and the service-account JSON live only in
  `.env.local` (git-ignored) and Vercel settings:
  never in HTML, `firebase-config.js`, git, chats or screenshots.
- Admin access needs the `admin:true` claim (and, if set, an email in `ADMIN_EMAILS`).
- Payments are never verified automatically: before dispatch, match each payment screenshot (amount, time, sender) with your Easypaisa/JazzCash history. Checkout no longer asks for a TID; sender name and phone are optional.
- AI text never names other brands; still read every listing before approving.
