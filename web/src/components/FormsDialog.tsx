/** A board's public forms (backend services/forms.py): the list (copy, open, edit, delete) and the editor, which picks the
 *  questions (columns forms can ask for, `isFormInput`), which are required, their wording, where new items go and an
 *  optional password. Opened from the board's menu through layout/publicLinks.ts (`{ board_id }`). */
import { ArrowDownIcon, ArrowUpIcon, Cross2Icon, LockClosedIcon, Pencil1Icon, PlusIcon } from "@radix-ui/react-icons";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { TypeIcon } from "../fields/icons";
import { isFormInput } from "../fields/types";
import { closePublicLinks } from "../layout/publicLinks";
import { api } from "../lib/api";
import { useApiAction, useBoard } from "../lib/hooks";
import type { Board, Field } from "../lib/types";
import { copy } from "../lib/util";
import { DeleteLinkButton, linkUrl, PublicLinkItem } from "./PublicLinkItem";
import { nativeContextMenu } from "./ui/menu";
import { Checkbox, Field as FormField, Modal, Select, Skeleton, SwitchRow } from "./ui/primitives";
import { useToast } from "./ui/toast";

interface Question { field_id: string; required: boolean; label: string | null; help: string | null }
interface Form { title: string | null; description: string | null; success: string | null; fields: Question[]; group_id: string | null; closed: boolean }
interface FormLink { id: string; path: string; has_password: boolean; created_at: string; form: Form }

const FIRST_GROUP = "first";

export function FormsDialog({ boardId }: { boardId: string }) {
  const board = useBoard(boardId);
  const queryKey = ["public-links", boardId];
  const forms = useQuery({ queryKey, queryFn: () => api.get<FormLink[]>(`/public-links?board_id=${boardId}`) });
  const [editing, setEditing] = useState<FormLink | "new" | null>(null);
  const b = board.data;
  return (
    <Modal open onOpenChange={(o) => !o && closePublicLinks()} wide title={editing === "new" ? "New form" : editing ? "Edit form" : `Forms · ${b?.name ?? ""}`}
      description={editing ? undefined : "Anyone with a form's link can add an item to this board without signing in. They see only its questions, never the board's items. Items arrive as you (via public form), so a form stops working if you can no longer edit the board. Other sites can embed a form (copy its embed code)."}>
      {!b || forms.isLoading ? <Skeleton rows={3} /> : editing ? (
        <FormEditor board={b} link={editing === "new" ? null : editing} queryKey={queryKey} onDone={() => setEditing(null)} />
      ) : (
        <FormList board={b} forms={forms.data ?? []} queryKey={queryKey} onEdit={setEditing} />
      )}
    </Modal>
  );
}

function FormList({ board, forms, queryKey, onEdit }: { board: Board; forms: FormLink[]; queryKey: string[]; onEdit: (l: FormLink | "new") => void }) {
  return (
    <div className="stack">
      {!forms.length ? <p className="hint">No forms yet.</p> : (
        <ul className="public-link-list">
          {forms.map((l) => (
            <PublicLinkItem key={l.id} path={l.path} title={l.form.title || board.name} embedTitle={l.form.title || board.name}
              tags={<>
                {l.form.closed && <span className="tag">Closed</span>}
                {l.has_password && <span className="tag" title="Asks for a password"><LockClosedIcon /> Password</span>}
                <span className="hint">{l.form.fields.length} {l.form.fields.length === 1 ? "question" : "questions"}</span>
              </>}
              actions={<>
                <button className="btn ghost icon" title="Edit form" aria-label="Edit form" onClick={() => onEdit(l)}><Pencil1Icon /></button>
                <DeleteLinkButton id={l.id} queryKey={queryKey} what="form" description="Its link stops working at once. Items it already added stay on the board." />
              </>} />
          ))}
        </ul>
      )}
      <div><button className="btn primary" onClick={() => onEdit("new")}><PlusIcon /> New form</button></div>
    </div>
  );
}

function FormEditor({ board, link, queryKey, onDone }: { board: Board; link: FormLink | null; queryKey: string[]; onDone: () => void }) {
  const run = useApiAction();
  const toast = useToast();
  const askable = board.fields.filter((f) => isFormInput(f.type));
  const byId = new Map(askable.map((f) => [f.id, f]));
  const primary = askable.find((f) => f.is_primary);
  const start: Form = link?.form ?? {
    title: null, description: null, success: null, group_id: null, closed: false,
    fields: primary ? [{ field_id: primary.id, required: true, label: null, help: null }] : [],
  };
  const [form, setForm] = useState<Form>({ ...start, fields: start.fields.filter((q) => byId.has(q.field_id)) });
  const [password, setPassword] = useState("");
  const [dropPassword, setDropPassword] = useState(false);
  const [busy, setBusy] = useState(false);
  const set = (patch: Partial<Form>) => setForm((f) => ({ ...f, ...patch }));
  const setQuestion = (i: number, patch: Partial<Question>) => set({ fields: form.fields.map((q, j) => (j === i ? { ...q, ...patch } : q)) });
  const move = (i: number, by: number) => {
    const fields = [...form.fields];
    [fields[i], fields[i + by]] = [fields[i + by], fields[i]];
    set({ fields });
  };
  const ask = (fs: Field[]) => set({ fields: [...form.fields, ...fs.map((f) => ({ field_id: f.id, required: false, label: null, help: null }))] });
  const left = askable.filter((f) => !form.fields.some((q) => q.field_id === f.id));
  const groups = board.groups;

  const save = async () => {
    setBusy(true);
    const secret = dropPassword ? { password: "" } : password ? { password } : {};
    const saved = await run(() => link
      ? api.patch<FormLink>(`/public-links/${link.id}`, { form, ...secret })
      : api.post<FormLink>("/public-links", { kind: "form", board_id: board.id, form, password: password || null }),
    { failed: "Couldn't save the form", invalidate: [queryKey] });
    setBusy(false);
    if (!saved) return;
    if (!link) await copy(linkUrl(saved.path)).then(() => toast.info("Form created and its link copied")).catch(() => undefined);
    onDone();
  };

  return (
    <div className="stack form-editor">
      <FormField label="Title">
        <input className="input" value={form.title ?? ""} placeholder={board.name} maxLength={200} {...nativeContextMenu} onChange={(e) => set({ title: e.target.value })} />
      </FormField>
      <FormField label="Description (optional)">
        <textarea className="textarea" rows={3} value={form.description ?? ""} placeholder="What it's for, shown above the questions" maxLength={5000}
          {...nativeContextMenu} onChange={(e) => set({ description: e.target.value })} />
      </FormField>

      <div className="tag">Questions</div>
      {!askable.length ? <p className="hint">This board has no columns a form can ask for (text, numbers, dates, checkboxes, ratings, selects).</p> : (
        <>
          {!form.fields.length && <p className="hint">Add the columns visitors fill in.</p>}
          <ul className="form-questions">
            {form.fields.map((q, i) => {
              const f = byId.get(q.field_id)!;
              return (
                <li key={q.field_id} className="form-question">
                  <div className="form-question-head">
                    <TypeIcon type={f.type} icon={f.icon} />
                    <strong className="truncate">{f.name}</strong>
                    <span className="spacer" />
                    <label className="form-required"><Checkbox checked={q.required} onChange={(v) => setQuestion(i, { required: v })} label="Required" /> Required</label>
                    <button className="btn ghost icon sm" aria-label="Move up" title="Move up" disabled={i === 0} onClick={() => move(i, -1)}><ArrowUpIcon /></button>
                    <button className="btn ghost icon sm" aria-label="Move down" title="Move down" disabled={i === form.fields.length - 1} onClick={() => move(i, 1)}><ArrowDownIcon /></button>
                    <button className="btn ghost icon sm" aria-label="Remove question" title="Remove question"
                      onClick={() => set({ fields: form.fields.filter((_, j) => j !== i) })}><Cross2Icon /></button>
                  </div>
                  <div className="form-question-text">
                    <input className="input" value={q.label ?? ""} placeholder={`Question (default: ${f.name})`} maxLength={200} aria-label="Question"
                      {...nativeContextMenu} onChange={(e) => setQuestion(i, { label: e.target.value })} />
                    <input className="input" value={q.help ?? ""} placeholder="Help text (optional)" maxLength={1000} aria-label="Help text"
                      {...nativeContextMenu} onChange={(e) => setQuestion(i, { help: e.target.value })} />
                  </div>
                </li>
              );
            })}
          </ul>
          {left.length > 0 && (
            <div className="row">
              <Select key={form.fields.length} value={null} placeholder="Add a question…" ariaLabel="Add a question" style={{ minWidth: 220 }}
                options={left.map((f) => ({ value: f.id, label: f.name }))} onChange={(id) => ask(left.filter((f) => f.id === id))} />
              {left.length > 1 && <button className="btn ghost sm" onClick={() => ask(left)}>Add all</button>}
            </div>
          )}
        </>
      )}

      <div className="form-editor-grid">
        <FormField label="New items go to">
          <Select value={form.group_id ?? FIRST_GROUP} ariaLabel="Group"
            options={[{ value: FIRST_GROUP, label: "The first group" }, ...groups.map((g) => ({ value: g.id, label: g.name }))]}
            onChange={(v) => set({ group_id: v === FIRST_GROUP ? null : v })} />
        </FormField>
        <FormField label="Password (optional)" hint={link?.has_password && !dropPassword ? <>Has a password. <button className="link-btn" onClick={() => setDropPassword(true)}>Remove it</button></> : undefined}>
          <input className="input" type="password" value={password} autoComplete="new-password" maxLength={200}
            placeholder={link?.has_password && !dropPassword ? "Unchanged" : "No password"} onChange={(e) => { setPassword(e.target.value); setDropPassword(false); }} />
        </FormField>
      </div>
      <FormField label="After sending (optional)">
        <input className="input" value={form.success ?? ""} placeholder="Thanks! Your response was sent." maxLength={1000} {...nativeContextMenu}
          onChange={(e) => set({ success: e.target.value })} />
      </FormField>
      <SwitchRow checked={!form.closed} onChange={(v) => set({ closed: !v })} label="Accepting responses" hint="Turn off to keep the link but refuse new responses." />

      <div className="dialog-footer">
        <button className="btn ghost" onClick={onDone}>{link ? "Cancel" : "Back"}</button>
        <button className="btn primary" disabled={busy || !form.fields.length} title={form.fields.length ? undefined : "Add a question first"} onClick={save}>
          {link ? "Save" : "Create form"}
        </button>
      </div>
    </div>
  );
}
