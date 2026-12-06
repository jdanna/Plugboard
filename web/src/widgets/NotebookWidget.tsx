import { EnterFullScreenIcon } from "@radix-ui/react-icons";
import { useCallback, useRef } from "react";
import { useNavigate } from "react-router";
import { useRowParam } from "../board/context";
import { nativeContextMenu } from "../components/ui/menu";
import { Skeleton } from "../components/ui/primitives";
import { useWorkspace } from "../layout/workspace";
import { useNotebook } from "../lib/hooks";
import { canEditRole, type Notebook } from "../lib/types";
import { ConflictBanner } from "../notebooks/Conflict";
import { NotebookEditor, type NotebookEditorHandle } from "../notebooks/Editor";
import { useNotebookSync } from "../notebooks/sync";
import { useFrame, WidgetFrame } from "./frame";
import type { NotebookWidget } from "./types";

/** A notebook, editable in place: it saves, updates live and handles conflicts like the notebook page. The formatting
 *  toolbar is an option of the widget. Referenced items open over the page holding the widget. */
export function NotebookWidgetView({ widget }: { widget: NotebookWidget }) {
  const nb = useNotebook(widget.notebook_id);
  if (!nb.data) {
    return (
      <WidgetFrame title={nb.error ? "Notebook not found" : "…"} className="notebook-widget">
        {nb.error ? <p className="hint">It may have been deleted, or you no longer have access.</p> : <Skeleton rows={Math.max(2, widget.h - 4)} />}
      </WidgetFrame>
    );
  }
  return <Body key={nb.data.id} notebook={nb.data} widget={widget} />;
}

function Body({ notebook, widget }: { notebook: Notebook; widget: NotebookWidget }) {
  const { onChange, editable } = useFrame();
  const ws = useWorkspace();
  const navigate = useNavigate();
  const rowParam = useRowParam();
  const canEdit = canEditRole(ws?.role);
  const editor = useRef<NotebookEditorHandle>(null);
  const sync = useNotebookSync(notebook, (body) => editor.current?.setMarkdown(body) ?? body);
  const openBoard = useCallback((id: string) => navigate(`/boards/${id}`), [navigate]);
  return (
    <WidgetFrame title={notebook.name} href={`/notebooks/${notebook.id}`} color={notebook.color} className="notebook-widget"
      hint={sync.state === "saved" ? undefined : <span className={`notebook-status ${sync.state}`}>{sync.status}</span>}
      menu={[
        { label: "Open notebook", icon: <EnterFullScreenIcon />, onSelect: () => navigate(`/notebooks/${notebook.id}`) },
        editable && canEdit && { kind: "check", label: "Show toolbar", checked: !!widget.show_toolbar, onChange: (v) => onChange({ show_toolbar: v }, true) },
        { kind: "separator" },
      ]}>
      {sync.state === "conflict" && <ConflictBanner who={sync.editorName} onTheirs={sync.loadTheirs} onMine={sync.keepMine} />}
      {ws && (
        // Inside the text, right-click is the browser's own menu (copy, paste, spelling).
        <div {...nativeContextMenu}>
          <NotebookEditor ref={editor} initial={notebook.body} refs={sync.refs} canEdit={canEdit} workspaceId={ws.id}
            onChange={sync.onChange} onLoaded={sync.onLoaded} onLearn={sync.learn} onUploading={sync.onUploading}
            openRow={rowParam.openRow} openBoard={openBoard} toolbarSlot={widget.show_toolbar ? undefined : null} />
        </div>
      )}
    </WidgetFrame>
  );
}
