/* ============================================================
   Gives (or removes) store admin access for a Firebase user.

     node --env-file=.env.local scripts/set-admin.mjs you@gmail.com
     node --env-file=.env.local scripts/set-admin.mjs you@gmail.com --create
     node --env-file=.env.local scripts/set-admin.mjs you@gmail.com --remove

   --create  makes the account first if it does not exist yet, with a long
             random password that is never shown or saved. The owner then
             chooses their own password with "Forgot password?" on /admin,
             so no password ever passes through chat, email or files.

   Needs FIREBASE_SERVICE_ACCOUNT in .env.local. The user must sign in
   again afterwards for the change to apply.
   ============================================================ */
import crypto from "node:crypto";
import { cert, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";

const args = process.argv.slice(2);
const remove = args.includes("--remove");
const create = args.includes("--create");
const email = args.find(a => !a.startsWith("--"));

function fail(message) {
  console.error(message);
  process.exit(1);
}

if (!email) fail("Usage: node --env-file=.env.local scripts/set-admin.mjs <email> [--create | --remove]");
if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail("That does not look like an email address.");
if (!process.env.FIREBASE_SERVICE_ACCOUNT) fail("FIREBASE_SERVICE_ACCOUNT is not set. Put it in .env.local.");

let credential;
try {
  credential = cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT));
} catch {
  fail("FIREBASE_SERVICE_ACCOUNT is not valid service-account JSON.");
}

initializeApp({ credential });
const auth = getAuth();

try {
  let user;
  try {
    user = await auth.getUserByEmail(email);
  } catch (e) {
    if (e.code !== "auth/user-not-found" || !create || remove) throw e;
    user = await auth.createUser({ email, password: crypto.randomBytes(24).toString("base64url"), emailVerified: false, disabled: false });
    console.log(`${email}: account created (random password, not shown). Set your own with "Forgot password?" on /admin.`);
  }
  const claims = { ...(user.customClaims || {}) };
  if (remove) delete claims.admin; else claims.admin = true;
  await auth.setCustomUserClaims(user.uid, claims);
  if (remove) await auth.revokeRefreshTokens(user.uid);   /* signs them out everywhere */
  console.log(`${email}: admin access ${remove ? "removed (and signed out everywhere)" : "granted"}. Sign in again for it to apply.`);
} catch (e) {
  fail(`Could not update ${email}: ${e.code === "auth/user-not-found" ? "no such account (add --create to make it)" : e.code || "unknown error"}`);
}
