import { useState } from "react";
import { Modal } from "../../components/ui/primitives";

/** True when the typed text names the workspace: the same characters, with spaces at the ends and runs of spaces
 *  ignored. Case counts, so a quick type of a similar name does not pass. */
export function nameMatches(typed: string, name: string): boolean {
  const norm = (s: string) => s.trim().replace(/\s+/g, " ");
  return norm(name) !== "" && norm(typed) === norm(name);
}

/** The delete of a workspace for good. The delete button stays off until the person types the workspace's name. */
export function DeleteWorkspaceDialog({ workspace, onClose, onDelete }: {
  workspace: { name: string; board_count: number };
  onClose: () => void;
  onDelete: () => Promise<unknown>;
}) {
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const ready = nameMatches(typed, workspace.name) && !busy;
  const remove = async () => {
    if (!ready) return;
    setBusy(true);
    try {
      await onDelete();
    } finally {
      setBusy(false);
    }
  };
  const boards = `${workspace.board_count} ${workspace.board_count === 1 ? "board" : "boards"}`;
  return (
    <Modal open onOpenChange={(o) => !o && onClose()} title={`Delete “${workspace.name}”?`}
      description={`This permanently deletes its ${boards}, all their items, files, automations and history. It can't be undone.`}
      footer={<>
        <button className="btn ghost" onClick={onClose}>Cancel</button>
        <button className="btn danger solid" disabled={!ready} onClick={remove}>Delete workspace forever</button>
      </>}>
      <label className="stack" style={{ gap: 6 }}>
        <span className="hint">Type <strong>{workspace.name}</strong> to confirm</span>
        <input className="input" value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" spellCheck={false}
          aria-label="Workspace name to confirm" onKeyDown={(e) => e.key === "Enter" && !e.nativeEvent.isComposing && void remove()} />
      </label>
    </Modal>
  );
}
