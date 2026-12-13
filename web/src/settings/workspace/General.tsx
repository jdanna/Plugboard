import { TrashIcon, UploadIcon } from "@radix-ui/react-icons";
import { useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { ImageCropDialog } from "../../components/ui/crop";
import { Field, Spinner, SwitchRow, WorkspaceIcon } from "../../components/ui/primitives";
import { useWorkspace } from "../../layout/workspace";
import { api } from "../../lib/api";
import { useApiAction } from "../../lib/hooks";
import { SettingsCard, SettingsSection } from "../Section";
import { isEnter } from "../../lib/util";

/** Name, icon and link previews. Deleting a workspace is a superadmin action under Server → Workspaces. */
export function WorkspaceGeneralSection() {
  const ws = useWorkspace()!;
  const qc = useQueryClient();
  const run = useApiAction();
  const [name, setName] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [cropping, setCropping] = useState<File | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const iconRequest = async (fn: () => Promise<unknown>, failed: string) => {
    setBusy(true);
    await run(async () => { await fn(); await qc.invalidateQueries({ queryKey: ["me"] }); }, { failed });
    setBusy(false);
  };
  const upload = (file: File) => {
    const form = new FormData();
    form.append("file", file);
    return iconRequest(() => api.upload(`/workspaces/${ws.id}/icon`, form), "Couldn't upload icon");
  };
  const save = () => run(async () => { await api.patch(`/workspaces/${ws.id}`, { name }); setName(null); },
    { failed: "Couldn't save", ok: "Saved", invalidate: [["me"]] });
  const setPreviews = (link_previews: boolean) => run(() => api.patch(`/workspaces/${ws.id}`, { link_previews }),
    { failed: "Couldn't save", invalidate: [["me"]] });
  return (
    <SettingsSection title="General" description="How this workspace appears in the sidebar and workspace switcher.">
      <SettingsCard>
        <div className="profile-row">
          <WorkspaceIcon name={ws.name} image={ws.image} size={72} />
          <div className="stack tight">
            <div className="row">
              <button className="btn sm" disabled={busy} onClick={() => fileInput.current?.click()}><UploadIcon /> {ws.image ? "Change icon" : "Upload icon"}</button>
              {ws.image && <button className="btn ghost sm danger" disabled={busy}
                onClick={() => iconRequest(() => api.del(`/workspaces/${ws.id}/icon`), "Couldn't remove icon")}><TrashIcon /> Remove</button>}
              {busy && <Spinner />}
            </div>
            <span className="hint">PNG, JPEG, WebP or GIF, up to 5 MB.</span>
            <input ref={fileInput} type="file" accept="image/png,image/jpeg,image/webp,image/gif" hidden
              onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) setCropping(f); }} />
            <ImageCropDialog file={cropping} title="Crop workspace icon" onCancel={() => setCropping(null)}
              onDone={(f) => { setCropping(null); upload(f); }} />
          </div>
        </div>
        <div className="settings-form-row">
          <Field label="Name"><input className="input" value={name ?? ws.name} onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => isEnter(e) && name?.trim() && save()} /></Field>
          <button className="btn" disabled={!name?.trim() || name === ws.name} onClick={save}>Save</button>
        </div>
      </SettingsCard>
      <SettingsCard>
        <SwitchRow label="Link previews" checked={!!ws.link_previews} onChange={setPreviews}
          hint="When a link to an item or page is posted in Slack, Teams, iMessage and similar apps, show its name with the Plugboard logo. Anyone who has the link can see the name without signing in; nothing else is shown. When off, previews show only “Plugboard”." />
      </SettingsCard>
    </SettingsSection>
  );
}
