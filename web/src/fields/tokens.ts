/** What `{Column[sub]}` automation tokens can read inside a column (the backend's `FieldType.sub_items`): the columns of the
 *  rows a Connection links (or a Reference lists links to), and the fields of the records an integration column links. */
import { entityOfColumn, readableFields } from "../lib/integrations";
import type { BoardWithFields, Field, Meta } from "../lib/types";
import { hasValue, linksBoards, linksRecords, LISTING, referenceElement } from "./types";

export function subColumns(field: Field, lookup: (id: string) => Field | undefined, boards: BoardWithFields[], meta: Meta | undefined): string[] {
  const element = field.type !== "reference" ? field
    : LISTING.includes(field.config.aggregate ?? "list") ? referenceElement(field, lookup) : undefined;
  if (!element) return [];
  if (linksBoards(element.type)) {
    return (boards.find((b) => b.id === element.config.target_board_id)?.fields ?? []).filter((f) => hasValue(f.type)).map((f) => f.name);
  }
  if (linksRecords(element.type)) return readableFields(entityOfColumn(meta, element)).map((f) => f.label);
  return [];
}
