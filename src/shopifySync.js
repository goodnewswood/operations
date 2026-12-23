/* Shopify tracking helpers shared by the Ops screen and the server sync.
   Keep this file free of Node and browser APIs so both sides can import it. */

export const SHOPIFY_CARRIER_NAME = {
  ups: "UPS",
  usps: "USPS",
  fedex: "FedEx",
  dhl_express: "DHL Express",
  ontrac: "OnTrac",
};

const CARRIER_ALIASES = {
  ups: "ups",
  unitedparcelservice: "ups",
  usps: "usps",
  unitedstatespostalservice: "usps",
  postal: "usps",
  fedex: "fedex",
  federalexpress: "fedex",
  dhl: "dhl_express",
  dhlexpress: "dhl_express",
  dhl_express: "dhl_express",
  ontrac: "ontrac",
};

export function cleanTrackingNumber(n) {
  return String(n ?? "").replace(/\s+/g, "").trim();
}

export function normalizeCarrier(c) {
  const key = String(c ?? "").toLowerCase().replace(/[^a-z0-9_]/g, "");
  return CARRIER_ALIASES[key] || "";
}

export function shopifyCarrierName(c) {
  const key = normalizeCarrier(c) || String(c ?? "").toLowerCase();
  return SHOPIFY_CARRIER_NAME[key] || (c ? String(c) : "");
}

// UPS is 1Z plus 16 characters. USPS is usually 20 to 22 digits, or 13
// characters like EA123456789US. FedEx is 12, 15, or 20 digits. DHL
// Express is 10 digits. OnTrac starts with C or D and then 14 digits.
export function detectCarrierFromNumber(trackingNumber) {
  const n = cleanTrackingNumber(trackingNumber).toUpperCase();
  if (!n) return "";
  if (/^1Z[0-9A-Z]{16}$/.test(n)) return "ups";
  if (/^[A-Z]{2}\d{9}US$/.test(n)) return "usps";
  if (/^(94|93|92|91|90|70|23|03)\d{18,20}$/.test(n)) return "usps";
  if (/^\d{20,22}$/.test(n) && /^(94|93|92|91|90)/.test(n)) return "usps";
  if (/^96\d{20}$/.test(n) || /^\d{12}$/.test(n) || /^\d{15}$/.test(n) || /^\d{20}$/.test(n)) return "fedex";
  if (/^\d{10}$/.test(n) || /^JD\d{18}$/.test(n)) return "dhl_express";
  if (/^[CD]\d{14}$/.test(n)) return "ontrac";
  return "";
}

export function detectCarrierFromUrl(url) {
  const s = String(url ?? "").toLowerCase();
  if (!s) return "";
  if (s.includes("ups.com")) return "ups";
  if (s.includes("usps.com")) return "usps";
  if (s.includes("fedex.com")) return "fedex";
  if (s.includes("dhl.")) return "dhl_express";
  if (s.includes("ontrac.com")) return "ontrac";
  return "";
}

// Prefer the carrier the crew picked, then the tracking page, then the
// number itself. A 1Z number is UPS even if someone left the dropdown on
// another carrier by mistake.
export function resolveCarrier({ carrier, trackingNumber, trackingUrl } = {}) {
  const fromNumber = detectCarrierFromNumber(trackingNumber);
  if (fromNumber) return fromNumber;
  const fromField = normalizeCarrier(carrier);
  if (fromField) return fromField;
  return detectCarrierFromUrl(trackingUrl);
}

const TRACK_URL = {
  ups: (n) => `https://www.ups.com/track?tracknum=${encodeURIComponent(n)}`,
  usps: (n) => `https://tools.usps.com/go/TrackConfirmAction?tLabels=${encodeURIComponent(n)}`,
  fedex: (n) => `https://www.fedex.com/fedextrack/?trknbr=${encodeURIComponent(n)}`,
  dhl_express: (n) => `https://www.dhl.com/us-en/home/tracking/tracking-express.html?tracking-id=${encodeURIComponent(n)}`,
  ontrac: (n) => `https://www.ontrac.com/tracking/?number=${encodeURIComponent(n)}`,
};

export function trackingUrlFor(carrier, trackingNumber, fallback = "") {
  const make = TRACK_URL[normalizeCarrier(carrier) || carrier];
  const n = cleanTrackingNumber(trackingNumber);
  return make && n ? make(n) : String(fallback || "");
}

export function isShopifyWorkOrder(wo) {
  if (!wo) return false;
  if (wo.shopifyOrderId) return true;
  if (/^shopify:/i.test(String(wo.sourceRef || ""))) return true;
  if (/^shopify\s*#/i.test(String(wo.customerPO || ""))) return true;
  return false;
}

export function shopifyOrderName(wo) {
  const fromRef = /^shopify:(.+)$/i.exec(String(wo?.sourceRef || ""));
  if (fromRef) return String(fromRef[1]).replace(/^#/, "").trim();
  const fromPo = /shopify\s*#?\s*([0-9]+)/i.exec(String(wo?.customerPO || ""));
  if (fromPo) return fromPo[1];
  const fromNotes = /shopify\s*#\s*([0-9]+)/i.exec(String(wo?.notes || ""));
  return fromNotes ? fromNotes[1] : "";
}

export function shopifyOrderGid(id) {
  const s = String(id ?? "").trim();
  if (!s) return "";
  if (s.startsWith("gid://shopify/Order/")) return s;
  if (/^\d+$/.test(s)) return `gid://shopify/Order/${s}`;
  return "";
}

// Every tracking number on the order, including extra boxes on a Shippo
// shipment. Sorted so the same set always makes the same key.
export function shopifyTrackingItems(wo) {
  const items = [];
  const seen = new Set();
  for (const s of wo?.shipments || []) {
    const extras = (s.labels || []).map((l) => l?.trackingNumber).filter(Boolean);
    const numbers = [s.trackingNumber, ...extras].map(cleanTrackingNumber).filter(Boolean);
    for (const number of numbers) {
      const key = number.toUpperCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const carrier = resolveCarrier({ carrier: s.carrier, trackingNumber: number, trackingUrl: s.trackingUrl });
      items.push({
        number,
        carrier,
        company: shopifyCarrierName(carrier),
        url: trackingUrlFor(carrier, number, s.trackingUrl),
      });
    }
  }
  return items;
}

export function shopifyTrackingKey(wo) {
  return shopifyTrackingItems(wo).map((x) => x.number.toUpperCase()).sort().join(",");
}

export function shopifyAlreadySynced(wo) {
  const key = shopifyTrackingKey(wo);
  return !!(key && wo?.shopifySync?.status === "synced" && wo.shopifySync.tracking === key);
}
