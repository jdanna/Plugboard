import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Checkbox, Spinner } from "../../components/ui/primitives";
import { api } from "../../lib/api";
import { useApiAction } from "../../lib/hooks";
import type { NotificationSettings } from "../../lib/types";
import { SettingsCard, SettingsSection } from "../Section";

type Channel = "email" | "inapp";
const CHANNELS: { key: Channel; label: string }[] = [{ key: "inapp", label: "In-app" }, { key: "email", label: "Email" }];

/** Per type, a switch for each channel it offers: in-app (the bell) starts on, email starts off. */
export function NotificationsSection() {
  const qc = useQueryClient();
  const run = useApiAction();
  const settings = useQuery({ queryKey: ["notifications"], queryFn: () => api.get<NotificationSettings>("/me/notifications") });
  const set = async (channel: Channel, key: string, on: boolean) => {
    qc.setQueryData<NotificationSettings>(["notifications"], (s) => s && { ...s, [channel]: { ...s[channel], [key]: on } });
    const saved = await run(() => api.put<NotificationSettings>("/me/notifications", { [channel]: { [key]: on } }), { failed: "Couldn't save" });
    if (saved) qc.setQueryData(["notifications"], saved);
    else qc.invalidateQueries({ queryKey: ["notifications"] });
  };
  const s = settings.data;
  return (
    <SettingsSection title="Notifications"
      description="In-app notifications show under the bell at the top of the sidebar. Emails are off unless you turn them on. You're never notified about your own changes, or about boards you can't see.">
      <SettingsCard title="What to tell me about">
        {s && !s.email_configured && <p className="hint settings-card-desc">Email isn't set up on this server yet. Your email choices are saved and apply once it is.</p>}
        {!s ? <Spinner /> : (
          <table className="notify-table">
            <thead>
              <tr><th />{CHANNELS.map((c) => <th key={c.key} className="tag">{c.label}</th>)}</tr>
            </thead>
            <tbody>
              {s.types.map((t) => (
                <tr key={t.key}>
                  <td>
                    <div style={{ fontWeight: 600 }}>{t.label}</div>
                    <div className="hint">{t.hint}</div>
                  </td>
                  {CHANNELS.map((c) => (
                    <td key={c.key} className="notify-cell">
                      {t.channels.includes(c.key)
                        ? <Checkbox checked={!!s[c.key][t.key]} onChange={(v) => set(c.key, t.key, v)} label={`${t.label}: ${c.label}`} />
                        : <span className="subtle" title={`Not available by ${c.label.toLowerCase()}`}>—</span>}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </SettingsCard>
    </SettingsSection>
  );
}
