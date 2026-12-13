import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useNavigate } from "react-router";
import { useFolders } from "../board/actions";
import { Field, Modal, SwitchRow } from "../components/ui/primitives";
import { useToast } from "../components/ui/toast";
import { api } from "../lib/api";
import { SIMPLE_PAGES, type SimplePageKind } from "./pageActions";
import { isEnter } from "../lib/util";

export interface NewPageProps { open: boolean; onOpenChange: (o: boolean) => void; workspaceId: string; folderId?: string | null }

/** Name, and private or shared: all a notebook or pane needs to start. `privateHint` says what sharing allows. */
export function NewPageDialog({ kind, privateHint, open, onOpenChange, workspaceId, folderId = null }: NewPageProps & { kind: SimplePageKind; privateHint: string }) {
  const { noun, path } = SIMPLE_PAGES[kind];
  const [name, setName] = useState("");
  const [isPrivate, setPrivate] = useState(false);
  const folders = useFolders(workspaceId);
  const folder = folders.data?.find((f) => f.id === folderId);
  const qc = useQueryClient();
  const navigate = useNavigate();
  const toast = useToast();
  const create = useMutation({
    mutationFn: () => api.post<{ id: string }>(`/workspaces/${workspaceId}/${path}`,
      { name: name.trim() || `Untitled ${noun}`, folder_id: folderId, visibility: isPrivate ? "private" : "workspace" }),
    onSuccess: (n) => {
      qc.setQueryData([noun, n.id], n);
      qc.invalidateQueries({ queryKey: [path, workspaceId] });
      onOpenChange(false);
      setName("");
      setPrivate(false);
      navigate(`/${path}/${n.id}`);
    },
    onError: (e) => toast.error(`Couldn't create ${noun}`, e),
  });
  return (
    <Modal open={open} onOpenChange={onOpenChange} title={folder ? `New ${noun} in ${folder.name}` : `New ${noun}`}
      footer={<><button className="btn ghost" onClick={() => onOpenChange(false)}>Cancel</button><button className="btn primary" disabled={create.isPending} onClick={() => create.mutate()}>Create {noun}</button></>}>
      <div className="stack">
        <Field label="Name"><input className="input" autoFocus value={name} placeholder={`Untitled ${noun}`} onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => isEnter(e) && !create.isPending && create.mutate()} /></Field>
        {folder ? <p className="hint">The folder decides who sees it ({folder.visibility === "private" ? "only you" : "the whole workspace"}).</p> : (
          <SwitchRow label="Private" checked={isPrivate} onChange={setPrivate} hint={`Only you can see a private ${noun}. Leave off to share it with the workspace; ${privateHint}`} />
        )}
      </div>
    </Modal>
  );
}
