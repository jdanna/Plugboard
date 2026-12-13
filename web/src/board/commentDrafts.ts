/** Unsent comments, per item, for this tab. The item panel's comment box unmounts when the panel closes (Escape, a press
 *  outside, a link to a subitem); its text comes back when the panel opens on the item again. A sent comment clears it.
 *  Only memory: a reload forgets the drafts. */
import type { Mentionable } from "../lib/mentions";

export interface CommentDraft { body: string; picked: Mentionable[] }

const drafts = new Map<string, CommentDraft>();
/** Drafts kept at most: the oldest goes first. */
const MAX_DRAFTS = 50;

export const commentDraft = (rowId: string): CommentDraft => drafts.get(rowId) ?? { body: "", picked: [] };

export function keepCommentDraft(rowId: string, draft: CommentDraft): void {
  drafts.delete(rowId);
  if (!draft.body.trim()) return;
  drafts.set(rowId, draft);
  if (drafts.size > MAX_DRAFTS) drafts.delete(drafts.keys().next().value!);
}
