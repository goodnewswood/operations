/* Sample credit: when someone buys Ethica Wood samples, Ops makes a
   single-use Shopify code for what they paid, so the next wood order
   can take that amount off. Nobody has to invent a code by hand.

   Why codes, not a Shopify Function: this store is on Basic, and a
   custom app with Functions only runs on Plus. Automatic discounts
   are capped at 25 active, which a pile of sample buyers would blow
   through. Unique codes do not have that cap.

   Missing Shopify scopes never crash the order webhook. The work
   order keeps a sampleCredit status the screen can show. */

import { sbAuth } from "./sb-auth.mjs";
import {
  getShopifyAccessToken, shopifyConfig, shopifyGraphql, supabaseConfig,
} from "./shopify-fulfill.mjs";
import {
  SAMPLE_PRODUCT_GID, SAMPLE_CREDIT_SCOPES, SAMPLE_CREDIT_BACKFILL_SCOPES,
  SKIP_SAMPLE_ORDER_NUMBERS, sampleCreditCode, isSampleCreditCode,
  sampleCreditApplyUrl, moneyAmount, addMonthsIso, isSampleLine,
  productGid, customerGid, orderGid,
  SAMPLE_CREDIT_METAFIELD_NAMESPACE, SAMPLE_CREDIT_METAFIELD_KEYS, SAMPLE_CREDIT_METAFIELD_TYPES,
} from "../src/sampleCredit.js";

const WO_KEY = "gnws-shared-workorders-v1";
const SO_KEY = "gnws-shared-salesorders-v1";
const META_NS = "gnws";
const META_KEY = "sample_credit";
const CUSTOMER_TAG = "sample-credit";
const ORDER_TAG = "sample-credit";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const num = (v) => Number(v) || 0;

export function sampleCreditPublicStatus() {
  return {
    requiredScopes: SAMPLE_CREDIT_SCOPES,
    backfillScopes: SAMPLE_CREDIT_BACKFILL_SCOPES,
    productId: SAMPLE_PRODUCT_GID,
  };
}

function shopifyOrderNumber(o) {
  return String(o?.name ?? o?.order_number ?? o?.orderNumber ?? "").replace(/^#/, "").trim();
}

function linePaidFromRest(line) {
  if (line?.pre_tax_price != null && line.pre_tax_price !== "") return Math.max(0, num(line.pre_tax_price));
  const qty = num(line?.quantity);
  const price = num(line?.price);
  const alloc = (line?.discount_allocations || []).reduce((s, a) => s + num(a.amount), 0);
  const totalDiscount = num(line?.total_discount);
  return Math.max(0, qty * price - Math.max(alloc, totalDiscount));
}

function allocateOrderDiscount(lines, orderDiscount) {
  const discount = Math.max(0, num(orderDiscount));
  if (!discount) return lines;
  const already = lines.reduce((s, l) => s + Math.max(0, num(l.original) - num(l.paid)), 0);
  if (already >= discount - 0.009) return lines;
  const original = lines.reduce((s, l) => s + num(l.original), 0);
  if (original <= 0) return lines;
  return lines.map((l) => ({
    ...l,
    paid: Math.max(0, num(l.original) * (1 - discount / original)),
  }));
}

// REST webhooks and Admin GraphQL orders both land here.
export function normalizeShopifyOrder(o) {
  if (!o || typeof o !== "object") return null;
  if (Array.isArray(o.line_items) || o.order_number != null || o.financial_status) {
    const cust = o.customer || {};
    const lines = allocateOrderDiscount((o.line_items || []).map((l) => ({
      title: l.title || l.name || "",
      sku: l.sku || "",
      quantity: num(l.quantity),
      productId: productGid(l.product_id),
      original: num(l.quantity) * num(l.price),
      paid: linePaidFromRest(l),
    })), o.total_discounts);
    return {
      id: orderGid(o.admin_graphql_api_id || o.id),
      orderNumber: shopifyOrderNumber(o),
      test: !!o.test,
      cancelledAt: o.cancelled_at || null,
      email: String(o.email || o.contact_email || cust.email || "").trim(),
      customerId: customerGid(cust.admin_graphql_api_id || cust.id),
      customerName: [cust.first_name, cust.last_name].filter(Boolean).join(" ") || o.shipping_address?.name || "",
      financialStatus: String(o.financial_status || "").toLowerCase(),
      discountCodes: (o.discount_codes || []).map((d) => d.code || d).filter(Boolean),
      total: num(o.total_price),
      createdAt: o.created_at || "",
      lines,
    };
  }

  const lines = allocateOrderDiscount((o.lineItems?.nodes || o.lines || []).map((l) => ({
    title: l.title || "",
    sku: l.sku || "",
    quantity: num(l.quantity),
    productId: productGid(l.product?.id || l.productId),
    original: num(l.originalTotalSet?.shopMoney?.amount ?? l.original),
    paid: num(l.discountedTotalSet?.shopMoney?.amount ?? l.paid ?? l.originalTotalSet?.shopMoney?.amount),
  })), o.totalDiscountsSet?.shopMoney?.amount ?? o.totalDiscounts);
  const email = o.email || o.customer?.defaultEmailAddress?.emailAddress || "";
  return {
    id: orderGid(o.id),
    orderNumber: shopifyOrderNumber(o),
    test: !!o.test,
    cancelledAt: o.cancelledAt || null,
    email: String(email).trim(),
    customerId: customerGid(o.customer?.id),
    customerName: o.customer?.displayName || "",
    financialStatus: String(o.displayFinancialStatus || o.financialStatus || "").toLowerCase(),
    discountCodes: o.discountCodes || [],
    total: num(o.totalPriceSet?.shopMoney?.amount ?? o.total),
    createdAt: o.createdAt || "",
    lines,
  };
}

export function sampleLines(order) {
  return (order?.lines || []).filter(isSampleLine);
}

export function woodLines(order) {
  return (order?.lines || []).filter((l) => !isSampleLine(l));
}

export function isSamplesOnlyOrder(order) {
  const lines = order?.lines || [];
  return lines.length > 0 && lines.every(isSampleLine);
}

export function sampleAmountPaid(order) {
  return Math.round(sampleLines(order).reduce((s, l) => s + num(l.paid), 0) * 100) / 100;
}

export function isFakeSampleOrder(order) {
  if (!order) return true;
  if (order.test) return true;
  if (SKIP_SAMPLE_ORDER_NUMBERS.has(String(order.orderNumber))) return true;
  if (order.cancelledAt) return true;
  if (num(order.total) <= 0 && sampleAmountPaid(order) <= 0) return true;
  const email = String(order.email || "").toLowerCase();
  const name = String(order.customerName || "").toLowerCase();
  if (!email && !order.customerId) return true;
  if (/(^|[.+_-])(test|fake|asdf)([.+_-]|@)/i.test(email)) return true;
  if (/@(example\.com|example\.org|mailinator\.com|test\.com)$/i.test(email)) return true;
  if (/^(test|fake|asdf)\b/.test(name)) return true;
  return false;
}

export function sampleCreditSkipReason(order) {
  if (!order?.orderNumber) return "no order number";
  if (order.test) return "test order";
  if (SKIP_SAMPLE_ORDER_NUMBERS.has(String(order.orderNumber))) return "known test order";
  if (order.cancelledAt) return "cancelled";
  if (isFakeSampleOrder(order)) return "looks fake";
  if (!sampleLines(order).length) return "no samples on this order";
  if (!isSamplesOnlyOrder(order)) return "samples bought with wood, no new credit";
  if (sampleAmountPaid(order) <= 0) return "samples were free";
  const paid = String(order.financialStatus || "");
  if (paid && !["paid", "partially_paid", "partially_refunded"].includes(paid)) return `not paid (${paid})`;
  return "";
}

function creditRecord( partial ) {
  return {
    status: partial.status || "",
    amount: partial.amount || "",
    code: partial.code || "",
    applyUrl: partial.applyUrl || (partial.code ? sampleCreditApplyUrl(partial.code) : ""),
    discountId: partial.discountId || "",
    shopifyCustomerId: partial.shopifyCustomerId || "",
    email: partial.email || "",
    expiresAt: partial.expiresAt || "",
    issuedAt: partial.issuedAt || "",
    usedAt: partial.usedAt || "",
    usedOnOrder: partial.usedOnOrder || "",
    sourceOrders: partial.sourceOrders || [],
    message: partial.message || "",
  };
}

function isScopeError(err) {
  const msg = String(err?.message || err || "");
  return /access denied|required access|ACCESS_DENIED|not approved to|scope/i.test(msg);
}

async function gql({ env, fetchImpl, query, variables }) {
  const { token, shop } = await getShopifyAccessToken({ env, fetchImpl });
  return shopifyGraphql({
    shop, token, query, variables, fetchImpl, retryOnUnauthorized: true, env,
  });
}

export async function readGrantedScopes({ env = process.env, fetchImpl = fetch } = {}) {
  if (!shopifyConfig(env).ready) return { ready: false, scopes: [], missing: SAMPLE_CREDIT_SCOPES };
  try {
    const data = await gql({
      env, fetchImpl,
      query: "{ currentAppInstallation { accessScopes { handle } } }",
    });
    const scopes = (data?.currentAppInstallation?.accessScopes || []).map((s) => s.handle);
    const missing = SAMPLE_CREDIT_SCOPES.filter((s) => !scopes.includes(s));
    return { ready: missing.length === 0, scopes, missing };
  } catch (e) {
    return { ready: false, scopes: [], missing: SAMPLE_CREDIT_SCOPES, error: e.message };
  }
}

export async function probeSampleCredit({ env = process.env, fetchImpl = fetch } = {}) {
  const cfg = shopifyConfig(env);
  const base = { ...sampleCreditPublicStatus(), tokenConfigured: !!cfg.ready };
  if (!cfg.ready) {
    return { ...base, scopesOk: false, missingScopes: SAMPLE_CREDIT_SCOPES, message: "Shopify isn't connected yet." };
  }
  const granted = await readGrantedScopes({ env, fetchImpl });
  return {
    ...base,
    scopesOk: granted.ready,
    grantedScopes: granted.scopes,
    missingScopes: granted.missing,
    message: granted.ready
      ? "Sample credit scopes are granted."
      : `Need Shopify scopes: ${(granted.missing || SAMPLE_CREDIT_SCOPES).join(", ")}.`,
    error: granted.error || "",
  };
}

async function readKv(sb, key, fetchImpl) {
  const res = await fetchImpl(
    `${sb.url}/rest/v1/kv?key=eq.${encodeURIComponent(key)}&select=value,updated_at`,
    { headers: await sbAuth() },
  );
  if (!res.ok) throw new Error(`reading ${key}: HTTP ${res.status}`);
  const rows = await res.json();
  if (!rows.length) return { value: [], updatedAt: null };
  const raw = rows[0].value;
  const value = typeof raw === "string" ? JSON.parse(raw) : raw;
  return { value: Array.isArray(value) ? value : [], updatedAt: rows[0].updated_at };
}

async function writeKvIfUnchanged(sb, key, list, updatedAt, fetchImpl) {
  const res = await fetchImpl(
    `${sb.url}/rest/v1/kv?key=eq.${encodeURIComponent(key)}&updated_at=eq.${encodeURIComponent(updatedAt)}&select=key`,
    {
      method: "PATCH",
      headers: { ...(await sbAuth()), "Content-Type": "application/json", Prefer: "return=representation" },
      body: JSON.stringify({ value: JSON.stringify(list), updated_at: new Date().toISOString() }),
    },
  );
  if (!res.ok) throw new Error(`saving ${key}: HTTP ${res.status}`);
  return (await res.json()).length === 1;
}

function matchesShopifyOrder(rec, orderNumber) {
  const n = String(orderNumber || "");
  return rec?.sourceRef === `shopify:${n}` || rec?.customerPO === `Shopify #${n}`;
}

export async function saveSampleCreditOnOrder(orderNumber, sampleCredit, { env = process.env, fetchImpl = fetch } = {}) {
  const sb = supabaseConfig(env);
  if (!sb.ready) return false;
  const patchList = async (key) => {
    for (let attempt = 1; attempt <= 6; attempt++) {
      const { value, updatedAt } = await readKv(sb, key, fetchImpl);
      if (!value.some((r) => matchesShopifyOrder(r, orderNumber))) return false;
      const next = value.map((r) => (matchesShopifyOrder(r, orderNumber) ? { ...r, sampleCredit } : r));
      if (await writeKvIfUnchanged(sb, key, next, updatedAt, fetchImpl)) return true;
      await sleep(250 * attempt);
    }
    return false;
  };
  const wo = await patchList(WO_KEY);
  try { await patchList(SO_KEY); } catch (e) {
    console.error("[sample-credit] couldn't save credit on the sales order:", e.message);
  }
  return wo;
}

async function findOpenCreditForCustomer({ customerId, email, env, fetchImpl }) {
  const sb = supabaseConfig(env);
  if (!sb.ready) return null;
  try {
    const { value } = await readKv(sb, WO_KEY, fetchImpl);
    return value.find((w) => {
      const c = w?.sampleCredit;
      if (!c || (c.status !== "issued" && c.status !== "stacked")) return false;
      if (customerId && c.shopifyCustomerId === customerId) return true;
      if (email && String(c.email || "").toLowerCase() === email.toLowerCase()) return true;
      return false;
    }) || null;
  } catch {
    return null;
  }
}

async function findOrderByCreditCode(code, { env, fetchImpl }) {
  const sb = supabaseConfig(env);
  if (!sb.ready || !code) return null;
  try {
    const { value } = await readKv(sb, WO_KEY, fetchImpl);
    return value.find((w) => String(w?.sampleCredit?.code || "").toUpperCase() === String(code).toUpperCase()) || null;
  } catch {
    return null;
  }
}

const DISCOUNT_FIELDS = `
  id
  codeDiscount {
    ... on DiscountCodeBasic {
      title
      status
      endsAt
      codes(first: 1) { nodes { code } }
    }
  }
`;

async function findDiscountByCode(code, ctx) {
  const data = await gql({
    ...ctx,
    query: `query($code: String!) { codeDiscountNodeByCode(code: $code) { ${DISCOUNT_FIELDS} } }`,
    variables: { code },
  });
  return data?.codeDiscountNodeByCode || null;
}

export function discountInputForTest(args) {
  return discountInput(args);
}

function discountInput({ code, amount, customerId, startsAt, endsAt, title }) {
  return {
    title,
    code,
    startsAt,
    endsAt,
    usageLimit: 1,
    appliesOncePerCustomer: true,
    combinesWith: { orderDiscounts: true, productDiscounts: true, shippingDiscounts: true },
    // Guest checkout still creates a Shopify customer. Restricting to
    // that customer keeps a forwarded code from working for someone else.
    context: customerId ? { customers: { add: [customerId] } } : { all: "ALL" },
    customerGets: {
      items: {
        all: true,
        products: { productsToRemove: [SAMPLE_PRODUCT_GID] },
      },
      value: { discountAmount: { amount: moneyAmount(amount), appliesOnEachItem: false } },
    },
  };
}

async function createDiscountCode({ code, amount, customerId, orderNumber, now, ctx }) {
  const startsAt = new Date(now()).toISOString();
  const endsAt = addMonthsIso(startsAt);
  const data = await gql({
    ...ctx,
    query: `mutation($input: DiscountCodeBasicInput!) {
      discountCodeBasicCreate(basicCodeDiscount: $input) {
        codeDiscountNode { ${DISCOUNT_FIELDS} }
        userErrors { field message }
      }
    }`,
    variables: {
      input: discountInput({
        code, amount, customerId, startsAt, endsAt,
        title: `Sample credit ${orderNumber}`,
      }),
    },
  });
  const payload = data?.discountCodeBasicCreate;
  if (payload?.userErrors?.length) throw new Error(payload.userErrors.map((e) => e.message).join("; "));
  return { node: payload?.codeDiscountNode, endsAt, startsAt };
}

async function updateDiscountAmount({ id, code, amount, customerId, orderNumber, now, ctx }) {
  const startsAt = new Date(now()).toISOString();
  const endsAt = addMonthsIso(startsAt);
  const data = await gql({
    ...ctx,
    query: `mutation($id: ID!, $input: DiscountCodeBasicInput!) {
      discountCodeBasicUpdate(id: $id, basicCodeDiscount: $input) {
        codeDiscountNode { ${DISCOUNT_FIELDS} }
        userErrors { field message }
      }
    }`,
    variables: {
      id,
      input: discountInput({
        code, amount, customerId, startsAt, endsAt,
        title: `Sample credit ${orderNumber}`,
      }),
    },
  });
  const payload = data?.discountCodeBasicUpdate;
  if (payload?.userErrors?.length) throw new Error(payload.userErrors.map((e) => e.message).join("; "));
  return { node: payload?.codeDiscountNode, endsAt };
}

async function deactivateDiscount(id, ctx) {
  if (!id) return;
  const data = await gql({
    ...ctx,
    query: `mutation($id: ID!) {
      discountCodeDeactivate(id: $id) {
        userErrors { field message }
      }
    }`,
    variables: { id },
  });
  const errs = data?.discountCodeDeactivate?.userErrors || [];
  if (errs.length) throw new Error(errs.map((e) => e.message).join("; "));
}

export function sampleCreditMetafields(ownerId, credit) {
  if (!ownerId || !credit?.code) return [];
  return [
    {
      ownerId,
      namespace: SAMPLE_CREDIT_METAFIELD_NAMESPACE,
      key: SAMPLE_CREDIT_METAFIELD_KEYS.code,
      type: SAMPLE_CREDIT_METAFIELD_TYPES.code,
      value: String(credit.code),
    },
    {
      ownerId,
      namespace: SAMPLE_CREDIT_METAFIELD_NAMESPACE,
      key: SAMPLE_CREDIT_METAFIELD_KEYS.amount,
      type: SAMPLE_CREDIT_METAFIELD_TYPES.amount,
      value: moneyAmount(credit.amount),
    },
    {
      ownerId,
      namespace: SAMPLE_CREDIT_METAFIELD_NAMESPACE,
      key: SAMPLE_CREDIT_METAFIELD_KEYS.url,
      type: SAMPLE_CREDIT_METAFIELD_TYPES.url,
      value: credit.applyUrl || sampleCreditApplyUrl(credit.code),
    },
  ];
}

async function setMetafields(metafields, ctx) {
  if (!metafields.length) return;
  const meta = await gql({
    ...ctx,
    query: `mutation($metafields: [MetafieldsSetInput!]!) {
      metafieldsSet(metafields: $metafields) { userErrors { field message } }
    }`,
    variables: { metafields },
  });
  const metaErrs = meta?.metafieldsSet?.userErrors || [];
  if (metaErrs.length) throw new Error(metaErrs.map((e) => e.message).join("; "));
}

async function writeOwnerCreditMetafields(ownerId, credit, ctx) {
  await setMetafields(sampleCreditMetafields(ownerId, credit), ctx);
}

async function writeCustomerCredit({ customerId, credit, ctx }) {
  if (!customerId) return;
  const value = JSON.stringify({
    code: credit.code,
    amount: credit.amount,
    status: credit.status,
    expiresAt: credit.expiresAt,
    applyUrl: credit.applyUrl,
    sourceOrders: credit.sourceOrders,
  });
  const metafields = [{
    ownerId: customerId, namespace: META_NS, key: META_KEY, type: "json", value,
  }];
  if (credit.status === "issued" || credit.status === "stacked") {
    metafields.push(...sampleCreditMetafields(customerId, credit));
  }
  await setMetafields(metafields, ctx);

  if (credit.status === "issued" || credit.status === "stacked") {
    await gql({
      ...ctx,
      query: `mutation($id: ID!, $tags: [String!]!) { tagsAdd(id: $id, tags: $tags) { userErrors { message } } }`,
      variables: { id: customerId, tags: [CUSTOMER_TAG] },
    });
  } else {
    await gql({
      ...ctx,
      query: `mutation($id: ID!, $tags: [String!]!) { tagsRemove(id: $id, tags: $tags) { userErrors { message } } }`,
      variables: { id: customerId, tags: [CUSTOMER_TAG] },
    });
  }
}

async function tagOrder(orderId, ctx) {
  if (!orderId) return;
  try {
    await gql({
      ...ctx,
      query: `mutation($id: ID!, $tags: [String!]!) { tagsAdd(id: $id, tags: $tags) { userErrors { message } } }`,
      variables: { id: orderId, tags: [ORDER_TAG] },
    });
  } catch (e) {
    console.error("[sample-credit] couldn't tag the Shopify order:", e.message);
  }
}

async function persistCredit(order, credit, { dryRun, env, fetchImpl, ctx }) {
  if (dryRun) return credit;
  try { await saveSampleCreditOnOrder(order.orderNumber, credit, { env, fetchImpl }); } catch (e) {
    console.error(`[sample-credit] #${order.orderNumber} couldn't save on the work order:`, e.message);
  }
  if (credit.status === "issued" || credit.status === "stacked" || credit.status === "used" || credit.status === "revoked") {
    try { await writeCustomerCredit({ customerId: order.customerId, credit, ctx }); } catch (e) {
      console.error(`[sample-credit] #${order.orderNumber} customer metafield/tag:`, e.message);
    }
    if (credit.status === "issued" || credit.status === "stacked") {
      // Write these at order-create time so the shipping confirmation
      // email can read them when the samples later go out.
      try { await writeOwnerCreditMetafields(order.id, credit, ctx); } catch (e) {
        console.error(`[sample-credit] #${order.orderNumber} order metafields:`, e.message);
      }
      await tagOrder(order.id, ctx);
    }
  }
  return credit;
}

function usedSampleCodes(order) {
  return (order.discountCodes || []).filter(isSampleCreditCode);
}

export async function redeemSampleCredit(rawOrder, { dryRun = false, env = process.env, fetchImpl = fetch, now = Date.now } = {}) {
  const order = rawOrder?.lines ? rawOrder : normalizeShopifyOrder(rawOrder);
  const codes = usedSampleCodes(order);
  if (!codes.length) return { status: "ignored", reason: "no sample credit code" };

  // A samples-only cart must not burn the credit. Samples are excluded
  // from the discount, so if Shopify still counted a use, put it back.
  if (isSamplesOnlyOrder(order)) {
    if (!dryRun && shopifyConfig(env).ready) {
      const ctx = { env, fetchImpl };
      for (const code of codes) {
        try {
          const node = await findDiscountByCode(code, ctx);
          if (node?.id) {
            await gql({
              ...ctx,
              query: `mutation($id: ID!) { discountCodeActivate(id: $id) { userErrors { field message } } }`,
              variables: { id: node.id },
            });
          }
        } catch (e) {
          console.error(`[sample-credit] keep ${code} after samples-only order:`, e.message);
        }
      }
    }
    return {
      status: "kept",
      reason: "samples-only order, credit stays unused",
      codes,
    };
  }

  const results = [];
  for (const code of codes) {
    const source = await findOrderByCreditCode(code, { env, fetchImpl });
    const existing = source?.sampleCredit || {};
    if (existing.status === "used" && existing.usedOnOrder && existing.usedOnOrder !== order.orderNumber) {
      results.push({ code, status: "already_used", usedOnOrder: existing.usedOnOrder });
      continue;
    }
    const credit = creditRecord({
      ...existing,
      status: "used",
      code,
      amount: existing.amount || "",
      usedAt: new Date(now()).toISOString(),
      usedOnOrder: order.orderNumber,
      shopifyCustomerId: existing.shopifyCustomerId || order.customerId,
      email: existing.email || order.email,
      message: `Used on Shopify #${order.orderNumber}.`,
    });
    if (!dryRun) {
      const ctx = { env, fetchImpl };
      try {
        let discountId = existing.discountId;
        if (!discountId && shopifyConfig(env).ready) {
          const node = await findDiscountByCode(code, ctx);
          discountId = node?.id || "";
        }
        if (discountId) await deactivateDiscount(discountId, ctx);
      } catch (e) {
        if (isScopeError(e)) {
          credit.status = "needs_scopes";
          credit.message = "Credit was used, but Shopify scopes aren't granted yet to turn the code off.";
        } else {
          console.error(`[sample-credit] deactivate ${code}:`, e.message);
        }
      }
      const sourceNumber = String(source?.sourceRef || "").replace(/^shopify:/, "")
        || existing.sourceOrders?.[0]
        || "";
      if (sourceNumber) {
        await persistCredit({
          ...order,
          orderNumber: sourceNumber,
          customerId: credit.shopifyCustomerId || order.customerId,
          id: source.shopifyOrderId || order.id,
        }, credit, { dryRun, env, fetchImpl, ctx });
      }
      await persistCredit(order, credit, { dryRun, env, fetchImpl, ctx });
    }
    results.push({ code, status: credit.status, credit });
  }
  return { status: "redeemed", results };
}

export async function revokeSampleCredit(rawOrder, { dryRun = false, env = process.env, fetchImpl = fetch, now = Date.now } = {}) {
  const order = rawOrder?.lines ? rawOrder : normalizeShopifyOrder(rawOrder);
  const source = await findOrderByCreditCode(sampleCreditCode(order.orderNumber), { env, fetchImpl });
  const existing = source?.sampleCredit;
  if (!existing || (existing.status !== "issued" && existing.status !== "stacked")) {
    return { status: "ignored", reason: "no open credit on this order" };
  }
  const credit = creditRecord({
    ...existing,
    status: "revoked",
    message: `Shopify #${order.orderNumber} was cancelled, so the unused sample credit was turned off.`,
    usedAt: new Date(now()).toISOString(),
  });
  if (!dryRun) {
    const ctx = { env, fetchImpl };
    try {
      if (existing.discountId) await deactivateDiscount(existing.discountId, ctx);
    } catch (e) {
      console.error(`[sample-credit] revoke #${order.orderNumber}:`, e.message);
    }
    await persistCredit(order, credit, { dryRun, env, fetchImpl, ctx });
  }
  return { status: "revoked", credit };
}

export async function issueSampleCredit(rawOrder, { dryRun = false, env = process.env, fetchImpl = fetch, now = Date.now } = {}) {
  const order = rawOrder?.lines ? rawOrder : normalizeShopifyOrder(rawOrder);
  const skip = sampleCreditSkipReason(order);
  if (skip) return { status: "skipped", reason: skip, order: order?.orderNumber || "" };

  const amount = sampleAmountPaid(order);
  const codeForThisOrder = sampleCreditCode(order.orderNumber);
  const open = await findOpenCreditForCustomer({
    customerId: order.customerId, email: order.email, env, fetchImpl,
  });

  if (open?.sampleCredit?.sourceOrders?.includes(order.orderNumber) && (open.sampleCredit.status === "issued" || open.sampleCredit.status === "stacked")) {
    return { status: "already", credit: open.sampleCredit, order: order.orderNumber };
  }
  if (open?.sampleCredit?.code === codeForThisOrder && (open.sampleCredit.status === "issued" || open.sampleCredit.status === "stacked")) {
    return { status: "already", credit: open.sampleCredit, order: order.orderNumber };
  }

  const stacking = !!(open?.sampleCredit && open.sampleCredit.code !== codeForThisOrder);
  const code = stacking ? open.sampleCredit.code : codeForThisOrder;
  const nextAmount = stacking ? num(open.sampleCredit.amount) + amount : amount;
  const sourceOrders = stacking
    ? [...new Set([...(open.sampleCredit.sourceOrders || []), order.orderNumber])]
    : [order.orderNumber];

  const planned = creditRecord({
    status: stacking ? "stacked" : "issued",
    amount: moneyAmount(nextAmount),
    code,
    shopifyCustomerId: order.customerId,
    email: order.email,
    expiresAt: addMonthsIso(new Date(now()).toISOString()),
    issuedAt: new Date(now()).toISOString(),
    sourceOrders,
    message: stacking
      ? `Added ${moneyAmount(amount)} from Shopify #${order.orderNumber} to the unused sample credit.`
      : `Sample credit for Shopify #${order.orderNumber}.`,
  });

  if (dryRun) return { status: "dry-run", credit: planned, order: order.orderNumber, stacking };

  if (!shopifyConfig(env).ready) {
    const credit = creditRecord({
      ...planned, status: "not_connected",
      message: "Shopify isn't connected yet, so the sample credit code was not created.",
    });
    await persistCredit(order, credit, { dryRun, env, fetchImpl, ctx: { env, fetchImpl } });
    return { status: credit.status, credit, order: order.orderNumber };
  }

  const ctx = { env, fetchImpl };
  try {
    const granted = await readGrantedScopes({ env, fetchImpl });
    if (!granted.ready) {
      const credit = creditRecord({
        ...planned, status: "needs_scopes",
        message: `Need Shopify scopes: ${granted.missing.join(", ")}.`,
      });
      await persistCredit(order, credit, { dryRun, env, fetchImpl, ctx });
      console.error(`[sample-credit] #${order.orderNumber}: ${credit.message}`);
      return { status: credit.status, credit, order: order.orderNumber };
    }

    let discountId = stacking ? open.sampleCredit.discountId : "";
    let endsAt = planned.expiresAt;
    if (stacking && discountId) {
      const updated = await updateDiscountAmount({
        id: discountId, code, amount: nextAmount, customerId: order.customerId,
        orderNumber: sourceOrders[0], now, ctx,
      });
      endsAt = updated.endsAt;
      discountId = updated.node?.id || discountId;
    } else {
      const existingNode = await findDiscountByCode(code, ctx);
      if (existingNode?.id) {
        discountId = existingNode.id;
      } else {
        const created = await createDiscountCode({
          code, amount: nextAmount, customerId: order.customerId,
          orderNumber: order.orderNumber, now, ctx,
        });
        discountId = created.node?.id || "";
        endsAt = created.endsAt;
      }
    }

    const credit = creditRecord({ ...planned, discountId, expiresAt: endsAt });
    await persistCredit(order, credit, { dryRun, env, fetchImpl, ctx });
    if (stacking && open.sampleCredit) {
      await saveSampleCreditOnOrder(
        (open.sampleCredit.sourceOrders || [])[0] || open.sourceRef?.replace(/^shopify:/, ""),
        credit,
        { env, fetchImpl },
      );
    }
    console.log(`[sample-credit] #${order.orderNumber}: ${credit.status} ${credit.code} ${credit.amount}`);
    return { status: credit.status, credit, order: order.orderNumber };
  } catch (e) {
    const needsScopes = isScopeError(e);
    const credit = creditRecord({
      ...planned,
      status: needsScopes ? "needs_scopes" : "error",
      message: needsScopes
        ? "Need Shopify scopes: write_discounts, read_customers, write_customers, write_orders."
        : (e.message || "Couldn't create the sample credit."),
    });
    try { await persistCredit(order, credit, { dryRun, env, fetchImpl, ctx }); } catch { /* logged below */ }
    console.error(`[sample-credit] #${order.orderNumber}: ${credit.message}`);
    return { status: credit.status, credit, order: order.orderNumber };
  }
}

// Called from the Shopify order webhook after the work order is saved.
// Never throws: a credit problem must not make Shopify retry the order.
export async function handleShopifySampleCredit(rawOrder, { topic = "orders/create", dryRun = false, env = process.env, fetchImpl = fetch, now = Date.now } = {}) {
  try {
    const order = normalizeShopifyOrder(rawOrder);
    if (!order) return { status: "ignored", reason: "no order" };
    if (topic === "orders/cancelled" || order.cancelledAt) {
      return await revokeSampleCredit(order, { dryRun, env, fetchImpl, now });
    }
    const redeemed = usedSampleCodes(order).length
      ? await redeemSampleCredit(order, { dryRun, env, fetchImpl, now })
      : null;
    if (sampleLines(order).length) {
      const issued = await issueSampleCredit(order, { dryRun, env, fetchImpl, now });
      return { status: issued.status, issued, redeemed };
    }
    return redeemed || { status: "ignored", reason: "not a sample order" };
  } catch (e) {
    console.error("[sample-credit]", e.message);
    return { status: "error", message: e.message };
  }
}

const BACKFILL_ORDER_FIELDS = `
  id
  name
  createdAt
  test
  cancelledAt
  email
  displayFinancialStatus
  discountCodes
  totalPriceSet { shopMoney { amount } }
  totalDiscountsSet { shopMoney { amount } }
  customer { id displayName defaultEmailAddress { emailAddress } }
  lineItems(first: 50) {
    nodes {
      title sku quantity
      product { id }
      originalTotalSet { shopMoney { amount } }
      discountedTotalSet { shopMoney { amount } }
    }
  }
`;

export async function listRecentShopifyOrders({ days = 90, env = process.env, fetchImpl = fetch } = {}) {
  const since = new Date(Date.now() - days * 86400000).toISOString();
  const orders = [];
  let after = null;
  for (let page = 0; page < 20; page++) {
    const data = await gql({
      env, fetchImpl,
      query: `query($q: String!, $after: String) {
        orders(first: 50, after: $after, sortKey: CREATED_AT, reverse: true, query: $q) {
          nodes { ${BACKFILL_ORDER_FIELDS} }
          pageInfo { hasNextPage endCursor }
        }
      }`,
      variables: { q: `created_at:>='${since}'`, after },
    });
    const conn = data?.orders;
    orders.push(...(conn?.nodes || []));
    if (!conn?.pageInfo?.hasNextPage) break;
    after = conn.pageInfo.endCursor;
  }
  return orders;
}

export async function backfillSampleCredits({ days = 90, apply = false, env = process.env, fetchImpl = fetch, now = Date.now } = {}) {
  const orders = await listRecentShopifyOrders({ days, env, fetchImpl });
  const results = [];
  for (const raw of orders) {
    const order = normalizeShopifyOrder(raw);
    if (!sampleLines(order).length) continue;
    const result = await handleShopifySampleCredit(order, {
      topic: order.cancelledAt ? "orders/cancelled" : "orders/create",
      dryRun: !apply,
      env, fetchImpl, now,
    });
    results.push({ order: order.orderNumber, email: order.email, ...result });
  }
  return { days, apply, count: results.length, results };
}
