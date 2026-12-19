import { BellIcon } from "@radix-ui/react-icons";
import { useQueryClient, type InfiniteData } from "@tanstack/react-query";
import { Popover } from "radix-ui";
import { useState } from "react";
import { useNavigate } from "react-router";
import { BrandMark } from "../components/ui/BrandMark";
import { HoverScroll } from "../components/ui/HoverScroll";
import { ChangelogDialog, changelogAvailable } from "../edition";
import { Avatar, Spinner } from "../components/ui/primitives";
import { api } from "../lib/api";
import { useApiAction, useInbox } from "../lib/hooks";
import type { Inbox, InboxItem, InboxKind } from "../lib/types";
import { cx, timeAgo } from "../lib/util";
import { useWorkspace } from "./workspace";

const VERB: Record<Exclude<InboxKind, "plugboard_update">, string> = {
  mention: "mentioned you on",
  assigned: "assigned you to",
  comment_reply: "replied to your comment on",
  item_comment: "commented on",
};

/** Where a notification leads: comments open the item on its Comments tab at that comment; assignments and mentions in a long
 *  text open the item, mentions in a notebook the notebook. */
export function inboxHref(n: InboxItem): string {
  if (!n.row) return `/notebooks/${n.notebook?.id}`;
  if (n.kind === "assigned" || (n.kind === "mention" && !n.comment_id)) return `/rows/${n.row.id}`;
  return `/rows/${n.row.id}?rowtab=comments${n.comment_id ? `&comment=${n.comment_id}` : ""}`;
}

/** The notifications bell: unread count, and a list that marks what you open as read. */
export function InboxBell({ side = "right" }: { side?: "right" | "bottom" }) {
  const [open, setOpen] = useState(false);
  /** The product update whose whole text shows. */
  const [shown, setShown] = useState<string | null>(null);
  /** The full changelog (a dialog of its own: the list closes when it opens). */
  const [changelog, setChangelog] = useState(false);
  const inbox = useInbox();
  const qc = useQueryClient();
  const run = useApiAction();
  const navigate = useNavigate();
  const workspace = useWorkspace();
  const pages = inbox.data?.pages ?? [];
  const unread = pages[0]?.unread ?? 0;
  const items = pages.flatMap((p) => p.items);
  /** The newest product update in the list: it carries the link to the full changelog. */
  const latestUpdate = changelogAvailable ? items.find((n) => n.update)?.id : undefined;

  /** Mark read here at once; the server's `inbox.changed` then refetches. */
  const markRead = (ids: string[] | "all") => {
    qc.setQueryData<InfiniteData<Inbox>>(["inbox"], (d) => {
      if (!d) return d;
      const hit = (n: InboxItem) => !n.read && (ids === "all" || ids.includes(n.id));
      const dropped = d.pages.reduce((k, p) => k + p.items.filter(hit).length, 0);
      return {
        ...d,
        pages: d.pages.map((p, i) => ({
          ...p, unread: i === 0 ? (ids === "all" ? 0 : Math.max(0, p.unread - dropped)) : p.unread,
          items: p.items.map((n) => (hit(n) ? { ...n, read: true } : n)),
        })),
      };
    });
    void run(() => api.post("/me/inbox/read", ids === "all" ? { all: true } : { ids }), { failed: "Couldn't mark as read", invalidate: [["inbox"]] });
  };
  const follow = (n: InboxItem) => {
    if (!n.read) markRead([n.id]);
    // A product update has no page: it opens its whole text in the list.
    if (n.update) {
      setShown(shown === n.id ? null : n.id);
      return;
    }
    setOpen(false);
    navigate(inboxHref(n));
  };

  return (
    <>
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>
        <button className="btn ghost icon inbox-bell" aria-label={unread ? `Notifications, ${unread} unread` : "Notifications"} title="Notifications">
          <BellIcon />
          {unread > 0 && <span className="inbox-badge">{unread > 99 ? "99+" : unread}</span>}
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content className="pop-frame inbox" side={side} align={side === "right" ? "start" : "end"} sideOffset={8} collisionPadding={8}>
          <div className="inbox-head">
            <strong>Notifications</strong>
            <span className="spacer" />
            <button className="btn ghost sm" disabled={!unread} onClick={() => markRead("all")}>Mark all read</button>
          </div>
          <HoverScroll className="inbox-list">
            {inbox.isLoading && <Spinner />}
            {!inbox.isLoading && !items.length && <div className="empty">Nothing yet. Mentions, assignments and replies show up here.</div>}
            {items.map((n) => n.update ? (
              // A wrapper, so that the link to the full changelog is not a button inside the item's button.
              <div key={n.id} className={cx("inbox-update-wrap", n.id === latestUpdate && "with-link")}>
                <button className={cx("inbox-item", "inbox-update", !n.read && "unread")} onClick={() => follow(n)} aria-expanded={shown === n.id}>
                  <BrandMark className="inbox-brand" />
                  <span className="inbox-text">
                    <span className="inbox-title"><strong>{n.update.title}</strong></span>
                    {n.update.body && <span className={cx("inbox-excerpt", "inbox-body", shown === n.id && "whole")}>{n.update.body}</span>}
                    <span className="hint truncate">Plugboard update · {timeAgo(n.created_at)}</span>
                  </span>
                  {!n.read && <span className="inbox-dot" aria-label="Unread" />}
                </button>
                {n.id === latestUpdate && (
                  <button className="inbox-changelog-link" onClick={() => { setOpen(false); setChangelog(true); }}>Full changelog</button>
                )}
              </div>
            ) : (
              <button key={n.id} className={cx("inbox-item", !n.read && "unread")} onClick={() => follow(n)}>
                <Avatar name={n.actor.name} image={n.actor.image} seed={n.actor.id ?? n.actor.name} />
                <span className="inbox-text">
                  <span className="inbox-title"><strong>{n.actor.name}</strong> {n.row && n.kind !== "plugboard_update" ? VERB[n.kind] : "mentioned you in"} <strong>{n.row ? n.row.title || "Untitled" : n.notebook?.name}</strong></span>
                  {n.excerpt && <span className="inbox-excerpt">{n.excerpt}</span>}
                  <span className="hint truncate">
                    {n.row ? n.row.board_name : "Notebook"}{n.workspace && n.workspace.id !== workspace?.id ? ` · ${n.workspace.name}` : ""} · {timeAgo(n.created_at)}
                  </span>
                </span>
                {!n.read && <span className="inbox-dot" aria-label="Unread" />}
              </button>
            ))}
            {inbox.hasNextPage && (
              <button className="btn ghost sm inbox-more" disabled={inbox.isFetchingNextPage} onClick={() => inbox.fetchNextPage()}>
                {inbox.isFetchingNextPage ? "Loading…" : "Show more"}
              </button>
            )}
          </HoverScroll>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
    <ChangelogDialog open={changelog} onOpenChange={setChangelog} />
    </>
  );
}
