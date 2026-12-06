import { DotsHorizontalIcon, PlusIcon } from "@radix-ui/react-icons";
import { ActionMenu, WithContextMenu, type MenuEntry } from "../components/ui/menu";
import { useNewPage } from "../layout/pageTypes";
import { useWorkspace } from "../layout/workspace";
import { useHome } from "../lib/hooks";
import { canEditRole } from "../lib/types";
import { useLayoutPage } from "../widgets/WidgetPage";

/** The current user's home: their own layout of widgets (page tiles, board views, notebooks) for this workspace, with a
 *  pane's layout settings (tabs, lock, window height). Anyone arranges their own, viewers too. */
export function Home() {
  const ws = useWorkspace();
  const newPage = useNewPage(ws?.id);
  const dash = useHome(ws?.id);
  const url = `/workspaces/${ws?.id}/dashboard`;
  const page = useLayoutPage({ layout: dash.data, queryKey: ["dashboard", ws?.id], put: url, patch: url, canEdit: !!ws, noun: "home", empty: "Your home is empty." });
  const canEdit = canEditRole(ws?.role);
  const addPage: MenuEntry = canEdit && { kind: "sub", label: "Add page", icon: <PlusIcon />, items: newPage.entries({ described: true }) };

  return (
    <WithContextMenu items={[page.addWidget, addPage, { kind: "separator" }, ...page.menu]}>
      <div className="page widget-page home-page">
        <div className="page-inner wide">
          <div className="page-header">
            <div className="row pane-title">
              <h1><span className="gradient-text">{ws?.name}</span></h1>
              {page.tabStrip}
            </div>
            <div className="row">
              {page.tools}
              {canEdit && (
                <ActionMenu items={[{ kind: "label", label: "New page" }, ...newPage.entries({ described: true })]} align="end">
                  <button className="btn primary"><PlusIcon /> Add page</button>
                </ActionMenu>
              )}
              <ActionMenu items={page.menu} align="end">
                <button className="btn ghost icon" aria-label="Home options"><DotsHorizontalIcon /></button>
              </ActionMenu>
            </div>
          </div>
          {page.body}
        </div>
        {newPage.dialogs}
      </div>
    </WithContextMenu>
  );
}
