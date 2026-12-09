/** Settings → Organization → Database size, for owners: how full the organization's database is, which boards use the
 *  space, and what else does. The backend is app/src/services/dbSize.ts: the size now is free to read; the list comes
 *  from a scan that runs in the background (polled here while it runs). */
import { ReloadIcon } from "@radix-ui/react-icons";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router";
import { Spinner } from "../../components/ui/primitives";
import { api, errorMessage } from "../../lib/api";
import { useApiAction } from "../../lib/hooks";
import { timeAgo } from "../../lib/util";
import { SettingsCard, SettingsSection } from "../Section";
import {
  STATUS_KEY, breakdownText, formatPercent, formatSize, itemsText, milestoneMarks, progressText, refreshBlocked, share,
  sortBoards, sortCategories, usageBar, type DbSizeBoard, type DbSizeStatus,
} from "./databaseSize";

export function DatabaseSection() {
  const qc = useQueryClient();
  const run = useApiAction();
  const status = useQuery({
    queryKey: STATUS_KEY,
    queryFn: () => api.get<DbSizeStatus>("/instance/database"),
    refetchInterval: (q) => (q.state.data?.scanning ? 2000 : false),
  });
  const s = status.data;
  const blocked = s ? refreshBlocked(s) : null;
  const refresh = () => run(async () => qc.setQueryData(STATUS_KEY, await api.post<DbSizeStatus>("/instance/database/scan")),
    { failed: "Couldn't measure the database", invalidate: [STATUS_KEY] });
  return (
    <SettingsSection title="Database size"
      description="All boards, items, history, comments and settings of your organization are in one database. Its limit is 10 GB. At the limit, new items and edits fail. Files that people upload are not in the database and do not count toward the limit."
      actions={s && (
        <button className="btn sm" onClick={refresh} disabled={!!blocked} title={blocked ?? "Measure the database again"}>
          {s.scanning ? <Spinner /> : <ReloadIcon />} Refresh
        </button>
      )}>
      {status.isPending ? <SettingsCard><Spinner /></SettingsCard>
        : status.isError ? <SettingsCard><p className="error-text">Couldn't load the database size. {errorMessage(status.error)}</p></SettingsCard>
        : <DatabaseBody s={status.data} blocked={blocked} />}
    </SettingsSection>
  );
}

function DatabaseBody({ s, blocked }: { s: DbSizeStatus; blocked: string | null }) {
  const bar = usageBar(s.size_bytes, s.limit_bytes);
  const r = s.report;
  return (
    <>
      <SettingsCard title="Space used">
        <div className="db-usage">
          <div className="db-usage-numbers">
            <span className="db-usage-big num">{formatPercent(s.used_fraction)}</span>
            <span className="muted num">{formatSize(s.size_bytes)} used · {formatSize(s.free_bytes)} free · {formatSize(s.limit_bytes)} limit</span>
          </div>
          <div className="db-bar-wrap">
            <div className={`usage-bar db-bar ${bar.state}`} role="meter" aria-label="Database space used" aria-valuemin={0}
              aria-valuemax={s.limit_bytes} aria-valuenow={Math.min(s.size_bytes, s.limit_bytes)}>
              <span style={{ width: `${bar.used}%` }} />
            </div>
            {milestoneMarks(s.milestones).map((m) => (
              <div key={m.label} className="db-mark" style={{ left: `${m.at}%` }} title={`An email goes to the owners at ${m.label}`}>
                <span className="db-mark-label hint">{m.label}</span>
              </div>
            ))}
          </div>
          <p className="hint db-usage-note">
            The marks show when the owners get an email. To free space, empty the trash, delete boards that you no longer
            need, or lower how long the trash keeps items under <Link to="/settings/server/retention">Retention</Link>.
          </p>
        </div>
      </SettingsCard>

      <SettingsCard title="What uses the space"
        description={r ? `Estimates from the last measurement, ${timeAgo(r.computed_at)}, when the database was ${formatSize(r.size_bytes)}.`
          : "The database has not been measured yet."}
        actions={s.scanning ? <span className="hint row"><Spinner /> {progressText(s.progress)}</span>
          : blocked ? <span className="hint">{blocked}</span> : null}>
        {!r ? (
          <div className="empty">{s.scanning ? "Measuring the database. This can take a few minutes for a large organization." : "Select Refresh to measure the database."}</div>
        ) : <Breakdown report={r} />}
      </SettingsCard>
    </>
  );
}

function Breakdown({ report: r }: { report: NonNullable<DbSizeStatus["report"]> }) {
  const boards = sortBoards(r.boards);
  const categories = sortCategories(r.categories);
  const whole = r.size_bytes;
  return (
    <div className="db-list">
      <h4 className="tag db-list-head">Boards</h4>
      {boards.length ? boards.map((b) => <BoardLine key={b.id} b={b} whole={whole} />) : <p className="hint">No boards.</p>}
      <h4 className="tag db-list-head">The rest of the organization</h4>
      {categories.map((c) => <Line key={c.key} name={c.label} bytes={c.bytes} whole={whole} />)}
      <Line name={r.remainder_label} bytes={r.remainder_bytes} whole={whole}
        detail="Indexes that make searches fast, the structure of the database, and pages that deleted data left free for new data." />
    </div>
  );
}

function BoardLine({ b, whole }: { b: DbSizeBoard; whole: number }) {
  const name = b.trashed ? <span className="strong">{b.name}</span> : <Link className="strong" to={`/boards/${b.id}`}>{b.name}</Link>;
  return (
    <div className="db-line">
      <div className="db-line-main">
        <div className="row db-line-title">
          {name}
          {b.trashed && <span className="db-trash-mark">In the trash</span>}
        </div>
        <div className="hint">{[b.workspace_name ?? "", itemsText(b)].filter(Boolean).join(" · ")}</div>
        <div className="hint">{breakdownText(b)}</div>
      </div>
      <Share bytes={b.total} whole={whole} />
    </div>
  );
}

function Line({ name, bytes, whole, detail }: { name: string; bytes: number; whole: number; detail?: string }) {
  return (
    <div className="db-line">
      <div className="db-line-main">
        <div className="db-line-title">{name}</div>
        {detail && <div className="hint">{detail}</div>}
      </div>
      <Share bytes={bytes} whole={whole} />
    </div>
  );
}

function Share({ bytes, whole }: { bytes: number; whole: number }) {
  const part = share(bytes, whole);
  return (
    <div className="db-share">
      <div className="num db-share-text"><span className="strong">{formatSize(bytes)}</span> <span className="muted">{formatPercent(part)}</span></div>
      <div className="usage-bar db-share-bar" aria-hidden><span style={{ width: `${part * 100}%` }} /></div>
    </div>
  );
}
