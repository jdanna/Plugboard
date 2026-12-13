import { TrashIcon, UploadIcon } from "@radix-ui/react-icons";
import { useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { ImageCropDialog } from "../../components/ui/crop";
import { Avatar, Field, Spinner } from "../../components/ui/primitives";
import { api } from "../../lib/api";
import { useApiAction, useMe } from "../../lib/hooks";
import { SettingsCard, SettingsSection } from "../Section";
import { LinkedAccounts } from "./LinkedAccounts";
import { isEnter } from "../../lib/util";

export function ProfileSection() {
  const me = useMe();
  const user = me.data!.user;
  const qc = useQueryClient();
  const run = useApiAction();
  const fileInput = useRef<HTMLInputElement>(null);
  const [name, setName] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [cropping, setCropping] = useState<File | null>(null);
  // Avatars show up in member lists, people cells and comments, so refresh those too.
  const refresh = () => Promise.all(["me", "members", "rows", "row", "comments"].map((k) => qc.invalidateQueries({ queryKey: [k] })));

  const saveName = () => run(async () => { await api.patch("/me", { name }); await refresh(); setName(null); }, { failed: "Couldn't save", ok: "Saved" });
  /** Picture changes keep the buttons disabled until the new picture is everywhere. */
  const picture = async (fn: () => Promise<unknown>, failed: string) => {
    setBusy(true);
    await run(async () => { await fn(); await refresh(); }, { failed });
    setBusy(false);
  };
  const upload = (file: File) => {
    const form = new FormData();
    form.append("file", file);
    return picture(() => api.upload("/me/avatar", form), "Couldn't upload picture");
  };

  return (
    <SettingsSection title="Profile" description={<>Signed in as <strong>{user.email}</strong>. Your name and picture show wherever you appear.</>}>
      <SettingsCard>
        <div className="profile-row">
          <Avatar name={user.name} image={user.image} seed={user.id} size="xl" />
          <div className="stack tight">
            <div className="row">
              <button className="btn sm" disabled={busy} onClick={() => fileInput.current?.click()}><UploadIcon /> {user.image ? "Change picture" : "Upload picture"}</button>
              {user.image && <button className="btn ghost sm danger" disabled={busy}
                onClick={() => picture(() => api.del("/me/avatar"), "Couldn't remove picture")}><TrashIcon /> Remove</button>}
              {busy && <Spinner />}
            </div>
            <span className="hint">PNG, JPEG, WebP or GIF, up to 5 MB.</span>
            <input ref={fileInput} type="file" accept="image/png,image/jpeg,image/webp,image/gif" hidden
              onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) setCropping(f); }} />
            <ImageCropDialog file={cropping} round title="Crop profile picture" onCancel={() => setCropping(null)}
              onDone={(f) => { setCropping(null); upload(f); }} />
          </div>
        </div>
        <div className="settings-form-row">
          <Field label="Display name"><input className="input" value={name ?? user.name} onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => isEnter(e) && name?.trim() && saveName()} /></Field>
          <button className="btn" disabled={!name?.trim() || name === user.name} onClick={saveName}>Save</button>
        </div>
      </SettingsCard>
      <LinkedAccounts />
    </SettingsSection>
  );
}
