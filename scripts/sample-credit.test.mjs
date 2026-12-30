import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  sampleCreditCode, sampleCreditApplyUrl, isSampleLine, isSampleCreditCode,
} from "../src/sampleCredit.js";
import {
  normalizeShopifyOrder, sampleAmountPaid, isSamplesOnlyOrder, sampleCreditSkipReason,
  isFakeSampleOrder, issueSampleCredit, redeemSampleCredit, handleShopifySampleCredit,
  discountInputForTest, sampleCreditMetafields,
} from "./sample-credit.mjs";
import { clearShopifyTokenCache } from "./shopify-fulfill.mjs";

const SAMPLE_PRODUCT = "gid://shopify/Product/10238328832301";

function restSampleOrder(over = {}) {
  return {
    name: "#71065",
    order_number: 1065,
    created_at: "2026-12-28T03:28:52Z",
    test: false,
    financial_status: "paid",
    email: "kara@example.net",
    total_price: "5.00",
    total_discounts: "0.00",
    customer: { id: 31545944736045, first_name: "Kara", last_name: "Hanly", email: "kara@example.net" },
    discount_codes: [],
    line_items: [{
      title: "Reclaimed Wood Interior Samples",
      sku: "RW-SMP-516-WHT",
      quantity: 1,
      price: "5.00",
      product_id: 10238328832301,
      pre_tax_price: "5.00",
    }],
    ...over,
  };
}

function restWoodOrder(over = {}) {
  return {
    name: "#71080",
    created_at: "2026-12-29T00:00:00Z",
    test: false,
    financial_status: "paid",
    email: "kara@example.net",
    total_price: "169.00",
    customer: { id: 31545944736045, first_name: "Kara", last_name: "Hanly" },
    discount_codes: [{ code: "SAMPLE-71065" }],
    line_items: [{
      title: "Blue Reclaimed Redwood Wall Planks",
      sku: "S3S-545-BLU",
      quantity: 1,
      price: "169.00",
      product_id: 10340867080493,
      pre_tax_price: "169.00",
    }],
    ...over,
  };
}

describe("sample credit helpers", () => {
  it("builds a stable code and auto-apply link", () => {
    assert.equal(sampleCreditCode("71065"), "SAMPLE-71065");
    assert.equal(sampleCreditApplyUrl("SAMPLE-71065"), "https://ethicawood.com/discount/SAMPLE-71065?redirect=/collections/all");
    assert.equal(isSampleCreditCode("sample-71065"), true);
    assert.equal(isSampleCreditCode("WELCOME15"), false);
  });

  it("recognizes sample lines by product, SKU, or title", () => {
    assert.equal(isSampleLine({ productId: SAMPLE_PRODUCT }), true);
    assert.equal(isSampleLine({ sku: "RW-SMP-516-NAT" }), true);
    assert.equal(isSampleLine({ sku: "SMP-516-BRS" }), true);
    assert.equal(isSampleLine({ title: "Reclaimed Wood Interior Samples" }), true);
    assert.equal(isSampleLine({ sku: "S3S-545-BLU", title: "Blue planks" }), false);
  });
});

describe("sample order reading", () => {
  it("reads paid sample amount from a webhook order", () => {
    const order = normalizeShopifyOrder(restSampleOrder({
      total_price: "10.00",
      line_items: [
        { title: "Reclaimed Wood Interior Samples", sku: "RW-SMP-516-BRS", quantity: 1, price: "5.00", product_id: 10238328832301, pre_tax_price: "5.00" },
        { title: "Reclaimed Wood Interior Samples", sku: "RW-SMP-516-NAT", quantity: 1, price: "5.00", product_id: 10238328832301, pre_tax_price: "5.00" },
      ],
    }));
    assert.equal(sampleAmountPaid(order), 10);
    assert.equal(isSamplesOnlyOrder(order), true);
  });

  it("uses what was paid after a discount", () => {
    const order = normalizeShopifyOrder(restSampleOrder({
      total_discounts: "0.75",
      line_items: [{
        title: "Reclaimed Wood Interior Samples", sku: "RW-SMP-516-WHT", quantity: 1,
        price: "5.00", product_id: 10238328832301, pre_tax_price: "4.25",
      }],
    }));
    assert.equal(sampleAmountPaid(order), 4.25);
  });

  it("skips test, known, fake, unpaid, and mixed orders", () => {
    assert.equal(sampleCreditSkipReason(normalizeShopifyOrder(restSampleOrder({ test: true }))), "test order");
    assert.equal(sampleCreditSkipReason(normalizeShopifyOrder(restSampleOrder({ name: "#71046" }))), "known test order");
    assert.equal(isFakeSampleOrder(normalizeShopifyOrder(restSampleOrder({ email: "test@shop.com", customer: { first_name: "Test", last_name: "Buyer", id: 1 } }))), true);
    assert.equal(sampleCreditSkipReason(normalizeShopifyOrder(restSampleOrder({ financial_status: "pending" }))), "not paid (pending)");
    const mixed = normalizeShopifyOrder(restSampleOrder({
      line_items: [
        { title: "Reclaimed Wood Interior Samples", sku: "RW-SMP-516-WHT", quantity: 1, price: "5.00", product_id: 10238328832301 },
        { title: "Blue planks", sku: "S3S-545-BLU", quantity: 1, price: "169.00", product_id: 1 },
      ],
    }));
    assert.equal(sampleCreditSkipReason(mixed), "samples bought with wood, no new credit");
  });
});

describe("discount input", () => {
  it("makes a single-use code that stacks with WELCOME15 and skips samples", () => {
    const input = discountInputForTest({
      code: "SAMPLE-71065",
      amount: 5,
      customerId: "gid://shopify/Customer/1",
      startsAt: "2026-12-30T00:00:00.000Z",
      endsAt: "2027-06-30T00:00:00.000Z",
      title: "Sample credit 71065",
    });
    assert.equal(input.usageLimit, 1);
    assert.equal(input.appliesOncePerCustomer, true);
    assert.equal(input.combinesWith.orderDiscounts, true);
    assert.equal(input.combinesWith.productDiscounts, true);
    assert.deepEqual(input.context, { customers: { add: ["gid://shopify/Customer/1"] } });
    assert.deepEqual(input.customerGets.items.products.productsToRemove, [SAMPLE_PRODUCT]);
    assert.equal(input.customerGets.value.discountAmount.amount, "5.00");
    assert.equal(input.customerGets.value.discountAmount.appliesOnEachItem, false);
  });
});

function jsonResponse(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

function mockShopify({ scopes = ["write_discounts", "read_customers", "write_customers", "write_orders", "read_orders"], onMutation } = {}) {
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    if (String(url).includes("/admin/oauth/access_token")) {
      return jsonResponse({ access_token: "tok", expires_in: 86399 });
    }
    const body = opts.body ? JSON.parse(opts.body) : {};
    calls.push(body);
    const q = body.query || "";
    if (q.includes("currentAppInstallation")) {
      return jsonResponse({ data: { currentAppInstallation: { accessScopes: scopes.map((handle) => ({ handle })) } } });
    }
    if (q.includes("codeDiscountNodeByCode")) {
      return jsonResponse({ data: { codeDiscountNodeByCode: null } });
    }
    if (q.includes("discountCodeBasicCreate")) {
      onMutation?.(body);
      return jsonResponse({
        data: {
          discountCodeBasicCreate: {
            codeDiscountNode: { id: "gid://shopify/DiscountCodeNode/1", codeDiscount: { title: "Sample credit", status: "ACTIVE", codes: { nodes: [{ code: body.variables.input.code }] } } },
            userErrors: [],
          },
        },
      });
    }
    if (q.includes("discountCodeBasicUpdate")) {
      onMutation?.(body);
      return jsonResponse({ data: { discountCodeBasicUpdate: { codeDiscountNode: { id: body.variables.id }, userErrors: [] } } });
    }
    if (q.includes("discountCodeDeactivate") || q.includes("discountCodeActivate")) {
      onMutation?.(body);
      return jsonResponse({ data: { discountCodeDeactivate: { userErrors: [] }, discountCodeActivate: { userErrors: [] } } });
    }
    if (q.includes("metafieldsSet") || q.includes("tagsAdd") || q.includes("tagsRemove")) {
      return jsonResponse({ data: { metafieldsSet: { userErrors: [] }, tagsAdd: { userErrors: [] }, tagsRemove: { userErrors: [] } } });
    }
    if (q.includes("kv?")) return jsonResponse([]);
    throw new Error(`unexpected Shopify call ${q.slice(0, 80)}`);
  };
  return { fetchImpl, calls };
}

const liveEnv = {
  SHOPIFY_CLIENT_ID: "id",
  SHOPIFY_CLIENT_SECRET: "secret",
  SHOPIFY_SHOP: "4ae6f2-2",
};

describe("issuing sample credit", () => {
  it("creates a customer-restricted code for a paid sample order", async () => {
    clearShopifyTokenCache();
    let created = null;
    const { fetchImpl } = mockShopify({ onMutation: (body) => { created = body; } });
    const result = await issueSampleCredit(normalizeShopifyOrder(restSampleOrder()), {
      env: liveEnv, fetchImpl, now: () => Date.parse("2026-12-30T00:00:00Z"),
    });
    assert.equal(result.status, "issued");
    assert.equal(result.credit.code, "SAMPLE-71065");
    assert.equal(result.credit.amount, "5.00");
    assert.equal(created.variables.input.code, "SAMPLE-71065");
    assert.equal(created.variables.input.usageLimit, 1);
    clearShopifyTokenCache();
  });

  it("builds order and customer metafields the shipping email can read", () => {
    const fields = sampleCreditMetafields("gid://shopify/Order/1", {
      code: "SAMPLE-71065",
      amount: "5.00",
      applyUrl: "https://ethicawood.com/discount/SAMPLE-71065?redirect=/collections/all",
    });
    assert.deepEqual(fields.map((f) => [f.namespace, f.key, f.type, f.value]), [
      ["custom", "sample_credit_code", "single_line_text_field", "SAMPLE-71065"],
      ["custom", "sample_credit_amount", "number_decimal", "5.00"],
      ["custom", "sample_credit_url", "url", "https://ethicawood.com/discount/SAMPLE-71065?redirect=/collections/all"],
    ]);
  });

  it("writes those metafields on the samples order and the customer", async () => {
    clearShopifyTokenCache();
    const { fetchImpl, calls } = mockShopify();
    await issueSampleCredit(normalizeShopifyOrder(restSampleOrder({
      admin_graphql_api_id: "gid://shopify/Order/7344232890669",
    })), {
      env: liveEnv, fetchImpl, now: () => Date.parse("2026-12-30T00:00:00Z"),
    });
    const sets = calls.filter((c) => String(c.query || "").includes("metafieldsSet"));
    const owners = sets.flatMap((c) => (c.variables?.metafields || []).map((m) => `${m.ownerId}:${m.namespace}.${m.key}`));
    assert.equal(owners.includes("gid://shopify/Order/7344232890669:custom.sample_credit_code"), true);
    assert.equal(owners.includes("gid://shopify/Order/7344232890669:custom.sample_credit_amount"), true);
    assert.equal(owners.includes("gid://shopify/Order/7344232890669:custom.sample_credit_url"), true);
    assert.equal(owners.includes("gid://shopify/Customer/31545944736045:custom.sample_credit_code"), true);
    assert.equal(owners.includes("gid://shopify/Customer/31545944736045:custom.sample_credit_url"), true);
    clearShopifyTokenCache();
  });

  it("does not create a discount on a dry run", async () => {
    clearShopifyTokenCache();
    let created = false;
    const { fetchImpl, calls } = mockShopify({ onMutation: () => { created = true; } });
    const result = await issueSampleCredit(normalizeShopifyOrder(restSampleOrder()), {
      dryRun: true, env: liveEnv, fetchImpl,
    });
    assert.equal(result.status, "dry-run");
    assert.equal(created, false);
    assert.equal(calls.some((c) => String(c.query || "").includes("discountCodeBasicCreate")), false);
    clearShopifyTokenCache();
  });

  it("logs and stores needs_scopes instead of throwing when scopes are missing", async () => {
    clearShopifyTokenCache();
    const { fetchImpl } = mockShopify({ scopes: ["read_orders", "write_fulfillments"] });
    const result = await issueSampleCredit(normalizeShopifyOrder(restSampleOrder()), {
      env: liveEnv, fetchImpl,
    });
    assert.equal(result.status, "needs_scopes");
    assert.match(result.credit.message, /write_discounts/);
    clearShopifyTokenCache();
  });
});

describe("redeeming sample credit", () => {
  it("marks a wood order as using the code", async () => {
    clearShopifyTokenCache();
    const { fetchImpl } = mockShopify();
    const result = await redeemSampleCredit(normalizeShopifyOrder(restWoodOrder()), {
      env: liveEnv, fetchImpl,
    });
    assert.equal(result.status, "redeemed");
    assert.equal(result.results[0].code, "SAMPLE-71065");
    clearShopifyTokenCache();
  });

  it("does not burn the credit on another samples-only order", async () => {
    clearShopifyTokenCache();
    const { fetchImpl, calls } = mockShopify();
    const result = await redeemSampleCredit(normalizeShopifyOrder(restSampleOrder({
      name: "#71090",
      discount_codes: [{ code: "SAMPLE-71065" }],
    })), { env: liveEnv, fetchImpl });
    assert.equal(result.status, "kept");
    assert.equal(calls.some((c) => String(c.query || "").includes("discountCodeDeactivate")), false);
    clearShopifyTokenCache();
  });
});

describe("webhook handler", () => {
  it("never throws out to the order webhook", async () => {
    const result = await handleShopifySampleCredit(null);
    assert.equal(result.status, "ignored");
  });
});
