/* Rockin' Wood order emails: POST /api/rockin-order

   Tye at Rockin' Wood emails each of her drop-ship orders to
   info@ethicawood.com (a ship-to address, a plank count, often her
   shipping label attached). A Zapier zap on that inbox posts every email
   from her here. Claude reads the email and its attachments, then:
   - a new order goes in as a sales order and work order through
     enterRockinOrder() (scripts/order-intake/enter-order.mjs), her label
     saved on the work order's Shipping panel;
   - a label sent on its own goes on the open work order it's for;
   - anything else (a question, a thank-you, an order we can't be sure
     of) is left alone and flagged.
   Each outcome is posted to Slack through ORDER_ALERT_HOOK_URL (or the
   stock alert hook) when one is set.

   Auth: the zap sends ROCKIN_HOOK_KEY as ?key= (Zapier's calls don't come
   from the app's own site, so fromTheApp can't be used). No key set means
   every call is refused. Only emails from Tye's address are read.
   Retries are safe: an email already entered is answered "already in". */

import { enterRockinOrder, attachRockinLabels, ROCKIN } from "../scripts/order-intake/enter-order.mjs";
import { sbAuth } from "../scripts/sb-auth.mjs";

const SENDERS = ["rusticwoodlover@gmail.com"];
const SB_URL = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
const SB_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.VITE_SUPABASE_ANON_KEY;
const MAX_FILE = 8 * 1024 * 1024;

// Zapier sends attachments as file URLs; a field can hold one URL or
// several separated by commas.
function attachmentUrls(body) {
  const raw = [body.attachments, body.attachment, body.attachment_1, body.attachment_2].flat().filter(Boolean);
  return [...new Set(raw.flatMap((a) => (typeof a === "string" ? a.split(/[,\s]+/) : [a?.url || a?.file || ""]))
    .map((u) => String(u).trim()).filter((u) => /^https:\/\//.test(u)))].slice(0, 4);
}

async function download(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`attachment download HTTP ${r.status}`);
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length > MAX_FILE) throw new Error("attachment too big");
  let type = (r.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  if (buf.subarray(0, 4).toString() === "%PDF") type = "application/pdf";
  else if (buf[0] === 0x89 && buf[1] === 0x50) type = "image/png";
  else if (buf[0] === 0xff && buf[1] === 0xd8) type = "image/jpeg";
  return { buf, type, url };
}

// Labels live in the same public bucket as work order photos.
async function saveLabel(file) {
  const ext = file.type === "application/pdf" ? "pdf" : file.type === "image/png" ? "png" : "jpg";
  const path = `labels/${new Date().toISOString().slice(0, 7)}/${crypto.randomUUID()}.${ext}`;
  const r = await fetch(`${SB_URL}/storage/v1/object/wo-photos/${path}`, {
    method: "POST",
    headers: { ...(await sbAuth()), "Content-Type": file.type, "Cache-Control": "31536000" },
    body: file.buf,
  });
  if (!r.ok) throw new Error(`saving the label: HTTP ${r.status} ${await r.text()}`);
  return `${SB_URL}/storage/v1/object/public/wo-photos/${path}`;
}

// The bucket only takes PDFs once Ero allows that type on it. Until then
// (or if saving fails) the label links to the copy Zapier made of the
// attachment, so the crew can still print it.
async function keepLabel(file) {
  try { return await saveLabel(file); } catch (e) {
    console.error(`[rockin-order] label not saved to storage, using the Zapier copy: ${e.message}`);
    return file.url;
  }
}

async function readEmail({ subject, text, files }) {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new Error("ANTHROPIC_API_KEY is not set");
  const prompt = `This email is from Rockin' Wood, a reseller. She emails us each order one of her customers placed (on Amazon, Etsy or her website) so we ship it straight to them. She sells 1/4 x 7 x 55 inch reclaimed redwood S3S planks in boxes of ${ROCKIN.planksPerBox} planks (about 26.7 square feet a box). Attachments, in order, are numbered from 0.
Respond with ONLY valid JSON, no markdown, exactly this shape:
{"kind": "order" | "label" | "other", "reason": string, "planks": number, "boxes": number, "squareFeet": number, "finish": "natural" | "brushed", "marketplace": string, "shipTo": {"name": string, "company": string, "address": string, "address2": string, "city": string, "state": string, "zip": string, "phone": string}, "note": string, "labels": [{"attachment": number, "carrier": "fedex" | "ups" | "usps" | "", "trackingNumber": string}]}
"kind" is "order" when this email places a new order with a ship-to address. It is "label" when it only sends a shipping label (or a few words and a label) for an order, with no quantity. Otherwise "other" (a question, a change to an earlier order, a cancellation, anything unclear), and say what it is in "reason".
Quantity: fill whichever the email states. "boards" and "planks" are the same thing. Use 0 for what it doesn't state. Never guess.
"finish" is "brushed" only when the email says brushed, otherwise "natural".
"marketplace" is her customer's order number with the store, like "Amazon 111-1234567-1234567" or "Etsy #4256694741", or "". An Amazon product code (ASIN, like B0BCJ1XPN1) or a tracking number is not an order number.
"shipTo" is where it ships: from the email text, or else from a packing slip or shipping label attachment. For a "label" email, "shipTo.name" is the name on the label. Use 2-letter US state codes. Use "" for anything not present.
"note" is anything else she asks for, in one short sentence, or "".
"labels" lists each attachment that is a shipping label, with the carrier and tracking number printed on it. A packing slip is not a label.`;
  const content = [];
  files.forEach((f) => {
    if (f.type === "application/pdf") content.push({ type: "document", source: { type: "base64", media_type: "application/pdf", data: f.buf.toString("base64") } });
    else if (/^image\/(png|jpeg|gif|webp)$/.test(f.type)) content.push({ type: "image", source: { type: "base64", media_type: f.type, data: f.buf.toString("base64") } });
  });
  content.push({ type: "text", text: `${prompt}\n\n---\nSubject: ${subject}\n\n${text}` });
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 1200, messages: [{ role: "user", content }] }),
  });
  const data = await r.json();
  if (!r.ok) throw new Error(data.error?.message || `Anthropic HTTP ${r.status}`);
  const out = (data.content || []).map((c) => c.text || "").join("").replace(/^```(?:json)?|```$/g, "").trim();
  return JSON.parse(out.slice(out.indexOf("{"), out.lastIndexOf("}") + 1));
}

async function alert(text) {
  const hook = (process.env.ORDER_ALERT_HOOK_URL || process.env.STOCK_ALERT_HOOK_URL || "").trim();
  if (!hook) return false;
  try { return (await fetch(hook, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text }) })).ok; } catch { return false; }
}

export async function POST(request) {
  const secret = (process.env.ROCKIN_HOOK_KEY || "").trim();
  if (!secret) return Response.json({ error: "hook key isn't configured" }, { status: 503 });
  const url = new URL(request.url);
  if ((url.searchParams.get("key") || request.headers.get("x-hook-key") || "").trim() !== secret) {
    return Response.json({ error: "not found" }, { status: 404 });
  }
  let body;
  try { body = await request.json(); } catch { return Response.json({ error: "body isn't JSON" }, { status: 400 }); }
  const dryRun = url.searchParams.has("dry");

  const from = String(body.from || "").toLowerCase();
  const emailId = String(body.messageId || body.id || "").trim();
  const subject = String(body.subject || "").trim();
  if (!SENDERS.some((s) => from.includes(s))) return Response.json({ status: "ignored", reason: `not from Rockin' Wood (${from || "no sender"})` });
  if (!emailId) return Response.json({ error: "messageId is missing" }, { status: 400 });

  try {
    const files = [];
    for (const u of attachmentUrls(body)) {
      try { files.push(await download(u)); } catch (e) { console.error(`[rockin-order] ${emailId}: ${e.message}`); }
    }
    const read = await readEmail({ subject, text: String(body.bodyPlain || body.body || ""), files });
    const labels = [];
    for (const l of Array.isArray(read.labels) ? read.labels : []) {
      const f = files[Number(l.attachment)];
      if (!f) continue;
      labels.push({ labelUrl: dryRun ? "(not saved in a dry run)" : await keepLabel(f), carrier: l.carrier || "", trackingNumber: String(l.trackingNumber || "").replace(/\s+/g, "") });
    }

    let result;
    if (read.kind === "order") {
      const planks = Number(read.planks) || Number(read.boxes) * ROCKIN.planksPerBox || Math.round((Number(read.squareFeet) || 0) / ROCKIN.sfPerPlank);
      result = await enterRockinOrder({
        emailId, receivedAt: body.date || new Date().toISOString(), subject, planks, finish: read.finish,
        marketplace: read.marketplace, shipTo: read.shipTo, note: read.note, labels,
      }, { dryRun });
      // Order already in (entered by hand, or an earlier run) but her label
      // isn't on it yet: put the label on its work order.
      if (!dryRun && result.status === "already-entered" && labels.length) {
        const added = await attachRockinLabels({ emailId, shipToName: read.shipTo?.name, labels });
        if (added.status === "label-added") result = { ...result, lines: [...result.lines, ...added.lines], labelAdded: added.workOrder };
      }
    } else if (read.kind === "label") {
      result = dryRun
        ? { code: 0, status: "dry-run", lines: [`DRY RUN: would add ${labels.length} label(s) for ${read.shipTo?.name || "?"}`] }
        : await attachRockinLabels({ emailId, shipToName: read.shipTo?.name, labels });
    } else {
      result = { code: 3, status: "held", lines: [`HELD: Rockin' Wood email "${subject}" isn't a new order: ${read.reason || "unclear"}. Check info@ethicawood.com.`] };
    }
    const { code, lines, ...rest } = result;
    console.log(`[rockin-order] ${emailId}: ${rest.status}\n${lines.join("\n")}`);
    if (!dryRun && rest.status !== "already-entered") await alert(lines.join("\n"));
    return Response.json({ ...rest, lines, read: dryRun ? read : undefined });
  } catch (e) {
    console.error(`[rockin-order] ${emailId}: ${e.message}`);
    await alert(`Rockin' Wood email "${subject}" couldn't be entered: ${e.message}`);
    return Response.json({ error: e.message }, { status: 500 });
  }
}

export async function GET() {
  return Response.json({ route: "Rockin' Wood order emails", keyConfigured: !!process.env.ROCKIN_HOOK_KEY });
}
