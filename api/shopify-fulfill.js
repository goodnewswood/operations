/* POST /api/shopify-fulfill
   After Ops saves a tracking number, or marks a Shopify order shipped,
   the app calls this. It fulfills the matching Shopify order with that
   tracking number and asks Shopify to email the customer.

   Saving in Ops never waits on this. Missing Shopify keys or a Shopify
   error come back as a status on the work order, not as a failed save.

   Like /api/shippo, only calls from the app's own pages get through. */

import { runShopifyFulfill, shopifyConfig } from "../scripts/shopify-fulfill.mjs";

function fromTheApp(req) {
  const origin = req.headers.origin || req.headers.referer || "";
  const hosts = [req.headers.host, req.headers["x-forwarded-host"]].filter(Boolean);
  try { return hosts.includes(new URL(origin).host); } catch { return false; }
}

export default async function handler(req, res) {
  if (req.method === "GET") {
    const cfg = shopifyConfig();
    return res.json({
      route: "shopify fulfillment sync",
      tokenConfigured: !!cfg.token,
      shop: cfg.shop,
    });
  }
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });
  if (!fromTheApp(req)) {
    return res.status(403).json({ error: "Only the GNWS Ops app can use this", code: "not_from_app" });
  }

  const { workOrderId, workOrder, force } = req.body || {};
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
