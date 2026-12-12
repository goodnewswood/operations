import { Phone, Truck, Package, Check, ExternalLink, AlertTriangle } from "lucide-react";
import { UnitTruck } from "./UnitTruck.jsx";
import { STAGES } from "./customerPortal.js";

/* What a customer sees from their private link: each of their orders, where
   it is in the shop, the units truck filling up as units get built, the
   dates, and once it ships the driver's ETA, delivery photos and tracking.
   Read-only. The app's preview shows the same thing. */

const C = {
  ink: "#221D19", paper: "#F6F3EC", panel: "#FFFFFF", redwood: "#7E2F21", kraft: "#E4DCCB",
  kraftDark: "#C9BDA3", moss: "#4A5D3A", mossLight: "#E3ECD8", faint: "#8A8172", warn: "#A65D21", warnLight: "#F6E7D6",
};
const MONO = "ui-monospace, SFMono-Regular, Menlo, monospace";
const card = { background: C.panel, border: `1px solid ${C.kraftDark}`, borderRadius: 10 };
const label = { fontFamily: MONO, fontSize: 11, letterSpacing: "0.1em", color: C.faint };
const day = (d) => {
  const t = new Date(/T/.test(d) ? d : `${d}T12:00:00`);
  return Number.isNaN(t.getTime()) ? "" : t.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" });
};
const clock = (iso) => new Date(iso).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
const digits = (p) => String(p || "").replace(/[^\d+]/g, "");

export function CustomerView({ view, preview }) {
  const none = view.open.length === 0 && view.shipped.length === 0;
  return (
    <div style={{ minHeight: "100%", background: C.paper, color: C.ink }}>
      <div style={{ maxWidth: 720, margin: "0 auto", padding: "20px 16px 40px" }} className="space-y-4">
        {preview && (
          <div style={{ background: C.warnLight, color: C.warn, borderRadius: 8, padding: "8px 12px", fontSize: 13 }} className="flex gap-2 items-start">
            <AlertTriangle size={14} style={{ flexShrink: 0, marginTop: 2 }} />
            <span><b>Preview.</b> This is what {view.company || "the customer"} sees from their link.</span>
          </div>
        )}
        <div className="flex items-center gap-3">
          <img src="/logos/gnws.png" alt="" style={{ height: 52, width: 52, flexShrink: 0 }} />
          <div style={{ minWidth: 0 }}>
            <div style={{ ...label, letterSpacing: "0.15em" }}>GOOD NEWS WOOD SALVATION</div>
            <h1 style={{ fontSize: 24, fontWeight: 800, lineHeight: 1.15 }}>{view.company ? `${view.company}'s orders` : "Your orders"}</h1>
          </div>
        </div>

        {none && <div style={{ ...card, padding: 20, textAlign: "center", color: C.faint }}>Nothing in the works right now.</div>}

        {view.open.length > 0 && <div style={{ ...label, marginTop: 8 }}>IN THE WORKS</div>}
        {view.open.map((o) => <Order key={o.id} o={o} />)}

        {view.shipped.length > 0 && <div style={{ ...label, marginTop: 16 }}>SHIPPED LATELY</div>}
        {view.shipped.map((o) => <Order key={o.id} o={o} />)}

        {view.contact?.phone && (
          <div style={{ ...card, padding: 16 }} className="flex items-center justify-between gap-3 flex-wrap">
            <div style={{ fontSize: 15 }}>Questions about an order?</div>
            <a href={`tel:${digits(view.contact.phone)}`} style={{ display: "inline-flex", alignItems: "center", gap: 8, borderRadius: 8, border: `1px solid ${C.kraftDark}`, background: C.paper, padding: "10px 14px", fontWeight: 600 }}>
              <Phone size={15} /> Call {view.contact.name || "us"} · {view.contact.phone}
            </a>
          </div>
        )}
      </div>
    </div>
  );
}

function Order({ o }) {
  const d = o.delivery;
  return (
    <div style={{ ...card, padding: 16 }} className="space-y-3">
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div>
          <div style={{ fontWeight: 800, fontSize: 18 }}>Order {o.number}</div>
          {o.po && <div style={{ fontSize: 13, color: C.faint }}>Your PO {o.po}</div>}
        </div>
        <span style={{ fontFamily: MONO, fontSize: 12, fontWeight: 700, padding: "3px 10px", borderRadius: 20, background: o.stage >= 4 ? C.mossLight : C.kraft, color: o.stage >= 4 ? C.moss : C.ink }}>
          {STAGES[o.stage]}
        </span>
      </div>

      {/* Where it is along the way */}
      <div className="flex items-center" aria-label={`Stage: ${STAGES[o.stage]}`}>
        {STAGES.map((s, i) => (
          <div key={s} className="flex items-center" style={{ flex: i ? 1 : "none" }}>
            {i > 0 && <div style={{ flex: 1, height: 3, background: i <= o.stage ? C.moss : C.kraft }} />}
            <div title={s} style={{ height: 14, width: 14, borderRadius: 7, flexShrink: 0, background: i <= o.stage ? C.moss : C.panel, border: `2px solid ${i <= o.stage ? C.moss : C.kraftDark}` }} />
          </div>
        ))}
      </div>
      <div className="flex justify-between" style={{ fontSize: 10, color: C.faint, fontFamily: MONO, marginTop: -6 }}>
        {STAGES.map((s, i) => <span key={s} style={{ fontWeight: i === o.stage ? 800 : 400, color: i === o.stage ? C.ink : C.faint }}>{s}</span>)}
      </div>

      {o.units && (
        <div>
          <UnitTruck cells={o.units.cells} height={56} maxWidth={560} />
          <div style={{ fontSize: 13, color: C.faint, marginTop: 4 }}>
            {Math.round(o.units.built * 10) / 10} of {o.units.planned} units built
          </div>
        </div>
      )}

      <div className="space-y-1">
        {o.lines.map((l, i) => (
          <div key={i} className="flex items-start gap-2" style={{ fontSize: 15 }}>
            <Package size={15} style={{ color: C.faint, marginTop: 3, flexShrink: 0 }} />
            <span style={{ flex: 1 }}>{l.name}{l.qty ? <span style={{ color: C.faint }}> · {l.qty}</span> : null}</span>
          </div>
        ))}
      </div>

      <div className="flex flex-wrap gap-x-5 gap-y-1" style={{ fontSize: 14 }}>
        {o.shippedAt ? <span><span style={{ color: C.faint }}>Shipped</span> {day(o.shippedAt)}</span>
          : (o.shipDate || o.readyBy) && <span><span style={{ color: C.faint }}>{o.shipDate ? "Ships" : "Ready by"}</span> {day(o.shipDate || o.readyBy)}</span>}
        {o.shipVia && <span><span style={{ color: C.faint }}>Via</span> {o.shipVia}</span>}
        {o.shipTo && <span><span style={{ color: C.faint }}>To</span> {o.shipTo}</span>}
      </div>

      {d && (
        <div style={{ background: d.deliveredAt ? C.mossLight : C.warnLight, color: d.deliveredAt ? C.moss : C.warn, borderRadius: 8, padding: "10px 12px", fontSize: 14 }}>
          {d.deliveredAt ? (
            <div className="flex items-center gap-2" style={{ fontWeight: 700 }}><Check size={15} /> Delivered {day(d.deliveredAt)} at {clock(d.deliveredAt)}{d.receivedBy ? `, received by ${d.receivedBy}` : ""}</div>
          ) : (
            <div className="flex items-center gap-2" style={{ fontWeight: 700 }}><Truck size={15} /> On the way{d.eta ? `, arriving about ${clock(d.eta)}` : ""}</div>
          )}
          {d.photos.length > 0 && (
            <div className="flex flex-wrap gap-2" style={{ marginTop: 8 }}>
              {d.photos.map((u, i) => <a key={u} href={u} target="_blank" rel="noreferrer"><img src={u} alt={`Delivery photo ${i + 1}`} style={{ height: 72, width: 72, objectFit: "cover", borderRadius: 6 }} /></a>)}
            </div>
          )}
        </div>
      )}

      {o.tracking.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {o.tracking.map((t) => (
            <a key={t.number} href={t.url || undefined} target="_blank" rel="noreferrer" style={{ fontSize: 13, fontFamily: MONO, border: `1px solid ${C.kraftDark}`, borderRadius: 6, padding: "4px 8px" }} className="inline-flex items-center gap-1">
              {t.carrier} {t.number} {t.url && <ExternalLink size={12} />}
            </a>
          ))}
        </div>
      )}
    </div>
  );
}
