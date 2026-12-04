/* Stock checks shared by the app and the morning Slack alert
   (api/stock-alerts.js), so both say the same thing.

   Paint is the tricky one. Paint on hand is counted in gallons, but what
   matters is whether there's enough left after the open orders that still
   need painting. So every open work order line with an unfinished Paint
   step adds up how many gallons it will use, and that's taken off what's on
   the shelf before it's compared with the reorder point. */

// Orders still being worked. Packed and shipped ones are already painted.
export const OPEN_STATUSES = ["not_started", "sorting", "milling"];

// Extra paint for spray loss, drips and test boards.
export const PAINT_WASTE = 0.15;
// Square feet a gallon covers when the paint product doesn't say.
export const DEFAULT_SF_PER_GALLON = 250;

export const PAINT_CODES = { WHT: "White", BLK: "Black", BLU: "Blue", GRY: "Gray", RED: "Red", TAN: "Tan", UMB: "Umber", BRN: "Brown" };

// Which shelf paint makes each color, by the paint's SKU. Used when the
// product being painted doesn't name its own paint (paintProductId).
export const PAINT_SKU_FOR_COLOR = {
  White: "GS-WHITE",
  Black: "GS-BLACK",
  Gray: "GS-GRIZZLE",
  Red: "GS-FIRED",
  Tan: "GS-CARAMEL",
  Umber: "GS-TABUNOKI",
  Blue: "GS-SILKEN",
};

// Paint color: the line's own setting, then the SKU's finish code, then a
// color named in the product, line or order title ("S3S Sample - White").
export function linePaintColor(line, product, wo) {
  if ((line.paintColor || "").trim()) return line.paintColor.trim();
  const m = /-(WHT|BLK|BLU|GRY|RED|TAN|UMB|BRN)\b/i.exec(product?.sku || "");
  if (m) return PAINT_CODES[m[1].toUpperCase()];
  const text = `${product?.name || ""} ${line.desc || ""} ${line.note || ""} ${wo?.title || ""}`.toLowerCase();
  const hit = [["white", "White"], ["black", "Black"], ["blue", "Blue"], ["grey", "Gray"], ["gray", "Gray"], ["red", "Red"], ["tan", "Tan"], ["umber", "Umber"], ["sienna", "Brown"], ["brown", "Brown"]]
    .find(([word]) => new RegExp(`\\b${word}\\b`).test(text));
  return hit ? hit[1] : "";
}

// The shelf paint a line uses: the product's own paint first, then the
// color table above. Null when nobody has said which paint it is.
export function paintProductFor(line, product, wo, products) {
  if (product?.paintProductId) {
    const p = products.find((x) => x.id === product.paintProductId);
    if (p) return p;
  }
  const color = linePaintColor(line, product, wo);
  const sku = PAINT_SKU_FOR_COLOR[color];
  return sku ? products.find((x) => x.sku === sku && x.category === "paint") || null : null;
}

// Painted area of one piece: the face plus both edges, since that's what
// shows once it's up. Falls back to the face alone when the size isn't
// filled in.
export function paintSFPerPiece(product) {
  const w = Number(product?.widthIn), t = Number(product?.thickness), l = Number(product?.lengthIn);
  if (w > 0 && t > 0 && l > 0) return ((w + 2 * t) * l) / 144;
  return Number(product?.sfPerBoard) || Number(product?.sfPerPlank) || 0;
}

const sfPerPiece = (p) => Number(p?.sfPerBoard) || Number(p?.sfPerPlank) || 0;

// Gallons one work order line still needs, or null when it isn't painted.
export function linePaintNeed(line, wo, products) {
  if (!line?.steps?.paint || line.stepsDone?.paint || line.done || !line.productId) return null;
  const product = products.find((x) => x.id === line.productId);
  if (!product) return null;
  const per = sfPerPiece(product);
  const pieces = per > 0 ? (Number(line.qtySF) || 0) / per : 0;
  const paint = paintProductFor(line, product, wo, products);
  const coats = Number(product.paintCoats) > 0 ? Number(product.paintCoats) : 1;
  const sf = pieces * paintSFPerPiece(product) * coats * (1 + PAINT_WASTE);
  const sfPerGal = Number(paint?.sfPerGallon) > 0 ? Number(paint.sfPerGallon) : DEFAULT_SF_PER_GALLON;
  return {
    wo, line, product, paint,
    color: linePaintColor(line, product, wo),
    pieces: Math.round(pieces),
    sf, gallons: sf / sfPerGal, coats,
  };
}

// Every open line's paint need.
export function paintNeeds(workOrders, products) {
  return (workOrders || [])
    .filter((w) => OPEN_STATUSES.includes(w.status))
    .flatMap((w) => (w.lines || []).map((l) => linePaintNeed(l, w, products)).filter(Boolean));
}

// Per paint: on hand, what open orders need, what's left after them, and
// whether that's at or under the reorder point (or below zero, which
// means an order can't be finished). Lines whose paint isn't known are
// returned separately so they can be flagged instead of silently skipped.
export function paintStatus(workOrders, products) {
  const needs = paintNeeds(workOrders, products);
  const rows = (products || []).filter((p) => p.category === "paint" && !p.archived).map((paint) => {
    const uses = needs.filter((n) => n.paint?.id === paint.id);
    const need = uses.reduce((a, n) => a + n.gallons, 0);
    const onHand = Number(paint.onHand) || 0;
    const left = onHand - need;
    const reorderAt = Number(paint.reorderPoint) || 0;
    return {
      paint, onHand, need, left, reorderAt, uses,
      short: left < 0,
      low: left < 0 || (reorderAt > 0 && left <= reorderAt),
    };
  });
  const unknown = needs.filter((n) => !n.paint);
  return { rows, unknown, needs };
}

// Anything to tell the crew about: paint that's short or low after open
// orders, plus every other product at or under its reorder point.
export function lowStock(workOrders, products) {
  const { rows, unknown } = paintStatus(workOrders, products);
  const paint = rows.filter((r) => r.low);
  const other = (products || [])
    .filter((p) => p.category !== "paint" && !p.archived && Number(p.reorderPoint) > 0 && (Number(p.onHand) || 0) <= Number(p.reorderPoint))
    .map((p) => ({ product: p, onHand: Number(p.onHand) || 0, reorderAt: Number(p.reorderPoint) }));
  return { paint, other, unknown };
}

const gal = (n) => {
  const r = Math.round(n * 10) / 10;
  return `${r} gal`;
};

// The Slack message. Plain text so it reads the same everywhere.
export function lowStockMessage({ paint, other, unknown }) {
  if (!paint.length && !other.length && !unknown.length) return "";
  const out = ["*GNWS stock check*"];
  if (paint.length) {
    out.push("", "*Paint*");
    paint.forEach((r) => {
      const name = r.paint.name.replace(/^Graphene Stone\s*[^\w]*\s*/i, "");
      const why = r.short
        ? `SHORT for open orders: need ${gal(r.need)}, have ${gal(r.onHand)}`
        : `${gal(r.left)} left after open orders${r.need > 0 ? ` (${gal(r.need)} committed)` : ""}, reorder at ${gal(r.reorderAt)}`;
      out.push(`- ${name} (${r.paint.sku}): ${why}`);
    });
  }
  if (other.length) {
    out.push("", "*At or under reorder point*");
    other.forEach((r) => out.push(`- ${r.product.sku} ${r.product.name}: ${r.onHand} on hand, reorder at ${r.reorderAt}`));
  }
  if (unknown.length) {
    out.push("", "*Painted lines with no paint picked*");
    unknown.forEach((n) => out.push(`- ${n.wo.number}: ${n.product.sku}${n.color ? ` (${n.color})` : ""}`));
  }
  out.push("", "https://gnws.vercel.app");
  return out.join("\n");
}
