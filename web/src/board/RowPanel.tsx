import { ChatBubbleIcon, CopyIcon, Cross2Icon, DotsHorizontalIcon, ResetIcon } from "@radix-ui/react-icons";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Dialog, Tabs } from "radix-ui";
import { useConfirm } from "../components/ui/confirm";
import { ActionMenu } from "../components/ui/menu";
import { rowAdded, rowRemoved, useRowActions } from "./actions";
import { useContext, useEffect, useRef, useState } from "react";
import { Link, useLocation, useSearchParams } from "react-router";
import { Avatar, Skeleton, Spinner } from "../components/ui/primitives";
import { useToast } from "../components/ui/toast";
import { fieldUI } from "../fields/registry";
import { api, errorMessage } from "../lib/api";
import { useWorkspace } from "../layout/workspace";
import { bumpCommentCount, useActivity, useHistoryLimit, useBoard, useComments, useMe, useMembers, useRow, useSubitems } from "../lib/hooks";
import { canEditRole, type Activity, type Board, type Comment, type Row } from "../lib/types";
import { encodeMentions, splitMentions, type Mentionable } from "../lib/mentions";
import { copy, cx, isEnter, timeAgo } from "../lib/util";
import { branchName, itemKey } from "../lib/itemKeys";
import { BoardContext, useBoardCtx, type BoardCtx, type RowTab } from "./context";
import { CellEditProvider } from "./CellEditor";
import { commentDraft, keepCommentDraft } from "./commentDrafts";
import { orderedFields } from "./gridShared";
import { MentionTextarea } from "./MentionTextarea";
import { propListTab } from "./cellTab";
import { FieldProps, useTitleEdit } from "./PropList";
import { SubitemTree } from "./SubitemTree";
import { loadErrorKind } from "../components/LoadError";

/** The item panel. Inside a board page it uses that board's context; elsewhere (a notebook) pass `openRow` so links to
 *  parent items and subitems open in the panel too. */
export function RowPanel({ rowId, tab, onClose, openRow }: {
  rowId: string | null; tab?: RowTab | null; onClose: () => void; openRow?: BoardCtx["openRow"];
}) {
  return (
    <Dialog.Root open={!!rowId} onOpenChange={(o) => !o && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay className="overlay" />
        <Dialog.Content className="sheet" aria-describedby={undefined}>
          {rowId && <RowPanelBody key={`${rowId}:${tab ?? ""}`} rowId={rowId} tab={tab ?? undefined} onClose={onClose} openRow={openRow} />}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function RowPanelBody({ rowId, tab, onClose, openRow }: { rowId: string; tab?: RowTab; onClose: () => void; openRow?: BoardCtx["openRow"] }) {
  const outer = useContext(BoardContext);
  const ws = useWorkspace();
  const members = useMembers(outer ? undefined : ws?.id);
  const row = useRow(rowId);
  const board = useBoard(row.data?.board_id);
  // Subitems live on a subitems board whose parent is the board users think of.
  const parentBoard = useBoard(board.data?.kind === "subitems" ? board.data.parent_board_id ?? undefined : undefined);
  if (row.isLoading || board.isLoading) return <div style={{ padding: 28 }}><Dialog.Title className="sr-only">Loading</Dialog.Title><Skeleton header rows={9} /></div>;
  if (!row.data || !board.data) {
    const error = row.error ?? board.error;
    const failed = !!error && loadErrorKind(error) === "failed";
    return (
      <div style={{ padding: 28 }}>
        <Dialog.Title className="dialog-title">{failed ? "Couldn't load the item" : "Item not found"}</Dialog.Title>
        {failed ? (
          <>
            <p className="muted">{errorMessage(error).replace(/\.$/, "")}. Check the connection, then try again.</p>
            <button className="btn sm" onClick={() => void (row.error ? row.refetch() : board.refetch())}>Retry</button>
          </>
        ) : <p className="muted">It may have been deleted or you don't have access.</p>}
      </div>
    );
  }
  const root = parentBoard.data ?? board.data;
  const base = outer ?? { workspaceId: ws?.id ?? board.data.workspace_id, members: members.data ?? [], canEdit: canEditRole(ws?.role),
    openRow: openRow ?? (() => {}) };
  return (
    <BoardContext.Provider value={{ ...base, board: board.data, rootBoard: root, openRow: openRow ?? base.openRow,
      full: !!outer?.full && outer.board.id === board.data.id }}>
      <PanelContent row={row.data} board={board.data} rootBoard={root} tab={tab} onClose={onClose} />
    </BoardContext.Provider>
  );
}

function PanelContent({ row, board, rootBoard, tab, onClose }: { row: Row; board: Board; rootBoard: Board; tab?: RowTab; onClose: () => void }) {
  const ctx = useBoardCtx();
  const qc = useQueryClient();
  const toast = useToast();
  const rowActions = useRowActions(board, { openRow: ctx.openRow, onDeleted: onClose, full: ctx.full });
  const comments = useComments(row.id);
  const subs = useSubitems(row.id, board.kind === "board");
  const fields = orderedFields(board);
  const primary = fields[0];
  const titleEdit = useTitleEdit(row, primary);
  const location = useLocation();

  const action = useMutation({
    mutationFn: async (kind: "duplicate" | "delete" | "restore") => {
      if (kind === "duplicate") return api.post<Row>(`/rows/${row.id}/duplicate`);
      if (kind === "delete") return api.del(`/rows/${row.id}`);
      return api.post<Row>(`/rows/${row.id}/restore`);
    },
    onSuccess: (res, kind) => {
      if (kind === "delete") rowRemoved(qc, row);
      else {
        rowAdded(qc, res as Row);
        qc.invalidateQueries({ queryKey: ["row", row.id] });
      }
      if (kind === "duplicate") {
        toast.info("Duplicated");
        ctx.openRow((res as Row).id);
      } else if (kind === "delete") {
        toast.info("Moved to trash");
        onClose();
      }
    },
    onError: (e) => toast.error("Action failed", e),
  });

  const parentTitle = board.kind === "subitems" && row.parent_row_id;
  const keyPrefix = board.kind === "board" && !row.deleted ? board.item_keys?.[0]?.prefix ?? null : null;
  const copied = (text: string, ok: string) => copy(text).then(() => toast.info(ok), (e) => toast.error("Couldn't copy", e));
  return (
    <>
      <div className="sheet-head">
        <div className="sheet-crumbs">
          {location.pathname === `/boards/${rootBoard.id}` ? <span>{rootBoard.name}</span>
            : <Link to={`/boards/${rootBoard.id}?row=${row.id}`} title={`Go to it on ${rootBoard.name}`}>{rootBoard.name}</Link>}
          {parentTitle && (
            <>
              <span>›</span>
              <a href="#" onClick={(e) => { e.preventDefault(); ctx.openRow(row.parent_row_id!); }}>Parent item</a>
            </>
          )}
          <span>›</span>
          <span className="mono">#{row.number}</span>
          {row.deleted && <span className="pill" style={{ ["--c" as any]: "var(--c-red)" }}>In trash</span>}
          <span className="spacer" />
          <ActionMenu align="end" items={[
            ...rowActions.menu(row, ctx.canEdit && !row.deleted).filter((e) => !(e && "label" in e && e.label === "Open")),
            row.deleted && ctx.canEdit && { label: "Restore", icon: <ResetIcon />, onSelect: () => action.mutate("restore") },
            // A connected service names items by key (GitHub: a pull request's branch or text). Only top-level items have keys.
            keyPrefix ? { label: "Copy key", icon: <CopyIcon />, onSelect: () => void copied(itemKey(keyPrefix, row.number), "Key copied") } : null,
            keyPrefix ? { label: "Copy branch name", icon: <CopyIcon />, onSelect: () => void copied(branchName(keyPrefix, row.number, row.title ?? ""), "Branch name copied") } : null,
          ]}>
            <button className="btn ghost icon sm" aria-label="Item actions"><DotsHorizontalIcon /></button>
          </ActionMenu>
          <Dialog.Close asChild><button className="btn ghost icon sm" aria-label="Close"><Cross2Icon /></button></Dialog.Close>
        </div>
        <Dialog.Title asChild>
          {fieldUI(primary.type).titleInput && ctx.canEdit ? (
            <input className="sheet-title" aria-label="Title" {...titleEdit} />
          ) : (
            <h2 className="sheet-title">{row.title}</h2>
          )}
        </Dialog.Title>
      </div>
      <Tabs.Root defaultValue={tab === "subitems" && board.kind !== "board" ? "details" : tab ?? "details"} style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0 }}>
        <Tabs.List className="tabs-list" style={{ padding: "0 22px" }}>
          <Tabs.Trigger value="details" className="tabs-trigger">Details</Tabs.Trigger>
          {board.kind === "board" && (
            <Tabs.Trigger value="subitems" className="tabs-trigger">Subitems <span className="count-badge">{subs.data?.rows.length ?? row.subitem_count ?? 0}</span></Tabs.Trigger>
          )}
          <Tabs.Trigger value="comments" className="tabs-trigger"><ChatBubbleIcon /> Comments <span className="count-badge">{comments.data?.filter((c) => !c.deleted).length ?? 0}</span></Tabs.Trigger>
          <Tabs.Trigger value="history" className="tabs-trigger">History</Tabs.Trigger>
        </Tabs.List>
        <div className="sheet-body">
          <Tabs.Content value="details">
            <div className="prop-list" onKeyDownCapture={propListTab}>
              <CellEditProvider><FieldProps fields={fields.slice(1)} row={row} /></CellEditProvider>
            </div>
            <p className="hint" style={{ marginTop: 14 }}>
              Created {timeAgo(row.created_at)} · updated {timeAgo(row.updated_at)} · <span className="mono">{row.id}</span>
            </p>
          </Tabs.Content>
          {board.kind === "board" && (
            <Tabs.Content value="subitems">
              <SubitemTree row={row} parentBoard={board} />
            </Tabs.Content>
          )}
          <Tabs.Content value="comments"><Comments row={row} comments={comments.data ?? []} loading={comments.isLoading} /></Tabs.Content>
          <Tabs.Content value="history"><History rowId={row.id} /></Tabs.Content>
        </div>
      </Tabs.Root>
    </>
  );
}

function Comments({ row, comments, loading }: { row: Row; comments: Comment[]; loading: boolean }) {
  const qc = useQueryClient();
  const toast = useToast();
  const ctx = useBoardCtx();
  const me = useMe();
  const confirm = useConfirm();
  const [body, setBodyState] = useState(() => commentDraft(row.id).body);
  const [picked, setPickedState] = useState<Mentionable[]>(() => commentDraft(row.id).picked);
  // Every change goes to the drafts too, so closing the panel loses nothing (board/commentDrafts.ts).
  const setBody = (next: string) => { setBodyState(next); keepCommentDraft(row.id, { body: next, picked }); };
  const setPicked = (fn: (p: Mentionable[]) => Mentionable[]) => setPickedState((p) => {
    const next = fn(p);
    keepCommentDraft(row.id, { body, picked: next });
    return next;
  });
  const [replyTo, setReplyTo] = useState<Comment | null>(null);
  const post = useMutation({
    mutationFn: () => api.post<Comment>(`/rows/${row.id}/comments`, { body: encodeMentions(body, picked), parent_id: replyTo?.id }),
    onSuccess: () => {
      setBodyState("");
      setPickedState([]);
      keepCommentDraft(row.id, { body: "", picked: [] });
      setReplyTo(null);
      qc.invalidateQueries({ queryKey: ["comments", row.id] });
      qc.invalidateQueries({ queryKey: ["activity", row.id] });
      bumpCommentCount(qc, row.id, 1);
    },
    onError: (e) => toast.error("Couldn't post", e),
  });
  const del = useMutation({
    mutationFn: (id: string) => api.del(`/comments/${id}`),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["comments", row.id] });
      bumpCommentCount(qc, row.id, -1);
    },
    onError: (e) => toast.error("Couldn't delete", e),
  });
  // `?comment=<id>` (the bell's links): scroll to that comment once it's loaded, and flash it.
  const target = useSearchParams()[0].get("comment");
  const [flash, setFlash] = useState<string | null>(null);
  const shown = useRef<string | null>(null);
  useEffect(() => {
    if (!target || shown.current === target || !comments.some((c) => c.id === target)) return;
    shown.current = target;
    document.getElementById(`comment-${target}`)?.scrollIntoView({ block: "center" });
    setFlash(target);
    const t = window.setTimeout(() => setFlash(null), 2200);
    return () => window.clearTimeout(t);
  }, [target, comments]);
  const roots = comments.filter((c) => !c.parent_id);
  const replies = (id: string) => comments.filter((c) => c.parent_id === id);
  const one = (c: Comment) => (
    <div key={c.id} id={`comment-${c.id}`} className={cx("comment", flash === c.id && "flash")}>
      <Avatar name={c.author.name} image={c.author.image} seed={c.author.id ?? c.author.name} size="lg" />
      <div style={{ minWidth: 0 }}>
        <div className="row" style={{ gap: 8, marginBottom: 4 }}>
          <strong>{c.author.name}</strong>
          <span className="tl-meta">{timeAgo(c.created_at)}{c.edited ? " · edited" : ""}</span>
        </div>
        <div className="comment-body">{c.deleted ? <span className="subtle">Comment deleted</span> : <CommentBody comment={c} me={me.data?.user.id} />}</div>
        {!c.deleted && (
          <div className="row" style={{ gap: 2, marginTop: 2 }}>
            {!c.parent_id && ctx.canEdit && <button className="btn ghost sm" onClick={() => setReplyTo(c)}>Reply</button>}
            {c.author.id && c.author.id === me.data?.user.id && ctx.canEdit && <button className="btn ghost sm" disabled={del.isPending}
              onClick={async () => { if (await confirm({ title: "Delete this comment?", confirm: "Delete", danger: true })) del.mutate(c.id); }}>Delete</button>}
          </div>
        )}
      </div>
    </div>
  );
  return (
    <div>
      {loading && <Spinner />}
      {!loading && !comments.length && <div className="empty">No comments yet. Start the conversation.</div>}
      {roots.map((c) => (
        <div key={c.id}>
          {one(c)}
          {replies(c.id).length > 0 && <div className="comment-replies">{replies(c.id).map(one)}</div>}
        </div>
      ))}
      {ctx.canEdit && (
        <div className="composer">
          {replyTo && (
            <div className="row hint">Replying to {replyTo.author.name}<button className="btn ghost sm" onClick={() => setReplyTo(null)}>Cancel</button></div>
          )}
          <MentionTextarea className="textarea" placeholder="Write a comment… (@ to mention someone)" value={body} onChange={setBody} rows={3}
            members={ctx.members} onPick={(m) => setPicked((p) => [...p, m])}
            onKeyDown={(e) => isEnter(e) && (e.metaKey || e.ctrlKey) && body.trim() && !post.isPending && post.mutate()} />
          <div className="row">
            <span className="hint">⌘/Ctrl + Enter to send</span>
            <span className="spacer" />
            <button className="btn primary" disabled={!body.trim() || post.isPending} onClick={() => post.mutate()}>Comment</button>
          </div>
        </div>
      )}
    </div>
  );
}

/** A comment's text with its mentions as `@Name` chips (yours highlighted). */
function CommentBody({ comment, me }: { comment: Comment; me?: string }) {
  const names = new Map(comment.mentions.map((m) => [m.id, m.name]));
  return <>{splitMentions(comment.body).map((p, i) => ("text" in p ? p.text : (
    <span key={i} className={cx("mention", p.userId === me && "me")}>@{names.get(p.userId) ?? "someone"}</span>
  )))}</>;
}

const ACTION_LABEL: Record<string, string> = {
  created: "created this item", updated: "changed", deleted: "moved this item to trash", restored: "restored this item",
  linked: "linked", unlinked: "unlinked", commented: "commented", button_clicked: "clicked",
  group_changed: "moved to group", parent_changed: "moved under", moved: "moved to board",
};

function History({ rowId }: { rowId: string }) {
  const activity = useActivity(rowId);
  const limit = useHistoryLimit(rowId).data;
  if (activity.isLoading) return <Spinner />;
  const items = activity.data ?? [];
  // What the history keeps, so nobody expects more: the last edits of the item, whole (services/retention.ts).
  const kept = limit && limit.edits !== null && (
    <p className="hint" style={{ margin: "0 0 12px" }}>
      {limit.reduced
        ? `The database is almost full, so each item keeps only its last ${limit.edits} edits for now. Older edits are deleted whole.`
        : `Each item keeps its last ${limit.edits} edits. Saves of the same column within 5 minutes count as one edit.`}
    </p>
  );
  if (!items.length) return <>{kept}<div className="empty">No history yet.</div></>;
  return (
    <>
      {kept}
      <div className="timeline">
        {items.map((a) => <HistoryItem key={a.id} a={a} />)}
      </div>
    </>
  );
}

function HistoryItem({ a }: { a: Activity }) {
  const who = a.actor.name || a.actor.label || "System";
  return (
    <div className="tl-item">
      <Avatar name={who} image={a.actor.image} seed={a.actor.id ?? who} size="lg" />
      <div style={{ minWidth: 0 }}>
        <div>
          <strong>{who}</strong> <span className="muted">{ACTION_LABEL[a.action] ?? a.action}</span>{" "}
          {a.field_name && <strong>{a.field_name}</strong>}
          {(a.action === "group_changed" || a.action === "parent_changed" || a.action === "moved") && <> <strong>{a.new_text}</strong></>}
        </div>
        {["updated", "linked", "unlinked"].includes(a.action) && (
          <div className="tl-change">
            {a.old_text && <span className="tl-old">{a.old_text}</span>}
            {a.old_text && a.new_text && <span className="tl-arrow">→</span>}
            {a.new_text ? <span>{a.new_text}</span> : a.action === "updated" ? <span className="subtle">cleared</span> : null}
          </div>
        )}
        {a.action === "commented" && a.new_text && <div className="tl-change muted">“{a.new_text}”</div>}
        {a.action === "button_clicked" && a.new_text && <div className="tl-change muted">{a.new_text}</div>}
        <div className="tl-meta">
          {new Date(a.created_at).toLocaleString()}
          {a.actor.type !== "user" && <> · via {a.actor.type === "automation" ? "automation" : a.actor.type === "api" ? "API" : a.actor.type === "hook" ? "webhook" : a.actor.type === "form" ? "public form" : a.actor.type}</>}
        </div>
      </div>
    </div>
  );
}
