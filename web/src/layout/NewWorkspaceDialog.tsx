import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Field, Modal } from "../components/ui/primitives";
import { useToast } from "../components/ui/toast";
import { api } from "../lib/api";

/** Superadmins create workspaces from the workspace switcher and from Server → Workspaces. */
export function NewWorkspaceDialog({ open, onOpenChange, onCreated }: {
  open: boolean; onOpenChange: (o: boolean) => void; onCreated?: (w: { id: string; name: string }) => void;
}) {
  const [name, setName] = useState("");
  const qc = useQueryClient();
  const toast = useToast();
  const create = useMutation({
    mutationFn: () => api.post<{ id: string; name: string }>("/workspaces", { name: name.trim() }),
    onSuccess: async (w) => {
      await Promise.all([qc.invalidateQueries({ queryKey: ["me"] }), qc.invalidateQueries({ queryKey: ["instance"] })]);
      onCreated?.(w);
      onOpenChange(false);
      setName("");
    },
    onError: (e) => toast.error("Couldn't create workspace", e),
  });
  const ready = !!name.trim() && !create.isPending;
  return (
    <Modal open={open} onOpenChange={onOpenChange} title="New workspace"
      footer={<><button className="btn ghost" onClick={() => onOpenChange(false)}>Cancel</button><button className="btn primary" disabled={!ready} onClick={() => create.mutate()}>Create</button></>}>
      <Field label="Name"><input className="input" autoFocus value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === "Enter" && ready && create.mutate()} /></Field>
    </Modal>
  );
}
