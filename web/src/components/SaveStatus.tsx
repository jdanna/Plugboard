import type { SaveState } from "../lib/autosave";

/** The save state of an autosaved text (lib/autosave.ts), with Retry after a failed save. */
export function SaveStatus({ state, text, onRetry }: { state: SaveState; text: string; onRetry: () => void }) {
  return (
    <>
      <span className={`notebook-status ${state}`} aria-live="polite">{text}</span>
      {state === "error" && <button type="button" className="btn sm" onClick={onRetry}>Retry</button>}
    </>
  );
}
