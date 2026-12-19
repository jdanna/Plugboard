/** Settings → Integrations: the workspace's connections to outside services, and the services it could connect. Everything
 *  provider-specific comes from `/meta` (`integrations`: credential fields, setup help, record kinds), so a new provider
 *  needs nothing here. */
import { CopyIcon, DownloadIcon, ReloadIcon, TrashIcon } from "@radix-ui/react-icons";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Fragment, useEffect, useState, type ReactNode } from "react";
import { Link, useSearchParams } from "react-router";
import { useConfirm } from "../../components/ui/confirm";
import { Checkbox, Field, Modal, Pill, Select, Spinner } from "../../components/ui/primitives";
import { useToast } from "../../components/ui/toast";
import { ProviderIcon } from "../../fields/icons";
import { useWorkspace } from "../../layout/workspace";
import { api, errorMessage } from "../../lib/api";
import { PlanNote } from "../../components/PlanNote";
import { useApiAction, useConnections, useMe, useMeta } from "../../lib/hooks";
import { integrationLocked } from "../../lib/plan";
import {
  availableProviders, connectFields, holdsRecords, missingCredential, platformApp, providerOf, providerToConnect, serverApp,
  settingsFields, shownValues, writableLabels,
} from "../../lib/integrations";
import { isAdmin, type Connection, type ConnectionCreated, type ProviderMeta, type SettingMeta } from "../../lib/types";
import { DEFAULT_POLL, pollChoices, pollLabel } from "../../lib/syncForecast";
import { copy, timeAgo } from "../../lib/util";
import { SettingsCard, SettingsSection } from "../Section";
import { SyncSummary } from "./SyncSummary";

const STATUS: Record<Connection["status"], { label: string; color: string }> = {
  connected: { label: "Connected", color: "green" },
  pending: { label: "Not signed in", color: "orange" },
  needs_reauth: { label: "Needs reconnecting", color: "red" },
};
const USABLE_BY = [{ value: "admins", label: "Workspace admins" }, { value: "members", label: "Every member who can edit the board" }];

/** The hint of "Who can use it": the provider's warning (`usable_by_help`: GitHub's workflows) after `base`. */
function usableByHint(provider: ProviderMeta | null | undefined, base = ""): string | undefined {
  return [base, provider?.usable_by_help ?? ""].filter(Boolean).join(" ") || undefined;
}

/** `settings.read_only`: Plugboard only reads the service through the connection (the server refuses anything else). */
function ReadOnlyToggle({ value, onChange, provider }: { value: boolean; onChange: (v: boolean) => void; provider?: string }) {
  return (
    <label className="row integration-read-only">
      <Checkbox checked={value} onChange={onChange} label="Read-only" />
      <span>Read-only <span className="hint">· Plugboard never changes anything in {provider ?? "the service"}: automation steps that would
        (creating or changing records) can't be added, and the connection refuses them</span></span>
    </label>
  );
}

/** What the connection's credentials may change (`writable`, read when it signed in), for providers whose credentials say. */
function writeSummary(p: ProviderMeta | undefined, c: Connection): string | null {
  const labels = writableLabels(p, c);
  if (!labels || c.read_only) return null;
  return labels.length ? `can change: ${labels.join(", ")}` : "can't change anything";
}

function WriteAccess({ provider, connection }: { provider?: ProviderMeta; connection: Connection }) {
  const labels = writableLabels(provider, connection);
  if (!labels || connection.read_only) return null;
  const service = provider?.label ?? "the service";
  return (
    <p className="hint">
      {labels.length
        ? `The credentials it signed in with may change these in ${service}: ${labels.join(", ")}. Steps changing anything else can't be added.`
        : `The credentials it signed in with can't change anything in ${service}: steps that would can't be added.`}
      {" "}Entering other credentials checks again.
    </p>
  );
}

export function IntegrationsSection() {
  const ws = useWorkspace()!;
  const meta = useMeta();
  const me = useMe().data;
  const connections = useConnections(ws.id);
  const run = useApiAction();
  const confirm = useConfirm();
  const [connecting, setConnecting] = useState<ProviderMeta | null>(null);
  const [editing, setEditing] = useState<Connection | null>(null);
  const [params, setParams] = useSearchParams();
  const invalidate = [["connections", ws.id]];
  const providers = availableProviders(meta.data, connections.data);
  // "?connect=<provider key>" (links from a service's own pages, such as Intuit's): opens its connect dialog, once.
  useEffect(() => {
    const key = params.get("connect");
    if (!key || !meta.data || !connections.data) return;
    setParams((p) => { p.delete("connect"); return p; }, { replace: true });
    const p = providerToConnect(key, meta.data, connections.data, isAdmin(ws.role));
    if (p) setConnecting(p);
  }, [params, setParams, meta.data, connections.data, ws.role]);
  const signIn = (c: Connection) => run(async () => {
    const r = await api.post<{ authorize_url: string }>(`/connections/${c.id}/authorize`);
    window.location.assign(r.authorize_url);
  }, { failed: "Couldn't start signing in" });

  return (
    <SettingsSection title="Integrations"
      description="Connect outside services. Boards can then link items to their records, and automations can act on them.">
      <SettingsCard title="Connected">
        {connections.error && <div className="error-text">{errorMessage(connections.error)}</div>}
        {connections.isLoading && <Spinner />}
        {(connections.data ?? []).map((c) => {
          const p = providerOf(meta.data, c.provider);
          // The plan does not include the provider (after a change to a smaller plan): no sync, import or sign-in.
          const paused = c.paused === "plan";
          const status = paused ? { label: "Paused: not in your plan", color: "orange" as const } : STATUS[c.status];
          const summary = [p?.label ?? c.provider, c.account_name, holdsRecords(p) && c.last_sync_at && `synced ${timeAgo(c.last_sync_at)}`,
            holdsRecords(p) && c.sync && `checks every ${pollLabel(c.sync.effective_minutes)}${c.sync.webhooks === "live" ? " (webhooks on)" : ""}`,
            c.usable_by === "members" ? "usable by members" : "usable by admins", c.read_only && "read-only", c.webhook_registered === false && "no webhook", writeSummary(p, c)].filter(Boolean).join(" · ");
          return (
            <div key={c.id} className="list-row integration-row">
              <span className="integration-icon"><ProviderIcon provider={p} size={20} /></span>
              <div className="grow" style={{ minWidth: 0 }}>
                <div className="row" style={{ gap: 8 }}>
                  <span className="strong truncate">{c.name}</span>
                  <Pill color={status.color}>{status.label}</Pill>
                </div>
                <div className="hint">{summary}</div>
                {paused && <div className="hint">It makes no sync and no import now. Its cell values and files stay readable.</div>}
                {!paused && c.last_error && <div className="error-text" style={{ overflowWrap: "anywhere" }}>{c.last_error}</div>}
              </div>
              <div className="list-row-end">
                {!paused && c.status === "connected" && !!p?.imports.length && (
                  <Link className="btn ghost sm" to={`/import?from=integration:${c.id}`}><DownloadIcon /> Import</Link>
                )}
                {!paused && c.status === "connected" && holdsRecords(p) && (
                  <button className="btn ghost sm" onClick={() => run(() => api.post(`/connections/${c.id}/sync`), { failed: "Couldn't sync", ok: "Sync queued", invalidate })}>
                    <ReloadIcon /> Sync now
                  </button>
                )}
                {/* Without OAuth the credentials are the sign-in: entering working ones in Settings reconnects. */}
                {!paused && c.status !== "connected" && (p?.oauth === false
                  ? <button className="btn sm primary" onClick={() => setEditing(c)}>Update credentials</button>
                  : <button className="btn sm primary" onClick={() => signIn(c)}>{c.status === "pending" ? "Sign in" : "Reconnect"}</button>)}
                <button className="btn ghost sm" onClick={() => setEditing(c)}>Settings</button>
                <button className="btn ghost icon sm danger" aria-label={`Disconnect ${c.name}`} onClick={async () => {
                  if (await confirm({
                    title: `Disconnect “${c.name}”?`, confirm: "Disconnect", danger: true,
                    description: `Its columns stay, shown as disconnected, and automations using it fail. Connecting ${c.account_name ?? "the same account"} again brings the columns back; to sign in again, use ${p?.oauth === false ? "Settings" : "Reconnect"} instead.`,
                  })) await run(() => api.del(`/connections/${c.id}`), { failed: "Couldn't disconnect", invalidate });
                }}><TrashIcon /></button>
              </div>
            </div>
          );
        })}
        {connections.data && !connections.data.length && <div className="hint">Nothing connected yet.</div>}
      </SettingsCard>
      {connections.data && providers.length > 0 && <SettingsCard title="Available">
        {providers.some((p) => integrationLocked(me, p.key)) && <PlanNote>Your plan does not include every integration.</PlanNote>}
        {providers.map((p) => {
          const locked = integrationLocked(me, p.key);
          return (
            <div key={p.key} className="list-row integration-row">
              <span className="integration-icon"><ProviderIcon provider={p} size={20} /></span>
              <div className="grow">
                <div className="row" style={{ gap: 8 }}>
                  <span className="strong">{p.label}</span>
                  {locked && <span className="plan-badge">Not in your plan</span>}
                </div>
                <div className="hint">{p.description}</div>
              </div>
              <button className="btn sm" disabled={locked} title={locked ? "Your plan does not include this integration" : undefined} onClick={() => setConnecting(p)}>
                {connections.data.some((c) => c.provider === p.key) ? "Connect another" : "Connect"}
              </button>
            </div>
          );
        })}
      </SettingsCard>}
      <ConnectDialog workspaceId={ws.id} provider={connecting} onClose={() => setConnecting(null)} />
      <ConnectionSettings connection={editing} provider={providerOf(meta.data, editing?.provider)} onClose={() => setEditing(null)} />
    </SettingsSection>
  );
}

function ConnectDialog({ workspaceId, provider, onClose }: { workspaceId: string; provider: ProviderMeta | null; onClose: () => void }) {
  const meta = useMeta();
  const qc = useQueryClient();
  const toast = useToast();
  const [name, setName] = useState("");
  const [values, setValues] = useState<Record<string, string>>({});
  const [usableBy, setUsableBy] = useState("admins");
  const [readOnly, setReadOnly] = useState(false);
  const [ownApp, setOwnApp] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!provider) return;
    setName(provider.label);
    setValues(Object.fromEntries(provider.credential_fields.filter((f) => f.options?.length).map((f) => [f.key, f.options![0]])));
    setUsableBy("admins");
    setReadOnly(false);
    setOwnApp(false);
    setError(null);
  }, [provider]);
  // With the server's app, the admin only signs in. "Use your own app" brings back the keys and the setup steps.
  const offersApp = serverApp(provider ?? undefined);
  const simple = offersApp && !ownApp;
  const fields = provider ? connectFields(provider, ownApp) : [];
  const create = useMutation({
    mutationFn: () => api.post<ConnectionCreated>(`/workspaces/${workspaceId}/connections`, {
      provider: provider!.key, name, credentials: simple ? shownValues(fields, values) : values, settings: { usable_by: usableBy, read_only: readOnly },
    }),
    onSuccess: (r) => {
      if (r.authorize_url) return window.location.assign(r.authorize_url);
      qc.invalidateQueries({ queryKey: ["connections", workspaceId] });
      toast.info(`Connected ${r.connection.account_name ?? r.connection.name}`);
      onClose();
    },
    onError: (e) => setError(errorMessage(e)),
  });
  const missing = missingCredential(fields, values);
  // "Create the app for me" (`creates_app`): the service makes the admin's own app from a manifest, so no keys are typed.
  const [org, setOrg] = useState("");
  const makeApp = useMutation({
    mutationFn: () => api.post<{ action_url: string; manifest: string }>(`/workspaces/${workspaceId}/integrations/${provider!.key}/manifest`, {
      organization: org.trim() || null, name, usable_by: usableBy, read_only: readOnly,
    }),
    onSuccess: (r) => postForm(r.action_url, { manifest: r.manifest }),
    onError: (e) => setError(errorMessage(e)),
  });
  return (
    <Modal open={!!provider} onOpenChange={(o) => !o && onClose()} wide title={`Connect ${provider?.label ?? ""}`}
      description={provider?.oauth === false ? `Plugboard checks the credentials with ${provider.label} when you connect.`
        : `Then you'll sign in to ${provider?.label ?? "the service"} and come back here.`}
      footer={
        <>
          {error && <span className="error-text" style={{ marginRight: "auto" }}>{error}</span>}
          <button className="btn ghost" onClick={onClose}>Cancel</button>
          <button className="btn primary" disabled={missing || create.isPending} onClick={() => create.mutate()}>
            {provider?.oauth === false ? "Connect" : simple ? `Sign in with ${provider?.label}` : "Continue to sign in"}
          </button>
        </>
      }>
      {provider && (
        <div className="stack">
          {!simple && provider.creates_app && (
            <div className="stack" style={{ gap: 8 }}>
              <Field label={`Create the ${provider.label} App for me`} hint={`${provider.label} makes your own app with the right settings. Leave the organization empty for an app of your personal account. Then you install it.`}>
                <div className="row">
                  <input className="input grow" value={org} placeholder="Organization (optional)" onChange={(e) => setOrg(e.target.value)} />
                  <button type="button" className="btn" disabled={makeApp.isPending} onClick={() => makeApp.mutate()}>Create the app</button>
                </div>
              </Field>
              <p className="hint">Or set up the app yourself:</p>
            </div>
          )}
          {!simple && <HelpText text={provider.setup_help} values={{ redirect_uri: meta.data?.oauth_redirect_uri ?? "" }} />}
          <Field label="Name"><input className="input" value={name} onChange={(e) => setName(e.target.value)} /></Field>
          {/* Fields marked `after_connect` (a webhook's verifier) need the connection first: its Settings ask for them. */}
          {fields.map((f) => (
            <CredentialInput key={f.key} setting={f} value={values[f.key] ?? ""} onChange={(v) => setValues({ ...values, [f.key]: v })} />
          ))}
          <Field label="Who can use it" hint={usableByHint(provider, "In record columns and automations. Admins always can.")}>
            <Select value={usableBy} onChange={setUsableBy} options={USABLE_BY} />
          </Field>
          {holdsRecords(provider) && <ReadOnlyToggle value={readOnly} onChange={setReadOnly} provider={provider.label} />}
          {offersApp && (
            <p className="hint">
              {simple
                ? <>No setup needed. <button type="button" className="link-btn" onClick={() => setOwnApp(true)}>Use your own app</button> instead.</>
                : <>Or skip the setup: <button type="button" className="link-btn" onClick={() => setOwnApp(false)}>sign in without your own app</button>.</>}
            </p>
          )}
        </div>
      )}
    </Modal>
  );
}

function ConnectionSettings({ connection, provider, onClose }: { connection: Connection | null; provider?: ProviderMeta; onClose: () => void }) {
  const meta = useMeta();
  const run = useApiAction();
  const [name, setName] = useState("");
  const [values, setValues] = useState<Record<string, string>>({});
  const [usableBy, setUsableBy] = useState("admins");
  const [poll, setPoll] = useState(String(DEFAULT_POLL));
  const [readOnly, setReadOnly] = useState(false);
  // A save runs the service's credential check again: one at a time.
  const [saving, setSaving] = useState(false);
  // The provider's own settings (`connection_fields`; GitHub's item key prefix).
  const [own, setOwn] = useState<Record<string, string>>({});
  useEffect(() => {
    if (!connection) return;
    setOwn(Object.fromEntries(Object.entries(connection.connection_settings ?? {}).map(([k, v]) => [k, v == null ? "" : String(v)])));
    setReadOnly(connection.read_only);
    setName(connection.name);
    setValues({ ...(connection.credentials ?? {}) });
    setUsableBy(connection.usable_by);
    setPoll(String(connection.poll_minutes ?? DEFAULT_POLL));
  }, [connection]);
  if (!connection) return null;
  // On the platform's app the app's keys, its environment and its webhooks are the platform's: none of them show here.
  const ownKeys = !platformApp(connection);
  const fields = settingsFields(provider, connection);
  // The credential the service gives back for its webhooks (Intuit's verifier token, Paddle's secret key).
  const webhookField = fields.find((f) => f.after_connect && f.secret);
  const save = async () => {
    if (saving) return;
    setSaving(true);
    const r = await run(() => api.patch(`/connections/${connection.id}`, {
      name, credentials: ownKeys ? values : shownValues(fields, values),
      settings: { usable_by: usableBy, poll_minutes: Number(poll) || DEFAULT_POLL, read_only: readOnly, ...own },
    }), { failed: "Couldn't save", ok: "Saved", invalidate: [["connections", connection.workspace_id], ["board"]] });
    setSaving(false);
    if (r) onClose();
  };
  return (
    <Modal open onOpenChange={(o) => !o && onClose()} wide title={`${connection.name} settings`}
      footer={<><button className="btn ghost" onClick={onClose}>Cancel</button><button className="btn primary" disabled={saving} onClick={save}>{saving ? "Saving…" : "Save"}</button></>}>
      <div className="stack">
        <Field label="Name"><input className="input" value={name} onChange={(e) => setName(e.target.value)} /></Field>
        {connection.details && <ConnectionDetails details={connection.details} />}
        {fields.map((f) => (
          <CredentialInput key={f.key} setting={f} value={values[f.key] ?? ""} onChange={(v) => setValues({ ...values, [f.key]: v })}
            stored={connection.secrets_set?.includes(f.key)} />
        ))}
        {(provider?.connection_fields ?? []).map((f) => (
          <CredentialInput key={f.key as string} setting={f as SettingMeta} value={own[f.key as string] ?? ""} onChange={(v) => setOwn({ ...own, [f.key as string]: v })} />
        ))}
        <Field label="Who can use it" hint={usableByHint(provider)}><Select value={usableBy} onChange={setUsableBy} options={USABLE_BY} /></Field>
        {/* A service without records (Slack) has nothing to read or sync: Plugboard only posts to it. */}
        {holdsRecords(provider) && <ReadOnlyToggle value={readOnly} onChange={setReadOnly} provider={provider?.label} />}
        <WriteAccess provider={provider} connection={connection} />
        {holdsRecords(provider) && <Field label="Check for changes every" hint={provider?.webhooks
          ? `Without webhooks, changes reach boards and automations within this time. While ${provider.label}'s webhooks arrive, they bring changes within seconds and Plugboard checks at most every ${pollLabel(connection.sync?.hooked_minutes ?? 30)}.`
          : "Changes reach boards and automations within this time."}>
          <Select value={poll} onChange={setPoll} style={{ width: 160 }}
            options={pollChoices(Number(poll)).map((m) => ({ value: String(m), label: pollLabel(m) }))} />
        </Field>}
        {holdsRecords(provider) && connection.sync && <SyncSummary sync={connection.sync} poll={Number(poll) || DEFAULT_POLL} label={provider?.label ?? connection.provider} />}
        {provider?.registers_webhooks && connection.webhook_registered != null && (
          <Field label="Webhook" hint={connection.webhook_registered
            ? `${provider.label} calls Plugboard when its records change, so changes arrive within seconds. Disconnecting removes the webhook.`
            : `${connection.webhook_error ?? "Not registered."} Saving tries again.`}>
            <div><Pill color={connection.webhook_registered ? "green" : "slate"}>{connection.webhook_registered ? "Registered" : "Not registered"}</Pill></div>
          </Field>
        )}
        {ownKeys && connection.webhook_url && !provider?.registers_webhooks && (
          <Field label="Webhook URL" hint={`Paste it into the webhook settings in ${provider?.label ?? "the service"}${webhookField
            ? `, then enter the ${webhookField.label.toLowerCase()} it gives you in ${webhookField.label} above` : ""}.`}>
            <div className="row">
              <code className="code-block grow truncate">{connection.webhook_url}</code>
              <button className="btn icon" onClick={() => copy(connection.webhook_url!)} aria-label="Copy webhook URL"><CopyIcon /></button>
            </div>
          </Field>
        )}
        {provider && ownKeys && <HelpText text={provider.setup_help} values={{ redirect_uri: meta.data?.oauth_redirect_uri ?? "" }} />}
      </div>
    </Modal>
  );
}

/** What the provider shows of the connected account (`Connection.details`; GitHub: the repositories the installation
 *  reaches, and a link to change them in GitHub). */
function ConnectionDetails({ details }: { details: NonNullable<Connection["details"]> }) {
  return (
    <>
      {details.facts.map((f) => <Field key={f.label} label={f.label}><div>{f.value}</div></Field>)}
      {details.list && details.list.items.length > 0 && (
        <Field label={details.list.label} hint={details.list.more ? `And ${details.list.more} more` : undefined}>
          <ul className="subtle" style={{ margin: 0, paddingLeft: 18, maxHeight: 160, overflowY: "auto" }}>
            {details.list.items.map((x) => <li key={x}>{x}</li>)}
          </ul>
        </Field>
      )}
      {details.link && (
        <div><a className="btn ghost sm" href={details.link.url} target="_blank" rel="noopener noreferrer">{details.link.label}</a></div>
      )}
    </>
  );
}

/** Send the browser to `action` with a form POST (a service's own page that takes a form, such as GitHub's new app page). */
function postForm(action: string, fields: Record<string, string>): void {
  const form = document.createElement("form");
  form.method = "post";
  form.action = action;
  for (const [k, v] of Object.entries(fields)) {
    const input = document.createElement("input");
    input.type = "hidden";
    input.name = k;
    input.value = v;
    form.appendChild(input);
  }
  document.body.appendChild(form);
  form.submit();
}

/** A credential field (`credential_fields` from /meta): secrets are never shown again, only whether one is stored. */
function CredentialInput({ setting, value, onChange, stored }: { setting: SettingMeta; value: string; onChange: (v: string) => void; stored?: boolean }) {
  const help = typeof setting.help === "string" ? setting.help : undefined;
  if (setting.type === "select") {
    const labels = (setting.labels ?? {}) as Record<string, string>;
    return <Field label={setting.label} hint={help}><Select value={value} onChange={onChange} options={(setting.options ?? []).map((o) => ({ value: o, label: labels[o] ?? o }))} /></Field>;
  }
  const placeholder = stored ? "Stored (leave empty to keep it)" : typeof setting.placeholder === "string" ? setting.placeholder : undefined;
  if (setting.type === "textarea") {
    return (
      <Field label={setting.label + (setting.required ? "" : " (optional)")} hint={help}>
        <textarea className="input credential-text" rows={6} spellCheck={false} autoComplete="off" value={value}
          placeholder={placeholder} onChange={(e) => onChange(e.target.value)} />
      </Field>
    );
  }
  return (
    <Field label={setting.label + (setting.required ? "" : " (optional)")} hint={help}>
      <input className="input" type={setting.type === "password" ? "password" : "text"} value={value} autoComplete="off"
        placeholder={placeholder} onChange={(e) => onChange(e.target.value)} />
    </Field>
  );
}

/** The few Markdown pieces providers' setup help uses: numbered steps, **bold**, *italic*, `code` and [links](https://…); `{name}`
 *  placeholders are filled from `values`. Built as elements, never as HTML. */
function HelpText({ text, values }: { text: string; values: Record<string, string> }) {
  const filled = text.replace(/\{(\w+)\}/g, (m, k: string) => values[k] ?? m);
  const steps: string[] = [];
  for (const line of filled.split("\n")) {
    if (/^\d+\.\s/.test(line) || !steps.length) steps.push(line.replace(/^\d+\.\s/, ""));
    else steps[steps.length - 1] += " " + line.trim();
  }
  return <ol className="integration-help">{steps.map((s, i) => <li key={i}>{inline(s)}</li>)}</ol>;
}

function inline(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /\*\*(.+?)\*\*|`(.+?)`|\[(.+?)\]\((https:\/\/[^)\s]+)\)|\*(.+?)\*/g;
  let last = 0;
  for (const m of text.matchAll(re)) {
    out.push(text.slice(last, m.index));
    if (m[1]) out.push(<strong key={m.index}>{m[1]}</strong>);
    else if (m[2]) out.push(<code key={m.index} className="mono">{m[2]}</code>);
    else if (m[3]) out.push(<a key={m.index} href={m[4]} target="_blank" rel="noreferrer">{m[3]}</a>);
    else out.push(<em key={m.index}>{m[5]}</em>);
    last = m.index! + m[0].length;
  }
  out.push(text.slice(last));
  return out.map((x, i) => <Fragment key={i}>{x}</Fragment>);
}
