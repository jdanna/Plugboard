/** How a connection syncs, in its settings: the interval now, the webhooks, the next check, the last 7 days' counts,
 *  and what the interval being chosen would cost a day (lib/syncForecast.ts). The server gives the facts
 *  (`Connection.sync`, app/src/integrations/connections.ts `syncSummary`). */
import { forecast, pollLabel } from "../../lib/syncForecast";
import type { ConnectionSync } from "../../lib/types";
import { cx, timeAgo, timeUntil } from "../../lib/util";

const n = (v: number) => v.toLocaleString();
const every = (m: number) => `Every ${pollLabel(m)}`;

const WEBHOOKS: Record<ConnectionSync["webhooks"], string> = { live: "Arriving", waiting: "None in the last day", none: "Not offered" };

/** `poll`: the interval chosen in the form (not saved yet), for the forecast. `label`: the service's name. */
export function SyncSummary({ sync, poll, label }: { sync: ConnectionSync; poll: number; label: string }) {
  const week = sync.usage.week;
  const today = sync.usage.today;
  const f = forecast(poll, sync);
  const live = sync.webhooks === "live";
  return (
    <div className="sync-summary" aria-label="How it syncs">
      <div className="sync-stats">
        <Stat label="Checks now" value={every(sync.effective_minutes)}
          note={live && sync.effective_minutes > sync.poll_minutes ? "Webhooks bring changes" : undefined} />
        <Stat label="Webhooks" value={WEBHOOKS[sync.webhooks]} note={sync.last_hook_at ? `Last ${timeAgo(sync.last_hook_at)}` : undefined} />
        <Stat label="Next check" value={sync.next_sync_at ? timeUntil(sync.next_sync_at) : "—"} />
        <Stat label="Failed in a row" value={n(sync.failures)} warn={sync.failures > 0} />
      </div>
      <div className="sync-stats">
        <Stat label="Requests, 7 days" value={n(week.requests)} note={`${n(today.requests)} today`} />
        <Stat label="Syncs, 7 days" value={n(week.syncs)} note={week.failed ? `${n(week.failed)} failed` : `${n(today.syncs)} today`} warn={week.failed > 0} />
        <Stat label="Webhooks, 7 days" value={n(week.hooks)} note={`${n(today.hooks)} today`} />
        <Stat label="Rate limited, 7 days" value={n(week.limited)} note={week.limited ? `${label} asked Plugboard to wait` : undefined} warn={week.limited > 0} />
      </div>
      <p className="hint sync-forecast">
        {every(poll)}{f.every !== poll ? ` (every ${pollLabel(f.every)} while webhooks arrive)` : ""}: about {n(f.syncs)} checks a day
        {f.requests !== null ? `, about ${n(f.requests)} requests` : ""}{sync.webhooks !== "none" ? ", plus a sync for each webhook" : ""}.
        {" "}Requests also come from steps, pickers and refreshes.
      </p>
      {sync.limit_note && <p className="hint sync-forecast">{sync.limit_note}</p>}
    </div>
  );
}

function Stat({ label, value, note, warn }: { label: string; value: string; note?: string; warn?: boolean }) {
  return (
    <div className="sync-stat">
      <span className="tag">{label}</span>
      <span className={cx("strong", warn && "sync-warn")}>{value}</span>
      {note && <span className="hint">{note}</span>}
    </div>
  );
}
