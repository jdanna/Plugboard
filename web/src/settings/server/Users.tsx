import { DotsHorizontalIcon, EnvelopeClosedIcon, LockClosedIcon, LockOpen1Icon, Pencil1Icon, PlusIcon, StarIcon, TrashIcon } from "@radix-ui/react-icons";
import { useQuery } from "@tanstack/react-query";
import { Tabs } from "radix-ui";
import { useState } from "react";
import { useConfirm } from "../../components/ui/confirm";
import { ActionMenu } from "../../components/ui/menu";
import { usePrompt } from "../../components/ui/prompt";
import { Avatar, Modal, Select, Skeleton, Spinner } from "../../components/ui/primitives";
import { useToast } from "../../components/ui/toast";
import { api } from "../../lib/api";
import { useApiAction, useMe } from "../../lib/hooks";
import { ADD_ROLE_OPTIONS, addRole, roleLabel } from "../../lib/types";
import { colorStyle, formatDate, isEnter, MIN_PASSWORD } from "../../lib/util";
import { passkeyCount, resetTwoStepText } from "../../lib/twoStep";
import { SettingsCard, SettingsSection } from "../Section";
import { ACCESS_KEYS, useEmailStatus, useInstanceInvites, useInstanceUsers, useInstanceWorkspaces, type InstanceUser } from "./shared";

export function UsersSection() {
  const users = useInstanceUsers();
  const invites = useInstanceInvites();
  const email = useEmailStatus();
  const [adding, setAdding] = useState<"invite" | "create" | null>(null);
  const [tab, setTab] = useState("users");
  return (
    <SettingsSection title="Users" description="Every account in your organization. Invite people by email, or create an account with a password."
      actions={<>
        <button className="btn sm" disabled={!email.data?.configured} onClick={() => setAdding("invite")}
          title={email.data?.configured ? "Email someone a link to activate their account" : "Email is not available right now, so invites can't be sent"}>
          <EnvelopeClosedIcon /> Invite by email
        </button>
        <button className="btn sm" onClick={() => setAdding("create")}><PlusIcon /> Create with password</button>
      </>}>
      {adding === "invite" && <InviteUser onDone={(sent) => { setAdding(null); if (sent) setTab("invites"); }} />}
      {adding === "create" && <CreateUser onDone={() => setAdding(null)} />}
      <Tabs.Root value={tab} onValueChange={setTab}>
        <Tabs.List className="tabs-list settings-tabs-inline">
          <Tabs.Trigger className="tabs-trigger" value="users">Users {users.data && <span className="count-badge">{users.data.length}</span>}</Tabs.Trigger>
          <Tabs.Trigger className="tabs-trigger" value="invites">Pending invites {!!invites.data?.length && <span className="count-badge">{invites.data.length}</span>}</Tabs.Trigger>
        </Tabs.List>
        <Tabs.Content value="users"><UserList /></Tabs.Content>
        <Tabs.Content value="invites"><PendingInvites /></Tabs.Content>
      </Tabs.Root>
    </SettingsSection>
  );
}

function UserList() {
  const users = useInstanceUsers();
  const prompt = usePrompt();
  const confirm = useConfirm();
  const run = useApiAction();
  const me = useMe();
  const email = useEmailStatus();
  const [q, setQ] = useState("");
  const [deleting, setDeleting] = useState<InstanceUser | null>(null);
  const setSuperadmin = async (u: InstanceUser, on: boolean) => {
    if (!(await confirm(on
      ? { title: `Make ${u.name} an owner?`, description: "Owners run the whole organization: Organization settings, every workspace's members, creating and deleting workspaces.", confirm: "Make owner" }
      : { title: `Remove ${u.name} as an owner?`, description: "They keep their workspace roles.", confirm: "Remove owner", danger: true }))) return;
    run(() => api.put(`/instance/users/${u.id}/superadmin`, { superadmin: on }),
      { failed: "Couldn't change the owners", ok: on ? `${u.name} is now an owner` : undefined, invalidate: ACCESS_KEYS });
  };
  const setPassword = async (u: InstanceUser) => {
    const pw = await prompt({ title: `Set password for ${u.name}`, label: `New password (${MIN_PASSWORD}+ characters)`, confirm: "Set password",
      secret: true, minLength: MIN_PASSWORD });
    if (pw) run(() => api.post(`/instance/users/${u.id}/password`, { password: pw }), { failed: "Couldn't set password", ok: "Password updated" });
  };
  const sendResetLink = async (u: InstanceUser) => {
    if (!(await confirm({ title: `Email ${u.name} a password reset link?`, confirm: "Send link",
      description: `${u.email} gets a link to choose a new password. Their current password keeps working until they do.` }))) return;
    run(() => api.post(`/instance/users/${u.id}/reset-link`), { failed: "Couldn't send the link", ok: `Reset link sent to ${u.email}` });
  };
  const resetTwoStep = async (u: InstanceUser) => {
    const text = resetTwoStepText(u.name, !!u.two_factor, u.passkeys ?? 0);
    if (!text || !(await confirm({ title: text.title, confirm: u.two_factor ? "Turn off" : "Remove", danger: true, description: text.description }))) return;
    run(() => api.del(`/instance/users/${u.id}/two-factor`), { failed: "Couldn't turn off two-step verification", ok: `Two-step verification is off for ${u.name}`, invalidate: [["instance", "users"]] });
  };
  const setDeactivated = async (u: InstanceUser, on: boolean) => {
    if (on && !(await confirm({ title: `Deactivate ${u.name}?`, confirm: "Deactivate", danger: true,
      description: "They're signed out everywhere and can't sign in or use their API keys until you reactivate them. Their public links, forms, calendar feeds, inbound hooks, webhooks, automations and running imports pass to you and keep working. You become admin where one of these needs it. Where their access is limited, their pane and notebook links are deleted, and so is any other link that would show you more than they could see. An import from a workspace where their access is limited stops, and what it copied is removed. Their pages and items stay as they are, and nothing comes back to them if you reactivate them. After a reactivation, the links and hooks on their private pages that passed to you stop working again." }))) return;
    run(() => api.put(`/instance/users/${u.id}/deactivated`, { deactivated: on }),
      { failed: on ? "Couldn't deactivate" : "Couldn't reactivate", ok: on ? `${u.name} is deactivated` : `${u.name} can sign in again`, invalidate: ACCESS_KEYS });
  };
  const list = (users.data ?? []).filter((u) => !q || `${u.name} ${u.email}`.toLowerCase().includes(q.toLowerCase()));
  return (
    <SettingsCard>
      <input className="input" placeholder="Search people…" aria-label="Search people" value={q} onChange={(e) => setQ(e.target.value)} />
      {users.isLoading && <Skeleton rows={3} />}
      <div className="settings-subsection">
        {list.map((u) => (
          <div key={u.id} className="list-row">
            <Avatar name={u.name} image={u.image} seed={u.id} size="lg" />
            <div className="grow">
              <div className="strong">{u.name}{u.id === me.data?.user.id ? " (you)" : ""}</div>
              <div className="hint truncate">{u.email}{u.created_at ? ` · joined ${formatDate(u.created_at)}` : ""}</div>
            </div>
            <div className="list-row-end">
              {u.deactivated_at && <span className="pill" title={`Deactivated ${formatDate(u.deactivated_at)}`}>Deactivated</span>}
              {u.superadmin && <span className="pill solid" style={colorStyle("violet")}>Owner</span>}
              {u.two_factor && <span className="pill" title="Two-step verification with an authenticator app is on">Two-step</span>}
              {!!u.passkeys && <span className="pill" title="Passkeys sign in without the password and the code">{passkeyCount(u.passkeys)}</span>}
              <span className="hint" title={u.workspaces.map((w) => `${w.workspace_name} (${w.role})`).join(", ")}>
                {u.workspaces.length ? `${u.workspaces.length} ${u.workspaces.length === 1 ? "workspace" : "workspaces"}` : "No workspaces"}
              </span>
              <ActionMenu align="end" items={[
                { label: u.superadmin ? "Remove as owner…" : "Make owner…", icon: <StarIcon />, onSelect: () => setSuperadmin(u, !u.superadmin) },
                { label: "Set password…", icon: <Pencil1Icon />, onSelect: () => setPassword(u) },
                ...(email.data?.configured && !u.deactivated_at
                  ? [{ label: "Send password reset link…", icon: <EnvelopeClosedIcon />, onSelect: () => sendResetLink(u) }] : []),
                ...((u.two_factor || !!u.passkeys) && u.id !== me.data?.user.id
                  ? [{ label: resetTwoStepText(u.name, !!u.two_factor, u.passkeys ?? 0)!.label, icon: <LockOpen1Icon />, onSelect: () => resetTwoStep(u) }] : []),
                ...(u.id === me.data?.user.id ? [] : [
                  { kind: "separator" } as const,
                  u.deactivated_at
                    ? { label: "Reactivate", icon: <LockOpen1Icon />, onSelect: () => setDeactivated(u, false) }
                    : { label: "Deactivate…", icon: <LockClosedIcon />, onSelect: () => setDeactivated(u, true) },
                  { label: "Delete user…", icon: <TrashIcon />, danger: true, onSelect: () => setDeleting(u) },
                ]),
              ]}>
                <button className="btn ghost icon sm" aria-label={`${u.name} options`}><DotsHorizontalIcon /></button>
              </ActionMenu>
            </div>
          </div>
        ))}
        {users.data && !list.length && <p className="hint">Nobody matches “{q}”.</p>}
      </div>
      {deleting && <DeleteUser user={deleting} onClose={() => setDeleting(null)} />}
    </SettingsCard>
  );
}

/** What a deletion does in one workspace (`GET /instance/users/{id}/deletion`). */
interface DeletionWorkspace {
  id: string; name: string; role: string | null; your_role: string | null; only_admin: boolean; made_admin: boolean;
  links: number; forms: number; hooks: number; private_pages: number; pages: number; automations: number; webhooks: number;
}
const HANDED_OVER: [keyof DeletionWorkspace, string, string][] = [
  ["links", "public link", "public links"], ["forms", "form", "forms"], ["hooks", "inbound webhook", "inbound webhooks"],
  ["private_pages", "private page or folder", "private pages and folders"], ["pages", "shared page or folder", "shared pages and folders"],
  ["automations", "automation", "automations"], ["webhooks", "outgoing webhook", "outgoing webhooks"],
];

/** Deleting for good: shows what passes to you, per workspace, and asks for the email to confirm. */
function DeleteUser({ user, onClose }: { user: InstanceUser; onClose: () => void }) {
  const run = useApiAction();
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const plan = useQuery({ queryKey: ["user-deletion", user.id], gcTime: 0,
    queryFn: () => api.get<{ workspaces: DeletionWorkspace[] }>(`/instance/users/${user.id}/deletion`) });
  const ready = typed.trim().toLowerCase() === user.email.toLowerCase() && !!plan.data && !busy;
  const remove = async () => {
    setBusy(true);
    const ok = await run(() => api.del(`/instance/users/${user.id}`), { failed: "Couldn't delete user", ok: `${user.name} was deleted`, invalidate: [...ACCESS_KEYS, ["boards"], ["folders"], ["notebooks"], ["panes"]] });
    setBusy(false);
    if (ok !== undefined) onClose();
  };
  return (
    <Modal open onOpenChange={(o) => !o && onClose()} title={`Delete ${user.name}?`} wide
      description="This can't be undone. Their account, sessions, API keys and Home layouts go. What they owned becomes yours; their items, comments and history stay, without an author."
      footer={<><button className="btn ghost" onClick={onClose}>Cancel</button><button className="btn danger solid" disabled={!ready} onClick={remove}>Delete user</button></>}>
      {plan.isLoading && <Spinner />}
      {plan.data && (
        <div className="stack">
          {!plan.data.workspaces.length && <p className="hint">They aren't in any workspace and own nothing.</p>}
          {plan.data.workspaces.map((w) => {
            const given = HANDED_OVER.filter(([k]) => (w[k] as number) > 0).map(([k, one, many]) => `${w[k]} ${w[k] === 1 ? one : many}`);
            return (
              <div key={w.id} className="deletion-ws">
                <div className="strong">{w.name}{w.role && <span className="hint"> · {roleLabel(w.role)}</span>}</div>
                <div className="hint">{given.length ? `Becomes yours: ${given.join(", ")}.` : "Nothing to hand over."}</div>
                {w.made_admin && <div className="hint">You'll be made admin here{w.your_role ? "" : " (you're not a member yet)"}{w.only_admin ? ": they're its only admin" : ", so their links, forms and private pages keep working"}.</div>}
              </div>
            );
          })}
          <label className="stack" style={{ gap: 6 }}>
            <span className="hint">Type <strong>{user.email}</strong> to confirm</span>
            <input className="input" value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" aria-label="Email to confirm"
              onKeyDown={(e) => isEnter(e) && ready && remove()} />
          </label>
        </div>
      )}
    </Modal>
  );
}

function PendingInvites() {
  const run = useApiAction();
  const invites = useInstanceInvites();
  const invalidate = [["instance", "invites"]];
  return (
    <SettingsCard>
      {invites.isLoading && <Spinner />}
      {invites.data && !invites.data.length && <p className="hint">No pending invites.</p>}
      {invites.data?.map((i) => (
        <div key={i.id} className="list-row">
          <div className="grow">
            <div className="truncate strong">{i.email}</div>
            <div className="hint">{i.workspace_name} · {roleLabel(i.role)} · {i.expired ? "expired" : `expires ${formatDate(i.expires_at)}`}</div>
          </div>
          <button className="btn ghost sm" onClick={() => run(() => api.post(`/invites/${i.id}/resend`), { failed: "Couldn't resend", ok: `Invite re-sent to ${i.email}`, invalidate })}>Resend</button>
          <button className="btn ghost sm danger" onClick={() => run(() => api.del(`/invites/${i.id}`), { failed: "Couldn't revoke", ok: "Invite revoked", invalidate })}>Revoke</button>
        </div>
      ))}
    </SettingsCard>
  );
}

/** What follows an invite: null after a failure, so the form and its values stay (the toast of `run` names the
 *  reason: the member limit, an address). Else the message and if an email went out. */
export function inviteOutcome(email: string, r: { added?: boolean } | undefined): { message: string; sent: boolean } | null {
  if (!r) return null;
  return { message: r.added ? `${email} already had an account and was added` : `Invite sent to ${email}`, sent: !r.added };
}

/** Email someone a link to activate an account in a workspace (existing accounts are just added). */
function InviteUser({ onDone }: { onDone: (sent: boolean) => void }) {
  const run = useApiAction();
  const toast = useToast();
  const workspaces = useInstanceWorkspaces();
  const [form, setForm] = useState({ email: "", workspace_id: "", role: "member" });
  const [busy, setBusy] = useState(false);
  return (
    <SettingsCard title="Invite by email" description="They get an email with a link to choose a name and password. It works once and expires.">
      <form className="stack" onSubmit={async (e) => {
        e.preventDefault();
        if (!form.workspace_id) return;
        setBusy(true);
        const r = await run(() => api.post<{ invited?: boolean; added?: boolean }>("/instance/invites", { ...form, ...addRole(form.role) }),
          { failed: "Couldn't invite", invalidate: ACCESS_KEYS });
        setBusy(false);
        const next = inviteOutcome(form.email, r);
        if (!next) return;
        toast.info(next.message);
        onDone(next.sent);
      }}>
        <div className="settings-form-row wrap">
          <input className="input grow" type="email" placeholder="email@company.com" aria-label="Email" autoFocus
            value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} required />
          <Select value={form.workspace_id || undefined} onChange={(v) => setForm({ ...form, workspace_id: v })} placeholder="Choose a workspace"
            className="select-wide" ariaLabel="Workspace" options={(workspaces.data ?? []).map((w) => ({ value: w.id, label: w.name }))} />
          <Select value={form.role} onChange={(r) => setForm({ ...form, role: r })} options={ADD_ROLE_OPTIONS} className="role-select wide" ariaLabel="Role" />
        </div>
        <div className="row">
          <span className="spacer" />
          <button type="button" className="btn ghost" onClick={() => onDone(false)}>Cancel</button>
          <button className="btn primary" disabled={busy || !form.workspace_id}>Send invite</button>
        </div>
      </form>
    </SettingsCard>
  );
}

/** Accounts with a password, for people without email access or testers. */
function CreateUser({ onDone }: { onDone: () => void }) {
  const run = useApiAction();
  const workspaces = useInstanceWorkspaces();
  const [form, setForm] = useState({ name: "", email: "", password: "", workspace_id: "", role: "member" });
  const [busy, setBusy] = useState(false);
  const set = (k: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement>) => setForm({ ...form, [k]: e.target.value });
  return (
    <SettingsCard title="Create with password" description="The person signs in with this email and password; share them yourself.">
      <form className="stack" onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        const ok = await run(() => api.post("/instance/users", { ...form, ...addRole(form.role), workspace_id: form.workspace_id || null }),
          { failed: "Couldn't create account", ok: `Account created for ${form.email}`, invalidate: ACCESS_KEYS });
        setBusy(false);
        if (ok !== undefined) onDone();
      }}>
        <div className="settings-form-row wrap">
          <input className="input grow" placeholder="Name" aria-label="Name" value={form.name} onChange={set("name")} required />
          <input className="input grow" type="email" placeholder="email@company.com" aria-label="Email" value={form.email} onChange={set("email")} required />
          <input className="input grow" type="text" autoComplete="new-password" placeholder="Password (8+ characters)" aria-label="Password" minLength={8}
            value={form.password} onChange={set("password")} required />
        </div>
        <div className="settings-form-row wrap">
          <Select value={form.workspace_id || "none"} onChange={(v) => setForm({ ...form, workspace_id: v === "none" ? "" : v })} className="grow" ariaLabel="Workspace"
            options={[{ value: "none", label: "Don't add to a workspace" }, ...(workspaces.data ?? []).map((w) => ({ value: w.id, label: `Add to ${w.name}` }))]} />
          {form.workspace_id && <Select value={form.role} onChange={(r) => setForm({ ...form, role: r })} options={ADD_ROLE_OPTIONS} className="role-select wide" ariaLabel="Role" />}
        </div>
        <div className="row">
          <span className="spacer" />
          <button type="button" className="btn ghost" onClick={onDone}>Cancel</button>
          <button className="btn primary" disabled={busy}>Create account</button>
        </div>
      </form>
    </SettingsCard>
  );
}
