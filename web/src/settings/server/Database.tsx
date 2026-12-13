/** Settings → Organization → Database size, for owners: how full the organization's database is, which boards use the
 *  space, and what else does. The backend is app/src/services/dbSize.ts: the size now is free to read; the list comes
 *  from a scan that runs in the background (polled here while it runs). */
import { ReloadIcon } from "@radix-ui/react-icons";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Link } from "react-router";
import { Spinner } from "../../components/ui/primitives";
import { api, errorMessage } from "../../lib/api";
import { useApiAction, useMe } from "../../lib/hooks";
import { isAdmin } from "../../lib/types";
import { useEmptyTrash } from "../../layout/emptyTrash";
import { timeAgo } from "../../lib/util";
import { SettingsCard, SettingsSection } from "../Section";
import {
  STATUS_KEY, breakdownText, databasesOf, formatPercent, formatSize, itemsText, milestoneMarks, progressText, refreshBlocked, share,
  sortBoards, sortCategories, usageBar, type DbSizeBoard, type DbSizePart, type DbSizeStatus,
} from "./databaseSize";

export function DatabaseSection() {
  const qc = useQueryClient();
  const run = useApiAction();
  const status = useQuery({
    queryKey: STATUS_KEY,
    queryFn: () => api.get<DbSizeStatus & { databases?: DbSizePart[] }>("/instance/database"),
    refetchInterval: (q) => (q.state.data?.scanning || q.state.data?.databases?.some((d) => d.scanning) ? 2000 : false),
  });
  const s = status.data;
  const blocked = s ? refreshBlocked(s) : null;
  const [picked, setPicked] = useState<string | null>(null);
  const databases = s ? databasesOf(s) : [];
  const shown = databases.find((d) => d.name === picked) ?? databases[0] ?? s;
  const refresh = () => run(async () => qc.setQueryData(STATUS_KEY, await api.post<DbSizeStatus>("/instance/database/scan")),
    { failed: "Couldn't refresh the measurement", invalidate: [STATUS_KEY] });
  return (
    <SettingsSection title="Database size"
      description="Your boards, items, history, comments and settings are kept in your organization's database, which has room for 10 GB. Files that people upload are kept separately and do not use this space."
      actions={s && (
        <button className="btn sm" onClick={refresh} disabled={!!blocked} title={blocked ?? "Measure again"}>
          {s.scanning ? <Spinner /> : <ReloadIcon />} Refresh
        </button>
      )}>
      {status.isPending ? <SettingsCard><Spinner /></SettingsCard>
        : status.isError ? <SettingsCard><p className="error-text">Couldn't load the database size. {errorMessage(status.error)}</p></SettingsCard>
        : (
          <>
            {databases.length > 0 && <Databases list={databases} shown={shown!.name as string} onPick={setPicked} />}
            <DatabaseBody s={shown!} blocked={blocked} />
          </>
        )}
    </SettingsSection>
  );
}

/** An organization whose workspaces have their own databases: each has its own room, so each has its own line. */
function Databases({ list, shown, onPick }: { list: DbSizePart[]; shown: string; onPick: (name: string) => void }) {
  return (
    <SettingsCard title="Databases"
      description="Each workspace that was added to your organization has its own database, with its own room of 10 GB. Select one to see what uses its space.">
      <div className="db-picks" role="radiogroup" aria-label="Databases">
        {list.map((d) => {
          const bar = usageBar(d.size_bytes, d.limit_bytes);
          return (
            <button key={d.name} type="button" className="db-pick" role="radio" aria-checked={d.name === shown} onClick={() => onPick(d.name)}>
              <span className="db-pick-dot" aria-hidden />
              <span className="db-pick-name strong">{d.name}</span>
              <span className="db-pick-size num"><span className="strong">{formatSize(d.size_bytes)}</span> <span className="muted">{formatPercent(share(d.size_bytes, d.limit_bytes))}</span></span>
              <span className={`usage-bar db-pick-bar ${bar.state}`} aria-hidden><span style={{ width: `${bar.used}%` }} /></span>
            </button>
          );
        })}
      </div>
    </SettingsCard>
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
            <span className="muted num">{formatSize(s.size_bytes)} of {formatSize(s.limit_bytes)} used · {formatSize(s.free_bytes)} available</span>
          </div>
          <div className="db-bar-wrap">
            <div className={`usage-bar db-bar ${bar.state}`} role="meter" aria-label="Database space in use" aria-valuemin={0}
              aria-valuemax={s.limit_bytes} aria-valuenow={Math.min(s.size_bytes, s.limit_bytes)}>
              <span style={{ width: `${bar.used}%` }} />
            </div>
            {milestoneMarks(s.milestones).map((m) => (
              <div key={m.label} className="db-mark" style={{ left: `${m.at}%` }} title={`Owners get a heads-up email at ${m.label}`}>
                <span className="db-mark-label hint">{m.label}</span>
              </div>
            ))}
          </div>
          <p className="hint db-usage-note">
            {bar.state === "full"
              ? <>Space is running low. When the database is full, Plugboard cannot save new items or edits. Make room soon: </>
              : <>Owners get a heads-up email as use passes each mark. To make room at any time, </>}
            empty the trash of a workspace (below), or keep trashed items for a shorter time
            under <Link to="/settings/server/retention">Retention</Link>. A deleted board goes to the trash first and keeps its
            space until the trash is emptied. Room that deleted data leaves is used first by new data.
          </p>
        </div>
      </SettingsCard>

      <TrashCard />

      <SettingsCard title="What uses the space"
        description={r ? `Approximate sizes, measured ${timeAgo(r.computed_at)} (${formatSize(r.size_bytes)} in all).`
          : "Not measured yet."}
        actions={s.scanning ? <span className="hint row"><Spinner /> {progressText(s.progress)}</span>
          : blocked ? <span className="hint">{blocked}</span> : null}>
        {!r ? (
          <div className="empty">{s.scanning ? "Measuring now. For a large organization, this can take a few minutes." : "Select Refresh to see what uses the space."}</div>
        ) : <Breakdown report={r} />}
      </SettingsCard>
    </>
  );
}

/** "Empty trash" for each workspace where the person is an admin: only a workspace admin can empty its trash. */
function TrashCard() {
  const mine = (useMe().data?.workspaces ?? []).filter((w) => isAdmin(w.role));
  const emptyTrash = useEmptyTrash();
  const [busy, setBusy] = useState<string | null>(null);
  const empty = async (w: { id: string; name: string }) => {
    setBusy(w.id);
    try {
      await emptyTrash(w);
    } finally {
      setBusy(null);
    }
  };
  return (
    <SettingsCard title="Trash"
      description="Deleted boards, items, notebooks and panes keep their space until the trash removes them for good. Empty a workspace's trash to free that space now. Only an admin of the workspace can do this.">
      {mine.length ? mine.map((w) => (
        <div key={w.id} className="db-line">
          <div className="db-line-main strong">{w.name}</div>
          <button className="btn sm danger" disabled={busy !== null} onClick={() => empty(w)}>Empty trash</button>
        </div>
      )) : <p className="hint">You are not an admin of any workspace. Ask a workspace admin to empty its trash.</p>}
    </SettingsCard>
  );
}

function Breakdown({ report: r }: { report: NonNullable<DbSizeStatus["report"]> }) {
  const boards = sortBoards(r.boards);
  const categories = sortCategories(r.categories);
  const whole = r.size_bytes;
  return (
    <div className="db-list db-scroll" tabIndex={0} role="group" aria-label="What uses the space">
      <h4 className="tag db-list-head">Boards</h4>
      {boards.length ? boards.map((b) => <BoardLine key={b.id} b={b} whole={whole} />) : <p className="hint">No boards.</p>}
      <h4 className="tag db-list-head">Everything else</h4>
      {categories.map((c) => <Line key={c.key} name={c.label} bytes={c.bytes} whole={whole} />)}
      <Line name={r.remainder_label} bytes={r.remainder_bytes} whole={whole}
        detail="Indexes that keep searches fast, the database's own structure, and room that deleted data left behind. New data uses that room first." />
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
