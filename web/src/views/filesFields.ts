/** Which columns a files view reads and shows. Kept out of FilesView.tsx so the view registry can use it without loading
 *  that chunk. */
import { orderedFields } from "../board/gridShared";
import { boardLookup } from "../board/valueGroups";
import { fileSource } from "../fields/files";
import { isClickable, isMarkdown, remoteFiles } from "../fields/types";
import type { Board, Field, ViewConfig } from "../lib/types";

/** Columns whose values are files and nothing more, which a card shows as its files rather than as a value: a service's
 *  files too, which public pages leave out altogether (so they never show there as names either). */
export const onlyFiles = (board: Board) => {
  const lookup = boardLookup(board);
  return (f: Field) => !!remoteFiles(f) || ["column", "linked"].includes(fileSource(f, lookup) ?? "");
};

/** A new files view shows every column of files, and of the others the first two, so cards aren't a form. */
const OTHERS = 2;
export function initialFiles(board: Board): ViewConfig {
  const files = onlyFiles(board);
  const others = board.fields.filter((f) => !f.is_primary && !files(f));
  const shown = others.filter((f) => !isMarkdown(f.type) && !isClickable(f.type)).slice(0, OTHERS);
  // Long text stays shown for its files; its words don't go on cards (cardFields).
  return { hidden: others.filter((f) => !shown.includes(f) && !isMarkdown(f.type)).map((f) => f.id), files: {} };
}

export const filesColumns = (board: Board, config: ViewConfig): Field[] => orderedFields(board, config.hidden);

/** What cards show of an item besides its files. */
export function cardFields(board: Board, config: ViewConfig): Field[] {
  const files = onlyFiles(board);
  return filesColumns(board, config).filter((f) => !f.is_primary && !files(f) && !isMarkdown(f.type));
}
