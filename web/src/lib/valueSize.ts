/** Size limits of what the server stores. These checks warn before a save and send nothing, so the text stays in the
 *  editor. The server refuses the same sizes and stays the authority: change both together.
 *  - An item's values: at most 1 MB as JSON (`MAX_ITEM_BYTES` in `app/src/services/limits.ts`, a 413). A Durable Object
 *    stores at most 2 MB in one row, and the row also holds a lower-case copy of the text for search.
 *  - A notebook: at most 500,000 characters (`MAX_BODY` in `app/src/services/notebooks.ts`, a 422). */
export const ITEM_MAX_BYTES = 1_000_000;
export const NOTEBOOK_MAX_CHARS = 500_000;

const encoder = new TextEncoder();
/** Bytes of a text as the database stores it (UTF-8). */
export const utf8Bytes = (s: string) => encoder.encode(s).length;
const mb = (n: number) => `${(Math.ceil(n / 100_000) / 10).toFixed(1)} MB`;

/** The warning for an item whose values would be too large to save, or null. */
export function itemTooLarge(values: Record<string, unknown> | undefined): string | null {
  const n = utf8Bytes(JSON.stringify(values ?? {}));
  return n > ITEM_MAX_BYTES
    ? `This item would hold ${mb(n)} and an item holds at most ${mb(ITEM_MAX_BYTES)}. Put large text in a notebook or a file.`
    : null;
}

/** The warning for a notebook too large to save, or null. The server counts characters after it turns CRLF into LF. */
export function notebookTooLarge(body: string): string | null {
  const n = body.replaceAll("\r\n", "\n").length;
  return n > NOTEBOOK_MAX_CHARS
    ? `This notebook holds ${n.toLocaleString("en-US")} characters and a notebook holds at most ${NOTEBOOK_MAX_CHARS.toLocaleString("en-US")}. Split it into more notebooks.`
    : null;
}
