import { CopyIcon, PlusIcon, ReloadIcon, TrashIcon } from "@radix-ui/react-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useConfirm } from "../components/ui/confirm";
import { Checkbox, Field, Modal, Select, Spinner, Switch } from "../components/ui/primitives";
import { useToast } from "../components/ui/toast";
import { api, errorMessage } from "../lib/api";
import { publicEvents } from "../lib/events";
import { useApiAction, useBoards, useMe, useMeta } from "../lib/hooks";
import { planLimits, resetDay } from "../lib/plan";
import type { Webhook } from "../lib/types";
import { copy, timeAgo } from "../lib/util";
import { SettingsCard } from "./Section";

interface Delivery { id: number; event: string; status: string; response_status: number | null; response_body: string | null; attempts: number; created_at: string }

export function Webhooks({ workspaceId, boardId }: { workspaceId: string; boardId?: string }) {
  const qc = useQueryClient();
  const toast = useToast();
  const run = useApiAction();
  const confirm = useConfirm();
  const boards = useBoards(workspaceId);
  const hooks = useQuery({ queryKey: ["webhooks", workspaceId], queryFn: () => api.get<Webhook[]>(`/workspaces/${workspaceId}/webhooks`) });
  const [open, setOpen] = useState(false);
  const [secret, setSecret] = useState<string | null>(null);
  const [viewing, setViewing] = useState<Webhook | null>(null);
  const shown = (hooks.data ?? []).filter((h) => !boardId || h.board_id === boardId || h.board_id === null);
  const refresh = () => qc.invalidateQueries({ queryKey: ["webhooks", workspaceId] });
  const invalidate = [["webhooks", workspaceId]];
  // Owners see this month's deliveries against the plan (the hosted service; `/me` gives the limits to owners only).
  const deliveries = planLimits(useMe().data)?.webhook_deliveries;
  const boardName = (id: string | null) => (id ? boards.data?.find((b) => b.id === id)?.name ?? "Board" : "All boards");

  return (
    <SettingsCard title="Outgoing webhooks" actions={<button className="btn sm primary" onClick={() => setOpen(true)}><PlusIcon /> Add webhook</button>}
      description={<>
        POST events to a URL — point an <strong>n8n Webhook</strong> node here. Each request is signed with
        <span className="mono"> X-Plugboard-Signature: t=…,v1=HMAC_SHA256(secret, "t.body")</span>.
      </>}>
      {hooks.error && <div className="error-text">{errorMessage(hooks.error)}</div>}
      {deliveries?.limit ? (
        <div className={deliveries.used >= deliveries.limit ? "error-text" : "hint"} style={{ marginBottom: 8 }}>
          {deliveries.used >= deliveries.limit
            ? `All ${deliveries.limit.toLocaleString()} webhook deliveries of this month are used. Webhooks send nothing until ${resetDay()}.`
            : `${deliveries.used.toLocaleString()} of ${deliveries.limit.toLocaleString()} webhook deliveries used this month.`}
        </div>
      ) : null}
      {hooks.isLoading && <Spinner />}
      {shown.map((h) => (
        <div key={h.id} className="list-row">
          <div className="grow webhook-main">
            <div className="strong">{h.name}</div>
            <div className="hint mono truncate">{h.url}</div>
            <div className="hint">{boardName(h.board_id)} · {h.events.includes("*") ? "all events" : h.events.join(", ")}</div>
          </div>
          <Switch checked={h.enabled} onChange={(v) => run(() => api.patch(`/webhooks/${h.id}`, { enabled: v }), { failed: "Couldn't update webhook", invalidate })} label="Enabled" />
          <button className="btn ghost sm" onClick={() => run(async () => {
            await api.post(`/webhooks/${h.id}/test`);
            toast.info("Ping queued", "Check deliveries in a moment.");
          }, { failed: "Couldn't send a test" })}>Test</button>
          <button className="btn ghost sm" onClick={() => setViewing(h)}>Deliveries</button>
          <button className="btn ghost icon sm" aria-label="Rotate secret" title="Rotate secret" onClick={async () => {
            if (!(await confirm({ title: "Rotate signing secret?", description: "The old secret stops working immediately." }))) return;
            const r = await run(() => api.post<Webhook>(`/webhooks/${h.id}/rotate-secret`), { failed: "Couldn't rotate the secret", invalidate });
            if (r) setSecret(r.secret);
          }}><ReloadIcon /></button>
          <button className="btn ghost icon sm danger" aria-label="Delete" onClick={async () => {
            if (await confirm({ title: `Delete webhook “${h.name}”?`, confirm: "Delete", danger: true })) await run(() => api.del(`/webhooks/${h.id}`), { failed: "Couldn't delete webhook", invalidate });
          }}><TrashIcon /></button>
        </div>
      ))}
      {!hooks.isLoading && !shown.length && <div className="hint">No webhooks yet.</div>}
      <CreateWebhook open={open} onOpenChange={setOpen} workspaceId={workspaceId} boardId={boardId} onCreated={(s) => { setSecret(s); refresh(); }} />
      <Modal open={!!secret} onOpenChange={(o) => !o && setSecret(null)} title="Signing secret" description="Copy it now — it won't be shown again."
        footer={<button className="btn primary" onClick={() => setSecret(null)}>Done</button>}>
        <div className="row"><code className="code-block grow">{secret}</code><button className="btn icon" onClick={() => secret && copy(secret)} aria-label="Copy"><CopyIcon /></button></div>
      </Modal>
      <Deliveries hook={viewing} onClose={() => setViewing(null)} />
    </SettingsCard>
  );
}

function CreateWebhook({ open, onOpenChange, workspaceId, boardId, onCreated }: {
  open: boolean; onOpenChange: (o: boolean) => void; workspaceId: string; boardId?: string; onCreated: (secret: string) => void;
}) {
  const boards = useBoards(workspaceId);
  const meta = useMeta();
  const [name, setName] = useState("n8n");
  const [url, setUrl] = useState("");
  const [board, setBoard] = useState<string>(boardId ?? "*");
  const [selected, setSelected] = useState<string[]>(["*"]);
  const [error, setError] = useState<string | null>(null);
  const create = useMutation({
    mutationFn: () => api.post<Webhook>(`/workspaces/${workspaceId}/webhooks`, { name, url, board_id: board === "*" ? null : board, events: selected }),
    onSuccess: (w) => { onOpenChange(false); onCreated(w.secret); setUrl(""); },
    onError: (e) => setError(errorMessage(e)),
  });
  const toggle = (e: string) => setSelected((s) => (e === "*" ? ["*"] : s.includes(e) ? s.filter((x) => x !== e) : [...s.filter((x) => x !== "*"), e]));
  return (
    <Modal open={open} onOpenChange={onOpenChange} title="Add webhook" footer={
      <>
        {error && <span className="error-text" style={{ marginRight: "auto" }}>{error}</span>}
        <button className="btn ghost" onClick={() => onOpenChange(false)}>Cancel</button>
        <button className="btn primary" disabled={!url || create.isPending} onClick={() => create.mutate()}>Create</button>
      </>
    }>
      <div className="stack">
        <Field label="Name"><input className="input" value={name} onChange={(e) => setName(e.target.value)} /></Field>
        <Field label="URL"><input className="input" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://n8n.example.com/webhook/…" /></Field>
        <Field label="Board"><Select value={board} onChange={setBoard} options={[{ value: "*", label: "All boards" }, ...(boards.data ?? []).map((b) => ({ value: b.id, label: b.name }))]} /></Field>
        <div className="stack" style={{ gap: 6 }}>
          <span className="tag">Events</span>
          {["*", ...(meta.data ? publicEvents(meta.data) : [])].map((e) => (
            <label key={e} className="row" style={{ cursor: "pointer" }}>
              <Checkbox checked={selected.includes(e)} onChange={() => toggle(e)} />
              <span className={e === "*" ? undefined : "mono"}>{e === "*" ? "All events" : e}</span>
            </label>
          ))}
        </div>
      </div>
    </Modal>
  );
}

function Deliveries({ hook, onClose }: { hook: Webhook | null; onClose: () => void }) {
  const q = useQuery({ queryKey: ["deliveries", hook?.id], queryFn: () => api.get<Delivery[]>(`/webhooks/${hook!.id}/deliveries`), enabled: !!hook, refetchInterval: 4000 });
  return (
    <Modal open={!!hook} onOpenChange={(o) => !o && onClose()} wide title={`Deliveries · ${hook?.name ?? ""}`}>
      {q.isLoading && <Spinner />}
      {q.data && !q.data.length && <div className="hint">No deliveries yet.</div>}
      {q.data?.map((d) => (
        <details key={d.id} className="list-row" style={{ display: "block" }}>
          <summary className="row" style={{ cursor: "pointer" }}>
            <span className={`run-status ${d.status === "success" ? "success" : d.status === "failed" ? "failed" : "skipped"}`}>{d.status}</span>
            <span className="mono">{d.event}</span>
            <span className="hint">{d.response_status ?? "—"} · {d.attempts} attempt{d.attempts === 1 ? "" : "s"} · {timeAgo(d.created_at)}</span>
          </summary>
          {d.response_body && <div className="code-block" style={{ marginTop: 6, whiteSpace: "pre-wrap" }}>{d.response_body}</div>}
        </details>
      ))}
    </Modal>
  );
}
