/** Hard limits that other code depends on (services/limits.py). A board's rows load in one request, so the page size
 *  follows from this. */
export const MAX_BOARD_ROWS = 10_000;
export const BOARD_FULL = `This board is full: boards hold up to ${MAX_BOARD_ROWS.toLocaleString("en-US")} items. Delete items or split the board.`;

/** Formula tiles of a summary widget (services/tiles.ts): the most tiles of one widget, and the longest formula. */
export const MAX_TILES = 12;
export const MAX_TILE_EXPRESSION = 2_000;
