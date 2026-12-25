/* Order intake: enters one Ethica Wood online order (Shopify or Etsy) into
   GNWS as a sales order (GNWS Office) and a linked work order (GNWS Ops),
   the same pair Office's "Create Work Order" button makes.

     node scripts/order-intake/enter-order.mjs <order.json> [--dry-run]

   What goes in the order file, and the steps around this script, are in
   RUNBOOK.md next to it.

   It writes to the same Supabase kv rows the apps use, and it only adds.
   A list is read, the new record goes in, and the list is written back
   only if nobody saved it in between (checked on updated_at). If someone
   did, it reads again and retries, so a crew member's edit is never
   overwritten. Both apps merge rows they haven't seen into their own
   saves, so a new order also survives any tab that was already open.

   Exit codes: 0 entered, 2 already in the app, 3 held for Ero to look at,
   1 error. Nothing is written on 2, 3, or a dry run.

   The same code also runs inside GNWS Ops's Shopify webhook
   (api/shopify-order.js), through the exported enterOrder(). That's why
   the checks for an order already being in the app matter as much as
   they do: the webhook and the scheduled checks will both see most
   Shopify orders, and whichever arrives second must write nothing. */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { sbAuth } from "../sb-auth.mjs";

// Dates and order numbers run on the shop's clock, same as the apps.
process.env.TZ = "America/Los_Angeles";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..");

// Orders placed before this were entered by hand. Never backfill them.
const START_DATE = "2026-09-15";

const CHANNELS = {
  shopify: { label: "Shopify", store: "Ethica Wood website", customer: "Shopify Customer", paidVia: "Shopify Payments" },
  etsy: { label: "Etsy", store: "Ethica Wood on Etsy", customer: "Etsy Customer", paidVia: "Etsy Payments" },
};

const KEY = {
  customers: "gnws-shared-customers-v1",
  products: "gnws-shared-products-v1",
  workOrders: "gnws-shared-workorders-v1",
  salesOrders: "gnws-shared-salesorders-v1",
  quotes: "gnws-shared-quotes-v1",
  woHistory: "gnws-shared-wohistory-v1",
};

// Step ids, same as PROCESS_STEPS in GNWS Ops's src/App.jsx.
const STEP_IDS = ["sorting", "chop", "metal", "rip", "resaw", "plane", "mold", "brush", "paint", "distress", "trim", "pack", "ship"];
const defaultSteps = () => STEP_IDS.reduce((acc, s) => ({ ...acc, [s]: false }), {});

const uid = () => Math.random().toString(36).slice(2, 9);
const round = (n, d = 4) => Math.round((Number(n) || 0) * 10 ** d) / 10 ** d;
const money = (n) => (Number(n) || 0).toLocaleString("en-US", { style: "currency", currency: "USD" });
const fmtNum = (n) => (Number(n) || 0).toLocaleString("en-US", { maximumFractionDigits: 2 });
const norm = (s) => String(s ?? "").toLowerCase().replace(/\s+/g, " ").trim();
const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const short = (s, n) => (s.length > n ? `${s.slice(0, n - 1).trim()}…` : s);
const UNIT_WORD = { sf: ["SF", "SF"], box: ["box", "boxes"], board: ["board", "boards"], plank: ["plank", "planks"], pallet: ["pallet", "pallets"], sample: ["sample", "samples"], ea: ["ea", "ea"] };
const unitWord = (u, n) => (UNIT_WORD[u] ? UNIT_WORD[u][round(n, 2) === 1 ? 0 : 1] : u);

/* ---------------- Store SKU families ---------------- */

// The website's combined listings (Dec 2026) give every finish its own SKU,
// like RW-TNG-748-BLU. Without a listings.json entry, this says which catalog
// item a store SKU is and what one item is: boxes for planks, T&G, shiplap and
// slat, one stick for trim, one sample for samples, one square foot for Doug
// fir. A finish the catalog doesn't have yet falls back to the NAT item (or
// the plain -FIR item for Doug fir), and the finish stays on the line.
export function skuFamily(rawSku) {
  const sku = String(rawSku || "").trim().toUpperCase().replace(/^RW-/, "");
  let m = sku.match(/^(S3S|CHP|TNG|SHP|SLT|TRM|SMP)-(\d{3})-([A-Z]+)$/);
  if (m) {
    const [, fam, size, finish] = m;
    const unit = fam === "TRM" ? "board" : fam === "SMP" ? "sample" : "box";
    return { sku: `${fam}-${size}-${finish}`, fallback: `${fam}-${size}-NAT`, finish, unit, perItem: 1 };
  }
  m = sku.match(/^DF-(TNG|FLR)-(\d{3})-FIR(?:-([A-Z]+))?$/);
  if (m) {
    const [, fam, size, face] = m;
    return { sku: `DF-${fam}-${size}-FIR`, finish: face || "standard", unit: "sf", perItem: 1, exactSku: sku };
  }
  return null;
}

/* ---------------- Units ---------------- */

// Kept identical to buildUnitGraph in GNWS Ops's src/App.jsx, so a box
// here is exactly the box the work order screen shows.
function buildUnitGraph(product) {
  const graph = {};
  const addEdge = (uA, uB, factor) => {
    if (!uA || !uB || !(factor > 0)) return;
    graph[uA] = graph[uA] || {};
    graph[uB] = graph[uB] || {};
    graph[uA][uB] = factor;
    graph[uB][uA] = 1 / factor;
  };
  if (Number(product?.planksPerBoard) > 0) addEdge("board", "plank", Number(product.planksPerBoard));
  const sfb = Number(product?.sfPerBoard) || (Number(product?.sfPerPlank) || 0) * (Number(product?.planksPerBoard) || 0);
  if (sfb > 0) addEdge("board", "sf", sfb);
  if (Number(product?.boardsPerUnit) > 0) addEdge("pallet", "board", Number(product.boardsPerUnit));
  if (Number(product?.boardsPerBox) > 0) addEdge("box", "board", Number(product.boardsPerBox));
  (product?.conversions || []).forEach((c) => {
    const qtyA = Number(c.qtyA), qtyB = Number(c.qtyB);
    if (c.unitA && c.unitB && qtyA > 0 && qtyB > 0) addEdge(c.unitA, c.unitB, qtyB / qtyA);
  });
  return graph;
}

// Ops's convertViaGraph as a factor, except that it says when two units
// aren't connected instead of handing the quantity back unconverted: a
// made-up figure on a work order is worse than none.
function unitFactor(product, fromUnit, toUnit) {
  if (fromUnit === toUnit) return 1;
  const graph = buildUnitGraph(product);
  const visited = new Set([fromUnit]);
  const queue = [[fromUnit, 1]];
  while (queue.length) {
    const [node, mult] = queue.shift();
    if (node === toUnit) return mult;
    const neighbors = graph[node] || {};
    for (const next in neighbors) {
      if (!visited.has(next)) {
        visited.add(next);
        queue.push([next, mult * neighbors[next]]);
      }
    }
  }
  return null;
}

/* ---------------- Storage ---------------- */

function loadEnv() {
  const env = {};
  for (const name of [".env", ".env.local"]) {
    const file = path.join(REPO, name);
    if (!fs.existsSync(file)) continue;
    for (const line of fs.readFileSync(file, "utf8").split("\n")) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
      if (m && !(m[1] in env)) env[m[1]] = m[2].replace(/^["']|["']$/g, "");
    }
  }
  return env;
}

// On Ero's Mac these come from the repo's .env files; on Vercel (the
// webhook) from the project's environment variables. A service-role key,
// when one is set, wins over the public key, so this keeps working once
// the kv table stops accepting writes from the public key.
const env = loadEnv();
const SB_URL = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || env.VITE_SUPABASE_URL;
const SB_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.VITE_SUPABASE_ANON_KEY || env.VITE_SUPABASE_ANON_KEY;

// Which catalog item each store listing sells. Read fresh for every order,
// so an edit to listings.json applies to the next order without a restart.
export function loadListings() {
  return JSON.parse(fs.readFileSync(path.join(HERE, "listings.json"), "utf8"));
}
// Logged in as GNWS Automations (scripts/sb-auth.mjs).
const headers = async () => ({ ...(await sbAuth()), "Content-Type": "application/json" });

async function readRow(key) {
  const res = await fetch(`${SB_URL}/rest/v1/kv?key=eq.${encodeURIComponent(key)}&select=value,updated_at`, { headers: await headers() });
  if (!res.ok) throw new Error(`reading ${key}: HTTP ${res.status} ${await res.text()}`);
  const rows = await res.json();
  if (!rows.length) throw new Error(`${key} isn't in storage`);
  let value = rows[0].value;
  if (typeof value === "string") value = JSON.parse(value);
  if (!Array.isArray(value)) throw new Error(`${key} isn't a list`);
  return { value, updatedAt: rows[0].updated_at };
}

// Saves only if the row still has the updated_at it was read with.
async function writeIfUnchanged(key, list, updatedAt) {
  const res = await fetch(
    `${SB_URL}/rest/v1/kv?key=eq.${encodeURIComponent(key)}&updated_at=eq.${encodeURIComponent(updatedAt)}&select=key`,
    {
      method: "PATCH",
      headers: { ...(await headers()), Prefer: "return=representation" },
      // Same shape the apps write: the list as JSON text, plus the time.
      body: JSON.stringify({ value: JSON.stringify(list), updated_at: new Date().toISOString() }),
    },
  );
  if (!res.ok) throw new Error(`saving ${key}: HTTP ${res.status} ${await res.text()}`);
  return (await res.json()).length === 1;
}

class NumberTaken extends Error {}

// Puts one new record into a list, retrying if someone saves the same list
// at the same moment. Never touches any other row in it.
async function addRecord(key, record, { atEnd = false, isTaken } = {}) {
  for (let attempt = 1; attempt <= 6; attempt++) {
    const { value, updatedAt } = await readRow(key);
    if (value.some((r) => r?.id === record.id)) return;
    if (isTaken && value.some(isTaken)) throw new NumberTaken(key);
    const next = atEnd ? [...value, record] : [record, ...value];
    if (await writeIfUnchanged(key, next, updatedAt)) return;
    await sleep(250 * attempt);
  }
  throw new Error(`${key}: someone kept saving at the same moment, gave up after 6 tries`);
}

// Changes fields on a record this script made itself (only ever used to
// link or renumber its own order).
async function patchOwnRecord(key, id, patch) {
  for (let attempt = 1; attempt <= 6; attempt++) {
    const { value, updatedAt } = await readRow(key);
    if (!value.some((r) => r?.id === id)) throw new Error(`${key}: record ${id} to update isn't there`);
    const next = value.map((r) => (r?.id === id ? { ...r, ...patch } : r));
    if (await writeIfUnchanged(key, next, updatedAt)) return;
    await sleep(250 * attempt);
  }
  throw new Error(`${key}: someone kept saving at the same moment, gave up after 6 tries`);
}

/* ---------------- Numbers ---------------- */

// nextNumber from the apps ("WO-2026-2583" is the 3rd number on day 258),
// counted across quotes, sales orders and work orders together, since one
// order's quote, sales order and work order share a number.
function freeBase(lists) {
  const now = new Date();
  const year = now.getFullYear();
  const dayOfYear = Math.floor((now - new Date(year, 0, 1)) / 86400000) + 1;
  const dayStr = String(dayOfYear).padStart(3, "0");
  const re = new RegExp(`^(?:SO|WO|Q)-${year}-${dayStr}(\\d+)(?:-.*)?$`);
  let max = 0;
  for (const list of lists) for (const r of list) {
    const m = re.exec(String(r?.number || "").trim());
    if (m) max = Math.max(max, Number(m[1]));
  }
  return `${year}-${dayStr}${max + 1}`;
}
async function freshBase() {
  const rows = await Promise.all([KEY.salesOrders, KEY.workOrders, KEY.quotes].map(readRow));
  return freeBase(rows.map((r) => r.value));
}
const baseOf = (number) => /^[A-Z]+-(.+)$/.exec(String(number || "").trim())?.[1] || null;
const takenFor = (base, ownIds) => (r) =>
  r && !ownIds.includes(r.id) && new RegExp(`^[A-Z]+-${escapeRe(base)}(?:-.*)?$`).test(String(r.number || "").trim());

/* ---------------- Text ---------------- */

function surname(name) {
  const words = String(name || "").split("/")[0].trim().split(/\s+/).filter(Boolean);
  if (!words.length) return "";
  const last = words[words.length - 1];
  return last === last.toUpperCase() || last === last.toLowerCase() ? last.charAt(0).toUpperCase() + last.slice(1).toLowerCase() : last;
}

// The address the way a label reads it. Country only when it isn't the US.
function shipToText(s) {
  if (!s) return "";
  const cityLine = [s.city, [s.state, s.zip].filter(Boolean).join(" ")].filter((x) => String(x || "").trim()).join(", ");
  const country = s.country && !/^(us|usa|united states)$/i.test(String(s.country).trim()) ? s.country : "";
  return [s.name, s.company, s.address, s.address2, cityLine, country].filter((x) => String(x || "").trim()).join(", ");
}

// Every outcome comes back as one object; the command line prints it (see
// main), and the webhook turns it into its HTTP response.
function finish(code, status, lines, extra = {}) {
  return { code, status, lines, ...extra };
}

/* ---------------- Main ---------------- */

export async function enterOrder(order, { dryRun = false } = {}) {
  if (!SB_URL || !SB_KEY) throw new Error(`no Supabase settings (environment variables, or ${path.join(REPO, ".env")})`);
  const channel = norm(order.channel);
  const ch = CHANNELS[channel];
  if (!ch) throw new Error(`channel must be "shopify" or "etsy", got ${JSON.stringify(order.channel)}`);
  const orderNumber = String(order.orderNumber ?? "").replace(/^#/, "").trim();
  if (!orderNumber) throw new Error("orderNumber is missing");
  const placed = new Date(order.placedAt);
  if (Number.isNaN(placed.getTime())) throw new Error("placedAt is missing or isn't a date");
  const items = Array.isArray(order.lines) ? order.lines : [];
  if (!items.length) throw new Error("the order has no lines");
  for (const l of items) {
    if (!(Number(l.quantity) > 0)) throw new Error(`a line has no quantity: ${JSON.stringify(l)}`);
    if (!String(l.title || l.sku || "").trim()) throw new Error(`a line has no title or SKU: ${JSON.stringify(l)}`);
  }
  const shipBy = String(order.shipBy || "").trim();
  if (shipBy && !/^\d{4}-\d{2}-\d{2}$/.test(shipBy)) throw new Error(`shipBy must be YYYY-MM-DD, got ${shipBy}`);

  const ref = `${channel}:${orderNumber}`;
  const orderLabel = `${ch.label} #${orderNumber}`;
  const buyerName = String(order.buyer?.name || order.shipTo?.name || "").trim();
  const placedDate = placed.toLocaleDateString("en-CA");
  const placedText = `${placed.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })} at ${placed.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}`;

  if (placedDate < START_DATE) {
    return finish(3, "held", [`HELD: ${orderLabel} was placed ${placedDate}, before order intake started (${START_DATE}). Orders from before then were entered by hand.`]);
  }
  if (/\btest\b/i.test(`${buyerName} ${order.shipTo?.name || ""}`)) {
    return finish(3, "held", [`HELD: ${orderLabel} looks like a test order (${buyerName}).`]);
  }

  const [soRow, woRow, qRow, custRow, prodRow] = await Promise.all(
    [KEY.salesOrders, KEY.workOrders, KEY.quotes, KEY.customers, KEY.products].map(readRow),
  );
  const salesOrders = soRow.value, workOrders = woRow.value, quotes = qRow.value;
  const customers = custRow.value, products = prodRow.value;

  // Already in? First anything this script entered, then anything typed in by hand.
  const soMine = salesOrders.find((s) => s?.sourceRef === ref) || null;
  const woMine = workOrders.find((w) => w?.sourceRef === ref) || null;
  if (soMine && woMine) {
    return finish(2, "already-entered", [`ALREADY IN THE APP: ${orderLabel} is ${soMine.number} / ${woMine.number}. Nothing written.`],
      { order: orderLabel, salesOrder: soMine.number, workOrder: woMine.number });
  }
  if (!soMine && !woMine) {
    const numRe = new RegExp(`(?:shopify|etsy|order|#)\\s*#?\\s*${escapeRe(orderNumber)}(?!\\d)`, "i");
    const text = (r) => [r.number, r.title, r.notes, r.customerPO].map((x) => String(x ?? "")).join("\n");
    const byNumber = [...salesOrders, ...workOrders].filter((r) => r && (numRe.test(text(r)) || String(r.customerPO ?? "").includes(orderNumber)));
    if (byNumber.length) {
      return finish(2, "already-entered", [`ALREADY IN THE APP (entered by hand): ${orderLabel} is mentioned on ${byNumber.map((r) => r.number).join(", ")}. Nothing written.`],
        { order: orderLabel, matches: byNumber.map((r) => r.number) });
    }
    const nameKey = norm(String(buyerName).split("/")[0]);
    if (nameKey.split(" ").length >= 2) {
      const cutoff = new Date(placed.getTime() - 14 * 86400000).toLocaleDateString("en-CA");
      const custName = (id) => customers.find((c) => c?.id === id)?.company || "";
      const byName = [...salesOrders, ...workOrders].filter((r) => r && !r.sourceRef && String(r.date || "") >= cutoff
        && norm([r.customerName, custName(r.customerId), r.title, r.notes, r.shipTo?.name].join(" ")).includes(nameKey));
      if (byName.length) {
        return finish(3, "held", [`HELD: ${orderLabel} is from ${buyerName}, and ${byName.map((r) => r.number).join(", ")} (entered by hand in the last two weeks) already has that name on it. Not adding a second one: check whether it's the same order.`],
          { order: orderLabel, matches: byName.map((r) => r.number) });
      }
    }
  }

  // Online buyers go under one customer per store, the way Etsy orders
  // already do; each order's buyer and address are in its notes.
  let customer = customers.find((c) => c && !c.archived && norm(c.company) === norm(ch.customer)) || null;
  const newCustomer = customer ? null : {
    id: uid(), company: ch.customer, contact: "", address: "", city: "", state: "", zip: "", country: "USA", phone: "", email: "",
    flags: `Ethica Wood ${ch.label} orders. Each order's buyer and ship-to address are in its notes.`,
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  };
  if (newCustomer) customer = newCustomer;

  // Which catalog item each line is, and how many square feet.
  const listings = loadListings();
  const liveProducts = products.filter((p) => p && !p.archived);
  // Redwood SKUs gained an RW- prefix (Dec 14); Shopify listings may still
  // carry the old one, so a leading RW- is ignored on both sides.
  const bare = (s) => norm(s).replace(/^rw-/, "");
  const productBySku = (sku) => (sku ? liveProducts.find((p) => bare(p.sku) === bare(sku)) || null : null);
  const listingFor = (l) => (listings[channel] || []).find((e) =>
    (e.listingSku && l.sku && norm(e.listingSku) === norm(l.sku))
    || (e.title && norm(e.title) === norm(l.title) && (!e.variant || norm(e.variant) === norm(l.variant))));

  const warnings = [];
  const resolved = items.map((l) => {
    const qty = Number(l.quantity);
    const unitPrice = Math.max(0, Number(l.unitPrice) || 0);
    const perSqFt = Number(l.pricePerSqFt) > 0 ? Number(l.pricePerSqFt) : null;
    const name = `${String(l.title || l.sku).trim()}${l.variant ? ` (${String(l.variant).trim()})` : ""}`;
    const entry = listingFor(l);
    let fam = entry ? null : skuFamily(l.sku);
    if (fam && !productBySku(fam.sku) && fam.fallback) fam = { ...fam, sku: fam.fallback };
    const entry2 = entry || (fam && productBySku(fam.sku) ? fam : null);
    const product = entry2 ? productBySku(entry2.sku) : productBySku(l.sku);
    if (entry && !product) warnings.push(`listings.json says "${name}" is ${entry.sku}, which isn't a live catalog item.`);
    // A finish with no catalog item of its own is made from the plain one.
    const finishNote = fam && fam.sku !== bare(l.sku).toUpperCase() && product ? ` Finish ${fam.finish}: made from ${product.sku}.` : "";
    // What one item on the order is, in a unit the SKU knows.
    let unit = null, perItem = null;
    if (product && entry2) { unit = entry2.unit; perItem = Number(entry2.perItem) || 1; }
    else if (product && perSqFt) { unit = "sf"; perItem = unitPrice / perSqFt; }
    const toSF = product && unit ? unitFactor(product, unit, "sf") : null;
    if (product && toSF) {
      const sfEach = perItem * toSF;
      const qtySF = round(qty * sfEach);
      const boxSF = unitFactor(product, "box", "sf");
      const displayUnit = unit !== "sf" ? unit : boxSF && Math.abs(boxSF - sfEach) / boxSF < 0.02 ? "box" : "sf";
      const shown = round(qtySF / unitFactor(product, displayUnit, "sf"));
      if (perSqFt && entry && Math.abs(unitPrice / perSqFt - sfEach) / sfEach > 0.02) {
        warnings.push(`${name}: the store prices one item as ${fmtNum(unitPrice / perSqFt)} SF, but the catalog says ${fmtNum(sfEach)} SF. Check the quantity.`);
      }
      return { l, name, finishNote, qty, unitPrice, product, qtySF, displayUnit, shown, lineTotal: qty * unitPrice };
    }
    warnings.push(product
      ? `${name} is catalog item ${product.sku}, but how much one item is isn't known yet, so it's on the order as a description. Pick the product and quantity on the work order.`
      : `${name}${l.sku ? ` (SKU ${l.sku})` : ""} didn't match a catalog item, so it's on the order as a description. Pick the product on the work order.`);
    const qtySF = perSqFt ? round(qty * (unitPrice / perSqFt)) : qty;
    return { l, name, qty, unitPrice, product: null, qtySF, displayUnit: perSqFt ? "sf" : "ea", shown: qtySF, lineTotal: qty * unitPrice };
  });

  const itemsTotal = round(resolved.reduce((s, r) => s + r.lineTotal, 0), 2);
  const discount = Math.max(0, Number(order.discount) || 0);
  const codes = (Array.isArray(order.discountCodes) ? order.discountCodes : []).filter(Boolean).join(", ");
  // Line prices carry the discount, so the sales order totals what was charged before tax.
  const keep = itemsTotal > 0 ? Math.max(0, itemsTotal - discount) / itemsTotal : 1;
  const shippingCost = Math.max(0, Number(order.shippingCost) || 0);
  const tax = Math.max(0, Number(order.tax) || 0);
  const total = order.total !== undefined && order.total !== "" ? Number(order.total) || 0 : itemsTotal - discount + shippingCost + tax;
  const paidVia = String(order.paidVia || ch.paidVia);
  const shipVia = String(order.shippingMethod || "").trim();
  const shipToLine = shipToText(order.shipTo);
  const phone = order.buyer?.phone || order.shipTo?.phone || "";
  const contact = [phone ? `Phone ${phone}` : "", order.buyer?.email ? `Email ${order.buyer.email}` : ""].filter(Boolean).join(". ");
  const shipByText = shipBy ? new Date(`${shipBy}T12:00:00`).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" }) : "";
  const describe = (r) => `${fmtNum(r.qty)} × ${r.name}${r.l.sku ? ` (SKU ${r.l.sku})` : ""}`;

  const soLines = resolved.map((r) => ({
    id: uid(), productId: r.product?.id || "", desc: r.product ? "" : describe(r),
    qtySF: r.qtySF, displayUnit: r.displayUnit,
    unitPrice: String(round((r.lineTotal * keep) / (r.shown || 1), 2)),
    note: `${fmtNum(r.qty)} × ${r.name} at ${money(r.unitPrice)} each${discount ? " before the discount" : ""} (${ch.label} listing).${r.finishNote || ""}`,
  }));
  // The floor app shows no money, so nothing here carries a price.
  const woLines = resolved.map((r) => ({
    id: uid(), productId: r.product?.id || "", desc: r.product ? "" : describe(r),
    qtySF: r.qtySF, displayUnit: r.displayUnit, done: false,
    note: r.product ? `${fmtNum(r.qty)} × ${r.name} (${ch.label} listing).${r.finishNote || ""}` : "Didn't match a catalog item. Pick the product.",
    steps: r.product?.steps ? { ...r.product.steps } : defaultSteps(),
  }));

  // The title says what's actually being made, from the catalog name
  // ("1 box 8" x 48" End Trim, Natural"), not just "1 box", so the board
  // reads at a glance. Store listing titles are long and salesy, so a line
  // with no catalog item gets a shortened one.
  const lineWhat = (r) => (r.product
    ? `${fmtNum(r.shown)} ${unitWord(r.displayUnit, r.shown)} ${r.product.name || r.product.sku}`
    : `${fmtNum(r.qty)} × ${short(r.name, 40)}`);
  const what = resolved.length <= 2 ? resolved.map(lineWhat).join(" + ") : `${resolved.length} items: ${resolved.map(lineWhat).join(", ")}`;
  const title = `${surname(buyerName) || "Online order"} · ${short(what, 110)} · ${orderLabel}`;

  const header = `${orderLabel} (${ch.store}), placed ${placedText}${buyerName ? ` by ${buyerName}` : ""}.`;
  const tail = [
    shipBy ? `${ch.label} says ship by ${shipByText}.` : "",
    shipToLine ? `Ship to: ${shipToLine}` : "",
    contact,
    shipVia ? `Delivery: ${shipVia}` : "",
    order.buyerNote ? `Buyer note: ${order.buyerNote}` : "",
    ...warnings.map((w) => `⚠ ${w}`),
    `Entered automatically by Claude from the ${ch.label} order.`,
  ];
  const paidLine = order.paid
    ? `Paid ${money(total)} via ${paidVia}: items ${money(itemsTotal)}${discount ? `, discount${codes ? ` ${codes}` : ""} -${money(discount)}` : ""}, shipping ${money(shippingCost)}, sales tax ${money(tax)}.`
    : `Not marked paid on ${ch.label} yet. Order total ${money(total)}.`;
  const soNotes = [header, paidLine, discount ? "Line prices here are after the discount." : "", ...tail].filter(Boolean).join("\n");
  const woNotes = [header, ...tail].filter(Boolean).join("\n");

  let base = soMine ? baseOf(soMine.number) : woMine ? baseOf(woMine.number) : freeBase([salesOrders, workOrders, quotes]);
  const so = soMine || {
    id: uid(), number: `SO-${base}`, customerId: customer.id, status: "converted", brand: "ethica",
    date: placedDate, lines: soLines, readyByDate: shipBy, shipDate: shipBy, shipVia, terms: "",
    notes: soNotes, shippingCost: shippingCost ? String(shippingCost) : "", depositRequired: "",
    paymentStatus: order.paid ? "Paid" : "Unpaid", paidVia: order.paid ? paidVia : "",
    quoteId: "", workOrderId: "", customerPO: orderLabel, sourceRef: ref,
    ...(channel === "shopify" && order.shopifyOrderId ? { shopifyOrderId: String(order.shopifyOrderId) } : {}),
  };
  // The buyer's address goes in the order's ship-to, so the label, packing
  // slip and Shipping panel pick it up. Shipped under our own name: these
  // are our customers, not a distributor's (so never a blind ship).
  const shipToRec = order.shipTo ? {
    name: String(order.shipTo.name || buyerName || ""), company: String(order.shipTo.company || ""),
    address: String(order.shipTo.address || ""), address2: String(order.shipTo.address2 || ""),
    city: String(order.shipTo.city || ""), state: String(order.shipTo.state || ""), zip: String(order.shipTo.zip || ""),
    country: /^(us|usa|united states)$/i.test(String(order.shipTo.country || "").trim()) ? "USA" : String(order.shipTo.country || ""),
    phone: String(order.shipTo.phone || phone || ""),
  } : null;
  const shipFields = shipToRec ? { dropShip: true, blindShip: false, shipTo: shipToRec } : {};
  if (!soMine) Object.assign(so, shipFields);
  const wo = woMine || {
    id: uid(), number: `WO-${base}`, customerId: customer.id, customerName: customer.company,
    status: "not_started", date: placedDate, createdAt: new Date().toISOString(), brand: "ethica",
    title, lines: woLines, readyByDate: shipBy, shipDate: shipBy, shipVia, notes: woNotes,
    salesOrderId: "", customerPO: orderLabel, sourceRef: ref, ...shipFields,
    ...(channel === "shopify" && order.shopifyOrderId ? { shopifyOrderId: String(order.shopifyOrderId) } : {}),
  };
  if (!soMine) so.workOrderId = wo.id;
  if (!woMine) wo.salesOrderId = so.id;

  const soTotal = (so.lines || []).reduce((s, l, i) => s + (Number(l.unitPrice) || 0) * (resolved[i]?.shown ?? 0), 0) + shippingCost;
  const lineSummary = resolved.map((r) => (r.product
    ? `  - ${fmtNum(r.shown)} ${unitWord(r.displayUnit, r.shown)} ${r.product.sku} (${fmtNum(r.qtySF)} SF)`
    : `  - ${describe(r)} (no catalog item yet)`));

  if (dryRun) {
    return finish(0, "dry-run", [
      `DRY RUN, nothing written. ${orderLabel}${buyerName ? ` from ${buyerName}` : ""} would go in as:`,
      newCustomer ? `  New customer "${newCustomer.company}"` : `  Customer "${customer.company}"`,
      soMine ? `  Sales order ${so.number} (already there)` : `  Sales order ${so.number}: ${so.paymentStatus}, ${money(soTotal)}`,
      woMine ? `  Work order ${wo.number} (already there)` : `  Work order ${wo.number}: "${wo.title}"`,
      ...lineSummary,
      ...warnings.map((w) => `  ⚠ ${w}`),
      "", "SALES ORDER:", JSON.stringify(so, null, 2), "", "WORK ORDER:", JSON.stringify(wo, null, 2),
    ], { order: orderLabel, salesOrder: so.number, workOrder: wo.number, warnings });
  }

  const ownIds = [so.id, wo.id];
  // Two checks can overlap (a scheduled run and a manual one). Whichever
  // saves second sees the first one's order here and stops, rather than
  // adding the same order again under the next number.
  const sameOrder = (r) => r && r.sourceRef === ref && !ownIds.includes(r.id);
  const clash = (b) => (r) => takenFor(b, ownIds)(r) || sameOrder(r);
  const enteredMeanwhile = async () => {
    const rows = await Promise.all([KEY.salesOrders, KEY.workOrders].map(readRow));
    return rows.some((row) => row.value.some(sameOrder));
  };
  const alreadyNow = () => finish(2, "already-entered",
    [`ALREADY IN THE APP: ${orderLabel} was entered by another check a moment ago. Nothing written.`], { order: orderLabel });

  if (newCustomer) {
    const sameCustomer = (c) => c && c.id !== newCustomer.id && !c.archived && norm(c.company) === norm(ch.customer);
    try { await addRecord(KEY.customers, newCustomer, { atEnd: true, isTaken: sameCustomer }); } catch (e) {
      if (!(e instanceof NumberTaken)) throw e;
      // Another check made it in the meantime: use that one.
      const existing = (await readRow(KEY.customers)).value.find(sameCustomer);
      so.customerId = existing.id; wo.customerId = existing.id; wo.customerName = existing.company;
    }
  }

  if (!soMine && !woMine) {
    for (let attempt = 1; ; attempt++) {
      try { await addRecord(KEY.salesOrders, so, { isTaken: clash(base) }); break; } catch (e) {
        if (!(e instanceof NumberTaken)) throw e;
        if (await enteredMeanwhile()) return alreadyNow();
        if (attempt >= 3) throw e;
        base = await freshBase(); so.number = `SO-${base}`; wo.number = `WO-${base}`;
      }
    }
    for (let attempt = 1; ; attempt++) {
      try { await addRecord(KEY.workOrders, wo, { isTaken: clash(base) }); break; } catch (e) {
        if (!(e instanceof NumberTaken)) throw e;
        if (await enteredMeanwhile()) throw new Error(`another check entered ${orderLabel} at the same moment. Sales order ${so.number} from this run is a duplicate: delete it in GNWS Office.`);
        if (attempt >= 3) throw e;
        base = await freshBase(); wo.number = `WO-${base}`; so.number = `SO-${base}`;
        await patchOwnRecord(KEY.salesOrders, so.id, { number: so.number });
      }
    }
  } else if (soMine) {
    // An earlier run saved the sales order but not the work order.
    try { await addRecord(KEY.workOrders, wo, { isTaken: clash(base) }); } catch (e) {
      if (!(e instanceof NumberTaken)) throw e;
      if (await enteredMeanwhile()) return alreadyNow();
      wo.number = `WO-${await freshBase()}`;
      await addRecord(KEY.workOrders, wo, { isTaken: sameOrder });
    }
    if (soMine.workOrderId !== wo.id) await patchOwnRecord(KEY.salesOrders, so.id, { workOrderId: wo.id });
  } else {
    // An earlier run saved the work order but not the sales order.
    try { await addRecord(KEY.salesOrders, so, { isTaken: clash(base) }); } catch (e) {
      if (!(e instanceof NumberTaken)) throw e;
      if (await enteredMeanwhile()) return alreadyNow();
      so.number = `SO-${await freshBase()}`;
      await addRecord(KEY.salesOrders, so, { isTaken: sameOrder });
    }
    if (woMine.salesOrderId !== so.id) await patchOwnRecord(KEY.workOrders, wo.id, { salesOrderId: so.id });
  }
  if (!woMine) {
    await addRecord(KEY.woHistory, {
      id: uid(), woId: wo.id, woNumber: wo.number, at: new Date().toISOString(), by: "Claude", field: "created",
      label: `Created the work order automatically from ${orderLabel} (sales order ${so.number})`,
    }, { atEnd: true });
  }

  const [soAfter, woAfter] = await Promise.all([readRow(KEY.salesOrders), readRow(KEY.workOrders)]);
  if (!soAfter.value.some((s) => s?.id === so.id) || !woAfter.value.some((w) => w?.id === wo.id)) {
    throw new Error(`saved ${orderLabel} but couldn't find it again on re-reading. Check the app before re-running.`);
  }

  return finish(0, "entered", [
    `ENTERED ${orderLabel}${buyerName ? ` from ${buyerName}` : ""}`,
    `  Sales order ${so.number} (GNWS Office): ${so.paymentStatus}, ${money(soTotal)}`,
    `  Work order ${wo.number} (GNWS Ops): "${wo.title}"`,
    ...lineSummary,
    ...warnings.map((w) => `  ⚠ ${w}`),
  ], { order: orderLabel, salesOrder: so.number, workOrder: wo.number, title: wo.title, warnings, newCustomer: newCustomer?.company || null });
}

// A store order was cancelled. Flags the sales order and work order this
// script made for it (found by sourceRef), so nobody mills or ships it.
// Nothing is deleted: Ero decides what happens to anything already cut.
export async function markCancelled({ channel, orderNumber, cancelledAt, reason }) {
  if (!SB_URL || !SB_KEY) throw new Error("no Supabase settings");
  const ch = CHANNELS[norm(channel)];
  if (!ch) throw new Error(`unknown channel ${channel}`);
  const num = String(orderNumber ?? "").replace(/^#/, "").trim();
  const ref = `${norm(channel)}:${num}`;
  const when = new Date(cancelledAt || Date.now());
  const whenText = `${when.toLocaleDateString("en-US", { month: "short", day: "numeric" })} at ${when.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}`;
  const note = `CANCELLED on ${ch.label} ${whenText}${reason ? ` (${reason})` : ""}. Don't mill or ship this order.`;
  const found = [];
  for (const key of [KEY.salesOrders, KEY.workOrders]) {
    const { value } = await readRow(key);
    const mine = value.find((r) => r?.sourceRef === ref);
    if (!mine || mine.cancelledAt) continue;
    const patch = { cancelledAt: when.toISOString(), notes: [note, mine.notes].filter(Boolean).join("\n") };
    if (key === KEY.workOrders) patch.title = `CANCELLED · ${String(mine.title || "").replace(/^CANCELLED · /, "")}`;
    await patchOwnRecord(key, mine.id, patch);
    found.push(mine.number);
  }
  return found.length
    ? finish(0, "cancelled", [`CANCELLED ${ch.label} #${num}: flagged ${found.join(", ")}`], { order: `${ch.label} #${num}`, flagged: found })
    : finish(2, "not-found", [`${ch.label} #${num} was cancelled, but it isn't in the app (or was already flagged). Nothing written.`], { order: `${ch.label} #${num}` });
}

/* ---------------- Rockin' Wood drop ships ---------------- */

// Rockin' Wood (Tye) emails each of her Amazon/Etsy/website orders to
// info@ethicawood.com, and a Zapier zap hands the email to
// api/rockin-order.js, which reads it and calls this. Same pair the hand-
// entered ones were: a blind drop-ship sales order at her price per SF and
// its work order, under the Rockin Wood customer, numbered like any order.
// One of her boxes is 10 planks of 1/4 x 7 x 55 S3S, 26.74 SF.
export const ROCKIN = {
  customerId: "ws64snq",
  sfPerPlank: 2.674,
  // She bills her boxes as 26 SF, so we charge per 2.6 SF a plank.
  billedSfPerPlank: 2.6,
  planksPerBox: 10,
  shipBoxHolds: 36,
  natural: { productId: "v5u6ojl", price: 4.5, name: "1/4 x 7 x 55 S3S Natural" },
  brushed: { productId: "s3s755b", price: 5.5, name: "1/4 x 7 x 55 S3S Brushed" },
};

// order: { emailId, receivedAt, subject, planks, finish ("natural" or
// "brushed"), marketplace ("Amazon 111-..." or "Etsy #..." or ""), shipTo
// {name, company, address, address2, city, state, zip, phone}, note,
// labels [{labelUrl, trackingNumber, carrier}] }
export async function enterRockinOrder(order, { dryRun = false } = {}) {
  if (!SB_URL || !SB_KEY) throw new Error("no Supabase settings");
  const emailId = String(order.emailId || "").trim();
  if (!emailId) throw new Error("emailId is missing");
  const ref = `rockin:${emailId}`;
  const planks = Math.round(Number(order.planks) || 0);
  const kind = norm(order.finish) === "brushed" ? ROCKIN.brushed : ROCKIN.natural;
  const s = order.shipTo || {};
  const received = new Date(order.receivedAt || Date.now());
  const label = `Rockin' Wood email "${short(String(order.subject || "").trim() || "order", 60)}"`;

  // Anything we can't be sure of goes to Ero instead of the board.
  if (!(planks > 0)) return finish(3, "held", [`HELD: ${label} doesn't say how many planks.`], { order: label });
  if (!s.name || !s.address || !s.city || !s.zip) return finish(3, "held", [`HELD: ${label} has no full ship-to address.`], { order: label });

  const [soRow, woRow, qRow, custRow] = await Promise.all([KEY.salesOrders, KEY.workOrders, KEY.quotes, KEY.customers].map(readRow));
  const salesOrders = soRow.value, workOrders = woRow.value;
  const already = salesOrders.find((r) => r?.sourceRef === ref);
  if (already) return finish(2, "already-entered", [`ALREADY IN THE APP: ${label} is ${already.number}. Nothing written.`], { order: label, salesOrder: already.number });
  // Entered by hand already? Same marketplace order number, or the same
  // buyer on a Rockin' Wood order in the last two weeks.
  const mk = String(order.marketplace || "").replace(/^(amazon|etsy)\s*#?\s*/i, "").trim();
  const recent = [...salesOrders, ...workOrders].filter((r) => r && r.customerId === ROCKIN.customerId);
  const byMk = mk.length >= 6 ? recent.filter((r) => [r.customerPO, r.notes].join(" ").includes(mk)) : [];
  if (byMk.length) return finish(2, "already-entered", [`ALREADY IN THE APP: ${order.marketplace} is on ${byMk.map((r) => r.number).join(", ")}. Nothing written.`], { order: label, matches: byMk.map((r) => r.number) });
  const cutoff = new Date(received.getTime() - 14 * 86400000).toLocaleDateString("en-CA");
  const nameKey = norm(s.name);
  const byName = recent.filter((r) => String(r.date || "") >= cutoff && norm(r.shipTo?.name) === nameKey);
  if (byName.length) return finish(3, "held", [`HELD: ${label} ships to ${s.name}, who is already on ${byName.map((r) => r.number).join(", ")} from the last two weeks. Check whether it's the same order.`], { order: label, matches: byName.map((r) => r.number) });

  const customer = custRow.value.find((c) => c?.id === ROCKIN.customerId);
  if (!customer) throw new Error("the Rockin Wood customer isn't in the customer list");

  const qtySF = round(planks * ROCKIN.sfPerPlank, 2);
  const billedSF = round(planks * ROCKIN.billedSfPerPlank, 2);
  const theirBoxes = planks / ROCKIN.planksPerBox;
  const ourBoxes = Math.ceil(planks / ROCKIN.shipBoxHolds);
  const sfText = fmtNum(billedSF);
  const total = round(billedSF * kind.price, 2);
  const date = received.toLocaleDateString("en-CA");
  const dateText = received.toLocaleDateString("en-US", { month: "short", day: "numeric" });
  const shipTo = {
    name: String(s.name), company: String(s.company || ""), address: String(s.address), address2: String(s.address2 || ""),
    city: String(s.city), state: String(s.state || ""), zip: String(s.zip), country: "USA", phone: String(s.phone || ""),
  };
  const labels = (Array.isArray(order.labels) ? order.labels : []).filter((l) => l?.labelUrl);
  const packs = ourBoxes === 1 ? "1 box" : `${ourBoxes} boxes, ${ROCKIN.shipBoxHolds} to a box`;
  const boxesText = Number.isInteger(theirBoxes) ? `${theirBoxes} of her boxes, ` : "";

  let base = freeBase([salesOrders, workOrders, qRow.value]);
  const so = {
    id: uid(), number: `SO-${base}`, customerId: customer.id, status: "converted", brand: "ethica", date,
    lines: [{ id: uid(), productId: kind.productId, desc: "", qtySF: billedSF, displayUnit: "sf", unitPrice: kind.price.toFixed(2),
      note: `${boxesText}${planks} planks, ${sfText} SF at ${money(kind.price)}/SF incl. packaging. ${kind.name}` }],
    notes: [
      `Rockin' Wood drop ship${order.marketplace ? `, ${order.marketplace}` : ""}, emailed by Tye ${dateText} (${label}).`,
      `${planks} planks, ${sfText} SF at ${money(kind.price)}/SF incl. packaging = ${money(total)}. Payment due before it ships.`,
      labels.length ? `Her shipping label is on the work order.` : `No shipping label came with the email.`,
      `Ship to ${shipToText(shipTo)}.`,
      order.note ? `Her note: ${order.note}` : "",
      `Entered automatically by Claude from her email.`,
    ].filter(Boolean).join("\n"),
    terms: "", shipTo, paidVia: "", quoteId: "", shipVia: "", dropShip: true, shipDate: "", blindShip: true,
    customerPO: order.marketplace || "", readyByDate: "", workOrderId: "", shippingCost: "", paymentStatus: "Unpaid",
    depositRequired: "", sourceRef: ref,
  };
  const wo = {
    id: uid(), number: `WO-${base}`, customerId: customer.id, customerName: customer.company, status: "not_started",
    date, createdAt: new Date().toISOString(), brand: "ethica",
    title: `${surname(s.name) || "Drop ship"} · Rockin' Wood drop ship · ${planks} planks (${packs}) ${kind.name.replace(" x 55", "")}`,
    lines: [{ id: uid(), productId: kind.productId, desc: "", qtySF, displayUnit: "plank", done: false,
      note: `${planks} planks (${fmtNum(Math.round(qtySF))} SF), ${kind.name}. Packs in ${packs}.`,
      steps: { ...defaultSteps(), sorting: true, chop: true, metal: true, rip: true, resaw: true, plane: true, brush: kind === ROCKIN.brushed, pack: true, ship: true } }],
    notes: [
      "Packing list into box. Blind ship, no Ethica branding.",
      labels.length ? "Use Rockin' Wood's shipping label (Shipping panel)." : "No label from Rockin' Wood yet.",
      order.note ? `Her note: ${order.note}` : "",
    ].filter(Boolean).join(" "),
    shipTo, shipVia: "", dropShip: true, shipDate: "", blindShip: true, readyByDate: "", assignees: [],
    customerPO: order.marketplace || "", salesOrderId: so.id, sourceRef: ref,
    ...(labels.length ? { shipments: labels.map((l, i) => ({
      id: uid(), via: "manual", carrier: l.carrier || "fedex", trackingNumber: l.trackingNumber || "", status: "UNKNOWN",
      note: `Rockin' Wood label${labels.length > 1 ? `, ${i + 1} of ${labels.length}` : ""}`, labels: [{ labelUrl: l.labelUrl }],
      createdAt: new Date().toISOString() })) } : {}),
  };
  so.workOrderId = wo.id;

  const summary = [
    `  Sales order ${so.number} (GNWS Office): Unpaid, ${money(total)}`,
    `  Work order ${wo.number} (GNWS Ops): "${wo.title}"`,
    `  Ship to ${shipToText(shipTo)}${labels.length ? ` · ${labels.length} label${labels.length > 1 ? "s" : ""} attached` : " · no label"}`,
  ];
  if (dryRun) return finish(0, "dry-run", [`DRY RUN, nothing written. ${label} would go in as:`, ...summary], { order: label, salesOrder: so, workOrder: wo });

  const ownIds = [so.id, wo.id];
  const sameOrder = (r) => r && r.sourceRef === ref && !ownIds.includes(r.id);
  const clash = (b) => (r) => takenFor(b, ownIds)(r) || sameOrder(r);
  for (let attempt = 1; ; attempt++) {
    try { await addRecord(KEY.salesOrders, so, { isTaken: clash(base) }); break; } catch (e) {
      if (!(e instanceof NumberTaken)) throw e;
      if ((await readRow(KEY.salesOrders)).value.some(sameOrder)) return finish(2, "already-entered", [`ALREADY IN THE APP: ${label} was entered a moment ago. Nothing written.`], { order: label });
      if (attempt >= 3) throw e;
      base = await freshBase(); so.number = `SO-${base}`; wo.number = `WO-${base}`;
    }
  }
  for (let attempt = 1; ; attempt++) {
    try { await addRecord(KEY.workOrders, wo, { isTaken: clash(base) }); break; } catch (e) {
      if (!(e instanceof NumberTaken)) throw e;
      if (attempt >= 3) throw e;
      base = await freshBase(); wo.number = `WO-${base}`; so.number = `SO-${base}`;
      await patchOwnRecord(KEY.salesOrders, so.id, { number: so.number });
    }
  }
  await addRecord(KEY.woHistory, {
    id: uid(), woId: wo.id, woNumber: wo.number, at: new Date().toISOString(), by: "Claude", field: "created",
    label: `Created the work order automatically from ${label} (sales order ${so.number})`,
  }, { atEnd: true });

  return finish(0, "entered", [`ENTERED ${label}`, ...summary], { order: label, salesOrder: so.number, workOrder: wo.number, title: wo.title, total });
}

// Tye sometimes sends just the shipping label for an order already in the
// app (subject "Jule", "erin"). The label goes on that order's work order:
// the most recent unshipped Rockin' Wood one shipping to that name.
export async function attachRockinLabels({ emailId, shipToName, labels }) {
  const list = (Array.isArray(labels) ? labels : []).filter((l) => l?.labelUrl);
  if (!list.length) return finish(3, "held", ["HELD: a label-only email from Rockin' Wood had no label I could read."]);
  const key = norm(shipToName).split(" ").filter(Boolean);
  const { value } = await readRow(KEY.workOrders);
  const matches = value.filter((w) => w && w.customerId === ROCKIN.customerId && w.status !== "shipped" && !w.archived
    && key.length && key.every((k) => norm(w.shipTo?.name).includes(k)));
  if (matches.length !== 1) {
    return finish(3, "held", [`HELD: Rockin' Wood sent a label for "${shipToName}", but ${matches.length ? `${matches.length} open work orders match (${matches.map((w) => w.number).join(", ")})` : "no open work order ships to that name"}. Add it on the right work order by hand.`]);
  }
  const wo = matches[0];
  const ref = `rockin-label:${emailId}`;
  if ((wo.shipments || []).some((s) => s.sourceRef === ref)) return finish(2, "already-entered", [`ALREADY IN THE APP: that label is already on ${wo.number}.`], { workOrder: wo.number });
  const added = list.map((l, i) => ({
    id: uid(), via: "manual", carrier: l.carrier || "fedex", trackingNumber: l.trackingNumber || "", status: "UNKNOWN",
    note: `Rockin' Wood label${list.length > 1 ? `, ${i + 1} of ${list.length}` : ""}`, labels: [{ labelUrl: l.labelUrl }],
    createdAt: new Date().toISOString(), sourceRef: ref,
  }));
  await patchOwnRecord(KEY.workOrders, wo.id, { shipments: [...(wo.shipments || []), ...added] });
  return finish(0, "label-added", [`LABEL ADDED to ${wo.number} (${wo.shipTo?.name}).`], { workOrder: wo.number });
}

// Command line: same output as always (the scheduled checks read the
// RESULT line), only when this file is run directly, not imported.
async function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run");
  const file = args.find((a) => !a.startsWith("--"));
  if (!file) throw new Error("usage: node scripts/order-intake/enter-order.mjs <order.json> [--dry-run]");
  const { code, lines, ...result } = await enterOrder(JSON.parse(fs.readFileSync(file, "utf8")), { dryRun });
  for (const line of lines) console.log(line);
  console.log(`RESULT ${JSON.stringify(result)}`);
  process.exitCode = code;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((e) => {
    console.error(`ERROR: ${e.message}`);
    console.log(`RESULT ${JSON.stringify({ status: "error", message: e.message })}`);
    process.exitCode = 1;
  });
}
