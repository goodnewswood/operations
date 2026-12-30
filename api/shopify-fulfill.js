/* POST /api/shopify-fulfill
   After Ops saves a tracking number, or marks a Shopify order shipped,
   the app calls this. It fulfills the matching Shopify order with that
   tracking number and asks Shopify to email the customer.

   Saving in Ops never waits on this. Missing Shopify keys or a Shopify
   error come back as a status on the work order, not as a failed save.

   POST { retryFailed: true } tries every Shopify order whose last send
   failed. GET is a health check: whether credentials are set, and which
   mode is in use. GET ?check=1 also mints a token and reads the shop
   name. It never returns a token or secret.

   Like /api/shippo, only calls from the app's own pages get through. */

import { runShopifyFulfill, retryFailedShopifySyncs, shopifyPublicStatus, probeShopifyConnection } from "../scripts/shopify-fulfill.mjs";

function fromTheApp(req) {
  const origin = req.headers.origin || req.headers.referer || "";
  const hosts = [req.headers.host, req.headers["x-forwarded-host"]].filter(Boolean);
  try { return hosts.includes(new URL(origin).host); } catch { return false; }
}

export default async function handler(req, res) {
  if (req.method === "GET") {
    const check = String(req.query?.check || new URL(req.url || "", "http://localhost").searchParams.get("check") || "") === "1";
    const body = check ? await probeShopifyConnection() : shopifyPublicStatus();
    return res.json({
      route: "shopify fulfillment sync",
      ...body,
    });
  }
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });
  if (!fromTheApp(req)) {
    return res.status(403).json({ error: "Only the GNWS Ops app can use this", code: "not_from_app" });
  }

  const { workOrderId, workOrder, force, retryFailed } = req.body || {};
  if (retryFailed) {
    try {
      const result = await retryFailedShopifySyncs();
      console.log(`[shopify-fulfill] retryFailed: ${result.retried} order(s)${result.skipped ? " (Shopify isn't connected)" : ""}`);
      return res.json(result);
    } catch (e) {
      console.error(`[shopify-fulfill] retryFailed: ${e.message}`);
      return res.json({ ok: false, retried: 0, results: [], error: e.message || "Shopify retry failed." });
    }
  }

  if (!workOrderId && !workOrder?.id) {
    return res.status(400).json({ error: "Need a work order id" });
  }

  try {
    const result = await runShopifyFulfill({
      workOrderId: workOrderId || workOrder.id,
      workOrder,
      force: !!force,
    });
    const sync = result.shopifySync || {};
    console.log(`[shopify-fulfill] ${workOrderId || workOrder.id}: ${sync.status}${sync.message ? ` (${sync.message})` : ""}`);
    // Always 200 for a finished attempt: the crew's save already went
    // through, and the screen reads status from the body.
    return res.json({
      ok: !!result.ok,
      workOrderId: result.workOrderId,
      shopifyOrderId: result.shopifyOrderId || sync.shopifyOrderId || "",
      shopifySync: sync,
    });
  } catch (e) {
    console.error(`[shopify-fulfill] ${workOrderId || workOrder?.id}: ${e.message}`);
    return res.json({
      ok: false,
      workOrderId: workOrderId || workOrder?.id,
      shopifySync: {
        status: "error",
        tracking: "",
        at: new Date().toISOString(),
        message: e.message || "Shopify fulfillment failed.",
      },
    });
  }
}
