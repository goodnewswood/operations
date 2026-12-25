// How server code and scripts get into the database since it was locked to
// logged-in people (Ero, Dec 25 2026). They log in as "GNWS Automations",
// a login of their own, with GNWS_BOT_EMAIL and GNWS_BOT_PASSWORD (Vercel
// settings, or .env when a script runs on a computer). A service role key,
// if one is ever set, is used as is.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// A script run on a computer reads the repo's .env; on Vercel there is none.
function fileEnv() {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const text = fs.readFileSync(path.join(here, "..", ".env"), "utf8");
    return Object.fromEntries(text.split(/\r?\n/).map((l) => l.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/)).filter(Boolean)
      .map(([, k, v]) => [k, v.replace(/^["']|["']$/g, "")]));
  } catch { return {}; }
}
const ENV = { ...fileEnv(), ...process.env };
const pick = (...keys) => keys.map((k) => ENV[k]).find(Boolean) || "";

export const SB_URL = pick("SUPABASE_URL", "VITE_SUPABASE_URL");
export const SB_ANON = pick("SUPABASE_ANON_KEY", "VITE_SUPABASE_ANON_KEY");
const SERVICE = pick("SUPABASE_SERVICE_ROLE_KEY");
const BOT_EMAIL = pick("GNWS_BOT_EMAIL") || "gnws-automations@crew.gnws.app";
const BOT_PASSWORD = pick("GNWS_BOT_PASSWORD");

let cached = null; // { token, until }

// Headers for a Supabase request: apikey plus a logged-in Authorization.
export async function sbAuth() {
  if (SERVICE) return { apikey: SERVICE, Authorization: `Bearer ${SERVICE}` };
  if (!BOT_PASSWORD) return { apikey: SB_ANON, Authorization: `Bearer ${SB_ANON}` };
  if (!cached || Date.now() > cached.until) {
    const res = await fetch(`${SB_URL}/auth/v1/token?grant_type=password`, {
      method: "POST",
      headers: { apikey: SB_ANON, "Content-Type": "application/json" },
      body: JSON.stringify({ email: BOT_EMAIL, password: BOT_PASSWORD }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.access_token) throw new Error(`GNWS Automations couldn't log in to the database: ${data.error_description || data.msg || res.status}`);
    // Renew a few minutes before the hour is up.
    cached = { token: data.access_token, until: Date.now() + Math.max(60, (data.expires_in || 3600) - 300) * 1000 };
  }
  return { apikey: SB_ANON, Authorization: `Bearer ${cached.token}` };
}

// For code that uses supabase-js: the token to log it in with.
export async function sbAccessToken() {
  return (await sbAuth()).Authorization.replace(/^Bearer /, "");
}
