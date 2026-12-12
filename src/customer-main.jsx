import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import { CustomerView } from "./CustomerPage.jsx";

/* A customer's own page, opened from their private link (customer.html?t=...).
   It only reads from /api/customer with that link's token, so it carries no
   database key and none of the app. */

const token = new URLSearchParams(location.search).get("t") || "";

function Page() {
  const [state, setState] = useState({ loading: true });
  useEffect(() => {
    fetch(`/api/customer?t=${encodeURIComponent(token)}`)
      .then(async (res) => {
        const out = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(out.error || `Couldn't load your orders (${res.status}). Try again in a moment.`);
        setState(out);
      })
      .catch((e) => setState({ error: e.message }));
  }, []);
  const center = { minHeight: "100vh", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 12, padding: 24, textAlign: "center", color: "#221D19" };
  if (state.loading) return <div style={{ ...center, color: "#8A8172", fontFamily: "ui-monospace, Menlo, monospace", fontSize: 14 }}>Loading your orders…</div>;
  if (state.error) return (
    <div style={center}>
      <div style={{ fontWeight: 700 }}>{state.error}</div>
      <button style={{ textDecoration: "underline", fontSize: 14 }} onClick={() => location.reload()}>Try again</button>
    </div>
  );
  return <CustomerView view={state.view} />;
}

createRoot(document.getElementById("root")).render(<StrictMode><Page /></StrictMode>);
