import { GitHubLogoIcon } from "@radix-ui/react-icons";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { BrandMark } from "../components/ui/BrandMark";
import { Field } from "../components/ui/primitives";
import { authClient, authProviders } from "../lib/auth";

/** Sign-in. There are no sign-ups: administrators add people (invites, Settings → Users). */
export function AuthPage() {
  const [params] = useSearchParams();
  const next = params.get("next") || "/";
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [providers, setProviders] = useState<{ social: string[] }>({ social: [] });
  useEffect(() => { authProviders().then(setProviders); }, []);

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
    qc.clear();
    navigate(next, { replace: true });
  };

  return (
    <div className="auth-wrap">
      <div className="auth-card">
        <div className="brand" style={{ padding: 0 }}><BrandMark /><span className="brand-name">Plugboard</span></div>
        <h1 style={{ marginBottom: 24 }}>Sign in</h1>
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
          {providers.social.map((p) => (
            <button key={p} type="button" className="btn block" onClick={() => authClient.signIn.social({ provider: p as "github", callbackURL: next })}>
              {p === "github" && <GitHubLogoIcon />} Continue with {p[0].toUpperCase() + p.slice(1)}
            </button>
          ))}
        </form>
        <p className="muted" style={{ marginTop: 18, textAlign: "center" }}>No account? Ask an administrator for an invite.</p>
      </div>
    </div>
  );
}
