import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Field, Skeleton } from "../../components/ui/primitives";
import { useToast } from "../../components/ui/toast";
import { api, errorMessage } from "../../lib/api";
import { authClient } from "../../lib/auth";
import { useMe } from "../../lib/hooks";
import { PasskeysCard, TwoStepCard } from "./TwoStep";
import { SettingsCard, SettingsSection } from "../Section";

export function SecuritySection() {
  const toast = useToast();
  const me = useMe();
  const accounts = useQuery({
    queryKey: ["auth-accounts"],
    queryFn: async () => {
      const r = await authClient.listAccounts();
      if (r.error) throw new Error(r.error.message ?? "Couldn't load sign-in methods");
      return r.data ?? [];
    },
  });
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const hasPassword = accounts.data?.some((a) => a.providerId === "credential");
  const social = accounts.data?.filter((a) => a.providerId !== "credential").map((a) => a.providerId) ?? [];

  const [linkSent, setLinkSent] = useState<string | null>(null);
  const sendSetLink = async () => {
    setError(null);
    setBusy(true);
    try {
      const r = await api.post<{ email: string }>("/me/password-link");
      setLinkSent(r.email);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const submit = async () => {
    setError(null);
    if (next.length < 8) return setError("New password must be at least 8 characters");
    if (next !== confirm) return setError("New passwords don't match");
    setBusy(true);
    const r = await authClient.changePassword({ currentPassword: current, newPassword: next, revokeOtherSessions: true });
    setBusy(false);
    if (r.error) return setError(r.error.message ?? "Couldn't change password");
    setCurrent(""); setNext(""); setConfirm("");
    toast.info("Password changed");
  };

  return (
    <SettingsSection title="Security">
      <SettingsCard title="Password">
        {accounts.isLoading ? <Skeleton rows={3} /> : !hasPassword && social.length ? (
          <p className="muted">
            You sign in with {social.map((p) => p[0].toUpperCase() + p.slice(1)).join(" or ")}, so there's no
            password to change. An owner can set one for you under Organization → Users.
          </p>
        ) : !hasPassword ? (
          <div className="stack settings-narrow">
            <p className="muted">
              You sign in with links we email you. To sign in with a password too, we email you a link to choose one.
            </p>
            {linkSent ? <p className="muted">Sent to {linkSent}. Open it on this device to choose your password.</p> : (
              <div><button className="btn primary" disabled={busy} onClick={sendSetLink}>Email me a link to set a password</button></div>
            )}
            {error && <div className="error-text">{error}</div>}
          </div>
        ) : (
          <form className="stack settings-narrow" onSubmit={(e) => { e.preventDefault(); submit(); }}>
            <Field label="Current password"><input className="input" type="password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} /></Field>
            <Field label="New password" hint="At least 8 characters."><input className="input" type="password" autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} /></Field>
            <Field label="Confirm new password" error={error}><input className="input" type="password" autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} /></Field>
            <p className="muted">A password change signs you out of your other devices.</p>
            <div><button className="btn primary" type="submit" disabled={busy || !current || !next}>Change password</button></div>
          </form>
        )}
      </SettingsCard>
      {/* Their places are held while the sign-in methods load, so the page doesn't grow card by card. */}
      {accounts.isLoading ? (
        <>
          <SettingsCard title="Two-step verification"><Skeleton rows={1} /></SettingsCard>
          <SettingsCard title="Passkeys"><Skeleton rows={1} /></SettingsCard>
        </>
      ) : me.data && (
        <>
          <TwoStepCard me={me.data} hasPassword={!!hasPassword} />
          <PasskeysCard hasPassword={!!hasPassword} />
        </>
      )}
    </SettingsSection>
  );
}
