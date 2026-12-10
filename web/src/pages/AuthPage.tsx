import { GitHubLogoIcon } from "@radix-ui/react-icons";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { BrandMark } from "../components/ui/BrandMark";
import { Field } from "../components/ui/primitives";
import { authClient, authProviders } from "../lib/auth";
import { canUsePasskeys, looksLikeTotp, needsSecondStep, passkeyCancelled, signInWithPasskey, verifyBackupCode, verifyTotp } from "../lib/twoStep";

/** Sign-in. There are no sign-ups: administrators add people (invites, Settings → Users). A person with two-step
 *  verification on types a code from the app (or a backup code) after the password. `?step=code`: the password was
 *  checked on another page (an invite, a password reset), and the code is next. */
export function AuthPage() {
  const [params] = useSearchParams();
  const next = params.get("next") || "/";
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [step, setStep] = useState<"password" | "code" | "backup">(params.get("step") === "code" ? "code" : "password");
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [providers, setProviders] = useState<{ social: string[] }>({ social: [] });
  useEffect(() => { authProviders().then(setProviders); }, []);

  const signedIn = () => {
    qc.clear();
    navigate(next, { replace: true });
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const res = await authClient.signIn.email({ email, password });
    setBusy(false);
    if (res.error) {
      setError(res.error.message ?? "Something went wrong");
      return;
    }
    if (needsSecondStep(res.data)) {
      setPassword("");
      setStep("code");
      return;
    }
    signedIn();
  };

  const submitCode = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      if (step === "backup") await verifyBackupCode(code);
      else await verifyTotp(code);
      signedIn();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      // The sign-in timed out, or there were too many wrong codes: the password is next again.
      const c = (err as { code?: string }).code;
      if (c === "INVALID_TWO_FACTOR_COOKIE" || c === "TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE") {
        setStep("password");
        setCode("");
      }
    } finally {
      setBusy(false);
    }
  };

  const passkey = async () => {
    setBusy(true);
    setError(null);
    try {
      await signInWithPasskey();
      signedIn();
    } catch (err) {
      if (!passkeyCancelled(err)) setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const card = (title: string, body: React.ReactNode) => (
    <div className="auth-wrap">
      <div className="auth-card">
        <div className="brand" style={{ padding: 0 }}><BrandMark /><span className="brand-name">Plugboard</span></div>
        <h1 style={{ marginBottom: 24 }}>{title}</h1>
        {body}
      </div>
    </div>
  );

  if (step !== "password") {
    const backup = step === "backup";
    return card("Two-step verification", (
      <form className="card stack" onSubmit={submitCode} style={{ gap: 16 }}>
        <p className="muted" style={{ margin: 0 }}>
          {backup ? "Type one of your backup codes. Each code works once." : "Type the 6-digit code from your authenticator app."}
        </p>
        <Field label={backup ? "Backup code" : "Code"}>
          <input key={step} className="input" autoComplete="one-time-code" inputMode={backup ? "text" : "numeric"} value={code}
            onChange={(e) => setCode(e.target.value)} required autoFocus maxLength={backup ? 40 : 9} />
        </Field>
        {error && <div className="error-text">{error}</div>}
        <button className="btn primary block" disabled={busy || (!backup && !looksLikeTotp(code)) || !code.trim()} style={{ height: 42 }}>Verify</button>
        <button type="button" className="btn ghost block" onClick={() => { setStep(backup ? "code" : "backup"); setCode(""); setError(null); }}>
          {backup ? "Use a code from the app" : "Use a backup code"}
        </button>
        <button type="button" className="btn ghost block" onClick={() => { setStep("password"); setCode(""); setError(null); }}>Back to sign-in</button>
      </form>
    ));
  }

  return card("Sign in", (
    <>
      <form className="card stack" onSubmit={submit} style={{ gap: 16 }}>
        <Field label="Email"><input className="input" type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} required autoFocus /></Field>
        <Field label="Password">
          <input className="input" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required minLength={8} />
        </Field>
        <Link className="hint" to={`/forgot-password${email ? `?email=${encodeURIComponent(email)}` : ""}`} style={{ marginTop: -8, alignSelf: "flex-end" }}>
          Forgot password?
        </Link>
        {error && <div className="error-text">{error}</div>}
        <button className="btn primary block" disabled={busy} style={{ height: 42 }}>Sign in</button>
        {canUsePasskeys() && <button type="button" className="btn block" disabled={busy} onClick={passkey}>Sign in with a passkey</button>}
        {providers.social.map((p) => (
          <button key={p} type="button" className="btn block" onClick={() => authClient.signIn.social({ provider: p as "github", callbackURL: next })}>
            {p === "github" && <GitHubLogoIcon />} Continue with {p[0].toUpperCase() + p.slice(1)}
          </button>
        ))}
      </form>
      <p className="muted" style={{ marginTop: 18, textAlign: "center" }}>No account? Ask an administrator for an invite.</p>
    </>
  ));
}
