import { createContext, useCallback, useContext, useRef, useState, type ReactNode } from "react";
import { Modal } from "./primitives";

interface Opts { title: string; description?: ReactNode; confirm?: string; danger?: boolean }
const Ctx = createContext<(o: Opts) => Promise<boolean>>(async () => false);

export function ConfirmProvider({ children }: { children: ReactNode }) {
  const [opts, setOpts] = useState<Opts | null>(null);
  const resolver = useRef<(v: boolean) => void>(() => {});
  const ask = useCallback((o: Opts) => {
    setOpts(o);
    return new Promise<boolean>((res) => (resolver.current = res));
  }, []);
  const close = (v: boolean) => {
    resolver.current(v);
    setOpts(null);
  };
  return (
    <Ctx.Provider value={ask}>
      {children}
      <Modal
        open={!!opts}
        onOpenChange={(o) => !o && close(false)}
        title={opts?.title ?? ""}
        description={opts?.description}
        footer={
          <>
            <button className="btn ghost" onClick={() => close(false)}>Cancel</button>
            <button className={opts?.danger ? "btn danger solid" : "btn primary"} onClick={() => close(true)} autoFocus>
              {opts?.confirm ?? "Confirm"}
            </button>
          </>
        }
      />
    </Ctx.Provider>
  );
}

export const useConfirm = () => useContext(Ctx);
