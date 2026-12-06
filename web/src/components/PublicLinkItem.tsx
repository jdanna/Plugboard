/** What the Public links and Forms dialogs share: a link in their list (its URL to copy, its embed code, Open, and the
 *  dialog's own buttons; a calendar feed's subscribe buttons instead), and deleting one. */
import { CodeIcon, CopyIcon, TrashIcon } from "@radix-ui/react-icons";
import { useQueryClient } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { embedCode } from "../layout/publicLinks";
import { api } from "../lib/api";
import { useApiAction } from "../lib/hooks";
import { copy } from "../lib/util";
import { useConfirm } from "./ui/confirm";
import { nativeContextMenu } from "./ui/menu";
import { useToast } from "./ui/toast";

export const linkUrl = (path: string) => `${location.origin}${path}`;

/** Subscribing to a calendar feed: in Google Calendar, Outlook on the web, or the device's calendar app (`webcal:`). */
const subscribe = (url: string, name: string) => {
  const webcal = url.replace(/^https?:/, "webcal:");
  return [
    { label: "Google", title: "Add to Google Calendar", href: `https://calendar.google.com/calendar/r?cid=${encodeURIComponent(webcal)}` },
    { label: "Outlook", title: "Add to Outlook on the web", href: `https://outlook.live.com/calendar/0/addfromweb?url=${encodeURIComponent(url)}&name=${encodeURIComponent(name)}` },
    { label: "Calendar app", title: "Subscribe in this device's calendar app (Apple Calendar, Outlook…)", href: webcal },
  ];
};

/** `title` heads it, with `tags` beside; `embedTitle` names the embedded frame (a feed's calendar); `actions` go after Open.
 *  `feed`: a calendar feed, subscribed to rather than opened or embedded. */
export function PublicLinkItem({ path, title, embedTitle, tags, actions, feed }: {
  path: string; title: string; embedTitle: string; tags?: ReactNode; actions?: ReactNode; feed?: boolean;
}) {
  const toast = useToast();
  const url = linkUrl(path);
  return (
    <li className="public-link">
      <div className="public-link-main">
        <div className="public-link-title">
          <strong className="truncate">{title}</strong>
          {tags}
        </div>
        <div className="public-link-row">
          <input className="input public-link-url" readOnly value={url} aria-label="Link" onFocus={(e) => e.target.select()} {...nativeContextMenu} />
          <button className="btn ghost icon" title="Copy link" aria-label="Copy link"
            onClick={() => copy(url).then(() => toast.info("Link copied"), (e) => toast.error("Couldn't copy the link", e))}><CopyIcon /></button>
          {feed ? subscribe(url, embedTitle).map((s) => (
            <a key={s.label} className="btn ghost sm" href={s.href} title={s.title} target="_blank" rel="noreferrer">{s.label}</a>
          )) : <>
            <button className="btn ghost icon" title="Copy embed code (an iframe for another site)" aria-label="Copy embed code"
              onClick={() => copy(embedCode(url, embedTitle)).then(() => toast.info("Embed code copied"), (e) => toast.error("Couldn't copy the embed code", e))}><CodeIcon /></button>
            <a className="btn ghost sm" href={path} target="_blank" rel="noreferrer">Open</a>
          </>}
          {actions}
        </div>
      </div>
    </li>
  );
}

/** A delete button for a link in the list cached under `queryKey`: confirmed (`what` names it: "link", "form"; `description`
 *  says what deleting does), then gone from the list at once. */
export function DeleteLinkButton({ id, queryKey, what, description }: { id: string; queryKey: unknown[]; what: string; description: string }) {
  const qc = useQueryClient();
  const run = useApiAction();
  const confirm = useConfirm();
  const remove = async () => {
    if (!(await confirm({ title: `Delete this ${what}?`, description, confirm: `Delete ${what}`, danger: true }))) return;
    qc.setQueryData<{ id: string }[]>(queryKey, (xs) => xs?.filter((x) => x.id !== id));
    await run(() => api.del(`/public-links/${id}`), { failed: `Couldn't delete the ${what}`, invalidate: [queryKey] });
  };
  return <button className="btn ghost icon danger" title={`Delete ${what}`} aria-label={`Delete ${what}`} onClick={remove}><TrashIcon /></button>;
}
