import { useEffect, useRef, useState } from "react";

/* Name + PIN login (Ero, Dec 25 2026). The same file is in GNWS Ops, Office
   and Purchasing. The crew list in the apps is who can log in; the first time
   someone logs in they pick their own 4-digit PIN. Each phone or computer
   stays logged in until someone logs out. The database only answers people
   who are logged in, so nothing loads before this. */

const pinPassword = (pin) => `GNWS-${pin}-pin`; // kept in step with gnws_pin_password() in the database
const LAST_NAME_KEY = "gnws-login-name";
const DEVICE_USER_KEY = "gnws-device-user"; // Ops and Office: who's on this device

const remember = (name) => {
  try { localStorage.setItem(LAST_NAME_KEY, name); localStorage.setItem(DEVICE_USER_KEY, name); } catch { /* private browsing */ }
};
const lastName = () => { try { return localStorage.getItem(LAST_NAME_KEY) || ""; } catch { return ""; } };

const DARK = "#221D19";
const CREAM = "#fff3d6";
const FAINT = "#d9c7a8";
const GOLD = "#ffb84d";
const RED = "#f0a58a";
const MONO = "ui-monospace, SFMono-Regular, Menlo, monospace";

export default function LoginGate({ sb, appName, children }) {
  const [session, setSession] = useState(undefined); // undefined: still checking

  useEffect(() => {
    let live = true;
    sb.auth.getSession().then(({ data }) => { if (live) setSession(data.session || null); });
    const { data: sub } = sb.auth.onAuthStateChange((_event, s) => setSession(s || null));
    // Anywhere in the app can log out with window.gnwsLogout().
    window.gnwsLogout = async () => { await sb.auth.signOut(); };
    return () => { live = false; sub?.subscription?.unsubscribe(); };
  }, [sb]);

  if (session === undefined) return <Loader appName={appName} />;
  if (!session) return <LoginScreen sb={sb} appName={appName} />;
  return children;
}

function Logo({ size = 220 }) {
  return (
    <div className="gnws-logo" style={{ width: `min(52vw, ${size}px)` }}>
      <img src="/gnws-logo.webp" alt="Good News Wood Salvation" />
      <div className="gnws-glow"><div className="gnws-light" /></div>
    </div>
  );
}

function Loader({ appName }) {
  return (
    <div className="gnws-loader">
      <Logo size={300} />
      <div className="gnws-app-name">{appName}</div>
      <div className="gnws-loader-text">Loading…</div>
    </div>
  );
}

function LoginScreen({ sb, appName }) {
  const [names, setNames] = useState(null);
  const [error, setError] = useState("");
  const [who, setWho] = useState(null); // { name, email, has_pin }

  useEffect(() => {
    let live = true;
    const load = async () => {
      const { data, error: e } = await sb.rpc("gnws_login_names");
      if (!live) return;
      if (e) { setError(`Can't reach the database right now (${e.message}). Trying again…`); setTimeout(load, 10000); return; }
      setError("");
      setNames(data || []);
      const last = lastName();
      const hit = (data || []).find((n) => n.name === last);
      if (hit) setWho(hit);
    };
    load();
    return () => { live = false; };
  }, [sb]);

  return (
    <div className="gnws-loader" style={{ overflowY: "auto", justifyContent: "flex-start", paddingTop: "max(28px, env(safe-area-inset-top))", paddingBottom: 28 }}>
      <Logo size={200} />
      <div className="gnws-app-name">{appName}</div>
      {error && <div style={{ color: RED, fontFamily: MONO, fontSize: 12, maxWidth: 320, textAlign: "center", padding: "0 16px" }}>{error}</div>}
      {!names && !error && <div className="gnws-loader-text">Loading…</div>}
      {names && !who && <NamePicker names={names} onPick={setWho} />}
      {names && who && <PinEntry sb={sb} who={who} onBack={() => setWho(null)} />}
    </div>
  );
}

function NamePicker({ names, onPick }) {
  return (
    <div style={{ width: "min(92vw, 360px)" }}>
      <div style={{ color: FAINT, fontFamily: MONO, fontSize: 12, letterSpacing: ".1em", textTransform: "uppercase", textAlign: "center", margin: "6px 0 12px" }}>Who's logging in?</div>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
        {names.map((n) => (
          <button key={n.name} type="button" onClick={() => onPick(n)}
            style={{ padding: "14px 10px", borderRadius: 10, border: "1px solid rgba(255,184,77,.35)", background: "rgba(255,243,214,.06)", color: CREAM, fontSize: 17, fontWeight: 700, cursor: "pointer" }}>
            {n.name}
          </button>
        ))}
      </div>
    </div>
  );
}

function PinEntry({ sb, who, onBack }) {
  const picking = !who.has_pin;
  const [pin, setPin] = useState("");
  const [first, setFirst] = useState(""); // picking: the PIN typed the first time
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  const [shake, setShake] = useState(0);
  const boxRef = useRef(null);

  const fail = (text) => { setMsg(text); setPin(""); setShake((s) => s + 1); setBusy(false); };

  const submit = async (full) => {
    if (picking && !first) { setFirst(full); setPin(""); setMsg(""); return; }
    if (picking && full !== first) { setFirst(""); fail("Those didn't match. Pick your PIN again."); return; }
    setBusy(true);
    remember(who.name); // before the login lands, so the app opens already knowing who's here
    if (picking) {
      const { error } = await sb.rpc("gnws_pick_pin", { p_name: who.name, p_pin: full });
      if (error) { setFirst(""); fail(error.message); return; }
    }
    const { error } = await sb.auth.signInWithPassword({ email: who.email, password: pinPassword(full) });
    if (error) {
      fail(/invalid/i.test(error.message) ? "Wrong PIN. Try again." : /rate|many/i.test(error.message) ? "Too many tries. Wait a few minutes." : error.message);
      return;
    }
  };

  const press = (d) => {
    if (busy) return;
    setMsg("");
    if (pin.length >= 4) return;
    const next = pin + d;
    setPin(next);
    if (next.length === 4) setTimeout(() => submit(next), 120);
  };

  // A keyboard works too, on a computer.
  useEffect(() => {
    const onKey = (e) => {
      if (/^[0-9]$/.test(e.key)) press(e.key);
      else if (e.key === "Backspace") setPin((p) => p.slice(0, -1));
      else if (e.key === "Escape") onBack();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  useEffect(() => {
    if (!shake || !boxRef.current?.animate) return;
    boxRef.current.animate([{ transform: "translateX(0)" }, { transform: "translateX(-10px)" }, { transform: "translateX(10px)" }, { transform: "translateX(-6px)" }, { transform: "translateX(0)" }], { duration: 320 });
  }, [shake]);

  const title = picking ? (first ? "Type it again" : "Pick a 4-digit PIN") : "Enter your PIN";
  const key = (label, onClick, extra = {}) => (
    <button type="button" onClick={onClick} disabled={busy}
      style={{ height: 62, borderRadius: 14, border: "1px solid rgba(255,184,77,.25)", background: "rgba(255,243,214,.07)", color: CREAM, fontSize: 24, fontWeight: 700, cursor: "pointer", ...extra }}>
      {label}
    </button>
  );

  return (
    <div style={{ width: "min(86vw, 300px)", textAlign: "center" }}>
      <div style={{ color: CREAM, fontSize: 18, fontWeight: 700, marginTop: 4 }}>{who.name}</div>
      <div style={{ color: FAINT, fontFamily: MONO, fontSize: 12, letterSpacing: ".08em", textTransform: "uppercase", margin: "6px 0 12px" }}>{busy ? "Logging in…" : title}</div>
      {picking && !first && <div style={{ color: FAINT, fontSize: 12, marginTop: -6, marginBottom: 10 }}>First time here. You'll use this PIN in all three apps.</div>}
      <div ref={boxRef} style={{ display: "flex", justifyContent: "center", gap: 14, margin: "4px 0 14px" }}>
        {[0, 1, 2, 3].map((i) => (
          <span key={i} style={{ width: 16, height: 16, borderRadius: 99, border: `2px solid ${GOLD}`, background: i < pin.length ? GOLD : "transparent", boxShadow: i < pin.length ? `0 0 10px ${GOLD}` : "none" }} />
        ))}
      </div>
      <div style={{ minHeight: 18, color: RED, fontSize: 13, marginBottom: 8 }}>{msg}</div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: 10 }}>
        {["1", "2", "3", "4", "5", "6", "7", "8", "9"].map((d) => <span key={d}>{key(d, () => press(d), { width: "100%" })}</span>)}
        {key("‹", onBack, { width: "100%", fontSize: 15, background: "transparent", border: "none", color: FAINT })}
        {key("0", () => press("0"), { width: "100%" })}
        {key("⌫", () => setPin((p) => p.slice(0, -1)), { width: "100%", fontSize: 20, background: "transparent", border: "none", color: FAINT })}
      </div>
      <div style={{ color: FAINT, fontSize: 12, marginTop: 14, opacity: 0.8 }}>
        {picking ? "Not you? Tap ‹ to pick your name." : "Forgot your PIN? Ask Ero or Leo to reset it."}
      </div>
    </div>
  );
}

/* For Settings: who's logged in, change your PIN, log out, and for Ero and
   Leo, clear someone's PIN so they pick a new one. */
export function LoginsPanel({ sb, colors = {} }) {
  const c = { text: "#221D19", faint: "#7a6a58", line: "#c8b79a", accent: "#8a3b1e", ...colors };
  const [me, setMe] = useState(null);
  const [names, setNames] = useState([]);
  const [msg, setMsg] = useState("");
  const [newPin, setNewPin] = useState("");

  const load = async () => {
    const [{ data: m }, { data: n }] = await Promise.all([sb.rpc("gnws_me"), sb.rpc("gnws_login_names")]);
    setMe(m?.[0] || null);
    setNames(n || []);
  };
  useEffect(() => { load(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const changePin = async () => {
    if (!/^[0-9]{4}$/.test(newPin)) { setMsg("A PIN is 4 digits."); return; }
    const { error } = await sb.auth.updateUser({ password: pinPassword(newPin) });
    setMsg(error ? error.message : "PIN changed. Use the new one in all three apps.");
    setNewPin("");
  };
  const reset = async (name) => {
    if (!window.confirm(`Clear ${name}'s PIN? They'll be logged out everywhere and pick a new PIN next time.`)) return;
    const { error } = await sb.rpc("gnws_reset_pin", { p_name: name });
    setMsg(error ? error.message : `${name}'s PIN is cleared. They pick a new one at their next login.`);
    load();
  };

  const btn = { padding: "6px 10px", borderRadius: 4, border: `1px solid ${c.line}`, background: "transparent", color: c.text, fontSize: 13, cursor: "pointer" };
  return (
    <div style={{ color: c.text }}>
      <div style={{ fontWeight: 700, fontSize: 13, marginBottom: 6 }}>Login</div>
      <div className="text-sm" style={{ marginBottom: 8 }}>
        Logged in as <b>{me?.name || "…"}</b>{" "}
        <button type="button" style={{ ...btn, marginLeft: 6 }} onClick={() => window.gnwsLogout?.()}>Log out</button>
      </div>
      <div style={{ display: "flex", gap: 6, alignItems: "center", marginBottom: 8 }}>
        <input inputMode="numeric" maxLength={4} value={newPin} onChange={(e) => setNewPin(e.target.value.replace(/\D/g, "").slice(0, 4))}
          placeholder="New PIN" style={{ width: 96, padding: "6px 8px", border: `1px solid ${c.line}`, borderRadius: 4, fontSize: 14 }} />
        <button type="button" style={btn} onClick={changePin}>Change my PIN</button>
      </div>
      {me?.is_admin && (
        <div style={{ marginTop: 10 }}>
          <div style={{ fontSize: 12, color: c.faint, marginBottom: 4 }}>Clear a PIN (they pick a new one next login). New names added to the crew list can log in right away and pick their own.</div>
          {names.map((n) => (
            <div key={n.name} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "4px 0", borderTop: `1px solid ${c.line}` }}>
              <span className="text-sm">{n.name} <span style={{ color: c.faint, fontSize: 12 }}>{n.has_pin ? "has a PIN" : "no PIN yet"}</span></span>
              {n.has_pin && n.name !== me.name && <button type="button" style={btn} onClick={() => reset(n.name)}>Clear PIN</button>}
            </div>
          ))}
        </div>
      )}
      {msg && <div style={{ fontSize: 12, color: c.accent, marginTop: 6 }}>{msg}</div>}
    </div>
  );
}
