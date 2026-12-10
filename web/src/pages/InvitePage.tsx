/** Opened from an invite email: pick a name and password to activate the account, then sign in. */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { BrandMark } from "../components/ui/BrandMark";
import { Field, Spinner } from "../components/ui/primitives";
import { storeWorkspaceId } from "../layout/workspace";
import { api, errorMessage } from "../lib/api";
import { authClient } from "../lib/auth";
import { needsSecondStep } from "../lib/twoStep";

interface InviteInfo { email: string; workspace: string; invited_by: string | null; account_exists: boolean }

export function InvitePage() {
  const { token = "" } = useParams();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const info = useQuery({ queryKey: ["invite", token], queryFn: () => api.get<InviteInfo>(`/invites/accept/${token}`), retry: false });
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const accept = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!info.data) return;
    setBusy(true);
    setError(null);
    try {
      const r = await api.post<{ existing_account: boolean; workspace_id: string }>(`/invites/accept/${token}`, { name, password });
      storeWorkspaceId(r.workspace_id);
      if (r.existing_account) {
        navigate(`/signin?next=${encodeURIComponent("/")}`, { replace: true });
        return;
      }
      const res = await authClient.signIn.email({ email: info.data.email, password });
      if (res.error) throw new Error(res.error.message ?? "Couldn't sign in");
      qc.clear();
      // Two-step verification is on for this account: the sign-in page asks for the code.
      navigate(needsSecondStep(res.data) ? "/signin?step=code" : "/", { replace: true });
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="auth-wrap">
      <div className="auth-card">
        <div className="brand" style={{ padding: 0 }}><BrandMark /><span className="brand-name">Plugboard</span></div>
        {info.isLoading ? <Spinner /> : info.error || !info.data ? (
          <>
            <h1 style={{ marginBottom: 12 }}>Invite unavailable</h1>
            <p className="muted">{errorMessage(info.error)}</p>
            <p style={{ marginTop: 18 }}><Link to="/signin">Go to sign in</Link></p>
          </>
        ) : (
          <>
            <h1 style={{ marginBottom: 8 }}>Join {info.data.workspace}</h1>
            <p className="muted" style={{ marginBottom: 24 }}>
              {info.data.invited_by ? `${info.data.invited_by} invited you.` : "You've been invited."}{" "}
              {info.data.account_exists ? "You already have an account; accept to add the workspace, then sign in." : "Activate your account to get started."}
            </p>
            <form className="card stack" onSubmit={accept} style={{ gap: 16 }}>
              <Field label="Email"><input className="input" value={info.data.email} readOnly disabled /></Field>
              {!info.data.account_exists && <>
                <Field label="Your name"><input className="input" autoComplete="name" value={name} onChange={(e) => setName(e.target.value)} required autoFocus /></Field>
                <Field label="Choose a password" hint="At least 8 characters">
                  <input className="input" type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} required minLength={8} />
                </Field>
              </>}
              {error && <div className="error-text">{error}</div>}
              <button className="btn primary block" disabled={busy} style={{ height: 42 }}>
                {info.data.account_exists ? "Accept invite" : "Activate account"}
              </button>
            </form>
          </>
        )}
      </div>
    </div>
  );
}
