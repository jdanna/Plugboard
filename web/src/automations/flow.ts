/** An automation's steps as a tree: a step list may end with a branch, whose paths (and `otherwise`) hold step lists of their
 *  own (`app/src/automations/engine.ts`). Places in it are addresses, the same as the run log's step ids: `[i]` is
 *  step i of the automation's list, `[i, p]` path p of the branch at i (p = its number of paths: Otherwise), `[i, p, j]`
 *  step j on that path, and so on. Odd lengths name steps, even ones paths. */
import type { Filter, Meta } from "../lib/types";

export type Step = { type: string; [k: string]: any };
export type BranchPath = { name?: string; conditions?: Filter[]; actions?: Step[] };
export type Addr = number[];

export const BRANCH = "branch";
export const MAX_PATHS = 10;
export const MAX_BRANCH_DEPTH = 5;

export const isBranch = (s: Step | undefined): boolean => s?.type === BRANCH;
export const isPathAddr = (a: Addr) => a.length > 0 && a.length % 2 === 0;
export const addrKey = (a: Addr) => a.join(".");

/** A branch's step lists: each path's, then Otherwise's. */
export const lanesOf = (b: Step): Step[][] => [...((b.paths ?? []) as BranchPath[]).map((p) => p.actions ?? []), b.otherwise ?? []];

/** The step list a path address leads to ([] is the automation's own); undefined when it leads nowhere. */
export function laneAt(steps: Step[], lane: Addr): Step[] | undefined {
  let list: Step[] | undefined = steps;
  for (let k = 0; k < lane.length && list; k += 2) {
    const b: Step | undefined = list[lane[k]];
    list = isBranch(b) ? lanesOf(b!)[lane[k + 1]] : undefined;
  }
  return list;
}

export const stepAt = (steps: Step[], at: Addr): Step | undefined => laneAt(steps, at.slice(0, -1))?.[at[at.length - 1]];

/** A copy of the tree with the list at `lane` replaced. */
export function setLane(steps: Step[], lane: Addr, next: Step[]): Step[] {
  if (!lane.length) return next;
  const [i, p, ...rest] = lane;
  const b = steps[i];
  const inner = setLane(lanesOf(b)[p] ?? [], rest, next);
  const paths = (b.paths ?? []) as BranchPath[];
  const changed = p < paths.length ? { paths: paths.map((x, q) => (q === p ? { ...x, actions: inner } : x)) } : { otherwise: inner };
  return steps.map((s, j) => (j === i ? { ...b, ...changed } : s));
}

const editLane = (steps: Step[], lane: Addr, fn: (list: Step[]) => Step[]) => setLane(steps, lane, fn(laneAt(steps, lane) ?? []));

export const updateStep = (steps: Step[], at: Addr, fn: (s: Step) => Step) =>
  editLane(steps, at.slice(0, -1), (list) => list.map((s, j) => (j === at[at.length - 1] ? fn(s) : s)));

/** Inserts a step at `index` of a lane. A branch takes the steps that followed it into its first path, since nothing may
 *  follow a branch. */
export function insertStep(steps: Step[], lane: Addr, index: number, step: Step): Step[] {
  return editLane(steps, lane, (list) => {
    if (!isBranch(step)) return [...list.slice(0, index), step, ...list.slice(index)];
    const [first, ...others] = (step.paths ?? []) as BranchPath[];
    const moved = list.slice(index);
    return [...list.slice(0, index), { ...step, paths: [{ ...first, actions: [...(first?.actions ?? []), ...moved] }, ...others] }];
  });
}

export const removeStep = (steps: Step[], at: Addr) => editLane(steps, at.slice(0, -1), (list) => list.filter((_, j) => j !== at[at.length - 1]));

/** Swaps a step with its neighbor; a branch stays last. */
export function moveStep(steps: Step[], at: Addr, delta: -1 | 1): Step[] {
  const i = at[at.length - 1];
  return editLane(steps, at.slice(0, -1), (list) => {
    const j = i + delta;
    if (j < 0 || j >= list.length || isBranch(list[i]) || isBranch(list[j])) return list;
    const next = [...list];
    [next[i], next[j]] = [next[j], next[i]];
    return next;
  });
}

export const canMove = (steps: Step[], at: Addr, delta: -1 | 1): boolean => {
  const list = laneAt(steps, at.slice(0, -1)) ?? [];
  const i = at[at.length - 1];
  const j = i + delta;
  return j >= 0 && j < list.length && !isBranch(list[i]) && !isBranch(list[j]);
};

/** How deep a lane sits: the number of branches above it. */
export const depthOf = (lane: Addr) => lane.length / 2;

/** Every action in the tree, in the order a reader meets them (each path, then Otherwise). */
export function* walkSteps(steps: Step[]): Generator<Step> {
  for (const s of steps) {
    if (isBranch(s)) for (const lane of lanesOf(s)) yield* walkSteps(lane);
    else yield s;
  }
}

/** The steps that run before the one at `at` (every list it's in, up to it; a branch ends its list, so what precedes the
 *  branch precedes its paths' steps): whose outputs, `{$ssh.output}`, the step at `at` can read. */
export function stepsBefore(steps: Step[], at: Addr): Step[] {
  const out: Step[] = [];
  for (let k = 0; k < at.length; k += 2) out.push(...(laneAt(steps, at.slice(0, k)) ?? []).slice(0, at[k]).filter((s) => !isBranch(s)));
  return out;
}

/** Where a selection lands once the step or path at `gone` is deleted: the node before it. */
export function afterRemoving(gone: Addr): Addr | null {
  const last = gone[gone.length - 1];
  if (isPathAddr(gone)) return gone.slice(0, -1);
  if (last > 0) return [...gone.slice(0, -1), last - 1];
  return gone.length > 1 ? gone.slice(0, -1) : null;
}

/** Nodes missing a required setting, in the order a reader meets them: `key` as FlowCanvas marks nodes ("trigger", or
 *  the step's address key), `at` to select it. No trigger chosen is an issue of the trigger. */
export function flowIssues(meta: Pick<Meta, "triggers" | "actions"> | undefined, trigger: Step, steps: Step[]): { key: string; at: "trigger" | Addr }[] {
  const out: { key: string; at: "trigger" | Addr }[] = [];
  const empty = (v: unknown) => v === undefined || v === null || v === "" || (Array.isArray(v) && !v.length);
  const tm = meta?.triggers.find((t) => t.key === trigger.type);
  if (!tm || tm.settings.some((s) => s.required && empty(trigger[s.key]))) out.push({ key: "trigger", at: "trigger" });
  const visit = (list: Step[], lane: Addr) => list.forEach((s, i) => {
    const at = [...lane, i];
    if (isBranch(s)) lanesOf(s).forEach((l, p) => visit(l, [...at, p]));
    else if (meta?.actions.find((a) => a.key === s.type)?.settings.some((x) => x.required && empty(s[x.key]))) out.push({ key: addrKey(at), at });
  });
  visit(steps, []);
  return out;
}

/** An automation as the editor holds it, to tell whether anything changed since it opened. */
export interface FlowDraft { name: string; trigger: Step; conditions: Filter[]; steps: Step[] }
export const draftKey = (d: FlowDraft) => JSON.stringify([d.name.trim(), d.trigger, d.conditions, d.steps]);
