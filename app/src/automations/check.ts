/** A read-only check of the saved automations (github-integration-plan.md, section 7.1, step 4). It runs the checks of a
 *  save on each automation, as its creator, in the order that the save route uses (api/routes/automations.ts):
 *  `validateDefinition`, then `extensions.checkStep` for the trigger, then for each step. It lists the automations that
 *  fail. Run it on the old code and on the new code, and compare the lists: no automation that passed before may fail.
 *
 *  It returns ids, the trigger key and the reason. It never returns an automation's name (customer data). The reason
 *  is the message a save would give, so it can name a column or a connection. It writes nothing: the work runs in a
 *  transaction that is always rolled back. */
import type { Ctx } from "../ctx";
import type { Automation, Board } from "../models";
import { type Actor, actor } from "../services/actor";
import { ACTIONS, extensions } from "./actions";
import { validateDefinition, walkSteps } from "./engine";
import { TRIGGERS } from "./triggers";

export interface AutomationProblem {
  id: string;
  board_id: string;
  /** The trigger key as saved ("" when it has none). */
  trigger: string;
  /** The class of the error: Invalid, Forbidden, NotFound… */
  kind: string;
  reason: string;
}

/** Who a check acts as: the automation's creator, or the system when no person made it (system actors pass the
 *  checks of access, as automations do when they run). */
function creator(a: Automation): Actor {
  return a.created_by ? actor({ type: "user", user_id: a.created_by, label: "" }) : actor({ type: "system", label: "check" });
}

/** The checks of a save, on one saved automation. Throws what a save would throw. */
export function checkSaved(ctx: Ctx, a: Automation, board: Board): void {
  const by = creator(a);
  const trigger = validateDefinition(a.trigger, a.actions, a.conditions);
  const tcls = TRIGGERS.get(String(trigger.type ?? ""));
  if (tcls) extensions.checkStep(ctx, board, trigger, tcls.settings, by, {});
  for (const step of walkSteps(a.actions)) {
    const cls = ACTIONS.get(step.type);
    if (!cls) continue;
    extensions.checkStep(ctx, board, step, cls.settings, by, { writes: cls.writes, subitems: Boolean(tcls?.subitems) });
  }
}

class Rollback extends Error {}

/** Every automation of this object that a save would refuse now, oldest first. */
export function checkAutomations(ctx: Ctx): AutomationProblem[] {
  const out: AutomationProblem[] = [];
  const run = () => {
    const boards = new Map(ctx.db.all<Board>("board", "SELECT * FROM board").map((b) => [b.id, b]));
    for (const a of ctx.db.all<Automation>("automation", "SELECT * FROM automation ORDER BY created_at, id")) {
      const fail = (e: unknown) => out.push({ id: a.id, board_id: a.board_id, trigger: String((a.trigger ?? {}).type ?? ""),
        kind: (e as Error)?.constructor?.name ?? "Error", reason: (e as Error)?.message ?? String(e) });
      const board = boards.get(a.board_id);
      if (!board) {
        fail(new Error("The board no longer exists"));
        continue;
      }
      try {
        checkSaved(ctx, a, board);
      } catch (e) {
        fail(e);
      }
    }
    throw new Rollback();
  };
  try {
    ctx.db.tx(run);
  } catch (e) {
    if (!(e instanceof Rollback)) throw e;
  }
  return out;
}
