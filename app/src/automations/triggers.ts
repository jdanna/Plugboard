/** Automation triggers (automations/triggers.py): registered classes, so new kinds (integrations') are added without
 *  touching the engine. Registering one also tells the events module which events it listens for (`TRIGGER_EVENTS`). */
import { Invalid } from "../services/errors";
import { BUTTON_CLICKED, COMMENT_CREATED, type DomainEvent, ROW_CREATED, ROW_UPDATED, TRIGGER_EVENTS } from "../services/events";
import { MAX_BOARD_ROWS } from "../services/limits";
import * as schedule from "./schedule";

export type Setting = Record<string, any>;
export type TriggerClass = (new (config: Record<string, any>) => Trigger) & typeof Trigger;

export const TRIGGERS = new Map<string, TriggerClass>();

export function register<T extends TriggerClass>(cls: T): T {
  TRIGGERS.set(cls.key, cls);
  TRIGGER_EVENTS.set(cls.key, { events: cls.events, subitems: cls.subitems });
  return cls;
}

export class Trigger {
  static key = "";
  static label = "";
  static description = "";
  static events: readonly string[] = [];
  static settings: Setting[] = [];
  /** Starts on its own (not on an event) and runs on every item the conditions match (the editor shows them as its rows). */
  static forEachRow = false;
  /** Does something itself when it fires (a record-created trigger adds the item), so an automation needs no steps after it. */
  static acts = false;
  /** Fires on the board's subitems (events on its subitems board): the run's row is still the item, and the subitem that
   *  fired it is `$subitem` to tokens and the subitem steps (`ActionContext.subitem`). */
  static subitems = false;
  /** Starts when a person clicks "Run now" on the automation (`POST /automations/{id}/run`), not on an event. */
  static manual = false;

  readonly config: Record<string, any>;
  constructor(config: Record<string, any> | null | undefined) {
    this.config = config ?? {};
  }

  get cls(): TriggerClass {
    return this.constructor as TriggerClass;
  }

  matches(event: DomainEvent, boardId: string): boolean {
    return this.cls.events.includes(event.type) && event.board_id === boardId;
  }

  /** The trigger as saved (Invalid when it can't be). */
  static validate(config: Record<string, any>): Record<string, any> {
    for (const s of this.settings) {
      if (s.required && !config[s.key]) throw new Invalid(`Trigger: '${s.label}' is required`);
    }
    return config;
  }

  static describe(): Record<string, unknown> {
    return { key: this.key, label: this.label, description: this.description, settings: this.settings,
      for_each_row: this.forEachRow, subitems: this.subitems, acts: this.acts, ...(this.manual ? { manual: true } : {}) };
  }
}

export class RowCreated extends Trigger {
  static key = "row_created";
  static label = "When a row is created";
  static events = [ROW_CREATED];
}
register(RowCreated);

export class RowUpdated extends Trigger {
  static key = "row_updated";
  static label = "When any column changes";
  static events = [ROW_UPDATED];
}
register(RowUpdated);

const blank = (v: unknown) => v === null || v === undefined || v === "";
/** Python's `new in (None, False, "", [])`. */
const nothing = (v: unknown) => v === null || v === undefined || v === false || v === "" || (Array.isArray(v) && !v.length);

/** A change's value as the ids and texts a wanted value may name (a list's items one by one). */
function texts(value: unknown, text: unknown): Set<string> {
  const items = Array.isArray(value) ? value : [value];
  const shown = String(text || "");
  return new Set([
    ...items.filter((x) => x !== null && x !== undefined).map((x) => pyStr(x).toLowerCase()),
    shown.toLowerCase(),
    ...shown.split(", ").map((t) => t.trim().toLowerCase()).filter(Boolean),
  ]);
}

/** Python's str() for JSON values, as far as wanted values are compared (True/False, the rest as written). */
function pyStr(x: unknown): string {
  if (x === true) return "True";
  if (x === false) return "False";
  return typeof x === "object" ? JSON.stringify(x) : String(x);
}

export class FieldChanged extends Trigger {
  static key = "field_changed";
  static label = "When a column changes";
  static description = "Optionally only when it changes to a specific value";
  static events = [ROW_UPDATED, ROW_CREATED];
  static settings: Setting[] = [
    { key: "field_id", type: "field", label: "Column", required: true },
    { key: "to", type: "value", label: "Changes to (optional)" },
  ];

  matches(event: DomainEvent, boardId: string): boolean {
    if (!super.matches(event, boardId)) return false;
    const fid = String(this.config.field_id || "");
    const want = this.config.to;
    for (const ch of (event.data.changes as Record<string, any>[] | undefined) ?? []) {
      if (ch.field_id !== fid) continue;
      if (event.type === ROW_CREATED && blank(want)) return false;
      if (blank(want)) return true;
      const nw = ch.new;
      const old = ch.old;
      if (want === false) {
        // "Unchecked": unchecked boxes are stored as nothing
        if (nothing(nw)) return true;
        continue;
      }
      const wants = (Array.isArray(want) ? want : [want]).map((w) => pyStr(w).toLowerCase());
      const now = texts(nw, ch.new_text);
      if (wants.some((w) => now.has(w))) {
        // A list (tags, people) changes to a value when the value arrives, not on every later edit while it's there.
        const before = texts(old, ch.old_text);
        if (!(Array.isArray(nw) || Array.isArray(old)) || !wants.some((w) => before.has(w))) return true;
      }
    }
    return false;
  }
}
register(FieldChanged);

export class SubitemCreated extends Trigger {
  static key = "subitem_created";
  static label = "When a subitem is added";
  static description = "Steps act on the item; “Change a subitem column” and {$subitem[Column]} tokens reach the new subitem.";
  static events = [ROW_CREATED];
  static subitems = true;
}
register(SubitemCreated);

export class SubitemFieldChanged extends FieldChanged {
  static key = "subitem_field_changed";
  static label = "When a subitem column changes";
  static description = "Optionally only when it changes to a specific value. Steps act on the item; “Change a subitem column” and {$subitem[Column]} tokens reach the subitem.";
  static subitems = true;
  static settings: Setting[] = [
    { key: "field_id", type: "subitem_field", label: "Subitem column", required: true },
    { key: "to", type: "value", label: "Changes to (optional)" },
  ];
}
register(SubitemFieldChanged);

export class ButtonClicked extends Trigger {
  static key = "button_clicked";
  static label = "When a button is clicked";
  static events = [BUTTON_CLICKED];
  static settings: Setting[] = [{ key: "field_id", type: "button_field", label: "Button", required: true }];

  matches(event: DomainEvent, boardId: string): boolean {
    if (!super.matches(event, boardId)) return false;
    const fid = this.config.field_id;
    return !fid || event.data.field_id === String(fid);
  }
}
register(ButtonClicked);

export class CommentAdded extends Trigger {
  static key = "comment_added";
  static label = "When a comment is posted";
  static events = [COMMENT_CREATED];
}
register(CommentAdded);

export class GroupChanged extends Trigger {
  static key = "group_changed";
  static label = "When a row moves to a group";
  static events = [ROW_UPDATED];
  static settings: Setting[] = [{ key: "group_id", type: "group_here", label: "Group (optional)" }];

  matches(event: DomainEvent, boardId: string): boolean {
    if (!super.matches(event, boardId)) return false;
    const want = this.config.group_id;
    return ((event.data.changes as Record<string, any>[] | undefined) ?? []).some((ch) => ch.field_id === "$group" && (!want || ch.new === String(want)));
  }
}
register(GroupChanged);

export class Scheduled extends Trigger {
  static key = schedule.TRIGGER;
  static label = "On a schedule";
  static description = `Every few minutes or hours (at most every ${schedule.MIN_INTERVAL_MINUTES} minutes), or at a time on chosen days: ` +
    `runs the steps on each item that matches the filter, up to ${MAX_BOARD_ROWS.toLocaleString("en-US")} at a time.`;
  static forEachRow = true;
  static settings: Setting[] = [{ key: "schedule", type: "schedule", label: "When", required: true,
    min_minutes: schedule.MIN_INTERVAL_MINUTES, max_minutes: schedule.MAX_INTERVAL_MINUTES }];

  static validate(config: Record<string, any>): Record<string, any> {
    return { ...super.validate(config), schedule: schedule.clean(config.schedule) };
  }
}
register(Scheduled);

export class Manual extends Trigger {
  static key = schedule.MANUAL;
  static label = "Manually";
  static description = `Starts when someone clicks “Run now” on the automation: ` +
    `runs the steps on each item that matches the filter, up to ${MAX_BOARD_ROWS.toLocaleString("en-US")} at a time.`;
  static forEachRow = true;
  static manual = true;
}
register(Manual);
