import { TooLarge } from "./errors";

/** Hard limits that other code depends on (services/limits.py). A board's rows load in one request, so the page size
 *  follows from this. */
export const MAX_BOARD_ROWS = 10_000;
export const BOARD_FULL = `This board is full: boards hold up to ${MAX_BOARD_ROWS.toLocaleString("en-US")} items. Delete items or split the board.`;

/** Formula tiles of a summary widget (services/tiles.ts): the most tiles of one widget, and the longest formula. */
export const MAX_TILES = 12;
export const MAX_TILE_EXPRESSION = 2_000;

/** The most bytes of one item's values (its `data` as JSON, UTF-8). A Durable Object stores at most 2 MB in one row, and
 *  the row also keeps a lower-case copy of the text for search (`search_text`), so the values get about half. The local
 *  runtime does not enforce the 2 MB, so this check is the one that answers in development too. The web app warns at the
 *  same size (`web/src/lib/valueSize.ts`): change both together. */
export const MAX_ITEM_BYTES = 1_000_000;
export const ITEM_TOO_LARGE = "item_too_large";
const mb = (n: number) => `${(Math.ceil(n / 100_000) / 10).toFixed(1)} MB`;
/** The refusal for an item whose values take `bytes`. */
export const itemTooLargeText = (bytes: number) =>
  `This item would hold ${mb(bytes)} and an item holds at most ${mb(MAX_ITEM_BYTES)}. Put large text in a notebook or a file.`;

/** Refuses values past `MAX_ITEM_BYTES` (413, code `item_too_large`): the write's transaction then stores nothing. */
export function checkItemSize(json: string): void {
  // A JS string's length counts UTF-16 units; UTF-8 takes at most 3 bytes for each. Count exactly only near the limit.
  if (json.length * 3 <= MAX_ITEM_BYTES) return;
  const bytes = new TextEncoder().encode(json).length;
  if (bytes > MAX_ITEM_BYTES) throw new TooLarge(itemTooLargeText(bytes), { code: ITEM_TOO_LARGE });
}
