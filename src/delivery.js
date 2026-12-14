/* The driver's page for an outbound load. The office makes a private link on
   a work order and texts it to the driver. His phone opens delivery.html,
   which talks only to /api/delivery with that link's token, so it never
   gets the database key or the rest of the app.

   This file is shared by the app (the Driver page panel on a work order) and
   the server function, so both build the driver's view the same way. It
   leaves out every price and the order's internal notes: the driver only
   gets where it's going, who to call, and what's on the truck.

   The link lives on the order as wo.driverLink, and what the driver records
   (left the yard, the ETA he texted, photos, the signature, delivered) as
   wo.delivery. Keeping it on the order means the office, and later a
   customer's own page, see it without anything being copied around. */

export const validToken = (t) => /^[A-Za-z0-9_-]{16,64}$/.test(String(t || ""));

export function newDeliveryToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(18));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export const deliveryUrl = (origin, token) => `${origin}/delivery.html?t=${encodeURIComponent(token)}`;

/* ---- Shared shipping helpers (the app imports these from here) ---- */

// Shipping weight per square foot from the board's thickness. Dry
// reclaimed redwood runs about 28 lb a cubic foot, which is 2.33 lb per SF
// per inch of real thickness. A "1" in the catalog is nominal 1x, really
// 3/4", so 1.75 lb/SF; 5/16" thin S3S about 0.73; 9/16" slat lap 1.31.
// Checked against our own boxes: 10 boards of 1x8x5 (25 SF) ship at 48 lb,
// a box of slat lap (25 SF) at 31 lb. A product can override with lbsPerSF.
export const PALLET_LBS = 40;
export function lbsPerSFFor(p) {
  if (Number(p?.lbsPerSF) > 0) return Number(p.lbsPerSF);
  const t = Number(p?.thickness);
  if (!(t > 0)) return 1.75;
  const actual = t >= 1 ? t - 0.25 : t;
  return Math.round(actual * 2.33 * 100) / 100;
}

/* Truckload weight. Purchasing keeps the truck's numbers in its settings
   (pur_settings "truck"), and lbsPerBf there is what a stacked unit really
   weighs per board foot, pallet included: 1.5 lb, so a 300-board unit of
   1x8x5 is about 1,500 lb and 32 of them fill a truck at 48,000. Both apps
   use that one number. The box weights for parcel shipping are separate
   (lbsPerSFFor above), checked against real boxes. */
export const DEFAULT_LBS_PER_BF = 1.5;
const NOT_WOOD = ["packing", "supplies", "gear", "blades", "onetime", "service"];
export function truckLbs(lines, products, truck) {
  const perBf = Number(truck?.lbsPerBf) || DEFAULT_LBS_PER_BF;
  return (lines || []).reduce((sum, line) => {
    const p = (products || []).find((x) => x.id === line.productId);
    if (p && NOT_WOOD.includes(p.category)) return sum;
    const q = Number(line.qtySF) || 0;
    const sf = line.displayUnit === "ea" ? q * (Number(p?.sfPerBoard) || 0) : q;
    // A board foot is a square foot at 1" (nominal) thick.
    const bf = sf * (Number(p?.thickness) || 1);
    return sum + bf * perBf;
  }, 0);
}

// Boards in a standard unit when the product doesn't say: 300 for 8"
// wide, 400 for 6". Anything else has no standard.
export function standardBoardsPerUnit(p) {
  const w = Number(p?.widthIn) || Number((/^1(\d{1,2})\d$/.exec(String(p?.sku || "").replace(/[^0-9]/g, "").slice(0, 3)) || [])[1]) || 0;
  if (Math.round(w) === 8) return 300;
  if (Math.round(w) === 6) return 400;
  return 0;
}

// "dropShip" on a record now just means it has its own ship-to address
// (the field name stays so old orders and GNWS Office keep working). Most
// of those aren't drop ships at all: a website, Etsy or walk-in buyer
// gets our name on the box. Blind shipping, where the paperwork shows the
// distributor instead of us, is the separate blindShip choice. Orders
// from before Oct 28 never set it and were all distributor drop ships,
// so a missing blindShip still means blind, except for the one-time
// customer buckets, which never ship blind.
export const isDropShip = (rec) => !!rec?.dropShip;
export const isOneTimeCustomer = (c) => /^(shopify|etsy) customer$|^walk[\s-]?in/i.test(String(c?.company || "").trim());
export const isBlindShip = (rec, customer) => isDropShip(rec) && rec.blindShip !== false && !isOneTimeCustomer(customer);

// The address the way a label reads it. Country only when it isn't the
// US, same as customer addresses everywhere else.
export function shipToLines(s) {
  if (!s) return [];
  const country = s.country && !/^(us|usa|united states)$/i.test(s.country.trim()) ? s.country : "";
  // "City, ST 12345", the way it goes on a mailing label.
  const cityLine = [s.city, [s.state, s.zip].filter(Boolean).join(" ")].filter(Boolean).join(", ");
  return [s.name, s.company, s.address, s.address2, cityLine, country].filter(Boolean);
}
export const shipToName = (s) => s?.company || s?.name || "";

/* ---- Tracking links (parcel shipments on an order) ---- */

export const CARRIERS = [["ups", "UPS"], ["usps", "USPS"], ["fedex", "FedEx"], ["dhl_express", "DHL Express"], ["ontrac", "OnTrac"]];
export const carrierLabel = (c) => (CARRIERS.find(([k]) => k === String(c || "").toLowerCase()) || [c, c || "Carrier"])[1];

// The carrier's own public tracking page. Shippo's links for UPS are long
// and odd-looking in an email, and hand-added numbers have no link at all,
// so every link is built the same clean way from carrier and number.
const TRACK_URL = {
  ups: (n) => `https://www.ups.com/track?tracknum=${n}`,
  usps: (n) => `https://tools.usps.com/go/TrackConfirmAction?tLabels=${n}`,
  fedex: (n) => `https://www.fedex.com/fedextrack/?trknbr=${n}`,
  dhl_express: (n) => `https://www.dhl.com/us-en/home/tracking/tracking-express.html?tracking-id=${n}`,
  ontrac: (n) => `https://www.ontrac.com/tracking/?number=${n}`,
};
export function trackingLink(s) {
  const make = TRACK_URL[String(s?.carrier || "").toLowerCase()];
  return make && s?.trackingNumber ? make(encodeURIComponent(s.trackingNumber)) : s?.trackingUrl || "";
}


/* ---- The driver's view ---- */

export const boardsOn = (line, product) => {
  const q = Number(line.qtySF) || 0;
  if (line.displayUnit === "ea") return q;
  const per = Number(product?.sfPerBoard);
  return per > 0 ? q / per : 0;
};

/* What goes on the truck, line by line. Once the crew has tapped units
   built on an order, those are what's loaded; before that it's the plan
   worked out from the order's quantities. */
export function deliveryLoad(wo, products, truck) {
  const log = wo.unitLog || [];
  const lines = (wo.lines || []).map((line) => {
    const product = (products || []).find((p) => p.id === line.productId);
    if (product?.category === "service") return null;
    const bpu = Number(product?.boardsPerUnit) || standardBoardsPerUnit(product) || 0;
    const plannedBoards = Math.round(boardsOn(line, product));
    const built = log.filter((u) => u.lineId === line.id);
    const builtBoards = built.reduce((s, u) => s + (Number(u.boards) || bpu || 0), 0);
    const fromUnits = built.length > 0;
    const boards = fromUnits ? builtBoards : plannedBoards;
    const units = fromUnits ? built.length : bpu > 0 ? Math.max(1, Math.round(plannedBoards / bpu)) : 0;
    // A unit with fewer boards than a full one is a short unit.
    const short = fromUnits && bpu > 0 ? built.filter((u) => (Number(u.boards) || bpu) < bpu).length : 0;
    // Weight goes by what's actually on the truck: once units are built,
    // the planned weight scaled to the boards in them.
    const planLbs = truckLbs([line], products, truck);
    const lbs = fromUnits && plannedBoards > 0 ? planLbs * (boards / plannedBoards) : planLbs;
    return {
      id: line.id,
      sku: product?.sku || "",
      name: product?.name || line.desc || "Custom item",
      units, short, boards, fromUnits, lbs: Math.round(lbs / 10) * 10,
    };
  }).filter(Boolean);
  const units = lines.reduce((s, l) => s + l.units, 0);
  const estLbs = lines.reduce((s, l) => s + l.lbs, 0);
  return {
    lines,
    units,
    boards: lines.reduce((s, l) => s + l.boards, 0),
    // What was typed on the bill of lading wins over the estimate.
    pallets: Number(wo.bol?.pallets) || units || null,
    weight: Number(wo.bol?.weight) || (estLbs > 0 ? estLbs : null),
    estWeight: estLbs > 0 ? estLbs : null,
  };
}

/* Where it's going and who takes it. An order with its own ship-to goes
   there; otherwise to the customer. A contact typed on the driver link (the
   person actually receiving it) wins over both. */
export function deliveryDestination(wo, customer, link) {
  const own = isDropShip(wo) && wo.shipTo;
  const addr = own
    ? { company: wo.shipTo.company || wo.shipTo.name || "", address: wo.shipTo.address || "", address2: wo.shipTo.address2 || "", city: wo.shipTo.city || "", state: wo.shipTo.state || "", zip: wo.shipTo.zip || "" }
    : { company: customer?.company || wo.customerName || "", address: customer?.address || "", address2: "", city: customer?.city || "", state: customer?.state || "", zip: customer?.zip || "" };
  const contact = link?.contact?.name || (own ? wo.shipTo.name : customer?.contact) || "";
  const phone = link?.contact?.phone || (own ? wo.shipTo.phone : customer?.phone) || "";
  const cityLine = [addr.city, [addr.state, addr.zip].filter(Boolean).join(" ")].filter(Boolean).join(", ");
  const full = [addr.address, addr.address2, cityLine].filter(Boolean).join(", ");
  return { ...addr, cityLine, full, contact, phone };
}

/* Everything the driver's page shows. shop: the shop's own contact, from
   the settings Purchasing already keeps (pur_settings "shop"). */
export function deliveryView(wo, customer, products, shop, link, truck) {
  const blind = isBlindShip(wo, customer);
  return {
    number: wo.number || "",
    shipDate: wo.shipDate || wo.readyByDate || null,
    shipTime: wo.shipTime || "",
    shipVia: wo.shipVia || "",
    // On a blind ship the receiver must only ever hear the distributor's
    // name, so that's who the driver says he's delivering for.
    from: blind ? (customer?.company || "the distributor") : "Good News Wood Salvation",
    blind,
    customerPO: wo.customerPO || "",
    to: deliveryDestination(wo, customer, link),
    load: deliveryLoad(wo, products, truck),
    note: link?.note || "",
    shop: { contact: shop?.contact || "", phone: shop?.phone || "" },
  };
}

// The message the driver texts the receiver. Kept here so the office can
// see exactly what goes out.
export function etaMessage(view, arriveAt) {
  const when = arriveAt
    ? new Date(arriveAt).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })
    : "";
  const po = view.customerPO ? ` (PO ${view.customerPO})` : "";
  return `Hi, this is the driver with your delivery from ${view.from}${po}. I'm on my way${when ? ` and should be there about ${when}` : ""}.`;
}
