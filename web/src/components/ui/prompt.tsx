import { createContext, useCallback, useContext, useRef, useState, type ReactNode } from "react";
import { isEnter } from "../../lib/util";
import { Modal } from "./primitives";

interface Opts {
  title: string; label?: string; value?: string; confirm?: string; multiline?: boolean; placeholder?: string;
  /** A password: the box masks the text, and the browser does not fill or keep it as a sign-in. */
  secret?: boolean;
  /** The fewest characters the answer must have; "Save" stays off below it. */
  minLength?: number;
  /** A line under the box. */
  hint?: string;
}
const Ctx = createContext<(o: Opts) => Promise<string | null>>(async () => null);

/** Promise-based text prompt (replaces window.prompt). */
export function PromptProvider({ children }: { children: ReactNode }) {
  // `opts` stays after the close, so the title does not go blank while the dialog animates out.
  const [opts, setOpts] = useState<Opts | null>(null);
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState("");
  const resolver = useRef<((v: string | null) => void) | null>(null);
  const ask = useCallback((o: Opts) => {
    resolver.current?.(null);
    setOpts(o);
    setOpen(true);
    setValue(o.value ?? "");
    return new Promise<string | null>((res) => (resolver.current = res));
  }, []);
  const close = (v: string | null) => {
    const res = resolver.current;
    resolver.current = null;
    res?.(v);
    setOpen(false);
    // A secret must not stay in memory after the dialog closes.
    if (opts?.secret) setValue("");
  };
  const short = !!opts?.minLength && value.length < opts.minLength;
  const submit = () => { if (!short) close(value); };
  return (
    <Ctx.Provider value={ask}>
      {children}
      <Modal
        open={open}
        onOpenChange={(o) => !o && close(null)}
        title={opts?.title ?? ""}
        footer={
          <>
            <button className="btn ghost" onClick={() => close(null)}>Cancel</button>
            <button className="btn primary" disabled={short} onClick={submit}>{opts?.confirm ?? "Save"}</button>
          </>
        }
      >
        <label className="field">
          {opts?.label && <span>{opts.label}</span>}
          {opts?.multiline ? (
            <textarea className="textarea" autoFocus value={value} placeholder={opts.placeholder} onChange={(e) => setValue(e.target.value)} />
          ) : (
            <input className="input" autoFocus value={value} placeholder={opts?.placeholder} onChange={(e) => setValue(e.target.value)}
              type={opts?.secret ? "password" : "text"} autoComplete={opts?.secret ? "new-password" : undefined}
              minLength={opts?.minLength} onKeyDown={(e) => isEnter(e) && submit()} />
          )}
          {opts?.hint && <span className="hint">{opts.hint}</span>}
        </label>
      </Modal>
    </Ctx.Provider>
  );
}

export const usePrompt = () => useContext(Ctx);
