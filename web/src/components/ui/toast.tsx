import { Cross2Icon } from "@radix-ui/react-icons";
import { Toast } from "radix-ui";
import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";
import { errorMessage } from "../../lib/api";

interface Item { id: number; title: string; description?: string; kind: "info" | "error" }
interface Ctx { info: (title: string, description?: string) => void; error: (title: string, err?: unknown) => void }

const ToastCtx = createContext<Ctx>({ info: () => {}, error: () => {} });
let seq = 0;
/** An error stays longer than a note: its text (field errors on several lines) needs time to read. It also has a close
 *  button. */
export const ERROR_TOAST_MS = 10_000;

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<Item[]>([]);
  const push = useCallback((item: Omit<Item, "id">) => setItems((xs) => [...xs.slice(-3), { ...item, id: ++seq }]), []);
  const ctx = useMemo<Ctx>(
    () => ({
      info: (title, description) => push({ title, description, kind: "info" }),
      error: (title, err) => push({ title, description: err === undefined ? undefined : errorMessage(err), kind: "error" }),
    }),
    [push],
  );
  return (
    <ToastCtx.Provider value={ctx}>
      <Toast.Provider swipeDirection="right" duration={4500}>
        {children}
        {items.map((t) => (
          <Toast.Root key={t.id} className={`toast ${t.kind}`} duration={t.kind === "error" ? ERROR_TOAST_MS : undefined}
            type={t.kind === "error" ? "foreground" : "background"}
            onOpenChange={(o) => !o && setItems((xs) => xs.filter((x) => x.id !== t.id))}>
            <div style={{ minWidth: 0, flex: 1 }}>
              <Toast.Title className="toast-title">{t.title}</Toast.Title>
              {t.description && <Toast.Description className="toast-desc" style={{ whiteSpace: "pre-wrap" }}>{t.description}</Toast.Description>}
            </div>
            {t.kind === "error" && <Toast.Close className="btn ghost icon sm" aria-label="Close"><Cross2Icon /></Toast.Close>}
          </Toast.Root>
        ))}
        <Toast.Viewport className="toast-viewport" />
      </Toast.Provider>
    </ToastCtx.Provider>
  );
}

export const useToast = () => useContext(ToastCtx);
