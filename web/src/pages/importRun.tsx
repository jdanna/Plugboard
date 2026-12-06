/** What the imports that answer as they go (monday.com, integrations) share: running one (`streamImport`), the step it's on
 *  (`ImportProgress`), and the values it left out (`ProblemsTable`). */
import { useEffect, useRef } from "react";
import { ApiError, postStream } from "../lib/api";
import type { ItemProblem } from "../lib/types";

export interface ImportStep { type: "progress" | "done" | "error"; message?: string | null; done?: number | null; total?: number | null }

/** Posts the import and follows its lines: `onStep` for progress, the `done` event's answer (`pick`), or the error thrown
 *  (nothing was added). */
export async function streamImport<E extends ImportStep, T>(path: string, body: unknown, onStep: (step: E) => void, pick: (done: E) => T): Promise<T> {
  let out: { value: T } | null = null;
  await postStream(path, body, (e) => {
    const event = e as E;
    if (event.type === "progress") onStep(event);
    else if (event.type === "done") out = { value: pick(event) };
    else throw new ApiError(422, event.message ?? "The import failed");
  });
  if (!out) throw new ApiError(500, "The import stopped before it finished. Check the board, then try again.");
  return (out as { value: T }).value;
}

/** The step the import is on, with a bar when it's counted (moving stripes when it isn't). */
export function ImportProgress({ step, note }: { step: ImportStep; note: string }) {
  const counted = step.total != null && step.total > 0;
  const pct = counted ? Math.min(100, Math.round(((step.done ?? 0) / step.total!) * 100)) : null;
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => ref.current?.scrollIntoView({ block: "nearest", behavior: "smooth" }), []);
  return (
    <div ref={ref} className="monday-progress" role="status" aria-live="polite">
      <div className="row monday-progress-text">
        <span className="strong">{step.message}</span>
        {step.done != null && <span className="hint">{counted ? `${step.done.toLocaleString()} of ${step.total!.toLocaleString()}` : step.done.toLocaleString()}</span>}
      </div>
      <div className={pct == null ? "monday-bar busy" : "monday-bar"}><span style={pct == null ? undefined : { width: `${pct}%` }} /></div>
      <p className="hint">{note}</p>
    </div>
  );
}

export const countOf = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

/** Values a column refused: the first of `count`. */
export function ProblemsTable({ problems, count }: { problems: ItemProblem[]; count: number }) {
  if (!problems.length) return null;
  return (
    <>
      <p className="hint">{count > problems.length ? `The first ${problems.length} of ${count.toLocaleString()} values` : countOf(count, "value")} left out:</p>
      <div className="transfer-preview">
        <table>
          <thead><tr><th>Item</th><th>Column</th><th>Why</th></tr></thead>
          <tbody>{problems.map((p, i) => <tr key={i}><td>{p.item}</td><td>{p.column}</td><td>{p.message}</td></tr>)}</tbody>
        </table>
      </div>
    </>
  );
}
