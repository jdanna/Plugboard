import { CopyIcon, PlusIcon, TrashIcon } from "@radix-ui/react-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useConfirm } from "../components/ui/confirm";
import { Modal, Select, Spinner, Switch } from "../components/ui/primitives";
import { useToast } from "../components/ui/toast";
import { api } from "../lib/api";
import { useApiAction, useMe } from "../lib/hooks";
import { API_REFERENCE, copy, timeAgo } from "../lib/util";
import { SettingsCard, SettingsSection } from "./Section";

interface Key {
  id: string; name: string; prefix: string; created_at: string; last_used_at: string | null;
  read_only: boolean; workspace_id: string | null; workspace_name: string | null;
}

export function ApiKeysSection() {
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const run = useApiAction();
  const keys = useQuery({ queryKey: ["api-keys"], queryFn: () => api.get<Key[]>("/api-keys") });
  const me = useMe();
  const [name, setName] = useState("");
  const [readOnly, setReadOnly] = useState(false);
  const [workspace, setWorkspace] = useState("*");
  const [token, setToken] = useState<string | null>(null);
  const create = useMutation({
    mutationFn: () => api.post<{ token: string }>("/api-keys", {
      name: name || "API key", read_only: readOnly, workspace_id: workspace === "*" ? null : workspace,
    }),
    onSuccess: (r) => { setToken(r.token); setName(""); setReadOnly(false); setWorkspace("*"); qc.invalidateQueries({ queryKey: ["api-keys"] }); },
    onError: (e) => toast.error("Couldn't create key", e),
  });
  return (
    <SettingsSection title="API keys" description={<>
      Use with <span className="mono">Authorization: Bearer tsk_…</span> (n8n: HTTP Request node → Header Auth). Keys act as you.
      The full reference is the OpenAPI description at <a href={API_REFERENCE} target="_blank" rel="noreferrer">{API_REFERENCE}</a>.
    </>}>
      <SettingsCard title="New key"
        description="A workspace key can't reach other workspaces or your account (profile, keys, server settings). A read-only key can only read.">
        <form className="key-form" onSubmit={(e) => { e.preventDefault(); create.mutate(); }}>
          <input className="input key-name" placeholder="Key name, e.g. n8n" aria-label="Key name" value={name} onChange={(e) => setName(e.target.value)} />
          <Select value={workspace} onChange={setWorkspace} className="key-scope" ariaLabel="Workspace" options={[
            { value: "*", label: "All my workspaces" },
            ...(me.data?.workspaces ?? []).map((w) => ({ value: w.id, label: `Only ${w.name}` })),
          ]} />
          <label className="row check-row key-ro">
            <Switch checked={readOnly} onChange={setReadOnly} label="Read-only" /> Read-only
          </label>
          <button className="btn primary" type="submit" disabled={create.isPending}><PlusIcon /> Create key</button>
        </form>
      </SettingsCard>
      <SettingsCard title={<>Your keys {keys.data && <span className="count-badge">{keys.data.length}</span>}</>}>
        {keys.isLoading && <Spinner />}
        {keys.data && !keys.data.length && <p className="hint">No keys yet.</p>}
        {keys.data?.map((k) => (
          <div key={k.id} className="list-row">
            <div className="grow">
              <div className="row">
                <span className="strong">{k.name}</span>
                {k.read_only && <span className="chip">Read-only</span>}
                {k.workspace_id && <span className="chip">Only {k.workspace_name ?? "one workspace"}</span>}
              </div>
              <div className="hint"><span className="mono">{k.prefix}…</span> · created {timeAgo(k.created_at)} · {k.last_used_at ? `used ${timeAgo(k.last_used_at)}` : "never used"}</div>
            </div>
            <button className="btn ghost sm danger" onClick={async () => {
              if (await confirm({ title: `Revoke “${k.name}”?`, description: "Integrations using it will stop working.", confirm: "Revoke", danger: true })) {
                await run(() => api.del(`/api-keys/${k.id}`), { failed: "Couldn't revoke key", invalidate: [["api-keys"]] });
              }
            }}><TrashIcon /> Revoke</button>
          </div>
        ))}
      </SettingsCard>
      <Modal open={!!token} onOpenChange={(o) => !o && setToken(null)} keepOpen title="Your new API key" description="Copy it now — it won't be shown again."
        footer={<button className="btn primary" onClick={() => setToken(null)}>Done</button>}>
        <div className="row"><code className="code-block grow">{token}</code><button className="btn icon" onClick={() => token && copy(token).then(() => toast.info("Copied"), (e) => toast.error("The key was not copied", e))} aria-label="Copy"><CopyIcon /></button></div>
      </Modal>
    </SettingsSection>
  );
}
