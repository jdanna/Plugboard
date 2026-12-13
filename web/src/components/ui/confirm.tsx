import { createContext, useCallback, useContext, useRef, useState, type ReactNode } from "react";
import { Modal } from "./primitives";

interface Opts { title: string; description?: ReactNode; confirm?: string; danger?: boolean }
const Ctx = createContext<(o: Opts) => Promise<boolean>>(async () => false);

export function ConfirmProvider({ children }: { children: ReactNode }) {
  // `opts` stays after the close, so the title does not go blank while the dialog animates out.
  const [opts, setOpts] = useState<Opts | null>(null);
  const [open, setOpen] = useState(false);
  const resolver = useRef<((v: boolean) => void) | null>(null);
  const ask = useCallback((o: Opts) => {
    // A second question while one is open: the first one is answered "no", so its promise never hangs.
    resolver.current?.(false);
    setOpts(o);
    setOpen(true);
    return new Promise<boolean>((res) => (resolver.current = res));
  }, []);
  const close = (v: boolean) => {
    const res = resolver.current;
    resolver.current = null;
    res?.(v);
    setOpen(false);
  };
  // A dangerous action gets the focus on Cancel: Enter right after the menu click must not delete.
  const danger = !!opts?.danger;
  return (
    <Ctx.Provider value={ask}>
      {children}
      <Modal
        open={open}
        onOpenChange={(o) => !o && close(false)}
        title={opts?.title ?? ""}
        description={opts?.description}
        footer={
          <>
            <button className="btn ghost" onClick={() => close(false)} autoFocus={danger}>Cancel</button>
            <button className={danger ? "btn danger solid" : "btn primary"} onClick={() => close(true)} autoFocus={!danger}>
              {opts?.confirm ?? "Confirm"}
            </button>
          </>
        }
      />
    </Ctx.Provider>
  );
}

export const useConfirm = () => useContext(Ctx);
