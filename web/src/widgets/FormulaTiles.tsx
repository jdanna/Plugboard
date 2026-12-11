/** A summary widget's formula tiles: the answers, which the server computes over all items of the widget's boards, and
 *  the tile that shows one. A public page asks its link for the answers and never holds a formula's text. */
import { ExclamationTriangleIcon } from "@radix-ui/react-icons";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useContext, useEffect, useMemo, useState } from "react";
import { api, errorMessage, isPublic } from "../lib/api";
import type { Board } from "../lib/types";
import { cx, timeZone } from "../lib/util";
import { skippedNote, tileText, type TileAnswer, type TileResult } from "./formulaTiles";
import { PublicPaneContext } from "./frame";
import { SOURCE_STALE_MS, sourceQuery } from "./sources";
import type { FormulaTile, Source, SummaryWidget } from "./types";

/** How often an answer that depends on the clock (`volatile`) is asked for again. */
const VOLATILE_MS = 5 * 60_000;

/** What the server gets: the widget's boards with their filters (less those on columns deleted since), the widget's
 *  search, and the formulas. */
export function tilesRequest(sources: Source[], boards: (Board | undefined)[], tiles: FormulaTile[], q = "") {
  return {
    sources: sources.map((s, i) => ({ board_id: s.board_id, filters: sourceQuery(s, boards[i]).filters ?? [] })),
    ...(q && { q }),
    tiles: tiles.filter((t) => t.expression?.trim()).map((t) => ({ id: t.id, expression: t.expression! })),
  };
}

/** The key of a widget's answers: `["formulas", workspace, request]`. Live updates find the queries of a workspace by it
 *  (lib/realtime.ts). */
export const formulasKey = (workspaceId: string, request: unknown) => ["formulas", workspaceId, request] as const;

/** The answers of the widget's formula tiles, by tile id. Undefined until the first answer is here; the last answer
 *  stays while a new one loads. `boards`: each source's board, undefined while it loads. */
export function useFormulaTiles(widget: SummaryWidget, boards: (Board | undefined)[], q = ""): { results: Map<string, TileResult> | undefined; error: string | null } {
  const tiles = widget.formulas ?? [];
  const pane = useContext(PublicPaneContext);
  const open = isPublic();
  const ready = boards.length > 0 && boards.every(Boolean);
  const workspaceId = boards[0]?.workspace_id ?? "";
  const request = useMemo(() => (ready && !open ? tilesRequest(widget.sources, boards, tiles, q) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [ready, open, q, JSON.stringify([widget.sources.map((s) => [s.board_id, s.filters]), tiles.map((t) => [t.id, t.expression])]), boards.map((b) => b?.fields.length).join()]);
  const tz = timeZone();
  const query = useQuery<TileAnswer>({
    queryKey: open ? ["formulas", "public", pane, widget.id] : formulasKey(workspaceId, request),
    queryFn: () => (open
      ? api.get<TileAnswer>(`/panes/${pane}/widgets/${widget.id}/formulas${tz ? `?tz=${encodeURIComponent(tz)}` : ""}`)
      : api.post<TileAnswer>(`/workspaces/${workspaceId}/formulas/evaluate`, { ...request, tz })),
    enabled: tiles.length > 0 && (open ? !!pane : !!request && request.tiles.length > 0),
    staleTime: SOURCE_STALE_MS,
    placeholderData: keepPreviousData,
    // An answer that reads the clock ages by itself. A public page follows its version instead.
    ...(!open && { refetchInterval: (q2: { state: { data?: TileAnswer } }) => (q2.state.data?.volatile ? VOLATILE_MS : false) }),
  });
  const results = useMemo(() => query.data && new Map(query.data.results.map((r) => [r.id, r])), [query.data]);
  return { results, error: query.error ? errorMessage(query.error) : null };
}

/** The answers of formulas that are being edited (the settings dialog): asked for a moment after the typing stops, and
 *  never kept. */
export function useTilePreview(sources: Source[], boards: (Board | undefined)[], tiles: FormulaTile[]): Map<string, TileResult> {
  const [results, setResults] = useState(new Map<string, TileResult>());
  const ready = boards.length > 0 && boards.every(Boolean);
  const workspaceId = boards[0]?.workspace_id;
  const body = ready ? JSON.stringify({ ...tilesRequest(sources, boards, tiles), tz: timeZone() }) : null;
  useEffect(() => {
    if (!body || !workspaceId || !JSON.parse(body).tiles.length) {
      setResults(new Map());
      return;
    }
    let gone = false;
    const t = setTimeout(async () => {
      try {
        const answer = await api.post<TileAnswer>(`/workspaces/${workspaceId}/formulas/evaluate`, JSON.parse(body));
        if (!gone) setResults(new Map(answer.results.map((r) => [r.id, r])));
      } catch (e) {
        const error = errorMessage(e);
        if (!gone) setResults(new Map((JSON.parse(body).tiles as { id: string }[]).map((x) => [x.id, { id: x.id, ok: false, error }])));
      }
    }, 300);
    return () => {
      gone = true;
      clearTimeout(t);
    };
  }, [body, workspaceId]);
  return results;
}

/** One formula tile. `failed`: the answers could not be loaded at all. */
export function FormulaTileCard({ tile, result, failed }: { tile: FormulaTile; result: TileResult | undefined; failed?: string | null }) {
  const error = result && !result.ok ? result.error ?? "The formula cannot run" : !result && failed ? failed : null;
  const text = result?.ok ? tileText(result, tile) : null;
  return (
    <div className={cx("sum-tile sum-formula", error && "is-error")} title={error ?? tile.label}>
      <span className="sum-tile-label truncate">{tile.label || "Formula"}</span>
      <span className="sum-tile-value">
        {error ? <span className="sum-tile-error">{error}</span>
          : !result ? <span className="sk-bar sum-tile-wait" aria-busy="true" />
            : text === null ? <span className="subtle">—</span>
              : <span className="num">{text}</span>}
        {result?.ok && !!result.skipped && (
          <span className="sum-tile-warn" title={skippedNote(result.skipped)} aria-label={skippedNote(result.skipped)}><ExclamationTriangleIcon /></span>
        )}
      </span>
    </div>
  );
}
