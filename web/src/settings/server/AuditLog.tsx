/** The audit log of the whole organization, for its owners: who did what to accounts, workspaces, pages, integrations
 *  and settings (the backend's services/audit.ts). Item edits are in each item's own history. */
import { DownloadIcon } from "@radix-ui/react-icons";
import { useInfiniteQuery } from "@tanstack/react-query";
import { useState } from "react";
import { PlanNote } from "../../components/PlanNote";
import { Select, Skeleton, Spinner } from "../../components/ui/primitives";
import { api, errorMessage } from "../../lib/api";
import { useMe } from "../../lib/hooks";
import { planLocks } from "../../lib/plan";
import { formatDate, isEnter } from "../../lib/util";
import { SettingsCard, SettingsSection } from "../Section";
import { useInstanceWorkspaces } from "./shared";

export interface AuditEvent {
  id: number; at: string; actor_type: string; actor_id: string | null; actor_label: string | null;
  workspace_id: string | null; workspace_name: string | null; action: string;
  target_kind: string | null; target_id: string | null; target_label: string | null; detail: Record<string, unknown>;
}
interface AuditPage { items: AuditEvent[]; next: number | null; actions: string[] }

const WORDS: Record<string, string> = {
  user: "Account", member: "Member", invite: "Invite", workspace: "Workspace", board: "Board", notebook: "Notebook", pane: "Pane",
  public_link: "Public link", automation: "Automation", webhook: "Webhook", api_key: "API key", connection: "Integration",
  export: "Export", import: "Import", settings: "Settings", subscription: "Subscription", data: "Data",
  inbound_hook: "Inbound hook", folder: "Folder", identity: "Linked account",
};

/** "member.role_changed" → "Member: role changed". */
export function actionText(action: string): string {
  const [group, ...rest] = action.split(".");
  const what = rest.join(" ").replace(/_/g, " ");
  return what ? `${WORDS[group] ?? group}: ${what}` : WORDS[group] ?? group.replace(/_/g, " ");
}

/** The groups of the actions in the log ("member", "board", …), for the filter. */
export function actionGroups(actions: string[]): string[] {
  return [...new Set(actions.map((a) => a.split(".")[0]))].sort();
}

/** The values of an event's detail as one line: "role: admin · from: member". */
export function detailText(detail: Record<string, unknown>): string {
  return Object.entries(detail ?? {}).filter(([, v]) => v !== null && v !== undefined && v !== "" && typeof v !== "object")
    .map(([k, v]) => `${k.replace(/_/g, " ")}: ${String(v)}`).join(" · ");
}

const WHO: Record<string, string> = { api: "API key", system: "System", support: "Plugboard support" };

export function AuditLogSection() {
  const me = useMe().data;
  const locked = planLocks(me, "audit_log");
  const workspaces = useInstanceWorkspaces();
  // "all": the select has no empty value.
  const [workspaceChoice, setWorkspace] = useState("all");
  const [groupChoice, setGroup] = useState("all");
  const workspace = workspaceChoice === "all" ? "" : workspaceChoice, group = groupChoice === "all" ? "" : groupChoice;
  const [text, setText] = useState("");
  const [q, setQ] = useState("");
  const filters = new URLSearchParams({ ...(workspace && { workspace_id: workspace }), ...(group && { action: group }), ...(q && { q }) });
  const log = useInfiniteQuery({
    queryKey: ["instance", "audit", workspace, group, q],
    queryFn: ({ pageParam }) => api.get<AuditPage>(`/instance/audit?${new URLSearchParams({ ...Object.fromEntries(filters), ...(pageParam ? { before: String(pageParam) } : {}) })}`),
    initialPageParam: null as number | null,
    getNextPageParam: (p) => p.next,
    enabled: !locked,
    staleTime: 0,
  });
  const events = log.data?.pages.flatMap((p) => p.items) ?? [];
  const groups = actionGroups(log.data?.pages[0]?.actions ?? []);
  return (
    <SettingsSection title="Audit log"
      description="Who did what in your organization: accounts, members, workspaces, pages, integrations and settings. Changes to items are in each item's own history."
      actions={!locked && <a className="btn sm" href={`/api/v1/instance/audit.csv?${filters}`} download><DownloadIcon /> Download CSV</a>}>
      {locked ? <PlanNote>Your plan does not include the audit log. Events are recorded now, so the history is there after an upgrade.</PlanNote> : (
        <SettingsCard>
          <div className="audit-filters">
            <Select value={workspaceChoice} onChange={setWorkspace} ariaLabel="Workspace"
              options={[{ value: "all", label: "All workspaces" }, ...(workspaces.data ?? []).map((w) => ({ value: w.id, label: w.name }))]} />
            <Select value={groupChoice} onChange={setGroup} ariaLabel="Kind of event"
              options={[{ value: "all", label: "All events" }, ...groups.map((g) => ({ value: g, label: WORDS[g] ?? g }))]} />
            <input className="input" placeholder="Search a person or a name" aria-label="Search the audit log" value={text}
              onChange={(e) => setText(e.target.value)} onKeyDown={(e) => isEnter(e) && setQ(text.trim())} onBlur={() => setQ(text.trim())} />
          </div>
          {log.error && <div className="error-text">{errorMessage(log.error)}</div>}
          {log.isLoading ? <Skeleton rows={8} /> : !events.length ? <div className="hint">No events{workspace || group || q ? " match" : " yet"}.</div> : (
            <table className="audit-table">
              <thead><tr><th>When</th><th>Who</th><th>What</th><th>On</th><th>Workspace</th></tr></thead>
              <tbody>
                {events.map((e) => (
                  <tr key={e.id}>
                    <td className="when">{formatDate(e.at, true)}</td>
                    <td>{e.actor_label || WHO[e.actor_type] || "—"}{e.actor_type !== "user" && e.actor_label ? <div className="detail">{WHO[e.actor_type]}</div> : null}</td>
                    <td>{actionText(e.action)}{detailText(e.detail) && <div className="detail">{detailText(e.detail)}</div>}</td>
                    <td>{e.target_label ?? "—"}</td>
                    <td>{e.workspace_name ?? (e.workspace_id ? "(deleted)" : "—")}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {log.hasNextPage && (
            <button className="btn ghost sm" style={{ marginTop: 12 }} disabled={log.isFetchingNextPage} onClick={() => void log.fetchNextPage()}>
              {log.isFetchingNextPage ? <Spinner /> : "Show older events"}
            </button>
          )}
        </SettingsCard>
      )}
    </SettingsSection>
  );
}
