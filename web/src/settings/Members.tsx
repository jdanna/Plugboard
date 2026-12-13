import { DotsHorizontalIcon, ExitIcon, LockClosedIcon, Pencil1Icon, PlusIcon } from "@radix-ui/react-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Popover } from "radix-ui";
import { useEffect, useId, useRef, useState } from "react";
import { useConfirm } from "../components/ui/confirm";
import { PopoverBox } from "../components/ui/HoverScroll";
import { ActionMenu, type MenuEntry } from "../components/ui/menu";
import { usePrompt } from "../components/ui/prompt";
import { Avatar, Select, Skeleton } from "../components/ui/primitives";
import { useToast } from "../components/ui/toast";
import { useWorkspace } from "../layout/workspace";
import { api } from "../lib/api";
import { useApiAction, useDebounced, useMe, useMembers } from "../lib/hooks";
import { ADD_ROLE_OPTIONS, addRole, ROLE_OPTIONS, roleLabel, type User, type Workspace } from "../lib/types";
import { formatDate, isEnter, MIN_PASSWORD } from "../lib/util";
import { AccessDialog } from "./AccessDialog";
import { SettingsCard, SettingsSection } from "./Section";

const LAST_ADMIN = "A workspace needs at least one admin. Make someone else an admin first.";
const NO_ADMIN_LEFT = "The only admin. As a superadmin you can still change this, leaving the workspace without one.";

/** One member with their role and actions. The server refuses to leave a workspace without an admin unless a
 *  superadmin does it, so the only admin's role and removal are locked (`locked`) for everyone else. */
export function MemberRow({ member, role, you, soleAdmin, locked, restricted, deactivated, onRole, onRemove, actions = [] }: {
  member: Pick<User, "id" | "name" | "email" | "image">; role: string; you: boolean; soleAdmin: boolean; locked: boolean; restricted?: boolean;
  deactivated?: boolean;
  onRole: (role: string) => void; onRemove: () => void; actions?: MenuEntry[];
}) {
  const lock = soleAdmin && locked;
  return (
    <div className="list-row">
      <Avatar name={member.name} image={member.image} seed={member.id} size="lg" />
      <div className="grow">
        <div className="strong truncate">{member.name}{you ? " (you)" : ""}</div>
        <div className="hint truncate">{member.email}</div>
      </div>
      <div className="list-row-end">
        {deactivated && <span className="pill" title="A superadmin deactivated this account: it can't sign in">Deactivated</span>}
        {restricted && <span className="pill" title="Sees only some pages">Limited access</span>}
        {soleAdmin && <span className="pill" title={locked ? LAST_ADMIN : NO_ADMIN_LEFT}>Only admin</span>}
        <Select value={role} onChange={onRole} className="role-select" ariaLabel={`${member.name}'s role`}
          options={lock ? ROLE_OPTIONS.map((o) => ({ ...o, disabled: o.value !== "admin" })) : ROLE_OPTIONS} />
        <ActionMenu align="end" items={[
          ...actions,
          { kind: "separator" },
          { label: you ? "Leave workspace…" : "Remove from workspace…", icon: <ExitIcon />, danger: true, disabled: lock, title: lock ? LAST_ADMIN : undefined, onSelect: onRemove },
        ]}>
          <button className="btn ghost icon sm" aria-label={`${member.name} options`}><DotsHorizontalIcon /></button>
        </ActionMenu>
      </div>
    </div>
  );
}

export function MembersSection() {
  const workspace = useWorkspace()!;
  const members = useMembers(workspace.id);
  const me = useMe();
  const qc = useQueryClient();
  const toast = useToast();
  const run = useApiAction();
  const confirm = useConfirm();
  const prompt = usePrompt();
  const [email, setEmail] = useState("");
  const [role, setRole] = useState("member");
  const [accessFor, setAccessFor] = useState<User | null>(null);
  const soleAdmin = (members.data ?? []).filter((m) => m.role === "admin").length <= 1;
  const invite = useMutation({
    mutationFn: () => api.post<{ invited?: boolean; email?: string }>(`/workspaces/${workspace.id}/members`, { email, ...addRole(role) }),
    onSuccess: (r) => {
      setEmail("");
      qc.invalidateQueries({ queryKey: ["members", workspace.id] });
      qc.invalidateQueries({ queryKey: ["invites", workspace.id] });
      qc.invalidateQueries({ queryKey: ["member-suggestions", workspace.id] });
      toast.info(r?.invited ? `Invite sent to ${r.email}` : "Member added", r?.invited ? "They'll get an email to activate their account." : undefined);
    },
    onError: (e) => toast.error("Couldn't add member", e),
  });
  const invalidate = [["members", workspace.id]];
  return (
    <SettingsSection title="Members" description={<>
      Add someone by email. People without an account get an email invite to activate one.
      Use <strong>Access</strong> to limit which pages and views someone sees; “Viewer (no access)” starts with none.
    </>}>
      <SettingsCard title="Add people">
        <form className="settings-form-row wrap" onSubmit={(e) => { e.preventDefault(); if (email) invite.mutate(); }}>
          <PersonInput workspaceId={workspace.id} value={email} onChange={setEmail} />
          <Select value={role} onChange={setRole} options={ADD_ROLE_OPTIONS} className="role-select wide" ariaLabel="Role" />
          <button className="btn primary" type="submit" disabled={!email || invite.isPending}><PlusIcon /> Add</button>
        </form>
        <Invites workspace={workspace} />
      </SettingsCard>
      <SettingsCard title={<>Members {members.data && <span className="count-badge">{members.data.length}</span>}</>}>
        {members.isLoading && <Skeleton rows={3} />}
        {members.data?.map((m) => (
          <MemberRow key={m.id} member={m} role={m.role ?? "member"} you={m.id === me.data?.user.id} restricted={m.restricted} deactivated={m.deactivated}
            soleAdmin={m.role === "admin" && soleAdmin} locked={!me.data?.superadmin}
            onRole={(r) => run(() => api.patch(`/workspaces/${workspace.id}/members/${m.id}`, { role: r }), { failed: "Couldn't change role", invalidate })}
            onRemove={async () => {
              if (!(await confirm({ title: m.id === me.data?.user.id ? "Leave workspace?" : `Remove ${m.name}?`, confirm: "Remove", danger: true,
                description: m.id === me.data?.user.id ? "Your public links, forms, calendar feeds, inbound hooks, webhooks, automations and running imports in this workspace pass to an owner and keep working. If your access is limited, your pane and notebook links are deleted, and so is any other link that would show more than you could see." : "Their public links, forms, calendar feeds, inbound hooks, webhooks, automations and running imports in this workspace pass to an owner and keep working. If their access is limited, their pane and notebook links are deleted, and so is any other link that would show more than they could see." }))) return;
              run(() => api.del(`/workspaces/${workspace.id}/members/${m.id}`), { failed: "Couldn't remove", invalidate: [...invalidate, ["me"], ["member-suggestions", workspace.id]] });
            }}
            actions={[
              m.role !== "admin" && { label: "Access…", icon: <LockClosedIcon />, onSelect: () => setAccessFor(m) },
              me.data?.superadmin && { label: "Set password…", icon: <Pencil1Icon />, onSelect: async () => {
                const pw = await prompt({ title: `Set password for ${m.name}`, label: `New password (${MIN_PASSWORD}+ characters)`, confirm: "Set password",
                  secret: true, minLength: MIN_PASSWORD });
                if (pw) run(() => api.post(`/workspaces/${workspace.id}/members/${m.id}/password`, { password: pw }), { failed: "Couldn't set password", ok: "Password updated" });
              } },
            ]} />
        ))}
      </SettingsCard>
      {accessFor && <AccessDialog workspace={workspace} member={accessFor} open onOpenChange={(o) => !o && setAccessFor(null)} />}
    </SettingsSection>
  );
}

/** The Add people email box, suggesting accounts that aren't members yet (the server decides whom an admin may see).
 *  Enter takes the highlighted suggestion; once the text looks like an address nothing is highlighted, so Enter adds what was typed. */
function PersonInput({ workspaceId, value, onChange }: { workspaceId: string; value: string; onChange: (v: string) => void }) {
  const listId = useId();
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const q = useDebounced(value.trim(), 150);
  const suggestions = useQuery({
    queryKey: ["member-suggestions", workspaceId, q], enabled: open, staleTime: 30_000,
    queryFn: () => api.get<User[]>(`/workspaces/${workspaceId}/member-suggestions?q=${encodeURIComponent(q)}`),
  });
  const items = (suggestions.data ?? []).filter((u) => u.email.toLowerCase() !== value.trim().toLowerCase());
  const show = open && items.length > 0;
  useEffect(() => setActive(value.includes("@") ? -1 : 0), [suggestions.data]); // eslint-disable-line react-hooks/exhaustive-deps
  const pick = (u: User) => { onChange(u.email); setOpen(false); };
  const input = useRef<HTMLInputElement>(null);
  // Arrow keys move the highlight; keep it in view (not when the pointer moved it: that one is in view already).
  const byKey = useRef(false);
  useEffect(() => {
    if (!byKey.current) return;
    byKey.current = false;
    document.getElementById(`${listId}-${active}`)?.scrollIntoView({ block: "nearest" });
  }, [active, listId]);
  // The list is portalled so the settings card doesn't clip it; focus stays in the input throughout.
  return (
    <Popover.Root open={show} onOpenChange={(o) => !o && setOpen(false)}>
      <Popover.Anchor asChild>
        <input ref={input} className="input grow" type="email" placeholder="Name or email@company.com" aria-label="Email" value={value} autoComplete="off"
          role="combobox" aria-expanded={show} aria-controls={listId} aria-autocomplete="list"
          aria-activedescendant={show && active >= 0 ? `${listId}-${active}` : undefined}
          onChange={(e) => { onChange(e.target.value); setOpen(true); }} onFocus={() => setOpen(true)} onBlur={() => setOpen(false)}
          onKeyDown={(e) => {
            if (!show) return;
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault();
              byKey.current = true;
              const step = e.key === "ArrowDown" ? 1 : items.length - 1;
              setActive((a) => (a < 0 ? (step === 1 ? 0 : items.length - 1) : (a + step) % items.length));
            } else if (isEnter(e) && items[active]) {
              e.preventDefault();
              pick(items[active]);
            } else if (e.key === "Escape") {
              e.preventDefault();
              setOpen(false);
            }
          }} />
      </Popover.Anchor>
      <Popover.Portal>
        <PopoverBox id={listId} className="menu person-suggest" role="listbox" aria-label="People" side="bottom" align="start" sideOffset={4}
          collisionPadding={8} onOpenAutoFocus={(e) => e.preventDefault()} onCloseAutoFocus={(e) => e.preventDefault()}
          onInteractOutside={(e) => { if (e.target === input.current) e.preventDefault(); }}>
          {items.map((u, i) => (
            <button key={u.id} id={`${listId}-${i}`} type="button" className="menu-item" role="option" aria-selected={i === active}
              data-highlighted={i === active ? "" : undefined} onMouseEnter={() => setActive(i)} onMouseDown={(e) => { e.preventDefault(); pick(u); }}>
              <Avatar name={u.name} image={u.image} seed={u.id} />
              <span className="truncate">{u.name}</span>
              <span className="shortcut truncate">{u.email}</span>
            </button>
          ))}
        </PopoverBox>
      </Popover.Portal>
    </Popover.Root>
  );
}

interface PendingInvite { id: string; email: string; role: string; no_access?: boolean; expires_at: string; expired: boolean }

function Invites({ workspace }: { workspace: Workspace }) {
  const run = useApiAction();
  const invites = useQuery({ queryKey: ["invites", workspace.id], queryFn: () => api.get<PendingInvite[]>(`/workspaces/${workspace.id}/invites`) });
  const invalidate = [["invites", workspace.id]];
  if (!invites.data?.length) return null;
  return (
    <div className="settings-subsection">
      <span className="tag">Pending invites</span>
      {invites.data.map((i) => (
        <div key={i.id} className="list-row">
          <div className="grow">
            <div className="truncate strong">{i.email}</div>
            <div className="hint">{roleLabel(i.role)}{i.no_access ? " (no access)" : ""} · {i.expired ? "expired" : `expires ${formatDate(i.expires_at)}`}</div>
          </div>
          <button className="btn ghost sm" onClick={() => run(() => api.post(`/invites/${i.id}/resend`), { ok: `Invite re-sent to ${i.email}`, failed: "Couldn't resend", invalidate })}>Resend</button>
          <button className="btn ghost sm danger" onClick={() => run(() => api.del(`/invites/${i.id}`), { ok: "Invite revoked", failed: "Couldn't revoke", invalidate })}>Revoke</button>
        </div>
      ))}
    </div>
  );
}
