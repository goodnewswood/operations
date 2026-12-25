/* Morning stock check. Vercel runs this every day (see vercel.json). It
   reads products and work orders, works out what's short or low (paint
   after the paint open orders still need, everything else against its
   reorder point, plus red reorder card asks not yet ordered), and if
   anything is, posts it to Slack through a Zapier
   hook (STOCK_ALERT_HOOK_URL). Quiet days post nothing.

   GET /api/stock-alerts?dry=1 shows the message without posting, for a
   quick look. Vercel's own cron call is the only one that posts. */

import { lowStock, lowStockMessage } from "../src/stock.js";
import { sbAuth } from "../scripts/sb-auth.mjs";

const SB_URL = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
const SB_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.VITE_SUPABASE_ANON_KEY;

async function readList(key) {
  const res = await fetch(`${SB_URL}/rest/v1/kv?key=eq.${encodeURIComponent(key)}&select=value`, {
    headers: await sbAuth(),
  });
  if (!res.ok) throw new Error(`reading ${key}: HTTP ${res.status}`);
  const rows = await res.json();
  let v = rows[0]?.value ?? "[]";
  if (typeof v === "string") v = JSON.parse(v);
  return Array.isArray(v) ? v : [];
}

export async function GET(req) {
  const url = new URL(req.url);
  const dry = url.searchParams.has("dry");
  // Vercel signs its cron calls with CRON_SECRET when one is set. Anyone
  // else only gets the dry run, so nobody can spam the channel.
  const secret = process.env.CRON_SECRET;
  const isCron = secret ? req.headers.get("authorization") === `Bearer ${secret}` : !!req.headers.get("x-vercel-cron") || req.headers.get("user-agent")?.includes("vercel-cron");
  try {
    const [products, workOrders, reorders] = await Promise.all([
      readList("gnws-shared-products-v1"),
      readList("gnws-shared-workorders-v1"),
      readList("gnws-shared-reorders-v1"),
    ]);
    const found = lowStock(workOrders, products);
    // Red reorder card asks nobody has marked ordered yet, so a scan that
    // got missed in the moment still comes up the next morning.
    const asks = reorders.filter((r) => r.status === "open");
    let text = lowStockMessage(found);
    if (asks.length) {
      const askLines = ["*Reorder cards scanned, not ordered yet*", ...asks.map((r) => `- ${r.sku || ""} ${r.name || ""}: asked ${String(r.at || "").slice(0, 10)} by ${r.by || "someone"}`)];
      text = text
        ? text.replace(/\n\nhttps:\/\/gnws\.vercel\.app$/, `\n\n${askLines.join("\n")}\n\nhttps://gnws.vercel.app`)
        : ["*GNWS stock check*", "", ...askLines, "", "https://gnws.vercel.app"].join("\n");
    }
    const hook = (process.env.STOCK_ALERT_HOOK_URL || "").trim();
    let posted = false;
    if (text && !dry && isCron && hook) {
      const r = await fetch(hook, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text }) });
      posted = r.ok;
    }
    return Response.json({ posted, hookConfigured: !!hook, asks: asks.length, paint: found.paint.length, other: found.other.length, unknown: found.unknown.length, text });
  } catch (e) {
    return Response.json({ error: String(e.message || e) }, { status: 500 });
  }
}
