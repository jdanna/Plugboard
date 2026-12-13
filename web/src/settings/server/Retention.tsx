import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Spinner, SwitchRow } from "../../components/ui/primitives";
import { api } from "../../lib/api";
import { useApiAction } from "../../lib/hooks";
import { SettingsCard, SettingsSection } from "../Section";
import { useInstanceSettings, type InstanceSettings } from "./shared";
import { isEnter } from "../../lib/util";

/** `countMax`: the most a count may be (the server's RETENTION_KIND_MAX); an empty box goes back to the default. */
const RETENTION: { kind: string; label: string; unit?: string; hint?: string; countMax?: number; countDefault?: number }[] = [
  { kind: "row_activity", label: "Item history", unit: "edits per item", countMax: 10, countDefault: 10,
    hint: "Each item keeps its last edits, whole. Saves of the same column by the same person within 5 minutes count as one edit. At most 10." },
  { kind: "notifications", label: "Notifications", unit: "per person", countMax: 100, countDefault: 100, hint: "At most 100." },
  { kind: "automation_runs", label: "Automation runs", unit: "per automation" },
  { kind: "webhook_deliveries", label: "Webhook deliveries", unit: "per webhook" },
  { kind: "failed_jobs", label: "Failed background jobs", unit: "in total" },
  { kind: "orphaned_files", label: "Unattached files", hint: "Deleted once no row has held them for this many days." },
  { kind: "trash", label: "Trash", hint: "Deleted rows, boards, notebooks and panes are removed for good after this many days." },
  { kind: "audit_events", label: "Audit log", unit: "events in total", hint: "Events older than this many days are removed." },
];

export function RetentionSection() {
  const qc = useQueryClient();
  const run = useApiAction();
  const settings = useInstanceSettings();
  const save = async (kind: string, limit: "days" | "count", value: number | null | "plan") => {
    if (value !== "plan") {
      qc.setQueryData<InstanceSettings>(["instance", "settings"], (s) => s && {
        ...s, retention: { ...s.retention, [kind]: { ...s.retention[kind], [limit]: value } },
      });
    }
    await run(() => api.patch("/instance/settings", { retention: { [kind]: { [limit]: value } } }),
      { failed: "Couldn't save", invalidate: [["instance", "settings"]] });
  };
  const r = settings.data?.retention;
  // The plan's maximum for the trash and unattached files (hosted). An empty box there follows the plan.
  const plan = settings.data?.retention_plan;
  const max = plan?.max_days ?? null;
  const capped = (kind: string) => max !== null && kind in (plan?.follows ?? {});
  return (
    <SettingsSection title="Retention"
      description={"The worker prunes these every hour. Leave a box empty for no limit (item history and notifications: their default, which is also their maximum). Entries a pending job still needs are kept."
        + (max !== null ? ` Your plan keeps the trash and unattached files for up to ${max} days: leave those boxes empty to follow your plan.` : "")}>
      <SettingsCard>
        {!r ? <Spinner /> : RETENTION.map(({ kind, label, unit, hint, countMax, countDefault }) => (
          <div key={kind} className="list-row retention-row">
            <div className="retention-label">
              <div className="strong">{label}</div>
              {hint && <div className="hint">{hint}</div>}
            </div>
            <div className="row retention-days">
              <span className="muted">Up to</span>
              {capped(kind) ? (
                <LimitInput value={plan!.follows[kind] ? null : r[kind]?.days ?? null} max={max!} placeholder={`${max} (plan)`}
                  onSave={(v) => save(kind, "days", v === null || v >= max! ? "plan" : v)} label={`${label}: days`} />
              ) : <LimitInput value={r[kind]?.days ?? null} onSave={(v) => save(kind, "days", v)} label={`${label}: days`} />}
              <span className="muted">days</span>
            </div>
            {unit && (
              <div className="row">
                <span className="muted">newest</span>
                {countMax ? (
                  <LimitInput value={r[kind]?.count ?? null} placeholder={`${countDefault} (default)`}
                    onSave={(v) => save(kind, "count", v === null ? "plan" : Math.min(v, countMax))} label={`${label}: how many`} />
                ) : <LimitInput value={r[kind]?.count ?? null} onSave={(v) => save(kind, "count", v)} label={`${label}: how many`} />}
                <span className="muted">{unit}</span>
              </div>
            )}
          </div>
        ))}
      </SettingsCard>
      {settings.data?.webhooks_private !== undefined && (
        <SettingsCard title="Webhooks">
          <SwitchRow checked={settings.data.webhooks_private} label="Allow webhooks to private addresses"
            hint="Off: webhooks and the step “Send a webhook” reach only the internet. On: they can also reach addresses of your own network, such as 192.168.1.20. The containers of this server (app, mailer, garage, web, caddy, migrate-files), localhost and loopback addresses stay blocked."
            onChange={(v) => {
              qc.setQueryData<InstanceSettings>(["instance", "settings"], (s) => s && { ...s, webhooks_private: v });
              void run(() => api.patch("/instance/settings", { webhooks_private: v }), { failed: "Couldn't save", invalidate: [["instance", "settings"]] });
            }} />
        </SettingsCard>
      )}
    </SettingsSection>
  );
}

/** Whole number from 1, or empty for no limit; saves on blur or Enter and reverts anything else. */
function LimitInput({ value, onSave, label, max, placeholder = "No limit" }: {
  value: number | null; onSave: (v: number | null) => void; label: string;
  /** A number over this is saved as empty (the plan's maximum: the box then follows the plan). */
  max?: number; placeholder?: string;
}) {
  const [text, setText] = useState(value == null ? "" : String(value));
  const [prev, setPrev] = useState(value);
  if (prev !== value) { setPrev(value); setText(value == null ? "" : String(value)); }
  const commit = () => {
    const t = text.trim();
    const n = t === "" ? null : Number(t);
    if (n !== null && (!Number.isInteger(n) || n < 1)) { setText(value == null ? "" : String(value)); return; }
    if (n !== null && max !== undefined && n >= max) setText("");
    if (n !== value) onSave(n);
  };
  return (
    <input className="input limit-input" inputMode="numeric" aria-label={label} placeholder={placeholder} value={text}
      onChange={(e) => setText(e.target.value)} onBlur={commit} onKeyDown={(e) => isEnter(e) && e.currentTarget.blur()} />
  );
}
