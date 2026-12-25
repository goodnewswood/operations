/* The customer's own page talks only to this. A link's token opens one
   customer: this sends their orders as customerView (src/customerPortal.js)
   builds them, with no prices or internal notes. It's read-only; nothing
   the page does changes anything. */

import { validToken, canHavePortal, customerView } from "../src/customerPortal.js";
import { sbAuth } from "../scripts/sb-auth.mjs";

const SB_URL = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
const SB_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.VITE_SUPABASE_ANON_KEY;
// Logged in as GNWS Automations (scripts/sb-auth.mjs).

async function read(table, key) {
  const res = await fetch(`${SB_URL}/rest/v1/${table}?key=eq.${encodeURIComponent(key)}&select=value`, { headers: await sbAuth() });
  if (!res.ok) throw new Error(`reading ${key}: HTTP ${res.status}`);
  let v = (await res.json())[0]?.value ?? null;
  if (typeof v === "string") v = JSON.parse(v);
  return v;
}
const list = async (key) => { const v = await read("kv", key); return Array.isArray(v) ? v : []; };
const json = (body, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

export async function GET(req) {
  const token = new URL(req.url).searchParams.get("t") || "";
  if (!validToken(token)) return json({ error: "This link isn't valid." }, 404);
  try {
    const customers = await list("gnws-shared-customers-v1");
    const customer = customers.find((c) => c?.portalLink?.token === token);
    if (!customer || !canHavePortal(customer)) return json({ error: "This link isn't valid." }, 404);
    if (!customer.portalLink.active) return json({ error: "This link has been turned off. Ask us for a new one." }, 410);
    const [workOrders, products, shop] = await Promise.all([
      list("gnws-shared-workorders-v1"), list("gnws-shared-products-v1"), read("pur_settings", "shop").catch(() => null),
    ]);
    return json({ view: customerView(customer, workOrders, products, shop || {}) });
  } catch (e) {
    return json({ error: e.message || "Something went wrong" }, 500);
  }
}
