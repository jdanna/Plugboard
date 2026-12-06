/** Automations: Trigger -> Conditions -> Steps (in order), where a branch step ends a list by choosing one of its paths
 *  (automations/__init__.py).
 *
 *  Triggers, conditions and actions are registered classes, so new kinds can be added without touching the engine.
 *  Action settings are token templates rendered against the triggering row, e.g. "Order {Name} total {= {Qty} * {Price}}".
 *
 *  Importing this module registers everything the package owns: the triggers (and their events, `TRIGGER_EVENTS`), the
 *  actions, the column-rename hook (`hooks.storeNamed`), the jobs `run_automations`, `run_schedule`, `fan_out_webhooks`,
 *  `deliver_webhook`, and the `schedules` pass. */
import "./columns";
import "./jobs";

export { ACTIONS } from "./actions";
export { TRIGGERS } from "./triggers";
