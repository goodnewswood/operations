import { useCallback, useEffect, useMemo, useState } from "react";
import { X } from "lucide-react";
import { sb } from "../storage.js";

/* Admin-only list of who can open GNWS Ops, Office, and Purchasing.
   Approving someone also keeps the verified email they signed in with. */

const C = {
  ink: "#221D19",
  paper: "#F6F3EC",
  panel: "#FFFFFF",
  redwood: "#7E2F21",
  redwoodDark: "#5E2317",
  kraft: "#E4DCCB",
  kraftDark: "#C9BDA3",
  moss: "#4A5D3A",
  faint: "#8A8172",
  gold: "#B8862B",
};
const MONO = "ui-monospace, SFMono-Regular, Menlo, monospace";

const APPS = [
  { key: "can_operations", label: "Operations" },
  { key: "can_office", label: "Office" },
  { key: "can_purchasing", label: "Purchasing" },
];

const inputStyle = {
  border: `1px solid ${C.kraftDark}`,
  background: "#fff",
  color: C.ink,
  borderRadius: 3,
  padding: "8px 10px",
  fontSize: 15,
  width: "100%",
  outline: "none",
};

function requestedFlags(app) {
  const key = String(app || "operations").toLowerCase();
  return {
    can_operations: key === "operations" || key === "ops" || !app,
    can_office: key === "office",
    can_purchasing: key === "purchasing",
  };
}

function fmtWhen(iso) {
  if (!iso) return "";
  try {
    return new Date(iso).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" });
  } catch {
    return iso;
  }
}

function AppChecks({ value, onChange, disabled }) {
  return (
    <div className="flex flex-wrap gap-3">
      {APPS.map((app) => (
        <label key={app.key} className="flex items-center gap-1.5 text-sm">
          <input
            type="checkbox"
            checked={!!value[app.key]}
            disabled={disabled}
            onChange={(e) => onChange({ ...value, [app.key]: e.target.checked })}
            style={{ width: 16, height: 16 }}
          />
          {app.label}
        </label>
      ))}
    </div>
  );
}

export default function TeamAccessModal({ currentUserEmail, onClose }) {
  const me = String(currentUserEmail || "").toLowerCase();
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const [approveDraft, setApproveDraft] = useState({});
  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteName, setInviteName] = useState("");
  const [inviteApps, setInviteApps] = useState({ can_operations: true, can_office: false, can_purchasing: false });

  const load = useCallback(async () => {
    setLoading(true);
    const { data, error: err } = await sb.from("app_users").select("*").order("created_at", { ascending: false });
    setLoading(false);
    if (err) { setError(err.message || "Could not load team access."); return; }
    setError("");
    setRows(data || []);
    setApproveDraft((prev) => {
      const next = { ...prev };
      for (const row of data || []) {
        if (row.status === "pending" && !next[row.email]) next[row.email] = requestedFlags(row.requested_app);
      }
      return next;
    });
  }, []);

  useEffect(() => { load(); }, [load]);

  const pending = useMemo(() => rows.filter((r) => r.status === "pending"), [rows]);
  const others = useMemo(
    () => rows.filter((r) => r.status !== "pending").sort((a, b) => String(a.full_name || a.email).localeCompare(String(b.full_name || b.email))),
    [rows],
  );

  const patchRow = async (email, patch) => {
    setBusy(email);
    const { error: err } = await sb.from("app_users").update(patch).eq("email", email);
    setBusy("");
    if (err) { setError(err.message || "Could not save that change."); return false; }
    await load();
    return true;
  };

  const approve = async (row) => {
    const flags = approveDraft[row.email] || requestedFlags(row.requested_app);
    await patchRow(row.email, {
      status: "approved",
      ...flags,
      approved_at: new Date().toISOString(),
      approved_by: me,
    });
  };

  const deny = async (row) => {
    await patchRow(row.email, { status: "revoked" });
  };

  const toggleFlag = async (row, key, value) => {
    if (row.email === me && (key === "is_admin" || key === "status")) return;
    await patchRow(row.email, { [key]: value });
  };

  const invite = async (e) => {
    e.preventDefault();
    const email = inviteEmail.trim().toLowerCase();
    if (!email || !email.includes("@")) { setError("Enter a valid email to invite."); return; }
    setBusy("invite");
    const { error: err } = await sb.from("app_users").upsert({
      email,
      full_name: inviteName.trim(),
      status: "approved",
      can_operations: !!inviteApps.can_operations,
      can_office: !!inviteApps.can_office,
      can_purchasing: !!inviteApps.can_purchasing,
      approved_at: new Date().toISOString(),
      approved_by: me,
    }, { onConflict: "email" });
    setBusy("");
    if (err) { setError(err.message || "Could not save that invite."); return; }
    setInviteEmail("");
    setInviteName("");
    setInviteApps({ can_operations: true, can_office: false, can_purchasing: false });
    await load();
  };

  return (
    <div className="fixed inset-0 z-50 overflow-auto p-4" style={{ background: "rgba(34,29,25,0.6)" }}>
      <div className="rounded-sm p-5 w-full max-w-2xl mx-auto my-6" style={{ background: C.panel, color: C.ink }}>
        <div className="flex items-center justify-between mb-4">
          <div style={{ fontWeight: 800, fontSize: 16 }}>Team Access</div>
          <button
            onClick={onClose}
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-sm"
            style={{ fontFamily: MONO, fontSize: 13, fontWeight: 700, color: C.ink, background: C.kraft, border: `1px solid ${C.kraftDark}` }}
          >
            <X size={14} /> Close
          </button>
        </div>

        {error && <div className="text-sm mb-3" style={{ color: C.redwood }}>{error}</div>}
        {loading && <div className="text-sm mb-3" style={{ color: C.faint, fontFamily: MONO }}>Loading…</div>}

        <div className="mb-6">
          <div style={{ fontWeight: 700, fontSize: 13, marginBottom: 8 }}>Pending requests</div>
          {!pending.length && !loading && (
            <div className="text-sm" style={{ color: C.faint }}>No one is waiting for approval.</div>
          )}
          <div className="space-y-3">
            {pending.map((row) => {
              const flags = approveDraft[row.email] || requestedFlags(row.requested_app);
              return (
                <div key={row.email} className="p-3 rounded-sm" style={{ background: C.paper, border: `1px solid ${C.kraft}` }}>
                  <div style={{ fontWeight: 700 }}>{row.full_name || "No name yet"}</div>
                  <div className="text-sm" style={{ fontFamily: MONO }}>{row.email}</div>
                  <div className="text-xs mt-1" style={{ color: C.faint, fontFamily: MONO }}>
                    Asked for {row.requested_app || "operations"} · {fmtWhen(row.created_at)}
                  </div>
                  <div className="mt-3 mb-3">
                    <AppChecks
                      value={flags}
                      onChange={(next) => setApproveDraft((prev) => ({ ...prev, [row.email]: next }))}
                    />
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      disabled={busy === row.email}
                      onClick={() => approve(row)}
                      className="px-3 py-2 rounded-sm text-sm font-bold disabled:opacity-40"
                      style={{ background: C.moss, color: "#fff", fontFamily: MONO }}
                    >
                      Approve
                    </button>
                    <button
                      type="button"
                      disabled={busy === row.email}
                      onClick={() => deny(row)}
                      className="px-3 py-2 rounded-sm text-sm font-bold disabled:opacity-40"
                      style={{ background: "#fff", color: C.redwood, border: `1px solid ${C.redwood}`, fontFamily: MONO }}
                    >
                      Deny
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        <div className="mb-6">
          <div style={{ fontWeight: 700, fontSize: 13, marginBottom: 8 }}>Approved and revoked</div>
          {!others.length && !loading && (
            <div className="text-sm" style={{ color: C.faint }}>Nobody approved yet.</div>
          )}
          <div className="space-y-3">
            {others.map((row) => {
              const self = row.email === me;
              const revoked = row.status === "revoked";
              return (
                <div key={row.email} className="p-3 rounded-sm" style={{ background: C.paper, border: `1px solid ${C.kraft}` }}>
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <div style={{ fontWeight: 700 }}>{row.full_name || row.email}{self ? " (you)" : ""}</div>
                      <div className="text-sm" style={{ fontFamily: MONO }}>{row.email}</div>
                    </div>
                    <span
                      className="px-2 py-0.5 rounded-sm text-xs font-bold"
                      style={{ background: revoked ? C.redwood : C.moss, color: "#fff", fontFamily: MONO }}
                    >
                      {revoked ? "Revoked" : "Approved"}
                    </span>
                  </div>
                  <div className="mt-3 space-y-2">
                    {APPS.map((app) => (
                      <label key={app.key} className="flex items-center justify-between gap-2 text-sm">
                        <span>{app.label}</span>
                        <input
                          type="checkbox"
                          checked={!!row[app.key]}
                          disabled={busy === row.email}
                          onChange={(e) => toggleFlag(row, app.key, e.target.checked)}
                          style={{ width: 18, height: 18 }}
                        />
                      </label>
                    ))}
                    <label className="flex items-center justify-between gap-2 text-sm">
                      <span>Admin</span>
                      <input
                        type="checkbox"
                        checked={!!row.is_admin}
                        disabled={self || busy === row.email}
                        onChange={(e) => toggleFlag(row, "is_admin", e.target.checked)}
                        style={{ width: 18, height: 18 }}
                      />
                    </label>
                  </div>
                  <div className="mt-3">
                    {revoked ? (
                      <button
                        type="button"
                        disabled={busy === row.email}
                        onClick={() => patchRow(row.email, {
                          status: "approved",
                          approved_at: new Date().toISOString(),
                          approved_by: me,
                        })}
                        className="px-3 py-2 rounded-sm text-sm font-bold disabled:opacity-40"
                        style={{ background: C.moss, color: "#fff", fontFamily: MONO }}
                      >
                        Re-approve
                      </button>
                    ) : (
                      <button
                        type="button"
                        disabled={self || busy === row.email}
                        onClick={() => patchRow(row.email, { status: "revoked" })}
                        className="px-3 py-2 rounded-sm text-sm font-bold disabled:opacity-40"
                        style={{ background: "#fff", color: C.redwood, border: `1px solid ${C.redwood}`, fontFamily: MONO }}
                      >
                        Revoke
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        <form onSubmit={invite} className="pt-4" style={{ borderTop: `1px solid ${C.kraft}` }}>
          <div style={{ fontWeight: 700, fontSize: 13, marginBottom: 8 }}>Pre-approve / Invite by email</div>
          <div className="space-y-2 mb-3">
            <input
              style={inputStyle}
              type="email"
              value={inviteEmail}
              onChange={(e) => setInviteEmail(e.target.value)}
              placeholder="Email"
              autoComplete="off"
            />
            <input
              style={inputStyle}
              value={inviteName}
              onChange={(e) => setInviteName(e.target.value)}
              placeholder="Name (optional)"
            />
            <AppChecks value={inviteApps} onChange={setInviteApps} />
          </div>
          <button
            type="submit"
            disabled={busy === "invite"}
            className="px-3 py-2 rounded-sm text-sm font-bold disabled:opacity-40"
            style={{ background: C.redwood, color: "#fff", border: `1px solid ${C.redwoodDark}`, fontFamily: MONO }}
          >
            {busy === "invite" ? "Saving…" : "Save invite"}
          </button>
        </form>
      </div>
    </div>
  );
}
