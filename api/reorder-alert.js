/* A heads-up in Slack the moment someone scans a red reorder card and taps
   Reorder it. Posts through the same Zapier hook as the morning stock check
   (STOCK_ALERT_HOOK_URL). The ask itself is already saved in the app before
   this runs, so if the hook is missing or down nothing is lost: it still
   shows under Reorder requests in Inventory and in the morning check.

   Like /api/shippo, only calls from the app's own pages get through. */

function fromTheApp(req) {
  const origin = req.headers.origin || req.headers.referer || "";
  const hosts = [req.headers.host, req.headers["x-forwarded-host"]].filter(Boolean);
  try { return hosts.includes(new URL(origin).host); } catch { return false; }
}

// Keep whatever was typed short and on one line, so a long note can't
// flood the channel.
const clean = (v, max = 200) => String(v || "").replace(/\s+/g, " ").trim().slice(0, max);

export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });
  if (!fromTheApp(req)) return res.status(403).json({ error: "Only the GNWS Ops app can use this", code: "not_from_app" });
  const hook = (process.env.STOCK_ALERT_HOOK_URL || "").trim();
  if (!hook) return res.status(200).json({ posted: false, hookConfigured: false });

  const b = req.body || {};
  const name = clean(b.name, 120), sku = clean(b.sku, 60);
  if (!name && !sku) return res.status(400).json({ error: "Which item?" });
  const lines = [
    `*Reorder card scanned:* ${name}${sku ? ` (${sku})` : ""}`,
    `Asked by ${clean(b.by, 60) || "someone"}${b.note ? `: "${clean(b.note)}"` : ""}`,
  ];
  const how = [b.qty ? `usually ${clean(b.qty, 40)}` : "", b.vendor ? `from ${clean(b.vendor, 80)}` : ""].filter(Boolean).join(" ");
  if (how) lines.push(`We ${how}.`);
  lines.push("Mark it ordered under Reorder requests in Inventory: https://gnws.vercel.app");
  try {
    const r = await fetch(hook, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: lines.join("\n") }) });
    return res.status(200).json({ posted: r.ok, hookConfigured: true });
  } catch (e) {
    return res.status(200).json({ posted: false, hookConfigured: true, error: String(e.message || e) });
  }
}
