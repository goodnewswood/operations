import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  cleanTrackingNumber, detectCarrierFromNumber, detectCarrierFromUrl, resolveCarrier,
  shopifyTrackingKey, isShopifyWorkOrder, shopifyOrderName, shopifyOrderGid,
} from "../src/shopifySync.js";
import {
  findShopifyOrder, fulfillShopifyOrder, syncWorkOrderToShopify, shopifyConfig,
} from "./shopify-fulfill.mjs";

describe("tracking number and carrier parsing", () => {
  it("strips spaces from a tracking number", () => {
    assert.equal(cleanTrackingNumber("1Z 2K0 18Y 0303 4033 52"), "1Z2K018Y0303403352");
  });

  it("detects UPS from a 1Z number", () => {
    assert.equal(detectCarrierFromNumber("1Z2K018Y0303403352"), "ups");
  });

  it("detects USPS from a 94 prefix", () => {
    assert.equal(detectCarrierFromNumber("9400111899223856928499"), "usps");
  });

  it("detects FedEx from a 12 digit number", () => {
    assert.equal(detectCarrierFromNumber("123456789012"), "fedex");
  });

  it("detects a carrier from a tracking URL", () => {
    assert.equal(detectCarrierFromUrl("https://www.ups.com/track?tracknum=1Z999"), "ups");
    assert.equal(detectCarrierFromUrl("https://tools.usps.com/go/TrackConfirmAction?tLabels=94"), "usps");
  });

  it("lets a 1Z number win over a wrong carrier dropdown", () => {
    assert.equal(resolveCarrier({ carrier: "fedex", trackingNumber: "1Z2K018Y0303403352" }), "ups");
  });

  it("uses the explicit carrier when the number is unfamiliar", () => {
    assert.equal(resolveCarrier({ carrier: "usps", trackingNumber: "ABC123" }), "usps");
  });
});

describe("Shopify order identity on a work order", () => {
  it("reads Shopify orders from sourceRef and customer PO", () => {
    assert.equal(isShopifyWorkOrder({ sourceRef: "shopify:71060" }), true);
    assert.equal(isShopifyWorkOrder({ customerPO: "Shopify #71060" }), true);
    assert.equal(isShopifyWorkOrder({ sourceRef: "etsy:123" }), false);
    assert.equal(shopifyOrderName({ sourceRef: "shopify:71060", customerPO: "Shopify #71060" }), "71060");
    assert.equal(shopifyOrderGid("7332991959341"), "gid://shopify/Order/7332991959341");
  });

  it("builds a stable tracking key from every shipment", () => {
    const wo = {
      shipments: [
        { trackingNumber: "1Z AAA", labels: [{ trackingNumber: "1ZBBB" }] },
        { trackingNumber: "1ZBBB" },
      ],
    };
    assert.equal(shopifyTrackingKey(wo), "1ZAAA,1ZBBB");
  });
});

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

function mockShopify(handlers) {
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    const body = opts.body ? JSON.parse(opts.body) : {};
    calls.push({ url, body });
    const key = body.query?.includes("fulfillmentCreate") ? "create"
      : body.query?.includes("fulfillmentTrackingInfoUpdate") ? "update"
      : body.query?.includes("orders(") ? "search"
      : "order";
    const handler = handlers[key];
    if (!handler) throw new Error(`unexpected Shopify call ${key}`);
    return jsonResponse(typeof handler === "function" ? handler(body) : handler);
  };
  return { fetchImpl, calls };
}

const openOrder = {
  id: "gid://shopify/Order/7332991959341",
  name: "71060",
  cancelledAt: null,
  displayFulfillmentStatus: "UNFULFILLED",
  fulfillments: [],
  fulfillmentOrders: {
    nodes: [{
      id: "gid://shopify/FulfillmentOrder/1",
      status: "OPEN",
      assignedLocation: { location: { id: "gid://shopify/Location/1" } },
      supportedActions: [{ action: "CREATE_FULFILLMENT" }],
    }],
  },
};

describe("Shopify fulfillment API flow", () => {
  it("looks up an order by stored id, then by name", async () => {
    const { fetchImpl, calls } = mockShopify({
      order: { data: { order: null } },
      search: { data: { orders: { nodes: [openOrder] } } },
    });
    const found = await findShopifyOrder({
      shop: "example.myshopify.com", token: "t", fetchImpl,
      shopifyOrderId: "1", orderName: "71060",
    });
    assert.equal(found.name, "71060");
    assert.equal(calls.length, 2);
  });

  it("creates a fulfillment with tracking and notifyCustomer", async () => {
    const { fetchImpl, calls } = mockShopify({
      create: {
        data: {
          fulfillmentCreate: {
            fulfillment: { id: "gid://shopify/Fulfillment/9", status: "SUCCESS", trackingInfo: [{ number: "1Z2K018Y0303403352" }] },
            userErrors: [],
          },
        },
      },
    });
    const result = await fulfillShopifyOrder({
      order: openOrder,
      items: [{ number: "1Z2K018Y0303403352", company: "UPS", url: "https://www.ups.com/track?tracknum=1Z2K018Y0303403352" }],
      shop: "example.myshopify.com", token: "t", fetchImpl, notifyCustomer: true,
    });
    assert.equal(result.status, "synced");
    assert.equal(result.fulfillmentId, "gid://shopify/Fulfillment/9");
    const sent = calls[0].body.variables.fulfillment;
    assert.equal(sent.notifyCustomer, true);
    assert.equal(sent.trackingInfo.number, "1Z2K018Y0303403352");
    assert.equal(sent.trackingInfo.company, "UPS");
    assert.equal(sent.lineItemsByFulfillmentOrder[0].fulfillmentOrderId, "gid://shopify/FulfillmentOrder/1");
  });

  it("does not create a second fulfillment when Shopify already has that tracking", async () => {
    const { fetchImpl, calls } = mockShopify({});
    const result = await fulfillShopifyOrder({
      order: {
        ...openOrder,
        displayFulfillmentStatus: "FULFILLED",
        fulfillments: [{ id: "gid://shopify/Fulfillment/2", status: "SUCCESS", trackingInfo: [{ number: "1Z2K018Y0303403352" }] }],
        fulfillmentOrders: { nodes: [{ id: "x", status: "CLOSED", supportedActions: [] }] },
      },
      items: [{ number: "1Z2K018Y0303403352", company: "UPS", url: "" }],
      shop: "example.myshopify.com", token: "t", fetchImpl,
    });
    assert.equal(result.status, "synced");
    assert.match(result.message, /already has this tracking/i);
    assert.equal(result.notified, false);
    assert.equal(calls.length, 0);
  });

  it("updates tracking on an existing fulfillment when the number changed", async () => {
    const { fetchImpl, calls } = mockShopify({
      update: {
        data: {
          fulfillmentTrackingInfoUpdate: {
            fulfillment: { id: "gid://shopify/Fulfillment/2", status: "SUCCESS" },
            userErrors: [],
          },
        },
      },
    });
    const result = await fulfillShopifyOrder({
      order: {
        ...openOrder,
        fulfillments: [{ id: "gid://shopify/Fulfillment/2", status: "SUCCESS", trackingInfo: [{ number: "OLD" }] }],
        fulfillmentOrders: { nodes: [{ id: "x", status: "CLOSED", supportedActions: [] }] },
      },
      items: [{ number: "1ZNEW", company: "UPS", url: "https://www.ups.com/track?tracknum=1ZNEW" }],
      shop: "example.myshopify.com", token: "t", fetchImpl, notifyCustomer: true,
    });
    assert.equal(result.status, "synced");
    assert.equal(calls[0].body.variables.notify, true);
    assert.equal(calls[0].body.variables.tracking.number, "1ZNEW");
  });
});

describe("syncWorkOrderToShopify", () => {
  const wo = {
    id: "wo1",
    sourceRef: "shopify:71060",
    customerPO: "Shopify #71060",
    shipments: [{ carrier: "ups", trackingNumber: "1Z2K018Y0303403352" }],
  };

  it("returns a clear error when the Shopify token is missing, without throwing", async () => {
    const result = await syncWorkOrderToShopify(wo, { env: {}, fetchImpl: async () => { throw new Error("should not call"); } });
    assert.equal(result.shopifySync.status, "error");
    assert.match(result.shopifySync.message, /SHOPIFY_ADMIN_ACCESS_TOKEN/);
  });

  it("skips a work order that was already synced with the same tracking", async () => {
    const synced = {
      ...wo,
      shopifySync: { status: "synced", tracking: "1Z2K018Y0303403352" },
    };
    const result = await syncWorkOrderToShopify(synced, {
      env: { SHOPIFY_ADMIN_ACCESS_TOKEN: "t" },
      fetchImpl: async () => { throw new Error("should not call"); },
    });
    assert.equal(result.skipped, true);
    assert.equal(result.shopifySync.status, "synced");
  });

  it("fulfills through GraphQL and stores the Shopify order id", async () => {
    const { fetchImpl } = mockShopify({
      search: { data: { orders: { nodes: [openOrder] } } },
      create: {
        data: {
          fulfillmentCreate: {
            fulfillment: { id: "gid://shopify/Fulfillment/9", status: "SUCCESS" },
            userErrors: [],
          },
        },
      },
    });
    const result = await syncWorkOrderToShopify(wo, {
      env: { SHOPIFY_ADMIN_ACCESS_TOKEN: "t", SHOPIFY_SHOP_DOMAIN: "example.myshopify.com" },
      fetchImpl,
    });
    assert.equal(result.shopifySync.status, "synced");
    assert.equal(result.shopifyOrderId, openOrder.id);
    assert.equal(result.shopifySync.tracking, "1Z2K018Y0303403352");
  });

  it("reads the token from SHOPIFY_ADMIN_ACCESS_TOKEN", () => {
    assert.equal(shopifyConfig({ SHOPIFY_ADMIN_ACCESS_TOKEN: "abc" }).ready, true);
    assert.equal(shopifyConfig({}).ready, false);
  });
});
