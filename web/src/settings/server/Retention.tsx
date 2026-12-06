import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Spinner } from "../../components/ui/primitives";
import { api } from "../../lib/api";
import { useApiAction } from "../../lib/hooks";
import { SettingsCard, SettingsSection } from "../Section";
import { useInstanceSettings, type InstanceSettings } from "./shared";

const RETENTION: { kind: string; label: string; unit?: string; hint?: string }[] = [
  { kind: "row_activity", label: "Row history", unit: "per row" },
  { kind: "notifications", label: "Notifications", unit: "per person" },
  { kind: "automation_runs", label: "Automation runs", unit: "per automation" },
  { kind: "webhook_deliveries", label: "Webhook deliveries", unit: "per webhook" },
  { kind: "failed_jobs", label: "Failed background jobs", unit: "in total" },
  { kind: "finished_jobs", label: "Finished background jobs", unit: "in total" },
  { kind: "orphaned_files", label: "Unattached files", hint: "Deleted once no row has held them for this many days." },
  { kind: "trash", label: "Trash", hint: "Deleted rows, boards, notebooks and panes are removed for good after this many days." },
];

export function RetentionSection() {
  const qc = useQueryClient();
  const run = useApiAction();
  const settings = useInstanceSettings();
  const save = async (kind: string, limit: "days" | "count", value: number | null) => {
    qc.setQueryData<InstanceSettings>(["instance", "settings"], (s) => s && {
      ...s, retention: { ...s.retention, [kind]: { ...s.retention[kind], [limit]: value } },
    });
    await run(() => api.patch("/instance/settings", { retention: { [kind]: { [limit]: value } } }),
      { failed: "Couldn't save", invalidate: [["instance", "settings"]] });
  };
  const r = settings.data?.retention;
  return (
    <SettingsSection title="Retention"
      description="The worker prunes these every hour. Leave a box empty for no limit. Entries a pending job still needs are kept.">
      <SettingsCard>
        {!r ? <Spinner /> : RETENTION.map(({ kind, label, unit, hint }) => (
          <div key={kind} className="list-row retention-row">
            <div className="retention-label">
              <div className="strong">{label}</div>
              {hint && <div className="hint">{hint}</div>}
            </div>
            <div className="row retention-days">
              <span className="muted">Up to</span>
              <LimitInput value={r[kind]?.days ?? null} onSave={(v) => save(kind, "days", v)} label={`${label}: days`} />
              <span className="muted">days</span>
            </div>
            {unit && (
              <div className="row">
                <span className="muted">newest</span>
                <LimitInput value={r[kind]?.count ?? null} onSave={(v) => save(kind, "count", v)} label={`${label}: how many`} />
                <span className="muted">{unit}</span>
              </div>
            )}
          </div>
        ))}
      </SettingsCard>
    </SettingsSection>
  );
}

/** Whole number from 1, or empty for no limit; saves on blur or Enter and reverts anything else. */
function LimitInput({ value, onSave, label }: { value: number | null; onSave: (v: number | null) => void; label: string }) {
  const [text, setText] = useState(value == null ? "" : String(value));
  const [prev, setPrev] = useState(value);
  if (prev !== value) { setPrev(value); setText(value == null ? "" : String(value)); }
  const commit = () => {
    const t = text.trim();
    const n = t === "" ? null : Number(t);
    if (n !== null && (!Number.isInteger(n) || n < 1)) { setText(value == null ? "" : String(value)); return; }
    if (n !== value) onSave(n);
  };
  return (
    <input className="input limit-input" inputMode="numeric" aria-label={label} placeholder="No limit" value={text}
      onChange={(e) => setText(e.target.value)} onBlur={commit} onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()} />
  );
}
