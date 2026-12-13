import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useNavigate } from "react-router";
import { useFolders } from "../board/actions";
import { Field, Modal, Select, SwitchRow } from "../components/ui/primitives";
import { useToast } from "../components/ui/toast";
import { api } from "../lib/api";
import { useBoards } from "../lib/hooks";
import type { BoardSummary } from "../lib/types";
import type { NewPageProps } from "./NewPageDialog";
import { isEnter } from "../lib/util";

export function NewBoardDialog({ open, onOpenChange, workspaceId, folderId = null }: NewPageProps) {
  const [name, setName] = useState("");
  const [mode, setMode] = useState<"blank" | "copy">("blank");
  const [source, setSource] = useState<string | undefined>();
  const [isPrivate, setPrivate] = useState(false);
  const boards = useBoards(workspaceId);
  const folders = useFolders(workspaceId);
  // Copies go into their source's folder, so only a blank board is created in `folderId`.
  const folder = mode === "blank" ? folders.data?.find((f) => f.id === folderId) : undefined;
  const qc = useQueryClient();
  const navigate = useNavigate();
  const toast = useToast();
  const create = useMutation({
    mutationFn: () => api.post<BoardSummary>(`/workspaces/${workspaceId}/boards`,
      { name, visibility: isPrivate ? "private" : "workspace", ...(mode === "copy" ? { copy_from: source } : { template: "blank", folder_id: folder?.id ?? null }) }),
    onSuccess: (b) => {
      qc.invalidateQueries({ queryKey: ["boards", workspaceId] });
      onOpenChange(false);
      setName("");
      setMode("blank");
      setPrivate(false);
      navigate(`/boards/${b.id}`);
    },
    onError: (e) => toast.error("Couldn't create board", e),
  });
  const ready = name.trim() && (mode === "blank" || source);
  return (
    <Modal open={open} onOpenChange={onOpenChange} title={folder ? `New board in ${folder.name}` : "New board"}
      footer={<><button className="btn ghost" onClick={() => onOpenChange(false)}>Cancel</button><button className="btn primary" disabled={!ready || create.isPending} onClick={() => create.mutate()}>Create board</button></>}>
      <div className="stack">
        <Field label="Name"><input className="input" autoFocus value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => isEnter(e) && ready && create.mutate()} /></Field>
        <Field label="Start from" hint={mode === "copy" ? "Copies columns, groups, views, subitem columns and automations. No rows." : undefined}>
          <Select value={mode} onChange={(v) => setMode(v as "blank" | "copy")} options={[{ value: "blank", label: "Blank" }, { value: "copy", label: "Copy existing board" }]} />
        </Field>
        {mode === "copy" && (
          <Field label="Board to copy">
            <Select value={source} onChange={setSource} placeholder={boards.data?.length ? "Choose a board" : "No boards yet"}
              options={(boards.data ?? []).map((b) => ({ value: b.id, label: b.name }))} />
          </Field>
        )}
        {folder ? <p className="hint">The folder decides who sees it ({folder.visibility === "private" ? "only you" : "the whole workspace"}).</p> : (
          <SwitchRow label="Private" checked={isPrivate} onChange={setPrivate}
            hint={mode === "copy" && boards.data?.find((b) => b.id === source)?.folder_id
              ? "The copy goes into the same folder, and the folder decides who sees it."
              : "Only you can see a private board. Leave off to share it with the whole workspace."} />
        )}
      </div>
    </Modal>
  );
}
