/* The driver's page for an outbound load talks only to this. A link's token
   opens one work order: GET sends the driver's view of it (no prices, no
   internal notes), POST saves what the driver records there onto the order
   as wo.delivery, plus a line in the order's history.

   Saves change only that one order's delivery field and only land if the
   orders row hasn't moved since it was read, so they can't undo an edit
   someone made in the app a moment earlier. The app merges field by field
   on its side, so its saves keep the driver's too. */

import { validToken, deliveryView } from "../src/delivery.js";
import { sbAuth } from "../scripts/sb-auth.mjs";

const SB_URL = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
const SB_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.VITE_SUPABASE_ANON_KEY;
const KEYS = {
  workOrders: "gnws-shared-workorders-v1",
  customers: "gnws-shared-customers-v1",
  products: "gnws-shared-products-v1",
  history: "gnws-shared-wohistory-v1",
};
// Photos and signatures go in the bucket the app already uses for pictures, in their own folder.
const BUCKET = "wo-photos";
// Logged in as GNWS Automations (scripts/sb-auth.mjs).

async function readRow(table, key) {
  const res = await fetch(`${SB_URL}/rest/v1/${table}?key=eq.${encodeURIComponent(key)}&select=value,updated_at`, { headers: await sbAuth() });
  if (!res.ok) throw new Error(`reading ${key}: HTTP ${res.status}`);
  const rows = await res.json();
  if (!rows[0]) return { value: null, at: null };
  let v = rows[0].value;
  if (typeof v === "string") v = JSON.parse(v);
  return { value: v, at: rows[0].updated_at };
}
const readList = async (key) => {
  const { value } = await readRow("kv", key);
  return Array.isArray(value) ? value : [];
};

// Change one list, but only if nobody saved it since we read it. On a
// clash, read again and redo the change, a few times.
async function changeList(key, fn) {
  for (let i = 0; i < 5; i++) {
    const { value, at } = await readRow("kv", key);
    const list = Array.isArray(value) ? value : [];
    const next = fn(list);
    if (!next) return null;
    const now = new Date().toISOString();
    const res = await fetch(`${SB_URL}/rest/v1/kv?key=eq.${encodeURIComponent(key)}&updated_at=eq.${encodeURIComponent(at)}`, {
      method: "PATCH",
      headers: { ...(await sbAuth()), "Content-Type": "application/json", Prefer: "return=representation" },
      body: JSON.stringify({ value: JSON.stringify(next), updated_at: now }),
    });
    if (!res.ok) throw new Error(`saving ${key}: HTTP ${res.status}`);
    const rows = await res.json();
    if (rows.length) return next;
    await new Promise((r) => setTimeout(r, 150 + Math.random() * 300));
  }
  throw new Error("The office app was saving at the same moment. Try again.");
}

async function setting(key) {
  try {
    const { value } = await readRow("pur_settings", key);
    return value || {};
  } catch { return {}; }
}

async function upload(token, kind, dataUrl) {
  const m = /^data:(image\/(jpeg|png));base64,(.+)$/.exec(String(dataUrl || ""));
  if (!m) throw new Error("Not an image");
  const buf = Buffer.from(m[3], "base64");
  if (buf.length > 6 * 1024 * 1024) throw new Error("Image too big");
  const path = `delivery/${token.slice(0, 8)}/${kind}-${crypto.randomUUID()}.${m[2] === "png" ? "png" : "jpg"}`;
  const res = await fetch(`${SB_URL}/storage/v1/object/${BUCKET}/${path}`, {
    method: "POST",
    headers: { ...(await sbAuth()), "Content-Type": m[1], "Cache-Control": "max-age=31536000" },
    body: buf,
  });
  if (!res.ok) throw new Error(`Couldn't save the picture (HTTP ${res.status})`);
  return `${SB_URL}/storage/v1/object/public/${BUCKET}/${path}`;
}

const findOrder = (list, token) => list.find((w) => w?.driverLink?.token === token);
const json = (body, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
const clock = (iso) => new Date(iso).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: "America/Los_Angeles" });

async function open(token) {
  if (!validToken(token)) return { error: json({ error: "This link isn't valid." }, 404) };
  const wo = findOrder(await readList(KEYS.workOrders), token);
  if (!wo) return { error: json({ error: "This link isn't valid." }, 404) };
  if (!wo.driverLink.active) return { error: json({ error: "This link has been turned off. Call the office for a new one." }, 410) };
  return { wo };
}

async function view(wo) {
  const [customers, products, shop, truck] = await Promise.all([readList(KEYS.customers), readList(KEYS.products), setting("shop"), setting("truck")]);
  const customer = customers.find((c) => c.id === wo.customerId);
  return deliveryView(wo, customer, products, shop, wo.driverLink, truck);
}

export async function GET(req) {
  const token = new URL(req.url).searchParams.get("t") || "";
  try {
    const { wo, error } = await open(token);
    if (error) return error;
    return json({ view: await view(wo), progress: wo.delivery || {} });
  } catch (e) {
    return json({ error: e.message || "Something went wrong" }, 500);
  }
}

export async function POST(req) {
  const token = new URL(req.url).searchParams.get("t") || "";
  try {
    const { wo, error } = await open(token);
    if (error) return error;
    const body = await req.json().catch(() => ({}));
    const now = new Date().toISOString();

    // Upload first, so the order is only touched once the picture is safe.
    let url = null;
    if (body.action === "photo") url = await upload(token, "load", body.data);
    if (body.action === "sign") url = await upload(token, "signature", body.data);

    let said = "";
    const apply = (cur) => {
      const d = { ...cur };
      switch (body.action) {
        case "eta": {
          const at = Date.parse(body.arriveAt);
          d.leftAt = d.leftAt || now;
          d.eta = Number.isFinite(at) ? new Date(at).toISOString() : null;
          d.textedAt = now;
          said = d.eta ? `Driver texted the ETA: about ${clock(d.eta)}` : "Driver texted that he's on his way";
          break;
        }
        case "photo":
          d.photos = [...(d.photos || []), { url, at: now }];
          said = "Driver added a delivery photo";
          break;
        case "unphoto":
          d.photos = (d.photos || []).filter((p) => p.url !== body.url);
          break;
        case "signer":
          d.signer = String(body.signer || "").slice(0, 120);
          break;
        case "sign":
          d.sig = url;
          d.signedAt = now;
          if ("signer" in body) d.signer = String(body.signer || "").slice(0, 120);
          said = `Signed for by ${d.signer || "the receiver"}`;
          break;
        case "unsign":
          d.sig = null;
          d.signedAt = null;
          break;
        case "note":
          d.driverNote = String(body.note || "").slice(0, 1000);
          break;
        case "delivered":
          if (body.done) { d.deliveredAt = d.deliveredAt || now; said = "Driver marked it delivered"; }
          else { d.deliveredAt = null; said = "Driver reopened the delivery"; }
          break;
        default:
          return null;
      }
      d.updatedAt = now;
      return d;
    };

    let delivery = null;
    const saved = await changeList(KEYS.workOrders, (list) => {
      const i = list.findIndex((w) => w?.id === wo.id);
      if (i < 0) return null;
      delivery = apply(list[i].delivery || {});
      if (!delivery) return null;
      const next = [...list];
      next[i] = { ...list[i], delivery };
      return next;
    });
    if (!saved) return json({ error: "Unknown action" }, 400);

    // A line in the order's history, so the office sees what happened and when.
    if (said) {
      await changeList(KEYS.history, (list) => [
        { id: crypto.randomUUID().slice(0, 8), woId: wo.id, woNumber: wo.number || "", at: now, by: "Driver", field: "delivery", label: said },
        ...list,
      ]).catch(() => {});
    }
    return json({ progress: delivery, url });
  } catch (e) {
    return json({ error: e.message || "Something went wrong" }, 500);
  }
}
