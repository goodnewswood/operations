import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  cleanTrackingNumber, detectCarrierFromNumber, detectCarrierFromUrl, resolveCarrier,
  shopifyTrackingKey, isShopifyWorkOrder, shopifyOrderName, shopifyOrderGid,
} from "../src/shopifySync.js";
import {
  findShopifyOrder, fulfillShopifyOrder, syncWorkOrderToShopify, shopifyConfig,
  getShopifyAccessToken, clearShopifyTokenCache, shopifyShopDomain, needsShopifyRetry,
  shopifyPublicStatus, probeShopifyConnection,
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
    assert.match(result.shopifySync.message, /SHOPIFY_CLIENT_ID/);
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
    assert.equal(shopifyConfig({ SHOPIFY_ADMIN_ACCESS_TOKEN: "abc" }).mode, "static_token");
    assert.equal(shopifyConfig({}).ready, false);
    assert.equal(shopifyConfig({}).mode, "none");
  });

  it("treats client credentials as configured, and prefers them over a static token", () => {
    const cfg = shopifyConfig({
      SHOPIFY_CLIENT_ID: "id",
      SHOPIFY_CLIENT_SECRET: "secret",
      SHOPIFY_ADMIN_ACCESS_TOKEN: "legacy",
    });
    assert.equal(cfg.ready, true);
    assert.equal(cfg.mode, "client_credentials");
    assert.equal(cfg.token, "");
  });

  it("reports public status without secret values", () => {
    const status = shopifyPublicStatus({
      SHOPIFY_CLIENT_ID: "id",
      SHOPIFY_CLIENT_SECRET: "super-secret",
    });
    assert.deepEqual(status, {
      tokenConfigured: true,
      tokenMode: "client_credentials",
      shop: "4ae6f2-2.myshopify.com",
    });
    assert.equal(JSON.stringify(status).includes("super-secret"), false);
    assert.equal(JSON.stringify(status).includes("id"), false);
  });
});

describe("Shopify shop domain and client credentials token", () => {
  it("defaults the shop and accepts SHOPIFY_SHOP as a subdomain or full domain", () => {
    assert.equal(shopifyShopDomain({}), "4ae6f2-2.myshopify.com");
    assert.equal(shopifyShopDomain({ SHOPIFY_SHOP: "4ae6f2-2" }), "4ae6f2-2.myshopify.com");
    assert.equal(shopifyShopDomain({ SHOPIFY_SHOP_DOMAIN: "https://example.myshopify.com/" }), "example.myshopify.com");
  });

  it("exchanges client credentials for a token and caches it until near expiry", async () => {
    clearShopifyTokenCache();
    let calls = 0;
    let clock = 1_000_000;
    const fetchImpl = async (url, opts = {}) => {
      calls += 1;
      assert.match(String(url), /\/admin\/oauth\/access_token$/);
      assert.equal(opts.headers["Content-Type"], "application/x-www-form-urlencoded");
      const body = new URLSearchParams(opts.body);
      assert.equal(body.get("grant_type"), "client_credentials");
      assert.equal(body.get("client_id"), "id");
      assert.equal(body.get("client_secret"), "secret");
      return jsonResponse({ access_token: "tok-1", expires_in: 86399 });
    };
    const env = { SHOPIFY_CLIENT_ID: "id", SHOPIFY_CLIENT_SECRET: "secret", SHOPIFY_SHOP: "4ae6f2-2" };
    const first = await getShopifyAccessToken({ env, fetchImpl, now: () => clock });
    const second = await getShopifyAccessToken({ env, fetchImpl, now: () => clock });
    assert.equal(first.token, "tok-1");
    assert.equal(second.token, "tok-1");
    assert.equal(first.mode, "client_credentials");
    assert.equal(calls, 1);

    clock += (86399 * 1000) - 30_000;
    const third = await getShopifyAccessToken({
      env,
      fetchImpl: async () => {
        calls += 1;
        return jsonResponse({ access_token: "tok-2", expires_in: 86399 });
      },
      now: () => clock,
    });
    assert.equal(third.token, "tok-2");
    assert.equal(calls, 2);
    clearShopifyTokenCache();
  });

  it("uses the static token fallback without calling the token endpoint", async () => {
    clearShopifyTokenCache();
    const got = await getShopifyAccessToken({
      env: { SHOPIFY_ADMIN_ACCESS_TOKEN: "legacy-token" },
      fetchImpl: async () => { throw new Error("should not call"); },
    });
    assert.equal(got.token, "legacy-token");
    assert.equal(got.mode, "static_token");
  });

  it("fulfills with a client-credentials token", async () => {
    clearShopifyTokenCache();
    const calls = [];
    const fetchImpl = async (url, opts = {}) => {
      calls.push(String(url));
      if (String(url).includes("/admin/oauth/access_token")) {
        return jsonResponse({ access_token: "live-tok", expires_in: 86399 });
      }
      const body = opts.body ? JSON.parse(opts.body) : {};
      if (body.query?.includes("orders(")) return jsonResponse({ data: { orders: { nodes: [openOrder] } } });
      if (body.query?.includes("fulfillmentCreate")) {
        assert.equal(opts.headers["X-Shopify-Access-Token"], "live-tok");
        return jsonResponse({
          data: {
            fulfillmentCreate: {
              fulfillment: { id: "gid://shopify/Fulfillment/9", status: "SUCCESS" },
              userErrors: [],
            },
          },
        });
      }
      throw new Error(`unexpected Shopify call ${url}`);
    };
    const result = await syncWorkOrderToShopify({
      id: "wo1",
      sourceRef: "shopify:71060",
      customerPO: "Shopify #71060",
      shipments: [{ carrier: "ups", trackingNumber: "1Z2K018Y0303403352" }],
    }, {
      env: { SHOPIFY_CLIENT_ID: "id", SHOPIFY_CLIENT_SECRET: "secret", SHOPIFY_SHOP_DOMAIN: "example.myshopify.com" },
      fetchImpl,
    });
    assert.equal(result.shopifySync.status, "synced");
    assert.equal(calls[0].includes("/admin/oauth/access_token"), true);
    clearShopifyTokenCache();
  });

  it("probes the shop name with a minted token and never returns secrets", async () => {
    clearShopifyTokenCache();
    const fetchImpl = async (url, opts = {}) => {
      if (String(url).includes("/admin/oauth/access_token")) {
        return jsonResponse({ access_token: "live-tok", expires_in: 86399 });
      }
      const body = opts.body ? JSON.parse(opts.body) : {};
      if (String(body.query || "").includes("shop {")) {
        assert.equal(opts.headers["X-Shopify-Access-Token"], "live-tok");
        return jsonResponse({ data: { shop: { name: "Ethica Wood", myshopifyDomain: "4ae6f2-2.myshopify.com" } } });
      }
      throw new Error(`unexpected Shopify call ${url}`);
    };
    const result = await probeShopifyConnection({
      env: { SHOPIFY_CLIENT_ID: "id", SHOPIFY_CLIENT_SECRET: "super-secret", SHOPIFY_SHOP: "4ae6f2-2" },
      fetchImpl,
    });
    assert.equal(result.tokenMintOk, true);
    assert.equal(result.shopName, "Ethica Wood");
    assert.equal(JSON.stringify(result).includes("super-secret"), false);
    assert.equal(JSON.stringify(result).includes("live-tok"), false);
    clearShopifyTokenCache();
  });
});

describe("failed Shopify sync retry", () => {
  it("retries only Shopify orders whose last send failed", () => {
    const base = {
      sourceRef: "shopify:71060",
      shipments: [{ trackingNumber: "1Z2K018Y0303403352" }],
    };
    assert.equal(needsShopifyRetry({ ...base, shopifySync: { status: "error", tracking: "1Z2K018Y0303403352" } }), true);
    assert.equal(needsShopifyRetry({ ...base, shopifySync: { status: "synced", tracking: "1Z2K018Y0303403352" } }), false);
    assert.equal(needsShopifyRetry({ ...base }), false);
    assert.equal(needsShopifyRetry({ sourceRef: "etsy:1", shipments: [{ trackingNumber: "1Z" }], shopifySync: { status: "error" } }), false);
  });
});
