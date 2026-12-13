import { CodeIcon, CopyIcon, PlusIcon, TrashIcon } from "@radix-ui/react-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Link } from "react-router";
import { useConfirm } from "../components/ui/confirm";
import { Field, Modal, Select, Spinner } from "../components/ui/primitives";
import { useToast } from "../components/ui/toast";
import { TypeIcon } from "../fields/icons";
import { shortSampleValues, sampleValue } from "../fields/samples";
import { acceptsUploads, hasValue, isEditableType } from "../fields/types";
import { api, errorMessage } from "../lib/api";
import { useApiAction } from "../lib/hooks";
import type { Board, User } from "../lib/types";
import { API_REFERENCE, copy, timeAgo } from "../lib/util";
import { Webhooks } from "../settings/Webhooks";
import { useBoardCtx } from "./context";

interface Hook { id: string; name: string; mode: string; url: string; config: Record<string, any>; enabled: boolean; last_used_at: string | null }

/** A curl command posting every column the hook can write (not computed ones, buttons or files, which need upload ids). */
function exampleCurl(url: string, board: Board, members: User[]): string {
  const values = Object.fromEntries(board.fields.filter((f) => isEditableType(f.type) && !acceptsUploads(f.type))
    .map((f) => [f.name, sampleValue(f, board, members)]));
  const body = JSON.stringify(values, null, 2).replace(/'/g, "'\\''");
  return `curl -X POST "${url}" \\\n  -H "Content-Type: application/json" \\\n  -d '${body}'`;
}

export function IntegrationsPanel({ board }: { board: Board }) {
  const ctx = useBoardCtx();
  const origin = location.origin;
  const sampleValues = shortSampleValues(board.fields);
  return (
    <div className="board-body settings-grid" style={{ maxWidth: 980, margin: "0 auto" }}>
      {ctx.canEdit && <InboundHooks board={board} />}
      <div className="card">
        <h3>REST API</h3>
        <p className="muted" style={{ margin: "6px 0 12px" }}>
          Create an API key in <Link to="/settings/api-keys">Settings → API keys</Link>, then call the API with <span className="mono">Authorization: Bearer tsk_…</span>.
          Values can be keyed by column <em>name</em> or id; add <span className="mono">format=named</span> to read values by name.
        </p>
        <div className="code-block">{`# List rows (values keyed by column name)
curl -H "Authorization: Bearer $PLUGBOARD_KEY" \\
  "${origin}/api/v1/boards/${board.id}/rows?format=named"

# Create a row
curl -X POST -H "Authorization: Bearer $PLUGBOARD_KEY" -H "Content-Type: application/json" \\
  -d '${JSON.stringify({ values: sampleValues })}' \\
  "${origin}/api/v1/boards/${board.id}/rows"

# Update a row
curl -X PATCH -H "Authorization: Bearer $PLUGBOARD_KEY" -H "Content-Type: application/json" \\
  -d '{"values": {"${board.fields[0]?.name ?? "Name"}": "Renamed"}}' "${origin}/api/v1/rows/<row-id>"`}</div>
        <div className="tag" style={{ margin: "16px 0 8px" }}>Columns</div>
        <div className="stack" style={{ gap: 4 }}>
          {board.fields.map((f) => (
            <div key={f.id} className="row" style={{ fontSize: 14 }}>
              <TypeIcon type={f.type} icon={f.icon} /><strong style={{ minWidth: 160 }}>{f.name}</strong><span className="hint">{f.type}</span>
              <span className="spacer" /><span className="mono hint">{f.id}</span>
            </div>
          ))}
        </div>
        <p className="hint" style={{ marginTop: 12 }}>Board id <span className="mono">{board.id}</span> · <a href={API_REFERENCE} target="_blank" rel="noreferrer">API reference (OpenAPI)</a></p>
      </div>
      {(ctx.members.length > 0) && <AdminOnly><Webhooks workspaceId={board.workspace_id} boardId={board.id} /></AdminOnly>}
    </div>
  );
}

function AdminOnly({ children }: { children: React.ReactNode }) {
  const q = useQuery({ queryKey: ["me"], queryFn: () => api.get<any>("/me") });
  const ctx = useBoardCtx();
  const ws = q.data?.workspaces.find((w: any) => w.id === ctx.workspaceId);
  return ws && ws.role === "admin" ? <>{children}</> : null;
}

function InboundHooks({ board }: { board: Board }) {
  const qc = useQueryClient();
  const toast = useToast();
  const run = useApiAction();
  const confirm = useConfirm();
  const hooks = useQuery({ queryKey: ["hooks", board.id], queryFn: () => api.get<Hook[]>(`/boards/${board.id}/inbound-hooks`) });
  const { members } = useBoardCtx();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("Inbound");
  const [mode, setMode] = useState("create");
  const [match, setMatch] = useState(board.fields[0]?.id);
  const [error, setError] = useState<string | null>(null);
  const create = useMutation({
    mutationFn: () => api.post(`/boards/${board.id}/inbound-hooks`, { name, mode, config: mode === "upsert" ? { match_field_id: match } : {} }),
    onSuccess: () => { setOpen(false); qc.invalidateQueries({ queryKey: ["hooks", board.id] }); },
    onError: (e) => setError(errorMessage(e)),
  });
  return (
    <div className="card">
      <div className="row" style={{ marginBottom: 6 }}>
        <h3 style={{ flex: 1 }}>Incoming webhooks</h3>
        <button className="btn sm primary" onClick={() => { setError(null); setOpen(true); }}><PlusIcon /> New hook URL</button>
      </div>
      <p className="muted" style={{ marginBottom: 12 }}>
        Anything that can POST JSON (n8n HTTP Request, forms, scripts) can create rows here — no API key needed; the URL is the secret.
        Send <span className="mono">{`{"${board.fields[0]?.name ?? "Name"}": "…"}`}</span> or a list of objects.
      </p>
      {hooks.isLoading && <Spinner />}
      {hooks.data?.map((h) => (
        <div key={h.id} className="list-row">
          <div style={{ flex: 1, minWidth: 240 }}>
            <div style={{ fontWeight: 650 }}>{h.name} <span className="pill" style={{ marginLeft: 6 }}>{h.mode}</span></div>
            <div className="hint mono truncate">{h.url}</div>
            <div className="hint">{h.last_used_at ? `last used ${timeAgo(h.last_used_at)}` : "never used"}</div>
          </div>
          <button className="btn ghost sm" onClick={() => copy(h.url).then(() => toast.info("URL copied"), (e) => toast.error("Couldn't copy", e))}><CopyIcon /> Copy</button>
          <button className="btn ghost sm" title="A curl command that sends an example value for every column"
            onClick={() => copy(exampleCurl(h.url, board, members)).then(() => toast.info("Example curl command copied"), (e) => toast.error("Couldn't copy", e))}>
            <CodeIcon /> Copy example curl
          </button>
          <button className="btn ghost icon sm danger" aria-label="Delete hook" onClick={async () => {
            if (await confirm({ title: `Delete “${h.name}”?`, description: "Requests to this URL will start failing.", confirm: "Delete", danger: true })) {
              await run(() => api.del(`/inbound-hooks/${h.id}`), { failed: "Couldn't delete hook", invalidate: [["hooks", board.id]] });
            }
          }}><TrashIcon /></button>
        </div>
      ))}
      {hooks.data && !hooks.data.length && <div className="hint">No incoming hooks yet.</div>}
      <Modal open={open} onOpenChange={setOpen} title="New incoming webhook" footer={
        <>
          {error && <span className="error-text" style={{ marginRight: "auto" }}>{error}</span>}
          <button className="btn ghost" onClick={() => setOpen(false)}>Cancel</button>
          <button className="btn primary" disabled={create.isPending} onClick={() => create.mutate()}>Create</button>
        </>
      }>
        <div className="stack">
          <Field label="Name"><input className="input" value={name} onChange={(e) => setName(e.target.value)} /></Field>
          <Field label="Mode" hint={mode === "upsert" ? "Updates the row whose matching column equals the incoming value, otherwise creates one." : "Every request creates new rows."}>
            <Select value={mode} onChange={setMode} options={[{ value: "create", label: "Create rows" }, { value: "upsert", label: "Create or update (upsert)" }]} />
          </Field>
          {mode === "upsert" && (
            <Field label="Match on column">
              <Select value={match} onChange={setMatch} options={board.fields.filter((f) => hasValue(f.type)).map((f) => ({ value: f.id, label: f.name }))} />
            </Field>
          )}
        </div>
      </Modal>
    </div>
  );
}
