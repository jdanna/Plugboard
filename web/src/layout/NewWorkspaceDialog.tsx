import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Field, Modal } from "../components/ui/primitives";
import { useToast } from "../components/ui/toast";
import { PlanNote } from "../components/PlanNote";
import { api } from "../lib/api";
import { useMe } from "../lib/hooks";
import { hasRoom, planLimits } from "../lib/plan";
import { isEnter } from "../lib/util";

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
  // The plan's number of workspaces (hosted; `/me` is read again after each create).
  const used = planLimits(useMe().data)?.workspaces;
  const room = hasRoom(used);
  const ready = room && !!name.trim() && !create.isPending;
  return (
    <Modal open={open} onOpenChange={onOpenChange} title="New workspace"
      footer={<><button className="btn ghost" onClick={() => onOpenChange(false)}>Cancel</button><button className="btn primary" disabled={!ready} onClick={() => create.mutate()}>Create</button></>}>
      {!room && <PlanNote>Your plan allows {used!.limit} workspace{used!.limit === 1 ? "" : "s"}.</PlanNote>}
      <Field label="Name"><input className="input" autoFocus value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => isEnter(e) && ready && create.mutate()} /></Field>
    </Modal>
  );
}
