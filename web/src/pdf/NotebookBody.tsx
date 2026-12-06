/** A notebook's document for its PDF (PdfMaker.tsx): the editor, read-only and without its toolbar. Its own chunk, so
 *  boards' and panes' PDFs don't load TipTap. */
import { useNotebookRefs } from "../lib/hooks";
import type { Notebook } from "../lib/types";
import { NotebookEditor } from "../notebooks/Editor";

const noop = () => {};

export function NotebookBody({ notebook }: { notebook: Notebook }) {
  const refs = useNotebookRefs(notebook.id).data ?? notebook.refs;
  return (
    <div className="pdf-notebook">
      <NotebookEditor initial={notebook.body} refs={refs} canEdit={false} workspaceId={notebook.workspace_id} onChange={noop} onLoaded={noop}
        onLearn={noop} onUploading={noop} openRow={noop} openBoard={noop} toolbarSlot={null} />
    </div>
  );
}
