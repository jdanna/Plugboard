/** Choice columns (fields/select.py): single select, multi select. */
import { isBlank, toText } from "../formula/values";
import type { Row } from "../models";
import type { DataGraph } from "../services/graph";
import { tokenHex } from "../services/validation";
import { type ConfigContext, FieldConfigError, FieldType, type FieldTypeClass, FieldValueError, SUMMARY_COUNTS, type WriteContext, register } from "./base";

export const PALETTE = ["teal", "blue", "violet", "pink", "red", "orange", "amber", "lime", "green", "cyan", "slate"];

export interface Option {
  id: string;
  label: string;
  color: string;
}

function optionId(): string {
  return "opt_" + tokenHex(4);
}

export abstract class OptionsField extends FieldType {
  static override defaultConfig: Record<string, unknown> = { options: [], auto_create: true };
  static override convertible = true;
  static override filterInput = "options";
  static override formInput = true;
  private index?: Map<string, Option>;
  private indexOf?: Option[];

  static override carryConfig(old: FieldTypeClass, oldConfig: Record<string, any>, config: Record<string, any>) {
    if (old.prototype instanceof OptionsField && !(config ?? {}).options?.length) {
      // Keep options (and their ids) when switching between single and multi select.
      return { ...(config ?? {}), options: oldConfig.options ?? [], auto_create: oldConfig.auto_create ?? true };
    }
    return config;
  }

  static override prepareConfig(config: Record<string, unknown> | null | undefined, _c: ConfigContext) {
    const cfg: Record<string, any> = { ...structuredClone(this.defaultConfig), ...(config ?? {}) };
    const seen = new Set<string>();
    const options: Option[] = [];
    (cfg.options || []).forEach((raw: unknown, i: number) => {
      const opt = (typeof raw === "string" ? { label: raw } : raw ?? {}) as Record<string, unknown>;
      const label = String(opt.label ?? "").trim();
      if (!label) return;
      if (seen.has(label.toLowerCase())) throw new FieldConfigError(`Duplicate option '${label}'`);
      seen.add(label.toLowerCase());
      options.push({ id: (opt.id as string) || optionId(), label, color: (opt.color as string) || PALETTE[i % PALETTE.length] });
    });
    cfg.options = options;
    return cfg;
  }

  get options(): Option[] {
    return this.config.options || [];
  }

  optionById(oid: unknown): Option | undefined {
    // Every cell of the column asks, so options are indexed once per options list.
    const opts = this.options;
    if (this.indexOf !== opts) {
      this.index = new Map();
      for (const o of opts) if (!this.index.has(o.id)) this.index.set(o.id, o);
      this.indexOf = opts;
    }
    return typeof oid === "string" ? this.index!.get(oid) : undefined;
  }

  /** The individual option references in a client value. */
  rawItems(raw: unknown): unknown[] {
    return [raw];
  }

  private find(raw: unknown): [string, string | null] {
    if (raw && typeof raw === "object" && !Array.isArray(raw)) raw = (raw as Record<string, unknown>).id || (raw as Record<string, unknown>).label;
    const s = toText(raw).trim();
    const hit = this.options.find((o) => o.id === s) ?? this.options.find((o) => o.label.toLowerCase() === s.toLowerCase());
    return [s, hit ? hit.id : null];
  }

  override writesConfig(raw: unknown): boolean {
    return Boolean(this.config.auto_create ?? true) && !isBlank(raw) && this.rawItems(raw).some((r) => {
      const [s, oid] = this.find(r);
      return s && oid === null;
    });
  }

  resolveOption(raw: unknown, create: boolean): string {
    const [s, oid] = this.find(raw);
    if (oid !== null) return oid;
    if (create && (this.config.auto_create ?? true) && s) {
      const opt = { id: optionId(), label: s, color: PALETTE[this.options.length % PALETTE.length] };
      this.config.options = [...this.options, opt];
      this.field.config = { ...(this.field.config ?? {}), options: this.config.options };
      return opt.id;
    }
    throw new FieldValueError(`'${s}' is not an option of '${this.field.name}'`);
  }

  /** Only the column's options: a visitor never adds one. */
  override formValue(raw: unknown): unknown {
    for (const item of isBlank(raw) ? [] : this.rawItems(raw)) this.resolveOption(item, false);
    return raw;
  }

  /** Labels: any options column resolves them (option ids belong to one column, and a copy keeps the labels). */
  override copyInput(value: unknown): unknown {
    return Array.isArray(value) ? value.map((x) => this.labelOf(x) ?? x) : this.labelOf(value) ?? value;
  }

  labelOf(oid: unknown): string | null {
    const o = typeof oid === "string" ? this.optionById(oid) : undefined;
    return o ? o.label : null;
  }

  override normalizeOperand(operand: unknown): unknown {
    if (Array.isArray(operand)) return operand.map((x) => this.labelOf(x) ?? x);
    return this.labelOf(operand) ?? operand;
  }
}

export class SingleSelectField extends OptionsField {
  static override key = "single_select";
  static override label = "Single select";
  static override description = "Pick one option (status, priority…)";
  static override category = "choice";
  static override operators = ["eq", "neq", "empty", "not_empty"];
  static override summaryOps = ["distribution", ...SUMMARY_COUNTS, "unique", "none"];
  static override groupable = ["table", "kanban"];

  override summaryDefault(): string {
    return "distribution";
  }
  override rawItems(raw: unknown): unknown[] {
    return Array.isArray(raw) ? raw.slice(0, 1) : [raw];
  }
  override fromText(raw: unknown): unknown {
    return Array.isArray(raw) ? (raw.length ? raw[0] : null) : raw;
  }
  override matchKeys(raw: unknown): [string[], boolean] {
    // Its text is the option's label: match the option's id instead (and nothing else).
    const keys = [String(raw)];
    try {
      keys.push(this.resolveOption(raw, false));
    } catch (e) {
      if (!(e instanceof FieldValueError)) throw e;
    }
    return [keys, true];
  }
  override coerce(raw: unknown, _w?: WriteContext): unknown {
    if (Array.isArray(raw)) {
      raw = raw.length ? raw[0] : null;
      if (raw === null || raw === undefined) return null;
    }
    return this.resolveOption(raw, true);
  }
  override compute(row: Row): unknown {
    const v = (row.data ?? {})[this.fid];
    return v && this.optionById(v) ? v : null;
  }
  override formulaValue(value: unknown): unknown {
    return this.labelOf(value);
  }
  override sortKey(value: unknown): unknown {
    const i = this.options.findIndex((o) => o.id === value);
    return i >= 0 ? i : this.options.length;
  }
}
register(SingleSelectField);

export class MultiSelectField extends OptionsField {
  static override key = "multi_select";
  static override label = "Multi select";
  static override description = "Pick any number of tags";
  static override category = "choice";
  static override multiValued = true;
  static override operators = ["contains", "not_contains", "eq", "neq", "empty", "not_empty"];
  static override groupable = ["table"];

  override rawItems(raw: unknown): unknown[] {
    if (typeof raw === "string") return raw.split(",").map((p) => p.trim()).filter(Boolean);
    return Array.isArray(raw) ? raw : [raw];
  }
  override coerce(raw: unknown): unknown {
    const out: string[] = [];
    for (const item of this.rawItems(raw)) {
      const oid = this.resolveOption(item, true);
      if (!out.includes(oid)) out.push(oid);
    }
    return out.length ? out : null;
  }
  override compute(row: Row): unknown {
    const v = (row.data ?? {})[this.fid];
    const out = (Array.isArray(v) ? v : []).filter((x) => this.optionById(x));
    return out.length ? out : null;
  }
  override formulaValue(value: unknown): unknown {
    return (Array.isArray(value) ? value : []).map((x) => this.labelOf(x)).filter((x): x is string => Boolean(x));
  }
  override matches(value: unknown, op: string, operand: unknown, graph: DataGraph): boolean {
    if (op === "contains" || op === "not_contains") {
      const labels = new Set((this.formulaValue(value) as string[]).map((x) => x.toLowerCase()));
      let wanted = this.normalizeOperand(operand);
      wanted = Array.isArray(wanted) ? wanted : [wanted];
      const hit = (wanted as unknown[]).some((w) => labels.has(toText(w).toLowerCase()));
      return op === "contains" ? hit : !hit;
    }
    return super.matches(value, op, operand, graph);
  }
}
register(MultiSelectField);
