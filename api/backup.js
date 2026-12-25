/* Nightly backup (Ero, Dec 14). Builds one gzipped file holding every
   GNWS table in the shared database (Ops, Office, Purchasing) plus the
   work order photos, so a copy lives somewhere other than Supabase and
   Vercel.

   Each night Vercel's cron (vercel.json) calls this. It posts a download
   link to a Zapier hook (BACKUP_HOOK_URL), and Zapier saves the file into
   Google Drive ("GNWS Backups"). The link is signed for that one day with
   BACKUP_KEY, which never leaves Vercel, so Zapier holds no password and
   yesterday's link stops working tomorrow.

   GET /api/backup                               (Vercel's cron) send tonight's link
   GET /api/backup?key=<BACKUP_KEY>              same, by hand
   GET /api/backup?key=<BACKUP_KEY>&download=1   the file itself
   GET /api/backup?key=<BACKUP_KEY>&info=1       just the counts
   GET /api/backup?day=YYYY-MM-DD&sig=...        the file, for the signed link

   Anyone else gets "Not found": the file holds everything (customers,
   prices, vendors). It reads with the same key the apps use. A table added
   later has to be added to TABLES below. */

import { gzipSync } from "node:zlib";
import { createHmac, timingSafeEqual } from "node:crypto";
import { sbAuth } from "../scripts/sb-auth.mjs";

const SB_URL = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
const SB_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.VITE_SUPABASE_ANON_KEY;
const TABLES = ["kv", "pur_vendors", "pur_zones", "pur_activities", "pur_purchases", "pur_truckloads", "pur_checks", "pur_settings"];
const PHOTO_BUCKETS = ["wo-photos"];
const PAGE = 1000;
// Vercel can hand back about 4.5 MB. Photos past this go in as a list of
// file names only, so the data itself always makes it.
const PHOTO_BUDGET = 2.5 * 1024 * 1024;

// Logged in as GNWS Automations (scripts/sb-auth.mjs).

// Every row, a page at a time, so a big table can't get cut off at 1,000.
async function readTable(name) {
  const rows = [];
  for (let from = 0; ; from += PAGE) {
    const res = await fetch(`${SB_URL}/rest/v1/${encodeURIComponent(name)}?select=*`, {
      headers: { ...(await sbAuth()), Range: `${from}-${from + PAGE - 1}`, "Range-Unit": "items" },
    });
    if (!res.ok) throw new Error(`reading ${name}: HTTP ${res.status}`);
    const page = await res.json();
    rows.push(...page);
    if (page.length < PAGE) return rows;
  }
}

// All files in a storage bucket, folders included.
async function listBucket(bucket, prefix = "") {
  const res = await fetch(`${SB_URL}/storage/v1/object/list/${bucket}`, {
    method: "POST",
    headers: { ...(await sbAuth()), "Content-Type": "application/json" },
    body: JSON.stringify({ prefix, limit: 1000, offset: 0 }),
  });
  if (!res.ok) throw new Error(`listing ${bucket}: HTTP ${res.status}`);
  const out = [];
  for (const item of await res.json()) {
    const path = prefix ? `${prefix}/${item.name}` : item.name;
    if (item.id == null) out.push(...(await listBucket(bucket, path)));
    else out.push({ path, size: item.metadata?.size || 0, type: item.metadata?.mimetype || "" });
  }
  return out;
}

async function readPhotos() {
  const out = {};
  let used = 0;
  for (const bucket of PHOTO_BUCKETS) {
    out[bucket] = [];
    let files = [];
    try { files = await listBucket(bucket); } catch (e) { out[bucket] = { error: String(e.message || e) }; continue; }
    for (const f of files) {
      if (used + f.size > PHOTO_BUDGET) { out[bucket].push({ ...f, skipped: "over size budget" }); continue; }
      const r = await fetch(`${SB_URL}/storage/v1/object/${bucket}/${f.path.split("/").map(encodeURIComponent).join("/")}`, { headers: await sbAuth() });
      if (!r.ok) { out[bucket].push({ ...f, error: `HTTP ${r.status}` }); continue; }
      const buf = Buffer.from(await r.arrayBuffer());
      used += buf.length;
      out[bucket].push({ ...f, base64: buf.toString("base64") });
    }
  }
  return out;
}

const pacificDay = (d = new Date()) => d.toLocaleDateString("en-CA", { timeZone: "America/Los_Angeles" });
const signDay = (day, key) => createHmac("sha256", key).update(`gnws-backup:${day}`).digest("hex");
function sigOk(day, sig, key) {
  if (!key || !day || !sig) return false;
  // Good for the day it was made and the day after, in case Zapier runs late.
  const today = pacificDay(), yesterday = pacificDay(new Date(Date.now() - 864e5));
  if (day !== today && day !== yesterday) return false;
  const want = Buffer.from(signDay(day, key)), got = Buffer.from(String(sig));
  return want.length === got.length && timingSafeEqual(want, got);
}

async function buildBackup() {
  const tables = {};
  for (const n of TABLES) tables[n] = await readTable(n);
  const files = await readPhotos();
  const at = new Date();
  return {
    made: at.toISOString(),
    note: "GNWS nightly backup: every GNWS table in the shared Supabase database (Ops, Office, Purchasing) and work order photos. kv holds each app list as one JSON string in value.",
    counts: Object.fromEntries(TABLES.map((n) => [n, tables[n].length])),
    tables,
    files,
  };
}

const gzFile = async (day) => {
  const backup = await buildBackup();
  return new Response(gzipSync(Buffer.from(JSON.stringify(backup))), {
    headers: { "Content-Type": "application/gzip", "Content-Disposition": `attachment; filename="gnws-backup-${day}.json.gz"`, "Cache-Control": "no-store" },
  });
};

export async function GET(req) {
  const url = new URL(req.url);
  const key = (process.env.BACKUP_KEY || "").trim();
  const hasKey = !!key && url.searchParams.get("key") === key;
  const cronSecret = process.env.CRON_SECRET;
  const isCron = cronSecret
    ? req.headers.get("authorization") === `Bearer ${cronSecret}`
    : !!req.headers.get("x-vercel-cron") || (req.headers.get("user-agent") || "").includes("vercel-cron");
  try {
    // The signed link Zapier follows.
    const day = url.searchParams.get("day");
    if (day && sigOk(day, url.searchParams.get("sig"), key)) return await gzFile(day);
    if (!hasKey && !isCron) return new Response("Not found", { status: 404 });
    if (!key) return Response.json({ error: "BACKUP_KEY is not set on Vercel" }, { status: 500 });

    if (hasKey && url.searchParams.has("download")) return await gzFile(pacificDay());
    if (hasKey && url.searchParams.has("info")) {
      const b = await buildBackup();
      return Response.json({ made: b.made, counts: b.counts, photos: Object.fromEntries(Object.entries(b.files).map(([k, v]) => [k, Array.isArray(v) ? v.length : v])) });
    }

    // Send tonight's link to Zapier.
    const today = pacificDay();
    const filename = `gnws-backup-${today}.json.gz`;
    const link = `${url.origin}/api/backup?day=${today}&sig=${signDay(today, key)}`;
    const hook = (process.env.BACKUP_HOOK_URL || "").trim();
    let sent = false;
    if (hook) {
      const r = await fetch(hook, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: link, filename, name: filename.replace(/\.json\.gz$/, ""), day: today }),
      });
      sent = r.ok;
    }
    return Response.json({ day: today, filename, hookConfigured: !!hook, sent });
  } catch (e) {
    return Response.json({ error: String(e.message || e) }, { status: 500 });
  }
}
