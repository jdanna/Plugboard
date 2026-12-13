import { ChevronDownIcon, GearIcon, PlusIcon, TrashIcon } from "@radix-ui/react-icons";
import { useState } from "react";
import { useNavigate } from "react-router";
import { useConfirm } from "../../components/ui/confirm";
import { Select, Skeleton, WorkspaceIcon } from "../../components/ui/primitives";
import { NewWorkspaceDialog } from "../../layout/NewWorkspaceDialog";
import { useSetWorkspace } from "../../layout/workspace";
import { api } from "../../lib/api";
import { useApiAction, useMe } from "../../lib/hooks";
import { hasRoom, planLimits } from "../../lib/plan";
import { PlanNote } from "../../components/PlanNote";
import { ADD_ROLE_OPTIONS, addRole } from "../../lib/types";
import { formatDate } from "../../lib/util";
import { useToast } from "../../components/ui/toast";
import { MemberRow } from "../Members";
import { DeleteWorkspaceDialog } from "./DeleteWorkspace";
import { SettingsCard, SettingsSection } from "../Section";
import { ACCESS_KEYS, useInstanceUsers, useInstanceWorkspaces, type InstanceUser, type InstanceWorkspace } from "./shared";

export function WorkspacesSection() {
  const workspaces = useInstanceWorkspaces();
  const users = useInstanceUsers();
  const toast = useToast();
  const [open, setOpen] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  // The plan's number of workspaces (hosted). The count is the list's own, so it is right after a create or a delete.
  const limit = planLimits(useMe().data)?.workspaces.limit ?? null;
  const count = workspaces.data?.length ?? 0;
  const room = hasRoom(limit === null ? null : { used: count, limit });
  return (
    <SettingsSection title="Workspaces" description="Every workspace in your organization, its members, and the only place a workspace can be deleted."
      actions={<button className="btn sm primary" disabled={!room} title={room ? undefined : "Your plan has no room for another workspace"}
        onClick={() => setCreating(true)}><PlusIcon /> New workspace</button>}>
      {limit !== null && workspaces.data && (room
        ? <p className="hint">{count} of {limit} workspace{limit === 1 ? "" : "s"} in your plan.</p>
        : <PlanNote>Your plan allows {limit} workspace{limit === 1 ? "" : "s"}, and {limit === 1 ? "it is" : "all are"} in use.</PlanNote>)}
      <SettingsCard>
        {workspaces.isLoading && <Skeleton rows={3} />}
        {workspaces.data?.map((w) => (
          <div key={w.id} className="ws-block">
            <button className="list-row ws-row" onClick={() => setOpen(open === w.id ? null : w.id)} aria-expanded={open === w.id}>
              <WorkspaceIcon name={w.name} image={w.image} size={34} />
              <div className="grow text-left">
                <div className="strong truncate">{w.name}</div>
                <div className="hint">{w.member_count} {w.member_count === 1 ? "member" : "members"} · {w.board_count} {w.board_count === 1 ? "board" : "boards"}
                  {w.created_at ? ` · created ${formatDate(w.created_at)}` : ""}</div>
              </div>
              <ChevronDownIcon className="ws-caret" data-open={open === w.id} />
            </button>
            {open === w.id && <WorkspaceMembers workspace={w} users={users.data ?? []} />}
          </div>
        ))}
      </SettingsCard>
      <NewWorkspaceDialog open={creating} onOpenChange={setCreating} onCreated={(w) => { setOpen(w.id); toast.info(`Created “${w.name}”`); }} />
    </SettingsSection>
  );
}

/** Members through the /instance endpoints, so it works for workspaces the superadmin isn't in. Per-member board access
 *  needs the workspace's own settings (they have to be an admin there). */
function WorkspaceMembers({ workspace, users }: { workspace: InstanceWorkspace; users: InstanceUser[] }) {
  const run = useApiAction();
  const confirm = useConfirm();
  const me = useMe();
  const navigate = useNavigate();
  const setWorkspace = useSetWorkspace();
  const [adding, setAdding] = useState<string | undefined>();
  const [role, setRole] = useState("member");
  const members = users.flatMap((u) => u.workspaces.filter((w) => w.workspace_id === workspace.id).map((w) => ({ user: u, role: w.role })));
  const others = users.filter((u) => !u.workspaces.some((w) => w.workspace_id === workspace.id));
  const soleAdmin = members.filter((m) => m.role === "admin").length <= 1;
  const myRole = members.find((m) => m.user.id === me.data?.user.id)?.role;
  const setAccess = (u: InstanceUser, choice: string) =>
    run(() => api.put(`/instance/users/${u.id}/workspaces/${workspace.id}`, addRole(choice)), { failed: "Couldn't change access", invalidate: ACCESS_KEYS });
  const [deleting, setDeleting] = useState(false);
  const remove = async () => {
    const ok = await run(() => api.del(`/instance/workspaces/${workspace.id}`), { failed: "Couldn't delete workspace", ok: `Deleted “${workspace.name}”`, invalidate: ACCESS_KEYS });
    if (ok !== undefined) setDeleting(false);
  };
  return (
    <div className="ws-members">
      {members.map(({ user: u, role: r }) => (
        <MemberRow key={u.id} member={u} role={r} you={u.id === me.data?.user.id} soleAdmin={r === "admin" && soleAdmin} locked={false} deactivated={!!u.deactivated_at}
          onRole={(v) => setAccess(u, v)}
          onRemove={async () => {
            if (!(await confirm({ title: `Remove ${u.name} from “${workspace.name}”?`, confirm: "Remove", danger: true,
              description: "Their public links, forms, calendar feeds, inbound hooks, webhooks, automations and running imports in this workspace pass to an owner and keep working. If their access is limited, their pane and notebook links are deleted, and so is any other link that would show more than they could see." }))) return;
            run(() => api.del(`/instance/users/${u.id}/workspaces/${workspace.id}`), { failed: "Couldn't remove", invalidate: ACCESS_KEYS });
          }} />
      ))}
      {!members.length && <p className="hint">No members.</p>}
      <div className="settings-form-row wrap">
        <Select value={adding} onChange={setAdding} placeholder={others.length ? "Add a user…" : "Everyone is already a member"} className="grow"
          options={others.map((u) => ({ value: u.id, label: `${u.name} · ${u.email}` }))} />
        <Select value={role} onChange={setRole} options={ADD_ROLE_OPTIONS} className="role-select wide" ariaLabel="Role" />
        <button className="btn" disabled={!adding} onClick={() => {
          const u = others.find((x) => x.id === adding);
          if (u) { setAccess(u, role); setAdding(undefined); }
        }}><PlusIcon /> Add</button>
      </div>
      <div className="row ws-members-foot">
        {myRole === "admin" && (
          <button className="btn ghost sm" onClick={() => { setWorkspace(workspace.id); navigate("/settings/workspace/members"); }}>
            <GearIcon /> Open workspace settings
          </button>
        )}
        <span className="spacer" />
        <button className="btn ghost sm danger" onClick={() => setDeleting(true)}><TrashIcon /> Delete workspace</button>
      </div>
      {deleting && <DeleteWorkspaceDialog workspace={workspace} onClose={() => setDeleting(false)} onDelete={remove} />}
    </div>
  );
}
