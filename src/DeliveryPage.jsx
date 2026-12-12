import { useEffect, useRef, useState } from "react";
import { Navigation, Phone, MessageSquare, Camera, Check, X, Loader2, AlertTriangle, Truck, Package } from "lucide-react";
import { etaMessage } from "./delivery.js";

/* What the driver sees on his phone for an outbound load: where it's going,
   who to call, what's on the truck, a button that texts the receiver his
   ETA, and at the drop, photos and the receiver's signature. No prices
   anywhere. The same page runs two ways: from his private link, where every
   change saves through /api/delivery, and as a preview inside the app,
   where nothing saves. */

const C = {
  ink: "#221D19", paper: "#F6F3EC", panel: "#FFFFFF", redwood: "#7E2F21", kraft: "#E4DCCB",
  kraftDark: "#C9BDA3", moss: "#4A5D3A", mossLight: "#E3ECD8", faint: "#8A8172", warn: "#A65D21", warnLight: "#F6E7D6",
};
const MONO = "ui-monospace, SFMono-Regular, Menlo, monospace";
const digits = (p) => String(p || "").replace(/[^\d+]/g, "");
const clock = (iso) => new Date(iso).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
const longDate = (d) => {
  const t = new Date(`${d}T12:00:00`);
  return Number.isNaN(t.getTime()) ? d : t.toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric" });
};
const num = (n) => Math.round(Number(n) || 0).toLocaleString("en-US");
const navLink = (to) => `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(to.full || "")}`;

const card = { background: C.panel, border: `1px solid ${C.kraftDark}`, borderRadius: 10 };
const label = { fontFamily: MONO, fontSize: 11, letterSpacing: "0.1em", color: C.faint, marginBottom: 8 };
const bigBtn = {
  display: "inline-flex", alignItems: "center", justifyContent: "center", gap: 8, borderRadius: 8,
  border: `1px solid ${C.kraftDark}`, background: C.paper, color: C.ink, fontWeight: 600, padding: "12px 10px", fontSize: 15,
};
const field = { width: "100%", border: `1px solid ${C.kraftDark}`, borderRadius: 8, padding: "10px 12px", fontSize: 16, background: "#fff", color: C.ink };

// Phone photos are big. Shrink to 1600px on the long side before sending.
function shrink(file) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const k = Math.min(1, 1600 / Math.max(img.width, img.height));
      const c = document.createElement("canvas");
      c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
      c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(img.src);
      resolve(c.toDataURL("image/jpeg", 0.82));
    };
    img.onerror = reject;
    img.src = URL.createObjectURL(file);
  });
}

/* view: what /api/delivery sends (built by deliveryView in delivery.js).
   progress: what's been saved so far. save(body): sends one change and
   resolves to {progress, url}; leave it out for the preview. */
export function DeliveryView({ view, progress: initial, save, preview }) {
  const [progress, setProgress] = useState(initial || {});
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(0);
  const live = !!save;
  const to = view.to || {};
  const load = view.load || { lines: [] };
  const done = !!progress.deliveredAt;

  // Every change goes through here: show it right away, then save it.
  const send = async (body, local) => {
    if (local) setProgress((p) => ({ ...p, ...local }));
    if (!save) return { progress: local };
    setBusy((n) => n + 1);
    try {
      const out = await save(body);
      setProgress(out.progress || {});
      setErr("");
      return out;
    } catch (e) {
      setErr(e.message || "Couldn't save. Check your signal and try again.");
      throw e;
    } finally {
      setBusy((n) => n - 1);
    }
  };

  return (
    <div style={{ minHeight: "100%", background: C.paper, color: C.ink }}>
      <div style={{ maxWidth: 460, margin: "0 auto", padding: "20px 16px 40px" }} className="space-y-4">
        {preview && (
          <div style={{ background: C.warnLight, color: C.warn, borderRadius: 8, padding: "8px 12px", fontSize: 13 }} className="flex gap-2 items-start">
            <AlertTriangle size={14} style={{ flexShrink: 0, marginTop: 2 }} />
            <span><b>Preview.</b> This is what the driver sees. Nothing entered here is saved.</span>
          </div>
        )}
        {err && (
          <div style={{ position: "sticky", top: 8, zIndex: 10, background: C.redwood, color: "#fff", borderRadius: 8, padding: "8px 12px", fontSize: 14 }} className="flex gap-2 items-start">
            <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: 2 }} /><span style={{ flex: 1 }}>{err}</span>
            <button onClick={() => setErr("")} aria-label="Dismiss"><X size={15} /></button>
          </div>
        )}

        {/* On a blind ship the page carries no GNWS name or logo, since the
            receiver may see it when signing. */}
        <div className="flex items-center gap-3">
          {!view.blind && <img src="/logos/gnws.png" alt="" style={{ height: 48, width: 48, flexShrink: 0 }} />}
          <div style={{ minWidth: 0, flex: 1 }}>
            <div style={{ fontFamily: MONO, fontSize: 11, letterSpacing: "0.15em", color: C.faint }}>{view.blind ? "DELIVERY" : "GOOD NEWS WOOD SALVATION"}</div>
            <h1 style={{ fontSize: 24, fontWeight: 800, lineHeight: 1.15 }}>Delivery to {to.company || "the customer"}</h1>
            <div style={{ fontSize: 14, color: C.faint }}>
              {view.shipDate ? longDate(view.shipDate) : "Delivery date to be set"}{view.shipTime ? ` · ${view.shipTime}` : ""}
              {view.customerPO ? ` · PO ${view.customerPO}` : ""}
            </div>
          </div>
          {busy > 0 && <Loader2 size={18} className="animate-spin" style={{ color: C.faint, flexShrink: 0 }} aria-label="Saving" />}
        </div>

        {view.blind && (
          <div style={{ background: C.warnLight, color: C.warn, borderRadius: 8, padding: "10px 12px", fontSize: 14 }}>
            <b>Blind delivery.</b> You're delivering for <b>{view.from}</b>. Don't mention Good News Wood Salvation or hand over any of our paperwork.
          </div>
        )}
        {view.note && (
          <div style={{ ...card, padding: 14, background: "#FFFBEF", borderColor: "#E9B92F" }}>
            <div style={label}>NOTE FROM THE OFFICE</div>
            <div style={{ fontSize: 15, whiteSpace: "pre-wrap" }}>{view.note}</div>
          </div>
        )}

        {/* Where it's going and who takes it */}
        <div style={{ ...card, padding: 16 }}>
          <div style={label}>DELIVER TO</div>
          <div style={{ fontWeight: 700, fontSize: 17 }}>{to.company || "Customer"}</div>
          {to.full ? <div style={{ fontSize: 15 }}>{[to.address, to.address2].filter(Boolean).join(", ")}<br />{to.cityLine}</div>
            : <div style={{ fontSize: 14, color: C.warn }}>No address on file yet. Call the office.</div>}
          {(to.contact || to.phone) && <div style={{ fontSize: 14, color: C.faint, marginTop: 4 }}>{[to.contact, to.phone].filter(Boolean).join(" · ")}</div>}
          <div className="grid grid-cols-2 gap-2" style={{ marginTop: 12 }}>
            {to.full
              ? <a style={bigBtn} target="_blank" rel="noreferrer" href={navLink(to)}><Navigation size={15} /> Navigate</a>
              : <span style={{ ...bigBtn, opacity: 0.4 }}><Navigation size={15} /> No address</span>}
            {to.phone
              ? <a style={bigBtn} href={`tel:${digits(to.phone)}`}><Phone size={15} /> Call</a>
              : <span style={{ ...bigBtn, opacity: 0.4 }}><Phone size={15} /> No phone</span>}
          </div>
        </div>

        <OnMyWay view={view} progress={progress} send={send} done={done} />

        {/* What's on the truck */}
        <div style={{ ...card, padding: 16 }}>
          <div style={label}>ON THE TRUCK</div>
          <div className="grid grid-cols-3 gap-2 text-center" style={{ marginBottom: 12 }}>
            <div><div style={{ fontSize: 20, fontWeight: 800 }}>{load.pallets || load.units || "?"}</div><div style={{ fontSize: 11, color: C.faint }}>units</div></div>
            <div><div style={{ fontSize: 20, fontWeight: 800 }}>{load.boards ? num(load.boards) : "?"}</div><div style={{ fontSize: 11, color: C.faint }}>boards</div></div>
            <div><div style={{ fontSize: 20, fontWeight: 800 }}>{load.weight ? num(load.weight) : "?"}</div><div style={{ fontSize: 11, color: C.faint }}>lbs, about</div></div>
          </div>
          <div className="space-y-2">
            {load.lines.map((l) => (
              <div key={l.id} className="flex items-start gap-3" style={{ borderTop: `1px solid ${C.kraft}`, paddingTop: 8 }}>
                <Package size={16} style={{ color: C.faint, marginTop: 3, flexShrink: 0 }} />
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontWeight: 600 }}>{l.name}</div>
                  <div style={{ fontSize: 13, color: C.faint }}>
                    {l.sku && <span style={{ fontFamily: MONO }}>{l.sku} · </span>}
                    {l.units ? `${l.units} unit${l.units === 1 ? "" : "s"}${l.short ? ` (${l.short} short)` : ""} · ` : ""}{num(l.boards)} boards
                  </div>
                </div>
              </div>
            ))}
            {load.lines.length === 0 && <div style={{ fontSize: 14, color: C.faint }}>Nothing listed yet. Check with the office.</div>}
          </div>
        </div>

        <AtTheDrop progress={progress} send={send} live={live} done={done} view={view} />

        {view.shop?.phone && (
          <a style={{ ...bigBtn, width: "100%" }} href={`tel:${digits(view.shop.phone)}`}>
            <Phone size={15} /> Call {view.blind ? "dispatch" : "the shop"}{view.shop.contact ? ` (${view.shop.contact})` : ""}
          </a>
        )}
      </div>
    </div>
  );
}

/* Texting the ETA. The driver picks how far out he is, and his phone's own
   messages app opens with the text ready to send, so it comes from his
   number and nothing needs a texting account. */
function OnMyWay({ view, progress, send, done }) {
  const [custom, setCustom] = useState("");
  const phone = view.to?.phone;
  const go = (arriveAt) => {
    const msg = etaMessage(view, arriveAt);
    send({ action: "eta", arriveAt }, { eta: arriveAt, textedAt: new Date().toISOString(), leftAt: progress.leftAt || new Date().toISOString() }).catch(() => {});
    if (phone) {
      // A clicked link hands off to the messages app; iOS and Android both read ?&body=.
      const a = document.createElement("a");
      a.href = `sms:${digits(phone)}?&body=${encodeURIComponent(msg)}`;
      a.click();
    }
  };
  const inMins = (m) => new Date(Date.now() + m * 60000).toISOString();
  const atTime = () => {
    const [h, m] = custom.split(":").map(Number);
    if (!Number.isFinite(h)) return;
    const d = new Date(); d.setHours(h, m || 0, 0, 0);
    if (d < new Date()) d.setDate(d.getDate() + 1);
    go(d.toISOString());
  };
  if (done) return null;
  return (
    <div style={{ ...card, padding: 16 }}>
      <div style={label}>ON YOUR WAY? TEXT THEM YOUR ETA</div>
      {progress.textedAt && (
        <div style={{ background: C.mossLight, color: C.moss, borderRadius: 8, padding: "8px 12px", fontSize: 14, marginBottom: 10 }}>
          Texted at {clock(progress.textedAt)}{progress.eta ? `: arriving about ${clock(progress.eta)}` : ""}. Send a new one if it changes.
        </div>
      )}
      {!phone && <div style={{ fontSize: 14, color: C.warn, marginBottom: 10 }}>No phone number for the receiver. Call the office for one, or just tap a time to let the office know.</div>}
      <div className="grid grid-cols-3 gap-2">
        {[[30, "30 min"], [60, "1 hr"], [90, "1½ hr"], [120, "2 hr"], [180, "3 hr"], [240, "4 hr"]].map(([m, t]) => (
          <button key={m} style={bigBtn} onClick={() => go(inMins(m))}>{t}</button>
        ))}
      </div>
      <div className="flex gap-2 items-center" style={{ marginTop: 8 }}>
        <span style={{ fontSize: 14, color: C.faint }}>or at</span>
        <input type="time" style={{ ...field, width: 130 }} value={custom} onChange={(e) => setCustom(e.target.value)} />
        <button style={{ ...bigBtn, flex: 1, opacity: custom ? 1 : 0.4 }} disabled={!custom} onClick={atTime}><MessageSquare size={15} /> Text it</button>
      </div>
      <div style={{ fontSize: 12, color: C.faint, marginTop: 10 }}>They'll get: "{etaMessage(view, inMins(60))}"</div>
    </div>
  );
}

function AtTheDrop({ progress, send, live, done, view }) {
  const [signer, setSigner] = useState(progress.signer || "");
  return (
    <div style={{ ...card, padding: 16 }} className="space-y-4">
      <div style={{ ...label, marginBottom: 0 }}>AT THE DROP</div>
      <Photos photos={progress.photos || []} live={live} send={send} done={done} />
      <div>
        <div style={label}>RECEIVED BY</div>
        <input style={field} placeholder="Receiver's name (printed)" value={signer} disabled={done}
          onChange={(e) => setSigner(e.target.value)}
          onBlur={() => { if (signer !== (progress.signer || "")) send({ action: "signer", signer }, { signer }).catch(() => {}); }} />
        <div style={{ marginTop: 8 }}>
          {progress.sig ? (
            <div>
              <img src={progress.sig} alt="Receiver's signature" style={{ width: "100%", height: 128, objectFit: "contain", border: `1px solid ${C.kraft}`, borderRadius: 8, background: C.paper }} />
              <div className="flex justify-between" style={{ fontSize: 12, color: C.faint, marginTop: 4 }}>
                <span>Signed{progress.signedAt ? ` at ${clock(progress.signedAt)}` : ""}</span>
                {!done && <button className="underline" onClick={() => send({ action: "unsign" }, { sig: null, signedAt: null }).catch(() => {})}>Clear and sign again</button>}
              </div>
            </div>
          ) : (
            <SignaturePad who="Receiver" onSigned={(dataUrl) => send({ action: "sign", data: dataUrl, signer }, live ? null : { sig: dataUrl, signer, signedAt: new Date().toISOString() }).catch(() => {})} />
          )}
        </div>
      </div>
      {done ? (
        <button style={{ ...bigBtn, width: "100%", color: C.moss, background: C.mossLight, borderColor: C.mossLight }}
          onClick={() => send({ action: "delivered", done: false }, { deliveredAt: null }).catch(() => {})}>
          <Check size={16} /> Delivered at {clock(progress.deliveredAt)}. Tap to reopen
        </button>
      ) : (
        <>
          <button style={{ ...bigBtn, width: "100%", background: C.moss, color: "#fff", borderColor: C.moss, fontWeight: 800 }}
            onClick={() => send({ action: "delivered", done: true }, { deliveredAt: new Date().toISOString() }).catch(() => {})}>
            <Truck size={17} /> Delivered
          </button>
          {!progress.sig && <div style={{ fontSize: 12, color: C.warn, textAlign: "center" }}>Get the receiver's signature first if you can.</div>}
        </>
      )}
    </div>
  );
}

/* Photos from the phone camera. On the real link each one uploads right away. */
function Photos({ photos, live, send, done }) {
  const [uploading, setUploading] = useState(0);
  const add = async (files) => {
    for (const f of [...files]) {
      if (!live) { send({ action: "noop" }, { photos: [...photos, { url: URL.createObjectURL(f) }] }).catch(() => {}); continue; }
      setUploading((n) => n + 1);
      try { await send({ action: "photo", data: await shrink(f) }); } catch { /* error banner shows */ } finally { setUploading((n) => n - 1); }
    }
  };
  return (
    <div>
      <div style={label}>PHOTOS OF THE LOAD, DROPPED OFF</div>
      <div className="flex flex-wrap gap-2">
        {photos.map((p, i) => (
          <div key={p.url} style={{ position: "relative" }}>
            <a href={p.url} target="_blank" rel="noreferrer"><img src={p.url} alt={`Delivery photo ${i + 1}`} style={{ height: 80, width: 80, objectFit: "cover", borderRadius: 6 }} /></a>
            {!done && (
              <button aria-label="Remove photo" style={{ position: "absolute", top: -6, right: -6, height: 20, width: 20, borderRadius: 10, background: C.ink, color: "#fff" }}
                className="flex items-center justify-center"
                onClick={() => send({ action: "unphoto", url: p.url }, { photos: photos.filter((x) => x !== p) }).catch(() => {})}><X size={12} /></button>
            )}
          </div>
        ))}
        {uploading > 0 && <div style={{ height: 80, width: 80, borderRadius: 6, background: C.kraft }} className="flex items-center justify-center"><Loader2 size={18} className="animate-spin" /></div>}
        {!done && (
          <label style={{ height: 80, width: 80, borderRadius: 6, border: `2px dashed ${C.kraftDark}`, color: C.faint, fontSize: 12, cursor: "pointer" }} className="flex flex-col items-center justify-center">
            <Camera size={18} /> Add
            <input type="file" accept="image/*" capture="environment" multiple style={{ display: "none" }} onChange={(e) => { add(e.target.files); e.target.value = ""; }} />
          </label>
        )}
      </div>
    </div>
  );
}

/* Finger signature. Draws on a canvas and hands back a picture of it. */
function SignaturePad({ onSigned, who }) {
  const ref = useRef(null);
  const drawing = useRef(false);
  const inked = useRef(false);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const c = ref.current;
    const r = c.getBoundingClientRect();
    c.width = r.width * 2; c.height = r.height * 2;
    const ctx = c.getContext("2d");
    ctx.setTransform(2, 0, 0, 2, 0, 0);
    ctx.lineWidth = 2.2; ctx.lineCap = "round"; ctx.lineJoin = "round"; ctx.strokeStyle = C.ink;
  }, []);
  const at = (e) => { const r = ref.current.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
  const ctx = () => ref.current.getContext("2d");
  const clear = () => { const c = ref.current; ctx().clearRect(0, 0, c.width, c.height); inked.current = false; setReady(false); };
  return (
    <div>
      <canvas ref={ref} style={{ width: "100%", height: 128, border: `1px solid ${C.kraftDark}`, borderRadius: 8, background: C.paper, touchAction: "none" }}
        onPointerDown={(e) => { drawing.current = true; e.currentTarget.setPointerCapture(e.pointerId); const [x, y] = at(e); ctx().beginPath(); ctx().moveTo(x, y); }}
        onPointerMove={(e) => { if (!drawing.current) return; const [x, y] = at(e); ctx().lineTo(x, y); ctx().stroke(); inked.current = true; }}
        onPointerUp={() => { drawing.current = false; if (inked.current) setReady(true); }} />
      <div className="flex justify-between items-center" style={{ fontSize: 12, color: C.faint, marginTop: 4 }}>
        <span>{who} signs here with a finger</span>
        <span className="flex gap-3">
          <button className="underline" onClick={clear}>Clear</button>
          <button style={{ background: C.ink, color: "#fff", borderRadius: 6, padding: "4px 10px", fontWeight: 600, opacity: ready ? 1 : 0.3 }} disabled={!ready}
            onClick={() => onSigned(ref.current.toDataURL("image/png"))}>Save signature</button>
        </span>
      </div>
    </div>
  );
}
