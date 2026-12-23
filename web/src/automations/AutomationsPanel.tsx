import { LightningBoltIcon, Pencil1Icon, PlayIcon, PlusIcon, RocketIcon, TrashIcon } from "@radix-ui/react-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useConfirm } from "../components/ui/confirm";
import { WithContextMenu, type MenuEntry } from "../components/ui/menu";
import { Spinner, Switch } from "../components/ui/primitives";
import { useToast } from "../components/ui/toast";
import { ApiError, api, errorMessage } from "../lib/api";
import { useAutomations, useMeta } from "../lib/hooks";
import type { Automation, AutomationRun, Board } from "../lib/types";
import { timeAgo, timeUntil } from "../lib/util";
import { AutomationEditor } from "./AutomationEditor";
import { isBranch } from "./flow";
import { scheduleText } from "./schedule";

export function AutomationsPanel({ board }: { board: Board }) {
  const autos = useAutomations(board.id);
  // `n` counts opens: each one mounts a fresh editor, so nothing from a canceled one carries over.
  const [editing, setEditing] = useState<{ open: boolean; automation: Automation | null; n: number }>({ open: false, automation: null, n: 0 });
  const edit = (automation: Automation | null) => setEditing((s) => ({ open: true, automation, n: s.n + 1 }));
  return (
    <div className="board-body">
      <div className="page-header" style={{ marginBottom: 14 }}>
        <div className="tag">Automations</div>
        <button className="btn primary" onClick={() => edit(null)}><PlusIcon /> New automation</button>
      </div>
      {autos.isLoading && <Spinner />}
      {autos.data && !autos.data.length && (
        <div className="empty">No automations yet.</div>
      )}
      <div className="stack" style={{ gap: 8 }}>
        {autos.data?.map((a) => <AutomationCard key={a.id} board={board} a={a} onEdit={() => edit(a)} />)}
      </div>
      <AutomationEditor key={editing.n} board={board} automation={editing.automation} open={editing.open} onOpenChange={(o) => setEditing((s) => ({ ...s, open: o }))} />
    </div>
  );
}

function AutomationCard({ board, a, onEdit }: { board: Board; a: Automation; onEdit: () => void }) {
  const meta = useMeta();
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const [showRuns, setShowRuns] = useState(false);
  const runs = useQuery({ queryKey: ["runs", a.id], queryFn: () => api.get<AutomationRun[]>(`/automations/${a.id}/runs?limit=15`), enabled: showRuns, refetchInterval: showRuns ? 4000 : false });
  const toggle = useMutation({
    mutationFn: (enabled: boolean) => api.patch(`/automations/${a.id}`, { enabled }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["automations", board.id] }),
    onError: (e) => toast.error("Couldn't update", e),
  });
  // "Run now" of the trigger Manually: the server queues one firing over the matching items; the runs show in the log.
  const runNow = useMutation({
    mutationFn: () => api.post(`/automations/${a.id}/run`),
    onSuccess: () => {
      toast.info(`Started “${a.name}”: it runs on each matching item. See its runs for the result.`);
      qc.invalidateQueries({ queryKey: ["runs", a.id] });
    },
    onError: (e) => toast.error("Couldn't start the automation", e),
  });
  const del = useMutation({
    mutationFn: () => api.del(`/automations/${a.id}`),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["automations", board.id] });
      qc.invalidateQueries({ queryKey: ["board", board.id] });
    },
    onError: (e) => toast.error("Couldn't delete", e),
  });
  // A subitem trigger's column, and a remote step's in an automation that a subitem starts, can be on the subitems board.
  const fieldName = (id: string) => (board.fields.find((f) => f.id === id) ?? board.subitems_board?.fields.find((f) => f.id === id))?.name ?? "?";
  const trig = meta.data?.triggers.find((t) => t.key === a.trigger.type);
  const trigText = (trig?.label ?? a.trigger.type).replace(/^When /, "") + (a.trigger.field_id ? ` · ${fieldName(a.trigger.field_id)}`
    : a.trigger.schedule ? ` · ${scheduleText(a.trigger.schedule)}` : "");
  const manual = Boolean(trig?.manual);
  const items: MenuEntry[] = [
    ...(manual ? [{ label: "Run now", icon: <RocketIcon />, disabled: !a.enabled || runNow.isPending, onSelect: () => runNow.mutate() }] : []),
    { label: "Edit", icon: <Pencil1Icon />, onSelect: onEdit },
    { label: a.enabled ? "Disable" : "Enable", icon: <LightningBoltIcon />, onSelect: () => toggle.mutate(!a.enabled) },
    { label: showRuns ? "Hide runs" : "Show runs", icon: <PlayIcon />, onSelect: () => setShowRuns(!showRuns) },
    { kind: "separator" },
    { label: "Delete", icon: <TrashIcon />, danger: true, onSelect: async () => (await confirm({ title: `Delete “${a.name}”?`, confirm: "Delete", danger: true })) && del.mutate() },
  ];
  return (
    <WithContextMenu items={items}>
    <div className="card accent-top auto-card" style={{ opacity: a.enabled ? 1 : 0.6 }}>
      <div className="auto-main">
      <h3 className="auto-name truncate" title={a.name}>{a.name}</h3>
      <div className="auto-flow">
        <span className="flow-step when row" style={{ gap: 6 }}><LightningBoltIcon /> {trigText}</span>
        {a.conditions.length > 0 && (<><span className="flow-arrow">→</span><span className="flow-step">{trig?.for_each_row ? "for items matching" : "if"} {a.conditions.length} {trig?.for_each_row ? "filter" : "condition"}{a.conditions.length > 1 ? "s" : ""}</span></>)}
        {a.actions.map((s, i) => (
          <span key={i} className="row" style={{ gap: 8 }}>
            <span className="flow-arrow">→</span>
            {isBranch(s) ? <span className="flow-step branch">Branch into {(s.paths ?? []).length + 1} paths</span>
              : <span className="flow-step">{meta.data?.actions.find((x) => x.key === s.type)?.label ?? s.type}{s.field_id ? ` · ${fieldName(s.field_id)}` : ""}</span>}
          </span>
        ))}
      </div>
      <div className="auto-meta">
        <span className="hint">{a.run_count} run{a.run_count === 1 ? "" : "s"}{a.last_run_at ? ` · last ${timeAgo(a.last_run_at)}` : ""}{a.next_run_at ? ` · next ${timeUntil(a.next_run_at)}` : ""}</span>
        {manual && (
          <button className="btn sm" onClick={() => runNow.mutate()} disabled={!a.enabled || runNow.isPending}
            title={a.enabled ? "Run the steps on each item that matches the filter" : "Turn the automation on first"}><RocketIcon /> Run now</button>
        )}
        <button className="btn ghost sm" onClick={() => setShowRuns(!showRuns)}><PlayIcon /> {showRuns ? "Hide" : "Runs"}</button>
        <button className="btn ghost sm" onClick={onEdit}><Pencil1Icon /> Edit</button>
        <button className="btn ghost sm danger" onClick={async () => (await confirm({ title: `Delete “${a.name}”?`, confirm: "Delete", danger: true })) && del.mutate()} aria-label="Delete"><TrashIcon /></button>
        <Switch checked={a.enabled} onChange={(v) => toggle.mutate(v)} label="Enabled" />
      </div>
      </div>
      {showRuns && (
        <div className="run-log">
          {runs.isLoading && <Spinner />}
          {runs.isError && (runs.error instanceof ApiError && runs.error.status === 403
            ? <span className="hint">Only a person who can change this automation can see its runs.</span>
            : <span className="error-text" role="alert">{errorMessage(runs.error)} <button className="link-btn" onClick={() => runs.refetch()}>Retry</button></span>)}
          {runs.data && !runs.data.length && <span className="hint">No runs yet.</span>}
          {runs.data?.map((r) => (
            <details key={r.id}>
              <summary className="row" style={{ cursor: "pointer" }}>
                <span className={`run-status ${r.status}`}>{r.status}</span>
                <span className="hint">{r.event} · {timeAgo(r.started_at)}</span>
                {r.error && <span className="error-text truncate">{r.error}</span>}
              </summary>
              <div className="code-block" style={{ marginTop: 6 }}>{JSON.stringify(r.log, null, 2)}</div>
            </details>
          ))}
        </div>
      )}
    </div>
    </WithContextMenu>
  );
}
