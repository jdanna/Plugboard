import { DotsHorizontalIcon, LockClosedIcon } from "@radix-ui/react-icons";
import { useQueryClient } from "@tanstack/react-query";
import { useParams } from "react-router";
import { ActionMenu, WithContextMenu, type MenuEntry } from "../components/ui/menu";
import { PageTitle } from "../components/ui/PageTitle";
import { Skeleton, TitleSkeleton } from "../components/ui/primitives";
import { usePageActions } from "../layout/pageActions";
import { useFollowWorkspace, useWorkspace } from "../layout/workspace";
import { api } from "../lib/api";
import { useApiAction, usePane } from "../lib/hooks";
import { canEditRole, type Pane } from "../lib/types";
import { colorStyle } from "../lib/util";
import { useLayoutPage } from "../widgets/WidgetPage";
import { LoadError } from "../components/LoadError";

/** A pane: a layout of widgets the workspace shares. Members arrange it; viewers see it as it is. Everyone sees only the
 *  widgets whose boards and notebooks they can open, and each widget loads its content as them. */
export function PanePage() {
  const { paneId } = useParams();
  const pane = usePane(paneId);
  const switching = useFollowWorkspace(pane.data?.workspace_id);
  if (pane.isLoading || switching) return (
    <div className="page widget-page pane-page" aria-busy="true">
      <div className="page-inner wide"><div className="page-header"><div className="row pane-title"><TitleSkeleton /></div></div><Skeleton rows={6} /></div>
    </div>
  );
  if (pane.error || !pane.data) return <LoadError page what="pane" error={pane.error} retry={() => void pane.refetch()} />;
  return <PaneView key={pane.data.id} pane={pane.data} />;
}

function PaneView({ pane }: { pane: Pane }) {
  const ws = useWorkspace();
  const qc = useQueryClient();
  const run = useApiAction();
  const actions = usePageActions("pane", ws?.id);
  const canEdit = canEditRole(ws?.role);
  // A locked layout stays as it is for everyone until a member unlocks it (layout saves are refused meanwhile).
  const page = useLayoutPage({ layout: pane, queryKey: ["pane", pane.id], put: `/panes/${pane.id}/widgets`, patch: `/panes/${pane.id}`, canEdit,
    noun: "pane", empty: canEdit ? "This pane is empty." : "Nothing here that you have access to yet." });
  const layoutMenu: MenuEntry[] = page.menu.length ? [...page.menu, { kind: "separator" }] : [];
  const rename = (name: string) => run(() => api.patch<Pane>(`/panes/${pane.id}`, { name }).then((res) => qc.setQueryData(["pane", pane.id], res)),
    { failed: "Couldn't rename pane", invalidate: [["panes", ws?.id]] });

  return (
    <div className="page widget-page pane-page" style={colorStyle(pane.color, "--tile")}>
      <div className="page-inner wide">
        <WithContextMenu items={() => [page.addWidget, ...layoutMenu, ...actions.menu(pane, canEdit)]}>
          <div className="page-header">
            <div className="row pane-title">
              <PageTitle value={pane.name} canEdit={canEdit} onSave={rename} />
              {pane.visibility === "private" && <span className="private-badge" title="Only you can see this pane"><LockClosedIcon /> Private</span>}
              {page.tabStrip}
            </div>
            <div className="row">
              {page.tools}
              <ActionMenu items={[...layoutMenu, ...actions.menu(pane, canEdit)]} align="end">
                <button className="btn ghost icon" aria-label="Pane options"><DotsHorizontalIcon /></button>
              </ActionMenu>
            </div>
          </div>
        </WithContextMenu>
        {page.body}
      </div>
    </div>
  );
}
