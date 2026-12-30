/* Push a work order's tracking number to the matching Shopify order.
   Called from /api/shopify-fulfill after Ops saves a tracking number or
   marks a Shopify order shipped. Never throws out to the save path: every
   outcome comes back as a status the screen can show. */

import { sbAuth } from "./sb-auth.mjs";
import {
  isShopifyWorkOrder, shopifyOrderGid, shopifyOrderName, shopifyTrackingItems,
  shopifyTrackingKey, shopifyAlreadySynced,
} from "../src/shopifySync.js";

export const SHOPIFY_API_VERSION = "2026-01";
export const DEFAULT_SHOP_DOMAIN = "4ae6f2-2.myshopify.com";

const WO_KEY = "gnws-shared-workorders-v1";
const TOKEN_REFRESH_MS = 60_000;

// In-memory only: Vercel may start a fresh instance, which just asks
// Shopify for a new token. Never write the token to logs or responses.
let tokenCache = null; // { shop, token, expiresAt }
let tokenRequest = null;

export function clearShopifyTokenCache() {
  tokenCache = null;
  tokenRequest = null;
}

export function shopifyShopDomain(env = process.env) {
  let shop = String(env.SHOPIFY_SHOP_DOMAIN || env.SHOPIFY_STORE_DOMAIN || env.SHOPIFY_SHOP || DEFAULT_SHOP_DOMAIN).trim()
    .replace(/^https?:\/\//, "").replace(/\/$/, "");
  if (shop && !shop.includes(".")) shop = `${shop}.myshopify.com`;
  return shop;
}

export function shopifyConfig(env = process.env) {
  const shop = shopifyShopDomain(env);
  const clientId = String(env.SHOPIFY_CLIENT_ID || "").trim();
  const clientSecret = String(env.SHOPIFY_CLIENT_SECRET || "").trim();
  const staticToken = String(env.SHOPIFY_ADMIN_ACCESS_TOKEN || env.SHOPIFY_ACCESS_TOKEN || env.SHOPIFY_ADMIN_TOKEN || "").trim();
  // Dev Dashboard apps use the client credentials grant. A leftover static
  // token still works if someone has one, but it is only the fallback.
  const mode = (clientId && clientSecret) ? "client_credentials" : staticToken ? "static_token" : "none";
  return {
    shop,
    mode,
    ready: mode !== "none" && !!shop,
    clientId,
    clientSecret,
    staticToken,
    token: mode === "static_token" ? staticToken : "",
  };
}

// Safe to send to the browser: whether Shopify is configured, and how.
export function shopifyPublicStatus(env = process.env) {
  const cfg = shopifyConfig(env);
  return { tokenConfigured: !!cfg.ready, tokenMode: cfg.mode, shop: cfg.shop };
}

// Read-only connection check: mint a token and ask Shopify for the shop
// name. Never returns the token or secret.
export async function probeShopifyConnection({ env = process.env, fetchImpl = fetch } = {}) {
  const status = shopifyPublicStatus(env);
  if (!status.tokenConfigured) {
    return { ...status, tokenMintOk: false, tokenMintError: "Shopify credentials are not set." };
  }
  try {
    const { token, shop, mode } = await getShopifyAccessToken({ env, fetchImpl });
    const data = await shopifyGraphql({
      shop, token, fetchImpl,
      query: "{ shop { name myshopifyDomain } }",
    });
    return {
      ...status,
      tokenMode: mode,
      tokenMintOk: true,
      shopName: data?.shop?.name || "",
      myshopifyDomain: data?.shop?.myshopifyDomain || shop,
    };
  } catch (e) {
    return { ...status, tokenMintOk: false, tokenMintError: e.message || "Shopify token check failed." };
  }
}

function tokenErrorMessage(status, data) {
  const detail = data?.error_description || data?.error || data?.errors || "";
  const text = typeof detail === "string" ? detail : "";
  return text ? `Shopify token request failed (${status}): ${text}` : `Shopify token request failed (${status})`;
}

async function requestClientCredentialsToken({ shop, clientId, clientSecret, fetchImpl, now }) {
  const r = await fetchImpl(`https://${shop}/admin/oauth/access_token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: clientId,
      client_secret: clientSecret,
    }).toString(),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok || !data.access_token) throw new Error(tokenErrorMessage(r.status, data));
  const expiresIn = Number(data.expires_in) || 86399;
  return { token: data.access_token, expiresAt: now() + expiresIn * 1000 };
}

export async function getShopifyAccessToken({ env = process.env, fetchImpl = fetch, now = Date.now } = {}) {
  const cfg = shopifyConfig(env);
  if (!cfg.ready) {
    throw new Error("Shopify isn't connected yet: set SHOPIFY_CLIENT_ID and SHOPIFY_CLIENT_SECRET on the server (or SHOPIFY_ADMIN_ACCESS_TOKEN as a fallback).");
  }
  if (cfg.mode === "static_token") return { token: cfg.staticToken, shop: cfg.shop, mode: cfg.mode };

  if (tokenCache && tokenCache.shop === cfg.shop && now() < tokenCache.expiresAt - TOKEN_REFRESH_MS) {
    return { token: tokenCache.token, shop: cfg.shop, mode: cfg.mode };
  }
  if (!tokenRequest) {
    tokenRequest = requestClientCredentialsToken({
      shop: cfg.shop, clientId: cfg.clientId, clientSecret: cfg.clientSecret, fetchImpl, now,
    }).then((got) => {
      tokenCache = { shop: cfg.shop, token: got.token, expiresAt: got.expiresAt };
      return got;
    }).finally(() => { tokenRequest = null; });
  }
  const got = await tokenRequest;
  return { token: got.token, shop: cfg.shop, mode: cfg.mode };
}

export function supabaseConfig(env = process.env) {
  const url = env.SUPABASE_URL || env.VITE_SUPABASE_URL || "";
  const key = env.SUPABASE_SERVICE_ROLE_KEY || env.VITE_SUPABASE_ANON_KEY || "";
  return { url, key, ready: !!(url && key) };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function syncRecord({ status, tracking, message, fulfillmentId, shopifyOrderId, at }) {
  return {
    status,
    tracking: tracking || "",
    at: at || new Date().toISOString(),
    message: message || "",
    fulfillmentId: fulfillmentId || "",
    shopifyOrderId: shopifyOrderId || "",
  };
}

export async function shopifyGraphql({ shop, token, query, variables, fetchImpl = fetch, retryOnUnauthorized, env }) {
  const send = async (accessToken) => {
    const r = await fetchImpl(`https://${shop}/admin/api/${SHOPIFY_API_VERSION}/graphql.json`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Shopify-Access-Token": accessToken,
      },
      body: JSON.stringify({ query, variables }),
    });
    const data = await r.json().catch(() => ({}));
    return { r, data };
  };

  let { r, data } = await send(token);
  // A cached client-credentials token can expire between the check and
  // the call. Ask for a new one once, then give up.
  if (r.status === 401 && retryOnUnauthorized) {
    clearShopifyTokenCache();
    const fresh = await getShopifyAccessToken({ env, fetchImpl });
    ({ r, data } = await send(fresh.token));
  }
  if (!r.ok) {
    const msg = data?.errors?.[0]?.message || data?.error || `Shopify HTTP ${r.status}`;
    throw new Error(msg);
  }
  if (data.errors?.length) throw new Error(data.errors.map((e) => e.message).join("; "));
  return data.data;
}

const ORDER_FIELDS = `
  id
  name
  legacyResourceId
  cancelledAt
  displayFulfillmentStatus
  fulfillments {
    id
    status
    trackingInfo { company number url }
  }
  fulfillmentOrders(first: 20) {
    nodes {
      id
      status
      assignedLocation { location { id } }
      supportedActions { action }
    }
  }
`;

export async function findShopifyOrder({ shop, token, fetchImpl, shopifyOrderId, orderName, retryOnUnauthorized, env }) {
  const gid = shopifyOrderGid(shopifyOrderId);
  if (gid) {
    const data = await shopifyGraphql({
      shop, token, fetchImpl, retryOnUnauthorized, env,
      query: `query($id: ID!) { order(id: $id) { ${ORDER_FIELDS} } }`,
      variables: { id: gid },
    });
    if (data?.order) return data.order;
  }
  const name = String(orderName || "").replace(/^#/, "").trim();
  if (!name) return null;
  const data = await shopifyGraphql({
    shop, token, fetchImpl, retryOnUnauthorized, env,
    query: `query($q: String!) { orders(first: 5, query: $q) { nodes { ${ORDER_FIELDS} } } }`,
    variables: { q: `name:${name}` },
  });
  const nodes = data?.orders?.nodes || [];
  return nodes.find((o) => String(o.name || "").replace(/^#/, "") === name) || nodes[0] || null;
}

function trackingInfoFromItems(items) {
  const numbers = items.map((x) => x.number);
  const urls = items.map((x) => x.url).filter(Boolean);
  const companies = [...new Set(items.map((x) => x.company).filter(Boolean))];
  const info = {};
  if (companies.length === 1) info.company = companies[0];
  else if (companies.length > 1) info.company = companies[0];
  if (numbers.length === 1) {
    info.number = numbers[0];
    if (urls[0]) info.url = urls[0];
  } else {
    info.numbers = numbers;
    if (urls.length) info.urls = urls;
  }
  return info;
}

function fulfillmentNumbers(fulfillment) {
  return (fulfillment?.trackingInfo || []).map((t) => String(t.number || "").replace(/\s+/g, "").toUpperCase()).filter(Boolean);
}

function sameTracking(have, want) {
  const a = [...have].map((n) => n.toUpperCase()).sort().join(",");
  const b = [...want].map((n) => n.toUpperCase()).sort().join(",");
  return a === b;
}

function userErrorMessage(errors) {
  return (errors || []).map((e) => e.message).filter(Boolean).join("; ");
}

function openFulfillmentOrders(order) {
  return (order?.fulfillmentOrders?.nodes || []).filter((fo) => {
    if (!["OPEN", "IN_PROGRESS"].includes(fo.status)) return false;
    const actions = (fo.supportedActions || []).map((a) => a.action);
    return !actions.length || actions.includes("CREATE_FULFILLMENT");
  });
}

function groupByLocation(fos) {
  const groups = new Map();
  for (const fo of fos) {
    const loc = fo.assignedLocation?.location?.id || "";
    if (!groups.has(loc)) groups.set(loc, []);
    groups.get(loc).push(fo);
  }
  return [...groups.values()];
}

export async function fulfillShopifyOrder({ order, items, shop, token, fetchImpl, notifyCustomer = true, retryOnUnauthorized, env }) {
  const want = items.map((x) => x.number);
  const successful = (order.fulfillments || []).filter((f) => f.status === "SUCCESS" || f.status === "OPEN" || !f.status);
  const existingNumbers = successful.flatMap(fulfillmentNumbers);

  // Already on Shopify with these numbers: leave it alone so the customer
  // isn't emailed a second time.
  if (successful.length && sameTracking(existingNumbers, want)) {
    return {
      status: "synced",
      fulfillmentId: successful[0].id,
      message: "Shopify already has this tracking number.",
      notified: false,
    };
  }

  // Fulfilled, but the tracking number changed: update it in place.
  if (successful.length && !openFulfillmentOrders(order).length) {
    const fulfillmentId = successful[0].id;
    const data = await shopifyGraphql({
      shop, token, fetchImpl, retryOnUnauthorized, env,
      query: `mutation($id: ID!, $tracking: FulfillmentTrackingInput!, $notify: Boolean) {
        fulfillmentTrackingInfoUpdate(fulfillmentId: $id, trackingInfoInput: $tracking, notifyCustomer: $notify) {
          fulfillment { id status trackingInfo { company number url } }
          userErrors { field message }
        }
      }`,
      variables: { id: fulfillmentId, tracking: trackingInfoFromItems(items), notify: notifyCustomer },
    });
    const payload = data?.fulfillmentTrackingInfoUpdate;
    const err = userErrorMessage(payload?.userErrors);
    if (err) throw new Error(err);
    return {
      status: "synced",
      fulfillmentId: payload?.fulfillment?.id || fulfillmentId,
      message: "Updated the tracking number on Shopify.",
      notified: !!notifyCustomer,
    };
  }

  const open = openFulfillmentOrders(order);
  if (!open.length) {
    throw new Error("Shopify has no open fulfillment for this order, so tracking couldn't be added.");
  }

  let lastId = "";
  for (const group of groupByLocation(open)) {
    const data = await shopifyGraphql({
      shop, token, fetchImpl, retryOnUnauthorized, env,
      query: `mutation($fulfillment: FulfillmentInput!) {
        fulfillmentCreate(fulfillment: $fulfillment) {
          fulfillment { id status trackingInfo { company number url } }
          userErrors { field message }
        }
      }`,
      variables: {
        fulfillment: {
          notifyCustomer,
          trackingInfo: trackingInfoFromItems(items),
          lineItemsByFulfillmentOrder: group.map((fo) => ({ fulfillmentOrderId: fo.id })),
        },
      },
    });
    const payload = data?.fulfillmentCreate;
    const err = userErrorMessage(payload?.userErrors);
    if (err) throw new Error(err);
    lastId = payload?.fulfillment?.id || lastId;
  }
  return {
    status: "synced",
    fulfillmentId: lastId,
    message: "Fulfilled on Shopify and sent the tracking number to the customer.",
    notified: !!notifyCustomer,
  };
}

export async function syncWorkOrderToShopify(wo, { env = process.env, fetchImpl = fetch, now = () => new Date().toISOString() } = {}) {
  const tracking = shopifyTrackingKey(wo);
  const at = now();
  if (!isShopifyWorkOrder(wo)) {
    return { skipped: true, shopifySync: syncRecord({ status: "skipped", tracking, message: "This isn't a Shopify order.", at }) };
  }
  if (wo.cancelledAt) {
    return { skipped: true, shopifySync: syncRecord({ status: "skipped", tracking, message: "This Shopify order was cancelled.", at }) };
  }
  const items = shopifyTrackingItems(wo);
  if (!items.length) {
    return { skipped: true, shopifySync: syncRecord({ status: "skipped", tracking, message: "No tracking number on this order yet.", at }) };
  }
  if (shopifyAlreadySynced(wo)) {
    return { skipped: true, shopifySync: wo.shopifySync };
  }

  const cfg = shopifyConfig(env);
  if (!cfg.ready) {
    return {
      shopifySync: syncRecord({
        status: "error", tracking, at,
        message: "Shopify isn't connected yet: set SHOPIFY_CLIENT_ID and SHOPIFY_CLIENT_SECRET on the server (or SHOPIFY_ADMIN_ACCESS_TOKEN as a fallback).",
      }),
    };
  }

  try {
    const { token } = await getShopifyAccessToken({ env, fetchImpl });
    const gql = { shop: cfg.shop, token, fetchImpl, retryOnUnauthorized: cfg.mode === "client_credentials", env };
    const order = await findShopifyOrder({
      ...gql,
      shopifyOrderId: wo.shopifyOrderId, orderName: shopifyOrderName(wo),
    });
    if (!order) {
      return {
        shopifySync: syncRecord({
          status: "error", tracking, at,
          message: `Couldn't find Shopify order ${shopifyOrderName(wo) ? `#${shopifyOrderName(wo)}` : ""}.`.trim(),
        }),
      };
    }
    if (order.cancelledAt) {
      return {
        shopifySync: syncRecord({
          status: "skipped", tracking, at, shopifyOrderId: order.id,
          message: "That Shopify order is cancelled, so it wasn't fulfilled.",
        }),
      };
    }
    const result = await fulfillShopifyOrder({
      order, items, ...gql, notifyCustomer: true,
    });
    return {
      shopifyOrderId: order.id,
      shopifySync: syncRecord({
        status: result.status, tracking, at,
        message: result.message, fulfillmentId: result.fulfillmentId, shopifyOrderId: order.id,
      }),
    };
  } catch (e) {
    return {
      shopifySync: syncRecord({
        status: "error", tracking, at,
        message: e.message || "Shopify fulfillment failed.",
      }),
    };
  }
}

async function readWorkOrders(sb, fetchImpl) {
  const res = await fetchImpl(`${sb.url}/rest/v1/kv?key=eq.${encodeURIComponent(WO_KEY)}&select=value,updated_at`, {
    headers: await sbAuth(),
  });
  if (!res.ok) throw new Error(`reading work orders: HTTP ${res.status}`);
  const rows = await res.json();
  if (!rows.length) throw new Error("work orders aren't in storage");
  let value = rows[0].value;
  if (typeof value === "string") value = JSON.parse(value);
  if (!Array.isArray(value)) throw new Error("work orders aren't a list");
  return { value, updatedAt: rows[0].updated_at };
}

async function writeIfUnchanged(sb, list, updatedAt, fetchImpl) {
  const res = await fetchImpl(
    `${sb.url}/rest/v1/kv?key=eq.${encodeURIComponent(WO_KEY)}&updated_at=eq.${encodeURIComponent(updatedAt)}&select=key`,
    {
      method: "PATCH",
      headers: {
        ...(await sbAuth()),
        "Content-Type": "application/json", Prefer: "return=representation",
      },
      body: JSON.stringify({ value: JSON.stringify(list), updated_at: new Date().toISOString() }),
    },
  );
  if (!res.ok) throw new Error(`saving work orders: HTTP ${res.status}`);
  return (await res.json()).length === 1;
}

// Stamp the sync result on the work order. Retries if someone else saved
// the list at the same moment, same as order intake.
export async function saveShopifySync(workOrderId, patch, { env = process.env, fetchImpl = fetch } = {}) {
  const sb = supabaseConfig(env);
  if (!sb.ready) return false;
  for (let attempt = 1; attempt <= 6; attempt++) {
    const { value, updatedAt } = await readWorkOrders(sb, fetchImpl);
    if (!value.some((w) => w?.id === workOrderId)) return false;
    const next = value.map((w) => (w?.id === workOrderId ? { ...w, ...patch } : w));
    if (await writeIfUnchanged(sb, next, updatedAt, fetchImpl)) return true;
    await sleep(250 * attempt);
  }
  return false;
}

export async function loadWorkOrder(workOrderId, { env = process.env, fetchImpl = fetch } = {}) {
  const sb = supabaseConfig(env);
  if (!sb.ready) throw new Error("no Supabase settings");
  const { value } = await readWorkOrders(sb, fetchImpl);
  return value.find((w) => w?.id === workOrderId) || null;
}

export async function runShopifyFulfill({ workOrderId, workOrder, force = false, env = process.env, fetchImpl = fetch } = {}) {
  let wo = workOrder || null;
  if (workOrderId) {
    try { wo = await loadWorkOrder(workOrderId, { env, fetchImpl }) || wo; } catch { /* use the copy the app sent, if any */ }
  }
  if (!wo) {
    return { ok: false, shopifySync: syncRecord({ status: "error", message: "That work order isn't in the app." }) };
  }
  if (force && wo.shopifySync) wo = { ...wo, shopifySync: { ...wo.shopifySync, status: "retry" } };
  const result = await syncWorkOrderToShopify(wo, { env, fetchImpl });
  const patch = { shopifySync: result.shopifySync };
  if (result.shopifyOrderId) patch.shopifyOrderId = result.shopifyOrderId;
  if (wo.id && result.shopifySync?.status !== "skipped") {
    try { await saveShopifySync(wo.id, patch, { env, fetchImpl }); } catch (e) {
      console.error("[shopify-fulfill] couldn't save sync status:", e.message);
    }
  }
  return { ok: result.shopifySync?.status === "synced" || result.shopifySync?.status === "skipped", ...result, workOrderId: wo.id };
}

// Failed sends stay on the work order as shopifySync.status "error".
// POST { retryFailed: true } or the Shipping panel button tries those
// again. Orders that never attempted a sync are left alone so old
// shipped jobs aren't fulfilled (and customers emailed) by surprise.
export function needsShopifyRetry(wo) {
  if (!isShopifyWorkOrder(wo) || wo?.cancelledAt) return false;
  if (!shopifyTrackingKey(wo) || shopifyAlreadySynced(wo)) return false;
  return wo?.shopifySync?.status === "error";
}

export async function retryFailedShopifySyncs({ env = process.env, fetchImpl = fetch } = {}) {
  if (!shopifyConfig(env).ready) {
    return { ok: false, skipped: true, reason: "not_configured", retried: 0, results: [] };
  }
  const sb = supabaseConfig(env);
  if (!sb.ready) throw new Error("no Supabase settings");
  const { value } = await readWorkOrders(sb, fetchImpl);
  const failed = value.filter(needsShopifyRetry);
  const results = [];
  for (const wo of failed) {
    const result = await runShopifyFulfill({
      workOrderId: wo.id, workOrder: wo, force: true, env, fetchImpl,
    });
    results.push({
      workOrderId: wo.id,
      shopifyOrderId: result.shopifyOrderId || result.shopifySync?.shopifyOrderId || "",
      shopifySync: result.shopifySync,
      ok: !!result.ok,
    });
  }
  return { ok: results.every((r) => r.ok), retried: results.length, results };
}
