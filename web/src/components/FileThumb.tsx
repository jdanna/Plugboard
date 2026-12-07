/** A file's preview picture, or a tile naming its type where there's none. */
import { useEffect, useState, type ReactNode } from "react";
import { MdiIcon } from "../fields/icons";
import { fetchBytes } from "../lib/api";
import { fileExt, fileKind, hasPreview, isPdf, isVector, kindDef } from "../lib/fileKinds";
import { drawPdfPreview } from "../lib/pdfPreview";
import { drawPicturePreview } from "../lib/picturePreview";
import { refPath, useFileUrl } from "../lib/files";
import type { FileRef } from "../lib/types";
import { colorStyle, cx, type ColorName } from "../lib/util";

const COLORS: Record<string, ColorName> = {
  image: "violet", document: "blue", spreadsheet: "green", presentation: "orange", video: "pink", audio: "cyan", archive: "amber", other: "slate",
};
/** Vectors have no preview of their own: small ones show as they are. */
const VECTOR_MAX = 1024 * 1024;
/** A file just uploaded has no preview yet (the server answers 202): when to look again. */
const RETRY_MS = [2500, 6000, 15_000];
// Files known to have none, so a tile scrolled back into view doesn't ask again.
const without = new Set<string>();

export function FileBadge({ file }: { file: FileRef }) {
  const ext = fileExt(file.name);
  return <span className="file-badge" style={colorStyle(COLORS[fileKind(file)])}>{ext || "file"}</span>;
}

export function FileTypeTile({ file }: { file: FileRef }) {
  return (
    <span className="file-type-tile" style={colorStyle(COLORS[fileKind(file)])}>
      <MdiIcon name={kindDef(fileKind(file)).icon} size={34} />
      <span className="file-type-ext">{fileExt(file.name).toUpperCase() || "FILE"}</span>
    </span>
  );
}

/** `fit`: the whole picture rather than one filling the tile (documents show from their top). */
export function FileThumb({ file, rowId, fit, fallback = <FileTypeTile file={file} /> }: { file: FileRef; rowId?: string; fit?: boolean; fallback?: ReactNode }) {
  const vector = isVector(file);
  const [tries, setTries] = useState(0);
  const [failed, setFailed] = useState(() => without.has(file.id) || (vector ? file.size > VECTOR_MAX : !hasPreview(file)));
  const [loaded, setLoaded] = useState(false);
  const base = refPath(file, vector ? { row: rowId } : { row: rowId, preview: "tile" });
  const path = tries ? `${base}${base.includes("?") ? "&" : "?"}try=${tries}` : base;  // past the browser's memory of the last one
  const url = useFileUrl(failed ? null : path);
  useEffect(() => { if (url === undefined) setFailed(true); }, [url]);
  // The picture didn't load: still being drawn (look again in a while), or there is none.
  const [waiting, setWaiting] = useState(false);
  useEffect(() => {
    if (!waiting) return;
    let gone = false, timer = 0;
    fetchBytes(base, { cache: "no-store" }).then((r) => r.status, () => 404).then(async (status) => {
      // 204: a PDF or a picture waiting for a browser to draw its tile (lib/pdfPreview.ts, lib/picturePreview.ts). Drawn,
      // it shows at the next try.
      if (status === 204 && tries < RETRY_MS.length && (await (isPdf(file) ? drawPdfPreview(file, rowId) : drawPicturePreview(file, rowId)))) {
        if (!gone) { setWaiting(false); setTries(tries + 1); }
        return;
      }
      const pending = status === 202;
      if (gone) return;
      if (pending && tries < RETRY_MS.length) timer = window.setTimeout(() => { setWaiting(false); setTries(tries + 1); }, RETRY_MS[tries]);
      else {
        if (!pending) without.add(file.id);
        setFailed(true);
      }
    });
    return () => { gone = true; clearTimeout(timer); };
  }, [waiting]); // eslint-disable-line react-hooks/exhaustive-deps
  if (failed || !url) return <>{fallback}</>;
  return (
    <>
      {!loaded && fallback}
      {!waiting && (
        <img key={tries} src={url} alt="" loading="lazy" decoding="async" draggable={false}
          className={cx("file-thumb", fit && "fit", fileKind(file) !== "image" && "page", loaded && "loaded")}
          onLoad={() => setLoaded(true)} onError={() => setWaiting(true)} />
      )}
    </>
  );
}
