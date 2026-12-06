/** Providers by key (integrations/registry.py). A provider module registers its class with `register`;
 *  `integrations/providers.ts` imports them. */
import { FIELD_TYPES, IMPORT_FILTERS, IntegrationError, type ImportSpec, Provider, RESERVED_SETTINGS } from "./base";

export const PROVIDERS = new Map<string, Provider>();

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}

/** Checks what would otherwise fail later and far away (a credential overwriting a connection setting, an unknown kind, an
 *  import naming fields its entity lacks). */
export function register<T extends Provider>(p: T): T {
  check(p.key && p.label && !p.key.includes("."), `${p.constructor.name}: key (no dots: step keys are '<key>.<step>') and label`);
  check(!p.logo || /^[a-z0-9-]+\.svg$/.test(p.logo), `${p.key}: logo is an SVG's name in web/public/integrations`);
  check(p.webhooks || !p.registersWebhooks, `${p.key}: registersWebhooks needs webhooks`);
  let clash = p.credentialFields.map((f) => f.key).filter((k) => RESERVED_SETTINGS.includes(k));
  check(!clash.length, `${p.key}: credential fields can't be named ${clash.sort().join(", ")}`);
  for (const e of Object.values(p.entities)) {
    const bad = [...e.fields, ...e.lines].filter((f) => !FIELD_TYPES.includes(f.kind)).map((f) => f.key);
    check(!bad.length, `${p.key}.${e.key}: unknown field kinds for ${bad.join(", ")}`);
    check(e.files || !e.uploads, `${p.key}.${e.key}: uploads needs files`);
    if (e.files) {
      const lacking = ["name", "size", "content_type"].filter((k) => !e.readField(k));
      check(!lacking.length, `${p.key}.${e.key}: file records need readable fields ${lacking.join(", ")}`);
    }
  }
  clash = Object.keys(p.writeTargets).filter((k) => k in p.entities);
  check(!clash.length, `${p.key}: write targets can't be named like entities (${clash.sort().join(", ")})`);
  for (const spec of p.imports) checkImport(p, spec);
  for (const s of p.createSettings) {
    check(s.key && s.key !== "item_id" && s.type === "toggle", `${p.key}: create settings are toggles with a key (not item_id)`);
    check(((s.entities as string[]) ?? []).every((k) => p.entities[k]?.creatable), `${p.key}: create setting ${s.key} names kinds it can't create`);
  }
  PROVIDERS.set(p.key, p);
  return p;
}

function checkImport(p: Provider, spec: ImportSpec): void {
  const where = `${p.key} import ${spec.key}`;
  check(spec.key && p.imports.filter((i) => i.key === spec.key).length === 1, `${where}: keys must be unique`);
  const entity = p.entities[spec.entity];
  check(entity, `${where}: no entity ${spec.entity}`);
  const keys = new Set(entity.fields.filter((f) => f.readable).map((f) => f.key));
  const bad = [...spec.fields, ...spec.groupBy].filter((k) => !keys.has(k));
  check(!bad.length, `${where}: ${entity.key} has no fields ${bad.join(", ")}`);
  check(spec.filters.every((f) => IMPORT_FILTERS.includes(f)), `${where}: filters are ${IMPORT_FILTERS.join(", ")}`);
  check(!spec.filters.includes("statuses") || Object.keys(entity.statuses).length, `${where}: ${entity.key} has no statuses to filter by`);
  check(!spec.filters.includes("folder") || entity.files, `${where}: only file records filter by folder`);
  check(spec.defaultStatuses.every((s) => s in entity.statuses), `${where}: unknown default statuses`);
  for (const child of spec.children) {
    const kid = p.entities[child.entity];
    check(kid && kid.key !== entity.key, `${where}: subitems of ${child.entity} need another entity`);
    const lacking = child.fields.filter((k) => !kid.field(k));
    check(!lacking.length, `${where}: ${kid.key} has no fields ${lacking.join(", ")}`);
  }
  for (const rel of spec.related) check(rel.entity in p.entities, `${where}: no related entity ${rel.entity}`);
}

export function getProvider(key: string): Provider {
  const p = PROVIDERS.get(key);
  if (!p) throw new IntegrationError(`Unknown integration '${key}'`);
  return p;
}
