import { createContext, useCallback, useContext, useRef, useState, type ReactNode } from "react";
import { Modal } from "./primitives";

interface Opts { title: string; label?: string; value?: string; confirm?: string; multiline?: boolean; placeholder?: string }
const Ctx = createContext<(o: Opts) => Promise<string | null>>(async () => null);

/** Promise-based text prompt (replaces window.prompt). */
export function PromptProvider({ children }: { children: ReactNode }) {
  const [opts, setOpts] = useState<Opts | null>(null);
  const [value, setValue] = useState("");
  const resolver = useRef<(v: string | null) => void>(() => {});
  const ask = useCallback((o: Opts) => {
    setOpts(o);
    setValue(o.value ?? "");
    return new Promise<string | null>((res) => (resolver.current = res));
  }, []);
  const close = (v: string | null) => {
    resolver.current(v);
    setOpts(null);
  };
  return (
    <Ctx.Provider value={ask}>
      {children}
      <Modal
        open={!!opts}
        onOpenChange={(o) => !o && close(null)}
        title={opts?.title ?? ""}
        footer={
          <>
            <button className="btn ghost" onClick={() => close(null)}>Cancel</button>
            <button className="btn primary" onClick={() => close(value)}>{opts?.confirm ?? "Save"}</button>
          </>
        }
      >
        <label className="field">
          {opts?.label && <span>{opts.label}</span>}
          {opts?.multiline ? (
            <textarea className="textarea" autoFocus value={value} placeholder={opts.placeholder} onChange={(e) => setValue(e.target.value)} />
          ) : (
            <input className="input" autoFocus value={value} placeholder={opts?.placeholder} onChange={(e) => setValue(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && close(value)} />
          )}
        </label>
      </Modal>
    </Ctx.Provider>
  );
}

export const usePrompt = () => useContext(Ctx);
