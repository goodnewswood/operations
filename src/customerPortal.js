/* The customer's own page. Each customer can have a private link
   (customer.portalLink) that opens customer.html: their open orders and the
   ones shipped lately, where each stands in the shop, the units truck
   filling up, the dates, the driver's ETA and delivery photos, and
   tracking numbers. It talks only to /api/customer with the link's token.

   This builds what that page shows, and is shared by the server function
   and the app's preview so they match. It leaves out every price and cost,
   every internal note, the order titles (which are our shorthand), and the
   driver's and receiver's phone numbers. */

import { boardsOn, standardBoardsPerUnit, isDropShip, isOneTimeCustomer, shipToName, carrierLabel, trackingLink } from "./delivery.js";

export { validToken, newDeliveryToken as newPortalToken } from "./delivery.js";
export const portalUrl = (origin, token) => `${origin}/customer.html?t=${encodeURIComponent(token)}`;

// The Shopify, Etsy and walk-in buckets hold many different buyers, so they
// never get a page: it would show one buyer everyone else's orders.
export const canHavePortal = (customer) => !!customer && !isOneTimeCustomer(customer);

// Shipped orders stay on the page this long after they ship.
export const SHIPPED_SHOWN_DAYS = 60;
const OPEN = ["not_started", "sorting", "milling", "packed"];

// Where an order stands, in the customer's words, as a step along the way.
export const STAGES = ["Ordered", "Sorting", "Milling", "Packed", "Shipped", "Delivered"];
function stageOf(wo) {
  if (wo.delivery?.deliveredAt) return 5;
  if (wo.status === "shipped") return 4;
  return { not_started: 0, sorting: 1, milling: 2, packed: 3 }[wo.status] ?? 0;
}

const shippedOn = (wo) => Date.parse(wo.shippedAt || "") || Date.parse(`${wo.shipDate || ""}T12:00:00`) || 0;

// "WO-2026-3142-28998SF" reads to the customer as order 2026-3142, the
// number their quote and sales order also carry.
export const orderNumber = (wo) => (/^[A-Z]+-(\d{4}-\d+)/.exec(wo.number || "") || [])[1] || wo.number || "";

/* The units truck for one order: a cell per planned unit, filled as units
   get built (a short unit fills part of one). */
function unitCells(wo, products) {
  const cells = [];
  let planned = 0;
  (wo.lines || []).forEach((line) => {
    const p = (products || []).find((x) => x.id === line.productId);
    const bpu = Number(p?.boardsPerUnit) || standardBoardsPerUnit(p) || 0;
    if (!(bpu > 0)) return;
    const target = Math.round(boardsOn(line, p) / bpu);
    if (!(target > 0)) return;
    planned += target;
    const built = (wo.unitLog || []).filter((u) => u.lineId === line.id).map((u) => Math.min(1, (Number(u.boards) || bpu) / bpu));
    for (let i = 0; i < Math.max(target, built.length); i++) cells.push(built[i] ?? 0);
  });
  return { cells, planned, built: cells.reduce((s, f) => s + f, 0) };
}

function orderLines(wo, products) {
  return (wo.lines || []).map((line) => {
    const p = (products || []).find((x) => x.id === line.productId);
    if (p && ["packing", "supplies", "gear", "blades", "onetime"].includes(p.category)) return null;
    const bpu = Number(p?.boardsPerUnit) || standardBoardsPerUnit(p) || 0;
    const boards = Math.round(boardsOn(line, p));
    const q = Number(line.qtySF) || 0;
    let qty;
    if (p?.category === "service") qty = "";
    else if (bpu > 0 && boards >= bpu) qty = `${Math.round(boards / bpu)} unit${Math.round(boards / bpu) === 1 ? "" : "s"} · ${boards.toLocaleString("en-US")} boards`;
    else if (line.displayUnit === "ea") qty = `${q.toLocaleString("en-US")} each`;
    else qty = `${Math.round(q).toLocaleString("en-US")} sq ft`;
    return { name: p?.name || line.desc || "Custom item", qty };
  }).filter(Boolean);
}

export function customerView(customer, workOrders, products, shop, now = Date.now()) {
  const mine = (workOrders || []).filter((w) => w && w.customerId === customer.id && !w.archived);
  const open = mine.filter((w) => OPEN.includes(w.status));
  const shipped = mine.filter((w) => w.status === "shipped" && shippedOn(w) > now - SHIPPED_SHOWN_DAYS * 86400000);
  const order = (wo) => {
    const d = wo.delivery || {};
    const units = unitCells(wo, products);
    return {
      id: wo.id,
      number: orderNumber(wo),
      po: wo.customerPO || "",
      stage: stageOf(wo),
      lines: orderLines(wo, products),
      units: units.planned >= 2 ? units : null,
      readyBy: wo.readyByDate || "",
      shipDate: wo.shipDate || "",
      shippedAt: wo.status === "shipped" ? (wo.shippedAt || (wo.shipDate ? `${wo.shipDate}T12:00:00` : "")) : "",
      shipVia: wo.shipVia || "",
      // Where it's going, when it isn't to them: the city, and the name on a drop ship.
      shipTo: isDropShip(wo) && wo.shipTo ? [shipToName(wo.shipTo), [wo.shipTo.city, wo.shipTo.state].filter(Boolean).join(", ")].filter(Boolean).join(", ") : "",
      delivery: d.textedAt || d.deliveredAt ? {
        leftAt: d.leftAt || null, eta: d.eta || null, deliveredAt: d.deliveredAt || null,
        receivedBy: d.signer || "", photos: (d.photos || []).map((p) => p.url),
      } : null,
      tracking: (wo.shipments || []).filter((s) => s.trackingNumber).map((s) => ({ carrier: carrierLabel(s.carrier), number: s.trackingNumber, url: trackingLink(s) })),
    };
  };
  return {
    company: customer.company || "",
    open: open.sort((a, b) => String(a.readyByDate || "9999").localeCompare(String(b.readyByDate || "9999"))).map(order),
    shipped: shipped.sort((a, b) => shippedOn(b) - shippedOn(a)).map(order),
    contact: { name: shop?.contact || "", phone: shop?.phone || "" },
  };
}
