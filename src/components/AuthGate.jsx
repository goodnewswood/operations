import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { sb } from "../storage.js";
import TeamAccessModal from "./TeamAccessModal.jsx";

/* Invite-only sign-in for GNWS Ops. Customer and driver share links never
   load this file, so those pages stay open without an account. */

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
const NAME_KEY = "gnws-auth-full-name";
const EMAIL_KEY = "gnws-auth-email";
const APP_KEY = "operations";

const AuthContext = createContext(null);

export function useAuth() {
  return useContext(AuthContext) || { appUser: null, signOut: async () => {}, openTeamAccess: () => {} };
}

function readStore(key) {
  try { return localStorage.getItem(key) || ""; } catch { return ""; }
}
function writeStore(key, value) {
  try {
    if (value) localStorage.setItem(key, value);
    else localStorage.removeItem(key);
  } catch { /* private browsing */ }
}

function asRow(data) {
  if (!data) return null;
  return Array.isArray(data) ? data[0] || null : data;
}

function canUseOperations(row) {
  return row?.status === "approved" && (row.can_operations || row.is_admin);
}

const inputStyle = {
  border: `1px solid ${C.kraftDark}`,
  background: "#fff",
  color: C.ink,
  borderRadius: 3,
  padding: "12px 12px",
  fontSize: 16,
  width: "100%",
  outline: "none",
};

function Screen({ children }) {
  return (
    <div
      className="min-h-screen flex flex-col items-center justify-center px-5 py-10"
      style={{ background: C.ink, color: "#fff", fontFamily: "'Helvetica Neue', Helvetica, Arial, sans-serif" }}
    >
      <div style={{ fontWeight: 900, letterSpacing: "0.08em", fontSize: 16, marginBottom: 18 }}>GNWS OPS</div>
      <div className="w-full rounded-sm p-5" style={{ maxWidth: 400, background: C.paper, color: C.ink }}>
        {children}
      </div>
    </div>
  );
}

function Label({ children }) {
  return (
    <span className="block text-xs uppercase tracking-wider mb-1" style={{ color: C.faint, fontFamily: MONO }}>
      {children}
    </span>
  );
}

function PrimaryBtn({ children, disabled, type = "button", onClick }) {
  return (
    <button
      type={type}
      disabled={disabled}
      onClick={onClick}
      className="w-full rounded-sm py-3 font-bold disabled:opacity-40"
      style={{ background: C.redwood, color: "#fff", border: `1px solid ${C.redwoodDark}`, fontFamily: MONO, letterSpacing: "0.03em" }}
    >
      {children}
    </button>
  );
}

function GhostBtn({ children, disabled, onClick }) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className="w-full rounded-sm py-3 font-bold disabled:opacity-40"
      style={{ background: "#fff", color: C.ink, border: `1px solid ${C.kraftDark}`, fontFamily: MONO, letterSpacing: "0.03em" }}
    >
      {children}
    </button>
  );
}

export default function AuthGate({ children }) {
  const [booting, setBooting] = useState(true);
  const [session, setSession] = useState(null);
  const [appUser, setAppUser] = useState(null);
  const [accessError, setAccessError] = useState("");
  const [checking, setChecking] = useState(false);
  const [teamOpen, setTeamOpen] = useState(false);

  const [fullName, setFullName] = useState(() => readStore(NAME_KEY));
  const [email, setEmail] = useState(() => readStore(EMAIL_KEY));
  const [linkSent, setLinkSent] = useState(false);
  const [otp, setOtp] = useState("");
  const [formError, setFormError] = useState("");
  const [sending, setSending] = useState(false);
  const [verifying, setVerifying] = useState(false);

  const signOut = useCallback(async () => {
    setTeamOpen(false);
    await sb.auth.signOut();
    setSession(null);
    setAppUser(null);
    setAccessError("");
    setLinkSent(false);
    setOtp("");
  }, []);

  const loadAccess = useCallback(async (nextSession) => {
    if (!nextSession) {
      setAppUser(null);
      setAccessError("");
      return;
    }
    setChecking(true);
    const savedName = readStore(NAME_KEY);
    const { data, error } = await sb.rpc("request_gnws_access", {
      p_full_name: savedName,
      p_app: APP_KEY,
    });
    setChecking(false);
    if (error) {
      setAppUser(null);
      setAccessError(error.message || "Could not check access.");
      return;
    }
    const row = asRow(data);
    setAppUser(row);
    setAccessError(row ? "" : "Could not check access.");
    if (row?.full_name) writeStore(NAME_KEY, "");
  }, []);

  useEffect(() => {
    let stop = false;
    sb.auth.getSession().then(({ data }) => {
      if (stop) return;
      const next = data.session || null;
      setSession(next);
      if (next) loadAccess(next).finally(() => { if (!stop) setBooting(false); });
      else setBooting(false);
    });
    const { data: { subscription } } = sb.auth.onAuthStateChange((_event, next) => {
      setSession(next);
      if (next) loadAccess(next);
      else {
        setAppUser(null);
        setAccessError("");
      }
    });
    return () => {
      stop = true;
      subscription.unsubscribe();
    };
  }, [loadAccess]);

  const sendLink = async (e) => {
    e.preventDefault();
    const name = fullName.trim();
    const addr = email.trim().toLowerCase();
    if (!name) { setFormError("Enter your full name."); return; }
    if (!addr || !addr.includes("@")) { setFormError("Enter a valid email."); return; }
    setFormError("");
    setSending(true);
    writeStore(NAME_KEY, name);
    writeStore(EMAIL_KEY, addr);
    const { error } = await sb.auth.signInWithOtp({
      email: addr,
      options: { emailRedirectTo: window.location.origin },
    });
    setSending(false);
    if (error) { setFormError(error.message || "Could not send the sign-in email."); return; }
    setLinkSent(true);
  };

  const verifyCode = async (e) => {
    e.preventDefault();
    const addr = email.trim().toLowerCase();
    const token = otp.replace(/\s/g, "");
    if (token.length !== 6) { setFormError("Enter the 6-digit code from the email."); return; }
    setFormError("");
    setVerifying(true);
    const { error } = await sb.auth.verifyOtp({ email: addr, token, type: "email" });
    setVerifying(false);
    if (error) setFormError(error.message || "That code did not work. Try again.");
  };

  const openTeamAccess = useCallback(() => {
    if (appUser?.is_admin) setTeamOpen(true);
  }, [appUser]);

  const authValue = useMemo(
    () => ({ appUser, signOut, openTeamAccess }),
    [appUser, signOut, openTeamAccess],
  );

  if (booting) {
    return (
      <div className="min-h-screen flex items-center justify-center px-6 text-center" style={{ background: C.paper, fontFamily: MONO, color: C.faint }}>
        Checking sign-in…
      </div>
    );
  }

  if (!session) {
    return (
      <Screen>
        <div style={{ fontWeight: 800, fontSize: 22, marginBottom: 6 }}>Sign in</div>
        <div className="text-sm mb-4" style={{ color: C.faint }}>
          Enter your name and email. We send a sign-in link, and your verified email is saved for payroll once you are approved.
        </div>
        <form onSubmit={sendLink} className="space-y-3">
          <label className="block">
            <Label>Full Name</Label>
            <input
              style={inputStyle}
              value={fullName}
              onChange={(e) => { setFullName(e.target.value); if (formError) setFormError(""); }}
              autoComplete="name"
              autoCapitalize="words"
              placeholder="First and last name"
            />
          </label>
          <label className="block">
            <Label>Email</Label>
            <input
              style={inputStyle}
              type="email"
              value={email}
              onChange={(e) => { setEmail(e.target.value); if (formError) setFormError(""); }}
              autoComplete="email"
              inputMode="email"
              placeholder="you@example.com"
            />
          </label>
          {formError && <div className="text-sm" style={{ color: C.redwood }}>{formError}</div>}
          <PrimaryBtn type="submit" disabled={sending}>{sending ? "Sending…" : "Send sign-in link"}</PrimaryBtn>
        </form>
        {linkSent && (
          <form onSubmit={verifyCode} className="mt-5 pt-4 space-y-3" style={{ borderTop: `1px solid ${C.kraft}` }}>
            <div className="text-sm">
              Check your email for a sign-in link. You can also type the 6-digit code from that email.
            </div>
            <label className="block">
              <Label>6-digit code</Label>
              <input
                style={{ ...inputStyle, letterSpacing: "0.3em", fontFamily: MONO, textAlign: "center" }}
                value={otp}
                onChange={(e) => { setOtp(e.target.value.replace(/\D/g, "").slice(0, 6)); if (formError) setFormError(""); }}
                inputMode="numeric"
                autoComplete="one-time-code"
                placeholder="000000"
              />
            </label>
            <PrimaryBtn type="submit" disabled={verifying}>{verifying ? "Checking…" : "Sign in with code"}</PrimaryBtn>
          </form>
        )}
      </Screen>
    );
  }

  if (checking && !appUser && !accessError) {
    return (
      <div className="min-h-screen flex items-center justify-center px-6 text-center" style={{ background: C.paper, fontFamily: MONO, color: C.faint }}>
        Checking access…
      </div>
    );
  }

  if (accessError) {
    return (
      <Screen>
        <div style={{ fontWeight: 800, fontSize: 22, marginBottom: 6 }}>Could not check access</div>
        <div className="text-sm mb-4" style={{ color: C.faint }}>{accessError}</div>
        <div className="space-y-2">
          <PrimaryBtn disabled={checking} onClick={() => loadAccess(session)}>{checking ? "Checking…" : "Check again"}</PrimaryBtn>
          <GhostBtn onClick={signOut}>Sign out</GhostBtn>
        </div>
      </Screen>
    );
  }

  if (appUser?.status === "pending") {
    return (
      <Screen>
        <div style={{ fontWeight: 800, fontSize: 22, marginBottom: 6 }}>Access requested</div>
        <div className="text-sm mb-3">
          Waiting for Ero or Leo to approve. Your verified email is saved for payroll.
        </div>
        <div className="text-sm mb-4 px-3 py-2 rounded-sm" style={{ background: "#fff", border: `1px solid ${C.kraftDark}`, fontFamily: MONO }}>
          {appUser.email}
        </div>
        <div className="space-y-2">
          <PrimaryBtn disabled={checking} onClick={() => loadAccess(session)}>{checking ? "Checking…" : "Check again"}</PrimaryBtn>
          <GhostBtn onClick={signOut}>Sign out</GhostBtn>
        </div>
      </Screen>
    );
  }

  if (!canUseOperations(appUser)) {
    return (
      <Screen>
        <div style={{ fontWeight: 800, fontSize: 22, marginBottom: 6 }}>You don't have access to GNWS Operations</div>
        <div className="text-sm mb-4" style={{ color: C.faint }}>
          Ask Ero or Leo if you need this app.
        </div>
        <GhostBtn onClick={signOut}>Sign out</GhostBtn>
      </Screen>
    );
  }

  return (
    <AuthContext.Provider value={authValue}>
      {children}
      {teamOpen && appUser?.is_admin && (
        <TeamAccessModal
          currentUserEmail={appUser.email}
          onClose={() => setTeamOpen(false)}
        />
      )}
    </AuthContext.Provider>
  );
}
