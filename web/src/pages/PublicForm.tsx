/** A public form (a form link's `/p/:token`, backend services/forms.py): the workspace's icon and name, the form's texts and
 *  its questions, sent as a new item on the board. Text-like columns ask with plain inputs (`FIELD_UI` `formInput`), the
 *  others with their usual editors over a draft (as widgets' New item does), seen as a viewer would so nothing offers to
 *  change the columns themselves. Answers go to `POST /public/<token>/form`; nothing about the board ever comes back. */
import { CheckCircledIcon } from "@radix-ui/react-icons";
import { useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { BoardContext, useBoardCtxValue } from "../board/context";
import { BrandMark } from "../components/ui/BrandMark";
import { nativeContextMenu } from "../components/ui/menu";
import { Skeleton, WorkspaceIcon } from "../components/ui/primitives";
import { fieldUI } from "../fields/registry";
import { isEmptyValue } from "../fields/types";
import { api, ApiError, publicPicture } from "../lib/api";
import { parseNumber } from "../lib/numbers";
import type { Board, Field, Workspace } from "../lib/types";
import { cx } from "../lib/util";
import { draftRow, type Draft } from "../widgets/draft";

interface Question extends Field { required: boolean; label: string | null; help: string | null }
interface PublicFormData {
  title: string; description: string | null; success: string | null; closed: boolean;
  workspace: { name: string; has_icon: boolean }; fields: Question[];
}

const noop = () => {};
const blank = (v: unknown) => isEmptyValue(typeof v === "string" ? v.trim() : v) || v === false;

export function PublicForm({ boardId, workspaceId }: { boardId: string; workspaceId: string }) {
  const form = useQuery({ queryKey: ["public-form"], queryFn: () => api.get<PublicFormData>("/form"), retry: false });
  const data = form.data;
  const icon = useQuery({
    queryKey: ["public-icon"], queryFn: () => publicPicture("/icon"), enabled: !!data?.workspace.has_icon,
    staleTime: Infinity, refetchInterval: false, refetchOnWindowFocus: false, retry: false,
  });
  const [draft, setDraft] = useState<Draft>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [failure, setFailure] = useState("");
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  // The editors read their board from context; a viewer's, so none offers to rename options or the like.
  const board = useMemo(() => data && ({ id: boardId, name: data.title, kind: "board", fields: data.fields, groups: [], views: [], linked_boards: [], subitems_board: null }) as unknown as Board,
    [boardId, data]);
  const ws = useMemo(() => ({ id: workspaceId, name: "", role: "viewer" }) as unknown as Workspace, [workspaceId]);
  const ctx = useBoardCtxValue(board, ws, [], noop);

  if (form.isLoading) return <FormShell><Skeleton header rows={6} /></FormShell>;
  if (!data || !ctx) return <FormShell><div className="empty">This form doesn't work any more.</div></FormShell>;
  const brand = (
    <div className="public-form-brand">
      <WorkspaceIcon name={data.workspace.name} image={icon.data} size={36} />
      <span className="truncate">{data.workspace.name}</span>
    </div>
  );

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const missing = Object.fromEntries(data.fields.filter((f) => f.required && blank(draft[f.id]?.raw)).map((f) => [f.id, "Required"]));
    setErrors(missing);
    setFailure("");
    if (Object.keys(missing).length) return focusFirstInvalid(data.fields, missing);
    // A number goes out as a number, read with the visitor's separators ("1,5" in German is 1.5): lib/numbers.ts.
    const wrong: Record<string, string> = {};
    const values = Object.fromEntries(data.fields.flatMap((f) => {
      const raw = draft[f.id]?.raw;
      if (blank(raw)) return [];
      if (fieldUI(f.type).formInput?.inputMode === "decimal" && typeof raw === "string") {
        const n = parseNumber(raw, f.config ?? {});
        if (!n.ok) wrong[f.id] = n.error;
        return n.ok && n.value !== null ? [[f.id, n.value]] : [];
      }
      return [[f.id, typeof raw === "string" ? raw.trim() : raw]];
    }));
    if (Object.keys(wrong).length) {
      setErrors(wrong);
      return focusFirstInvalid(data.fields, wrong);
    }
    setBusy(true);
    try {
      await api.post("/form", { values });
      setSent(true);
      setDraft({});
    } catch (err) {
      if (err instanceof ApiError && Object.keys(err.fieldErrors).length) {
        setErrors(err.fieldErrors);
        focusFirstInvalid(data.fields, err.fieldErrors);
      }
      setFailure(err instanceof ApiError && err.status === 429 ? "Too many responses from here. Wait a minute and try again."
        : err instanceof ApiError && err.status < 500 ? err.message : "Couldn't send your response. Try again.");
    } finally {
      setBusy(false);
    }
  };

  if (sent) {
    return (
      <FormShell brand={brand}>
        <div className="card public-form-card public-form-done">
          <CheckCircledIcon width={28} height={28} />
          <h1>{data.title}</h1>
          <p>{data.success || "Thanks! Your response was sent."}</p>
          {!data.closed && <button className="btn" onClick={() => setSent(false)}>Send another response</button>}
        </div>
      </FormShell>
    );
  }
  const fake = draftRow(boardId, draft);
  const set = (f: Field, raw: unknown, shown: unknown = raw) => {
    setDraft((d) => ({ ...d, [f.id]: { raw, shown } }));
    setErrors(({ [f.id]: _, ...rest }) => rest);
  };
  return (
    <FormShell brand={brand}>
      <form className="card public-form-card" onSubmit={submit} noValidate>
        <h1>{data.title}</h1>
        {data.description && <p className="public-form-desc">{data.description}</p>}
        {data.closed ? <p className="public-form-closed">This form isn't accepting responses right now.</p> : (
          <BoardContext.Provider value={ctx}>
            {data.fields.map((f) => {
              const ui = fieldUI(f.type);
              const id = `q-${f.id}`;
              const value = draft[f.id]?.shown ?? null;
              const plain = ui.formInput;
              // The help and the error are read with the question (aria-describedby).
              const described = [f.help && `${id}-help`, errors[f.id] && `${id}-error`].filter(Boolean).join(" ") || undefined;
              return (
                <div key={f.id} id={`${id}-q`} className={cx("form-q", errors[f.id] && "invalid")}>
                  <label id={`${id}-label`} className="form-q-label" htmlFor={plain ? id : undefined}>
                    {f.label || f.name}{f.required && <span className="form-q-star" aria-label="required"> *</span>}
                  </label>
                  {f.help && <p id={`${id}-help`} className="hint form-q-help">{f.help}</p>}
                  {plain ? (plain.multiline ? (
                    <textarea id={id} className="textarea" rows={4} value={(value as string) ?? ""} required={f.required} aria-invalid={!!errors[f.id]}
                      aria-describedby={described} {...nativeContextMenu} onChange={(e) => set(f, e.target.value)} />
                  ) : (
                    <input id={id} className="input" type={plain.type ?? "text"} inputMode={plain.inputMode} value={(value as string) ?? ""} required={f.required}
                      aria-invalid={!!errors[f.id]} aria-describedby={described} {...nativeContextMenu} onChange={(e) => set(f, e.target.value)} />
                  )) : (
                    // The usual editors have no one input to label: the group takes the question's name.
                    <div className={cx("form-q-cell cell", ui.panelCenter && "center")} role="group" aria-labelledby={`${id}-label`}
                      aria-describedby={described} aria-invalid={!!errors[f.id] || undefined}>
                      <ui.Editor field={f} row={fake} mode="panel" value={value} onChange={async (raw, shown) => set(f, raw, shown ?? raw)} />
                    </div>
                  )}
                  {errors[f.id] && <span id={`${id}-error`} className="error-text">{errors[f.id]}</span>}
                </div>
              );
            })}
            {failure && <p className="error-text" role="alert">{failure}</p>}
            <button className="btn primary public-form-send" disabled={busy}>{busy ? "Sending…" : "Send"}</button>
          </BoardContext.Provider>
        )}
      </form>
    </FormShell>
  );
}

/** The question of a form that a failed submit names first, in the form's order. */
export function firstInvalid(fields: { id: string }[], errors: Record<string, string>): string | null {
  return fields.find((f) => errors[f.id])?.id ?? null;
}

/** Move the focus to the first question with an error, after the render that shows the errors: its input, else the
 *  first control of its editor. */
function focusFirstInvalid(fields: { id: string }[], errors: Record<string, string>) {
  const id = firstInvalid(fields, errors);
  if (!id) return;
  window.setTimeout(() => {
    const q = document.getElementById(`q-${id}-q`);
    const target = document.getElementById(`q-${id}`) ?? q?.querySelector<HTMLElement>("input, textarea, button, [tabindex]:not([tabindex='-1'])");
    target?.focus();
    q?.scrollIntoView?.({ block: "center" });
  });
}

function FormShell({ brand, children }: { brand?: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="public-page public-form">
      <div className="public-form-inner">
        {brand}
        {children}
        <p className="public-foot hint"><BrandMark /> Made with <a href="https://plugboard.cc/" target="_blank" rel="noopener">Plugboard</a></p>
      </div>
    </div>
  );
}
