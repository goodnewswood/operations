/* Sample-credit helpers shared by the Ops screen and the Shopify webhook.
   Keep this file free of Node and browser APIs so both sides can import it. */

export const SAMPLE_PRODUCT_GID = "gid://shopify/Product/10238328832301";
export const SAMPLE_PRODUCT_ID = "10238328832301";
export const SAMPLE_CREDIT_PREFIX = "SAMPLE-";
export const STOREFRONT_ORIGIN = "https://ethicawood.com";
export const SAMPLE_CREDIT_MONTHS = 6;
export const SKIP_SAMPLE_ORDER_NUMBERS = new Set(["71046"]);

export const SAMPLE_CREDIT_SCOPES = [
  "write_discounts",
  "read_customers",
  "write_customers",
  "write_orders",
];

// Shipping confirmation reads these. Written on the samples order and
// on the customer as soon as the code is created, before fulfillment.
export const SAMPLE_CREDIT_METAFIELD_NAMESPACE = "custom";
export const SAMPLE_CREDIT_METAFIELD_KEYS = {
  code: "sample_credit_code",
  amount: "sample_credit_amount",
  url: "sample_credit_url",
};
export const SAMPLE_CREDIT_METAFIELD_TYPES = {
  code: "single_line_text_field",
  amount: "number_decimal",
  url: "url",
};

// Orders older than 60 days need this extra scope. The 90-day backfill uses it.
export const SAMPLE_CREDIT_BACKFILL_SCOPES = [
  ...SAMPLE_CREDIT_SCOPES,
  "read_all_orders",
];

export function sampleCreditCode(orderNumber) {
  const n = String(orderNumber ?? "").replace(/^#/, "").trim();
  return n ? `${SAMPLE_CREDIT_PREFIX}${n}` : "";
}

export function isSampleCreditCode(code) {
  return String(code || "").trim().toUpperCase().startsWith(SAMPLE_CREDIT_PREFIX);
}

export function sampleCreditApplyUrl(code) {
  const c = String(code || "").trim();
  if (!c) return "";
  return `${STOREFRONT_ORIGIN}/discount/${encodeURIComponent(c)}?redirect=/collections/all`;
}

export function moneyAmount(n) {
  const v = Math.round((Number(n) || 0) * 100) / 100;
  return v.toFixed(2);
}

export function addMonthsIso(from, months = SAMPLE_CREDIT_MONTHS) {
  const d = new Date(from);
  d.setUTCMonth(d.getUTCMonth() + months);
  return d.toISOString();
}

export function productGid(id) {
  const s = String(id || "").trim();
  if (!s) return "";
  if (s.startsWith("gid://")) return s;
  if (/^\d+$/.test(s)) return `gid://shopify/Product/${s}`;
  return s;
}

export function customerGid(id) {
  const s = String(id || "").trim();
  if (!s) return "";
  if (s.startsWith("gid://")) return s;
  if (/^\d+$/.test(s)) return `gid://shopify/Customer/${s}`;
  return s;
}

export function orderGid(id) {
  const s = String(id || "").trim();
  if (!s) return "";
  if (s.startsWith("gid://")) return s;
  if (/^\d+$/.test(s)) return `gid://shopify/Order/${s}`;
  return s;
}

export function isSampleLine(line) {
  const productId = productGid(line?.productId || line?.product_id || line?.product?.id);
  if (productId === SAMPLE_PRODUCT_GID) return true;
  const sku = String(line?.sku || "").trim().toUpperCase();
  if (/^(RW-)?SMP-/.test(sku)) return true;
  const title = String(line?.title || line?.name || "").toLowerCase();
  return title.includes("sample");
}

export function isSampleCreditStatusOpen(status) {
  return status === "issued" || status === "stacked";
}
