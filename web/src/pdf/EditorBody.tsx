/** The documents of notebook and long text PDFs (PdfMaker.tsx): the editor, read-only and without its toolbar. Its own
 *  chunk, so boards' and panes' PDFs don't load TipTap. */
import { useNotebookRefs } from "../lib/hooks";
import { useTextRefs } from "../lib/refs";
import type { Notebook } from "../lib/types";
import { ReadOnlyText } from "../notebooks/Editor";

export function NotebookBody({ notebook }: { notebook: Notebook }) {
  const refs = useNotebookRefs(notebook.id).data ?? notebook.refs;
  return <div className="pdf-notebook"><ReadOnlyText body={notebook.body} refs={refs} workspaceId={notebook.workspace_id} /></div>;
}

/** A long text cell's Markdown, with its single newlines as line breaks, as the cell shows it. */
export function LongTextBody({ text, workspaceId }: { text: string; workspaceId: string }) {
  const { refs, ready } = useTextRefs(workspaceId, text);
  return (
    <div className="pdf-notebook" aria-busy={!ready || undefined}>
      {ready && <ReadOnlyText body={text} refs={refs} workspaceId={workspaceId} breaks />}
    </div>
  );
}
