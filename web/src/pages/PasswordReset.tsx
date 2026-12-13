/** Forgotten passwords (backend services/password_resets.py): ask for a link by email, then choose a new password with it.
 *  The link carries its token after `#`, so it never reaches a server log; the page reads it, takes it out of the address
 *  bar and sends it in request bodies. */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState, type ReactNode } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { BrandMark } from "../components/ui/BrandMark";
import { Field, Spinner } from "../components/ui/primitives";
import { api, errorMessage } from "../lib/api";
import { isNetworkFailure } from "../lib/loadErrors";
import { authClient } from "../lib/auth";
import { needsSecondStep } from "../lib/twoStep";
import type { PasswordResetAvailability, PasswordResetLink } from "../lib/types";

/** The token after `#`. A malformed address (`#%`) gives "", so the page says "Link unavailable" and does not throw. */
export function hashToken(hash: string): string {
  try {
    return decodeURIComponent(hash.slice(1));
  } catch {
    return "";
  }
}

function AuthCard({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="auth-wrap">
      <div className="auth-card">
        <div className="brand" style={{ padding: 0 }}><BrandMark /><span className="brand-name">Plugboard</span></div>
        <h1 style={{ marginBottom: 12 }}>{title}</h1>
        {children}
      </div>
    </div>
  );
}

const minutes = (n: number) => (n >= 60 && n % 60 === 0 ? `${n / 60} hour${n === 60 ? "" : "s"}` : `${n} minute${n === 1 ? "" : "s"}`);

export function ForgotPassword() {
  const [params] = useSearchParams();
  const [email, setEmail] = useState(params.get("email") ?? "");
  const [sent, setSent] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const avail = useQuery({ queryKey: ["password-reset"], queryFn: () => api.get<PasswordResetAvailability>("/password-reset"), retry: false });
  const signin = <p className="muted" style={{ marginTop: 18, textAlign: "center" }}><Link to="/signin">Back to sign in</Link></p>;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.post("/password-reset", { email });
      setSent(email.trim());
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  if (avail.isLoading) return <AuthCard title="Reset your password"><Spinner /></AuthCard>;
  if (avail.error) {
    return (
      <AuthCard title="Reset your password">
        <p className="muted">{isNetworkFailure(avail.error)
          ? "Couldn't reach the server. Check the connection, then try again."
          : `Couldn't check if password reset is available: ${errorMessage(avail.error).replace(/\.$/, "")}. Try again later.`}</p>
        <button type="button" className="btn" onClick={() => void avail.refetch()}>Try again</button>
        {signin}
      </AuthCard>
    );
  }
  if (!avail.data?.available) {
    return (
      <AuthCard title="Reset your password">
        <p className="muted">Email isn't set up on this server, so it can't send reset links. Ask an administrator to set a new password for you.</p>
        {signin}
      </AuthCard>
    );
  }
  if (sent) {
    return (
      <AuthCard title="Check your email">
        <p className="muted">
          If {sent} has an account here, we've sent it a link to choose a new password. The link works once and expires
          in {minutes(avail.data.ttl_minutes)}.
        </p>
        <p className="muted" style={{ marginTop: 12 }}>Nothing arrived? Check your spam folder, or <button type="button" className="link-btn" onClick={() => setSent(null)}>try again</button>.</p>
        {signin}
      </AuthCard>
    );
  }
  return (
    <AuthCard title="Reset your password">
      <p className="muted" style={{ marginBottom: 24 }}>Enter the email you sign in with, and we'll send you a link to choose a new password.</p>
      <form className="card stack" onSubmit={submit} style={{ gap: 16 }}>
        <Field label="Email"><input className="input" type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} required autoFocus /></Field>
        {error && <div className="error-text">{error}</div>}
        <button className="btn primary block" disabled={busy} style={{ height: 42 }}>Send reset link</button>
      </form>
      {signin}
    </AuthCard>
  );
}

export function ResetPassword() {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [token] = useState(() => hashToken(location.hash));
  // Set once the password is saved: the link is spent, so it must not be checked again (that showed "Link unavailable"
  // for a moment before the app opened).
  const [done, setDone] = useState(false);
  useEffect(() => { if (location.hash) history.replaceState(history.state, "", location.pathname); }, []);
  const link = useQuery({
    queryKey: ["password-reset", "link"], enabled: !!token && !done, retry: false, staleTime: Infinity, refetchOnWindowFocus: false,
    queryFn: () => api.post<PasswordResetLink>("/password-reset/check", { token }),
  });
  const [password, setPassword] = useState("");
  const [again, setAgain] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!link.data) return;
    if (password !== again) return setError("The passwords don't match");
    setBusy(true);
    setError(null);
    try {
      await api.post<PasswordResetLink>("/password-reset/complete", { token, password });
      const res = await authClient.signIn.email({ email: link.data.email, password });
      setDone(true);
      if (res.error) {
        navigate("/signin", { replace: true });
        return;
      }
      qc.clear();
      // Two-step verification is on for this account: the sign-in page asks for the code.
      navigate(needsSecondStep(res.data) ? "/signin?step=code" : "/", { replace: true });
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  };

  if (done || (token && link.isLoading)) return <AuthCard title="Choose a new password"><Spinner /></AuthCard>;
  if (!token || link.error || !link.data) {
    return (
      <AuthCard title="Link unavailable">
        <p className="muted">{token ? errorMessage(link.error) : "This page needs the link from a password reset email."}</p>
        <p style={{ marginTop: 18 }}><Link className="btn primary" to="/forgot-password">Send a new link</Link></p>
        <p className="muted" style={{ marginTop: 18 }}><Link to="/signin">Back to sign in</Link></p>
      </AuthCard>
    );
  }
  return (
    <AuthCard title="Choose a new password">
      <p className="muted" style={{ marginBottom: 24 }}>You'll be signed out everywhere else, and signed in here with the new password.</p>
      <form className="card stack" onSubmit={submit} style={{ gap: 16 }}>
        <Field label="Email"><input className="input" type="email" autoComplete="username" value={link.data.email} readOnly disabled /></Field>
        <Field label="New password" hint="At least 8 characters">
          <input className="input" type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} required minLength={8} autoFocus />
        </Field>
        <Field label="Repeat it">
          <input className="input" type="password" autoComplete="new-password" value={again} onChange={(e) => setAgain(e.target.value)} required minLength={8} />
        </Field>
        {error && <div className="error-text">{error}</div>}
        <button className="btn primary block" disabled={busy} style={{ height: 42 }}>Set password and sign in</button>
      </form>
    </AuthCard>
  );
}

/** The welcome email's link (TenantDO.createActivationLink): a new workspace's owner, the first admin, chooses a name and a
 *  password here, then is signed in. Its token is a first-password reset token, so it works once and expires. */
export function Activate() {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [token] = useState(() => hashToken(location.hash));
  // Set once the password is saved: the link is spent, so it must not be checked again (that showed "Link unavailable"
  // for a moment before the app opened).
  const [done, setDone] = useState(false);
  useEffect(() => { if (location.hash) history.replaceState(history.state, "", location.pathname); }, []);
  const link = useQuery({
    queryKey: ["password-reset", "activate"], enabled: !!token && !done, retry: false, staleTime: Infinity, refetchOnWindowFocus: false,
    queryFn: () => api.post<PasswordResetLink & { name?: string; first?: boolean }>("/password-reset/check", { token }),
  });
  const [name, setName] = useState<string | null>(null);
  const [password, setPassword] = useState("");
  const [again, setAgain] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const shownName = name ?? link.data?.name ?? "";

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!link.data) return;
    if (password !== again) return setError("The passwords don't match");
    setBusy(true);
    setError(null);
    try {
      await api.post<PasswordResetLink>("/password-reset/complete", { token, password, name: shownName });
      const res = await authClient.signIn.email({ email: link.data.email, password });
      setDone(true);
      if (res.error) {
        navigate("/signin", { replace: true });
        return;
      }
      qc.clear();
      // Two-step verification is on for this account: the sign-in page asks for the code.
      navigate(needsSecondStep(res.data) ? "/signin?step=code" : "/", { replace: true });
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  };

  if (done || (token && link.isLoading)) return <AuthCard title="Set up your account"><Spinner /></AuthCard>;
  if (!token || link.error || !link.data) {
    return (
      <AuthCard title="Link unavailable">
        <p className="muted">{token ? "This link is invalid, has expired or was already used." : "This page needs the link from your welcome email."}</p>
        <p className="muted" style={{ marginTop: 12 }}>
          Ask for a new link with the email you signed up with: it lets you choose a password.
        </p>
        <p style={{ marginTop: 18 }}><Link className="btn primary" to="/forgot-password">Send a new link</Link></p>
        <p className="muted" style={{ marginTop: 18 }}><Link to="/signin">Back to sign in</Link></p>
      </AuthCard>
    );
  }
  return (
    <AuthCard title="Set up your account">
      <p className="muted" style={{ marginBottom: 24 }}>
        You're the first admin of this workspace. Choose your name and a password. You sign in with your email address.
      </p>
      <form className="card stack" onSubmit={submit} style={{ gap: 16 }}>
        <Field label="Email"><input className="input" type="email" autoComplete="username" value={link.data.email} readOnly disabled /></Field>
        <Field label="Your name">
          <input className="input" autoComplete="name" value={shownName} onChange={(e) => setName(e.target.value)} required maxLength={100} autoFocus />
        </Field>
        <Field label="Password" hint="At least 8 characters">
          <input className="input" type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} required minLength={8} />
        </Field>
        <Field label="Repeat it">
          <input className="input" type="password" autoComplete="new-password" value={again} onChange={(e) => setAgain(e.target.value)} required minLength={8} />
        </Field>
        {error && <div className="error-text">{error}</div>}
        <button className="btn primary block" disabled={busy} style={{ height: 42 }}>Create account and sign in</button>
      </form>
    </AuthCard>
  );
}
