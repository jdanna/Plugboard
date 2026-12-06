/** Shown when someone else saved a notebook while this view had unsaved changes. */
export function ConflictBanner({ who, onTheirs, onMine }: { who: string | undefined; onTheirs: () => void; onMine: () => void }) {
  return (
    <div className="notebook-conflict" role="alert">
      <span>{who ?? "Someone"} saved a newer version while you were editing.</span>
      <span className="spacer" />
      <button className="btn sm" onClick={onTheirs}>Load theirs</button>
      <button className="btn sm primary" onClick={onMine}>Keep mine</button>
    </div>
  );
}
