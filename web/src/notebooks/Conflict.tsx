import { timeAgo } from "../lib/util";

/** Shown when someone else saved a notebook while this view had unsaved changes. */
export function ConflictBanner({ who, theirs = "Load theirs", onTheirs, onMine }: {
  who: string | undefined; theirs?: string; onTheirs: () => void; onMine: () => void;
}) {
  return (
    <div className="notebook-conflict" role="alert">
      <span>{who ?? "Someone"} saved a newer version while you were editing.</span>
      <span className="spacer" />
      <button className="btn sm" onClick={onTheirs}>{theirs}</button>
      <button className="btn sm primary" onClick={onMine}>Keep mine</button>
    </div>
  );
}

/** Shown when an earlier view of this notebook in this tab closed with text that it could not save. */
export function UnsavedBanner({ at, onRestore, onDiscard }: { at: string; onRestore: () => void; onDiscard: () => void }) {
  return (
    <div className="notebook-conflict" role="alert">
      <span>This tab holds text that was not saved ({timeAgo(at)}).</span>
      <span className="spacer" />
      <button className="btn sm" onClick={onDiscard}>Discard it</button>
      <button className="btn sm primary" onClick={onRestore}>Restore it</button>
    </div>
  );
}
