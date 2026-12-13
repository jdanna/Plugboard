/** Settings → Account → Security: two-step verification with an authenticator app (TOTP) and passkeys. Both editions
 *  have them. `TotpSetup` is also the hosted screen for an organization that requires two-step verification
 *  (src/saas/TotpRequired.tsx). The calls are in lib/twoStep.ts.
 *
 *  Both need a password: a sign-in link and a social sign-in never ask for the code. A person without a password sees
 *  a note and sets one first in the card Password (Security.tsx). The server refuses with 409 `password_required`. */
import { Pencil1Icon, TrashIcon } from "@radix-ui/react-icons";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { renderSVG } from "uqr";
import { useConfirm } from "../../components/ui/confirm";
import { Field, Modal, Spinner } from "../../components/ui/primitives";
import { usePrompt } from "../../components/ui/prompt";
import { useToast } from "../../components/ui/toast";
import { saveFile } from "../../lib/api";
import type { Me } from "../../lib/types";
import { copy } from "../../lib/util";
import {
  addPasskey, backupCodesText, canUsePasskeys, deletePasskey, disableTotp, groupSecret, listPasskeys, looksLikeTotp,
  newBackupCodes, passkeyCancelled, passkeyGrant, renamePasskey, startTotp, totpSecret, verifyTotp, type TotpStart,
} from "../../lib/twoStep";
import { SettingsCard } from "../Section";

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The backup codes, with Copy and Download. They show once: the server keeps them encrypted. */
export function BackupCodes({ codes, where }: { codes: string[]; where: string }) {
  const toast = useToast();
  const text = backupCodesText(codes, where);
  return (
    <div className="stack" style={{ gap: 8 }}>
      <p className="muted">
        Keep these backup codes in a safe place. Each code signs you in once when you don't have your app. They show
        only now.
      </p>
      <div className="backup-codes mono">{codes.map((c) => <span key={c}>{c}</span>)}</div>
      <div className="row" style={{ gap: 8 }}>
        <button type="button" className="btn" onClick={() => copy(text).then(() => toast.info("Backup codes copied"), (e) => toast.error("The codes were not copied", e))}>Copy</button>
        <button type="button" className="btn" onClick={() => saveFile(new Blob([text], { type: "text/plain" }), "plugboard-backup-codes.txt")}>Download</button>
      </div>
    </div>
  );
}

/** The note for a person without a password, in place of a setup. */
export const PASSWORD_FIRST = "Set a password first.";

/** The setup of an authenticator app: the password, then the QR code and a code from the app, then the backup codes.
 *  Only for a person with a password. `onDone` runs when the person closes the backup codes. `later`: `/me` is read
 *  again only in `onDone`, not when the app is on (the hosted setup screen would else close before the codes show).
 *  `onCodes`: the parent shows the backup codes itself. The setup calls it before it reads `/me` again, because the new
 *  `/me` can make the parent unmount the setup. */
export function TotpSetup({ where, onDone, onCancel, onCodes, later }: {
  where: string; onDone: () => void; onCancel?: () => void; onCodes?: (codes: string[]) => void; later?: boolean;
}) {
  const qc = useQueryClient();
  const [password, setPassword] = useState("");
  const [started, setStarted] = useState<TotpStart | null>(null);
  const [code, setCode] = useState("");
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const qr = useMemo(() => (started ? renderSVG(started.totpURI, { border: 2 }) : ""), [started]);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  };
  const start = () => run(async () => {
    setStarted(await startTotp(password));
    setPassword("");
  });
  const verify = () => run(async () => {
    await verifyTotp(code);
    if (onCodes && started) onCodes(started.backupCodes);
    else setDone(true);
    // Two-step verification is on: `/me` says so (and a hosted organization's rule lets the person in).
    if (!later) await qc.invalidateQueries({ queryKey: ["me"] });
  });

  if (done && started) {
    return (
      <div className="stack settings-narrow-wide">
        <p><strong>Two-step verification is on.</strong></p>
        <BackupCodes codes={started.backupCodes} where={where} />
        <div><button type="button" className="btn primary" onClick={onDone}>I saved my backup codes</button></div>
      </div>
    );
  }
  if (started) {
    const secret = totpSecret(started.totpURI);
    return (
      <form className="stack settings-narrow-wide" onSubmit={(e) => { e.preventDefault(); verify(); }}>
        <p className="muted">
          Scan this code with an authenticator app (for example Google Authenticator, Microsoft Authenticator, 1Password or
          Bitwarden). Then type the 6-digit code that the app shows.
        </p>
        <div className="two-step-qr" role="img" aria-label="QR code for the authenticator app" dangerouslySetInnerHTML={{ __html: qr }} />
        <Field label="Can't scan? Type this key into the app" hint="Time-based, 6 digits, 30 seconds.">
          <code className="mono two-step-secret">{groupSecret(secret)}</code>
        </Field>
        <Field label="Code from the app" error={error}>
          <input className="input" inputMode="numeric" autoComplete="one-time-code" maxLength={9} value={code}
            onChange={(e) => setCode(e.target.value)} autoFocus />
        </Field>
        <div className="row" style={{ gap: 8 }}>
          <button type="submit" className="btn primary" disabled={busy || !looksLikeTotp(code)}>Turn on</button>
          {onCancel && <button type="button" className="btn ghost" onClick={onCancel}>Cancel</button>}
        </div>
      </form>
    );
  }
  return (
    <form className="stack settings-narrow" onSubmit={(e) => { e.preventDefault(); start(); }}>
      <Field label="Your password" hint="To change how you sign in, type your password." error={error}>
        <input className="input" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} autoFocus />
      </Field>
      <div className="row" style={{ gap: 8 }}>
        <button type="submit" className="btn primary" disabled={busy || !password}>Continue</button>
        {onCancel && <button type="button" className="btn ghost" onClick={onCancel}>Cancel</button>}
      </div>
    </form>
  );
}

/** A dialog that asks for the password before a change. */
function PasswordStep({ open, title, action, danger, onClose, onConfirm, children }: {
  open: boolean; title: string; action: string; danger?: boolean; onClose: () => void;
  onConfirm: (password: string) => Promise<void>; children?: React.ReactNode;
}) {
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const close = () => { setPassword(""); setError(null); onClose(); };
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      await onConfirm(password);
      setPassword("");
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open={open} onOpenChange={(o) => { if (!o) close(); }} title={title}
      footer={<>
        <button className="btn ghost" onClick={close}>Cancel</button>
        <button className={danger ? "btn danger solid" : "btn primary"} disabled={busy || !password} onClick={submit}>{action}</button>
      </>}>
      <form className="stack" onSubmit={(e) => { e.preventDefault(); submit(); }}>
        {children}
        <Field label="Your password" error={error}>
          <input className="input" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} autoFocus />
        </Field>
      </form>
    </Modal>
  );
}

/** The card "Two-step verification". `hasPassword`: without a password, the card shows a note and no setup. */
export function TwoStepCard({ me, hasPassword }: { me: Me; hasPassword: boolean }) {
  const qc = useQueryClient();
  const toast = useToast();
  const on = !!(me as Me & { two_factor?: boolean }).two_factor;
  const where = `${me.user.email} at ${location.host}`;
  const [setup, setSetup] = useState(false);
  const [dialog, setDialog] = useState<"codes" | "off" | null>(null);
  const [codes, setCodes] = useState<string[] | null>(null);

  return (
    <SettingsCard title="Two-step verification"
      description="After your password, Plugboard asks for a code from an authenticator app on your phone. Someone who learns your password still can't sign in.">
      {codes ? (
        <div className="stack settings-narrow-wide">
          <BackupCodes codes={codes} where={where} />
          <div><button className="btn primary" onClick={() => setCodes(null)}>I saved my backup codes</button></div>
        </div>
      ) : on ? (
        <div className="stack">
          <p><strong>On.</strong> <span className="muted">You sign in with your password and a code from your app, or with a passkey.</span></p>
          <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
            <button className="btn" onClick={() => setDialog("codes")}>Make new backup codes</button>
            <button className="btn danger" onClick={() => setDialog("off")}>Turn off</button>
          </div>
        </div>
      ) : !hasPassword ? (
        <p className="muted"><strong>Off.</strong> {PASSWORD_FIRST} Use the card Password above.</p>
      ) : setup ? (
        <TotpSetup where={where} onCancel={() => setSetup(false)} onDone={() => setSetup(false)}
          onCodes={(c) => { setSetup(false); setCodes(c); }} />
      ) : (
        <div className="stack">
          <p className="muted"><strong>Off.</strong></p>
          <div><button className="btn primary" onClick={() => setSetup(true)}>Set up an authenticator app</button></div>
        </div>
      )}
      <PasswordStep open={dialog === "codes"} title="Make new backup codes" action="Make new codes"
        onClose={() => setDialog(null)}
        onConfirm={async (pw) => {
          const r = await newBackupCodes(pw);
          setDialog(null);
          setCodes(r.backupCodes);
        }}>
        <p className="muted">Your old backup codes stop working.</p>
      </PasswordStep>
      <PasswordStep open={dialog === "off"} title="Turn off two-step verification" action="Turn off" danger
        onClose={() => setDialog(null)}
        onConfirm={async (pw) => {
          await disableTotp(pw);
          setDialog(null);
          await qc.invalidateQueries({ queryKey: ["me"] });
          toast.info("Two-step verification is off");
        }}>
        <p className="muted">After this, your password alone signs you in. Your backup codes stop working.</p>
      </PasswordStep>
    </SettingsCard>
  );
}

/** The proof before a passkey is added: the password. */
function GrantStep({ open, onClose, onGranted }: { open: boolean; onClose: () => void; onGranted: () => void }) {
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const ready = !!value;
  const close = () => { setValue(""); setError(null); onClose(); };
  const submit = async () => {
    if (!ready) return;
    setBusy(true);
    setError(null);
    try {
      await passkeyGrant(value);
      setValue("");
      onGranted();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open={open} onOpenChange={(o) => { if (!o) close(); }} title="Add a passkey"
      footer={<>
        <button className="btn ghost" onClick={close}>Cancel</button>
        <button className="btn primary" disabled={busy || !ready} onClick={submit}>Continue</button>
      </>}>
      <form className="stack" onSubmit={(e) => { e.preventDefault(); submit(); }}>
        <p className="muted">A passkey signs in without your password and without a code. To add one, confirm that it is you.</p>
        <Field label="Your password" error={error}>
          <input className="input" type="password" autoComplete="current-password" value={value} onChange={(e) => setValue(e.target.value)} autoFocus />
        </Field>
      </form>
    </Modal>
  );
}

/** The card "Passkeys". The password proves the person before a passkey is added: without one, the card shows a note. */
export function PasskeysCard({ hasPassword }: { hasPassword: boolean }) {
  const toast = useToast();
  const confirm = useConfirm();
  const prompt = usePrompt();
  const supported = canUsePasskeys();
  const keys = useQuery({ queryKey: ["passkeys"], queryFn: listPasskeys });
  const [busy, setBusy] = useState(false);
  /** The name of the passkey that waits for the proof. */
  const [pending, setPending] = useState<string | null>(null);
  const act = async (fn: () => Promise<unknown>, failed: string) => {
    setBusy(true);
    try {
      await fn();
      await keys.refetch();
    } catch (e) {
      if (!passkeyCancelled(e)) toast.error(failed, e);
    } finally {
      setBusy(false);
    }
  };
  const add = async () => {
    const name = await prompt({ title: "Add a passkey", label: "Name", value: defaultPasskeyName(), confirm: "Continue" });
    if (name === null) return;
    setPending(name.trim() || "Passkey");
  };
  /** The proof was accepted: the server holds a grant for this session for 5 minutes. Now the browser makes the key. */
  const granted = async () => {
    const name = pending ?? "Passkey";
    setPending(null);
    await act(async () => {
      await addPasskey(name);
      toast.info("Passkey added");
    }, "The passkey was not added");
  };
  const rename = async (id: string, current: string) => {
    const name = await prompt({ title: "Rename the passkey", label: "Name", value: current });
    if (name === null || !name.trim() || name.trim() === current) return;
    await act(() => renamePasskey(id, name.trim()), "The passkey was not renamed");
  };
  const remove = async (id: string, name: string) => {
    if (!(await confirm({ title: `Remove ${name}?`, description: "You can't sign in with this passkey after this. Also remove it from the device or password manager that holds it.", confirm: "Remove", danger: true }))) return;
    await act(() => deletePasskey(id), "The passkey was not removed");
  };

  return (
    <SettingsCard title="Passkeys"
      description={`Sign in with your fingerprint, face or device PIN instead of your password and code. A passkey works only at this address (${location.host}). If the address of your organization changes, add your passkeys again.`}
      actions={supported ? <button className="btn" disabled={busy || !hasPassword} onClick={add}>Add a passkey</button> : undefined}>
      {!supported && <p className="muted">This browser can't make passkeys.</p>}
      {supported && !hasPassword && <p className="muted">{PASSWORD_FIRST} Use the card Password above.</p>}
      <GrantStep open={pending !== null} onClose={() => setPending(null)} onGranted={granted} />
      {keys.isLoading ? <Spinner /> : keys.error ? <p className="error-text">{message(keys.error)}</p> : !keys.data?.length ? (
        <p className="muted">You have no passkeys.</p>
      ) : (
        <ul className="passkey-list">
          {keys.data.map((k) => {
            const name = k.name || "Passkey";
            return (
              <li key={k.id} className="row" style={{ gap: 8 }}>
                <span style={{ flex: 1, minWidth: 0 }}>
                  <strong>{name}</strong>
                  {k.createdAt && <span className="muted"> · added {new Date(k.createdAt).toLocaleDateString()}</span>}
                  {k.backedUp && <span className="muted"> · synced</span>}
                </span>
                <button className="btn ghost icon" aria-label={`Rename ${name}`} disabled={busy} onClick={() => rename(k.id, name)}><Pencil1Icon /></button>
                <button className="btn ghost icon" aria-label={`Remove ${name}`} disabled={busy} onClick={() => remove(k.id, name)}><TrashIcon /></button>
              </li>
            );
          })}
        </ul>
      )}
    </SettingsCard>
  );
}

/** A first name for a new passkey: the kind of device. */
function defaultPasskeyName(): string {
  const ua = navigator.userAgent;
  if (/iPhone|iPad/.test(ua)) return "iPhone or iPad";
  if (/Android/.test(ua)) return "Android";
  if (/Mac OS X/.test(ua)) return "Mac";
  if (/Windows/.test(ua)) return "Windows";
  return "Passkey";
}
