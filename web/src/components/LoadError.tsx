/** What a page or panel shows when its data did not load: "not found" only when the server said so (403 or 404), else
 *  the reason and a Retry button. An empty board or "not found" after a network error would look like lost data. */
import { errorMessage } from "../lib/api";
import { loadErrorKind } from "../lib/loadErrors";

export { loadErrorKind };

/** `what`: the thing in words, such as "board" ("Board not found.", "Couldn't load the board."). */
export function LoadError({ error, what, retry, page = false }: { error: unknown; what: string; retry?: () => void; page?: boolean }) {
  const missing = loadErrorKind(error) === "missing";
  const body = (
    <div className="empty load-error" role="alert">
      {missing ? (
        <>
          <p>{what.charAt(0).toUpperCase() + what.slice(1)} not found.</p>
          <p className="muted">It may have been deleted, or you no longer have access.</p>
        </>
      ) : (
        <>
          <p>Couldn't load the {what}.</p>
          <p className="muted">{errorMessage(error).replace(/\.$/, "")}. Check the connection, then try again.</p>
          {retry && <button className="btn sm" onClick={retry}>Retry</button>}
        </>
      )}
    </div>
  );
  return page ? <div className="page"><div className="page-inner">{body}</div></div> : body;
}
