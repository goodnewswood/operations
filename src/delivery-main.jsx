import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import { DeliveryView } from "./DeliveryPage.jsx";

/* The driver's own page, opened from his private link (delivery.html?t=...).
   It only talks to /api/delivery with that link's token, so it carries no
   database key and none of the app. */

const token = new URLSearchParams(location.search).get("t") || "";
const api = `/api/delivery?t=${encodeURIComponent(token)}`;

async function call(init) {
  const res = await fetch(api, init);
  const out = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(out.error || `Couldn't reach the office (${res.status}). Check your signal and try again.`);
  return out;
}

function Page() {
  const [state, setState] = useState({ loading: true });
  useEffect(() => {
    call().then((d) => setState(d)).catch((e) => setState({ error: e.message }));
  }, []);
  const center = { minHeight: "100vh", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 12, padding: 24, textAlign: "center", color: "#221D19" };
  if (state.loading) return <div style={{ ...center, color: "#8A8172", fontFamily: "ui-monospace, Menlo, monospace", fontSize: 14 }}>Loading your delivery…</div>;
  if (state.error) return (
    <div style={center}>
      <div style={{ fontWeight: 700 }}>{state.error}</div>
      <button style={{ textDecoration: "underline", fontSize: 14 }} onClick={() => location.reload()}>Try again</button>
    </div>
  );
  return (
    <DeliveryView view={state.view} progress={state.progress}
      save={(body) => call({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })} />
  );
}

createRoot(document.getElementById("root")).render(<StrictMode><Page /></StrictMode>);
