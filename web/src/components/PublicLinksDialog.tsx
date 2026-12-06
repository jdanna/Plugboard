/** The Public links dialog: the links made for one board view, pane or notebook (copy, delete), and making another,
 *  optionally behind a password, or for a view showing a date column a calendar feed (`kind` "calendar": an iCalendar URL
 *  calendar apps subscribe to, never behind a password); a board's forms open FormsDialog instead. Opened through layout/publicLinks.ts; mounted
 *  once by AppShell. */
import { CalendarIcon, LockClosedIcon, PlusIcon } from "@radix-ui/react-icons";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { closePublicLinks, usePublicLinksRequest, type PublicLinkTarget } from "../layout/publicLinks";
import { api } from "../lib/api";
import { useApiAction } from "../lib/hooks";
import { copy, formatDate } from "../lib/util";
import { FormsDialog } from "./FormsDialog";
import { DeleteLinkButton, linkUrl, PublicLinkItem } from "./PublicLinkItem";
import { nativeContextMenu } from "./ui/menu";
import { Field as FormField, Modal, Segmented, Skeleton } from "./ui/primitives";
import { useToast } from "./ui/toast";

interface PublicLink { id: string; kind: string; path: string; label: string | null; has_password: boolean; created_at: string }

const LINK_KINDS = [{ value: "view", label: "Web page" }, { value: "calendar", label: "Calendar feed" }] as const;

const KIND: Record<string, string> = { view_id: "view", pane_id: "pane", notebook_id: "notebook" };

export function PublicLinksHost() {
  const req = usePublicLinksRequest();
  if (!req) return null;
  if ("board_id" in req.target) return <FormsDialog key={req.target.board_id} boardId={req.target.board_id} />;
  return <PublicLinksDialog key={JSON.stringify(req.target)} target={req.target} name={req.name} feed={!!req.feed} />;
}

function PublicLinksDialog({ target, name, feed }: { target: PublicLinkTarget; name: string; feed: boolean }) {
  const [key, id] = Object.entries(target)[0] as [string, string];
  const kind = KIND[key];
  const run = useApiAction();
  const toast = useToast();
  const queryKey = ["public-links", id];
  const links = useQuery({ queryKey, queryFn: () => api.get<PublicLink[]>(`/public-links?${key}=${id}`) });
  const [label, setLabel] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [linkKind, setLinkKind] = useState<"view" | "calendar">("view");
  const calendar = feed && kind === "view" && linkKind === "calendar";
  const create = async () => {
    setBusy(true);
    const made = await run(() => api.post<PublicLink>("/public-links", calendar ? { kind: "calendar", view_id: id, label: label.trim() || null }
      : { kind, [key]: id, label: label.trim() || null, password: password || null }),
      { failed: "Couldn't create the link", invalidate: [queryKey] });
    setBusy(false);
    if (made) {
      setLabel("");
      setPassword("");
      await copy(linkUrl(made.path)).then(() => toast.info(calendar ? "Feed created and copied" : "Link created and copied")).catch(() => undefined);
    }
  };
  return (
    <Modal open onOpenChange={(o) => !o && closePublicLinks()} title={`Public links · ${name}`} wide
      description={calendar ? "Subscribe in Google, Outlook or Apple Calendar; anyone with the link can. Apps refresh on their own schedule (Google: up to a day)."
        : `Anyone with the link sees what this ${kind} shows, live, without signing in. Links act as you.`}>
      <div className="stack">
        {feed && kind === "view" && <Segmented label="Link type" value={linkKind} onChange={setLinkKind} options={LINK_KINDS} />}
        <div className={calendar ? "public-link-new feed" : "public-link-new"}>
          <FormField label="Label (optional)">
            <input className="input" value={label} placeholder="Who it's for" maxLength={200} {...nativeContextMenu} onChange={(e) => setLabel(e.target.value)} />
          </FormField>
          {!calendar && <FormField label="Password (optional)">
            <input className="input" type="password" value={password} placeholder="No password" autoComplete="new-password" maxLength={200}
              onChange={(e) => setPassword(e.target.value)} />
          </FormField>}
          <button className="btn primary" disabled={busy} onClick={create}><PlusIcon /> {calendar ? "Create feed" : "Create link"}</button>
        </div>
        <div className="tag">Links to this {kind}</div>
        {links.isLoading ? <Skeleton rows={2} /> : !links.data?.length ? <p className="hint">No public links yet.</p> : (
          <ul className="public-link-list">
            {links.data.map((l) => (
              <PublicLinkItem key={l.id} path={l.path} title={l.label || (l.kind === "calendar" ? "Calendar feed" : "Public link")} embedTitle={l.label || name}
                feed={l.kind === "calendar"}
                tags={<>
                  {l.kind === "calendar" && <span className="tag" title="An iCalendar feed calendar apps subscribe to"><CalendarIcon /> Calendar feed</span>}
                  {l.has_password && <span className="tag" title="Asks for a password"><LockClosedIcon /> Password</span>}
                  <span className="hint">{formatDate(l.created_at)}</span>
                </>}
                actions={<DeleteLinkButton id={l.id} queryKey={queryKey} what="link" description="Anyone using it loses access at once. Other links keep working." />} />
            ))}
          </ul>
        )}
      </div>
    </Modal>
  );
}
