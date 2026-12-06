/** A file, whole window: pictures (zoom), PDFs (pdf.js), text, video and audio as they are; others by their preview, if any,
 *  with a download. Arrow keys (or a swipe) go through the files it was opened with. Opened by `viewFiles` (lib/files.ts;
 *  FileViewerHost) or, with the open file in the address, by a files view. */
import { ChevronLeftIcon, ChevronRightIcon, Cross2Icon, DotsHorizontalIcon, DownloadIcon, ExternalLinkIcon, MinusIcon, OpenInNewWindowIcon, PlusIcon, TrashIcon } from "@radix-ui/react-icons";
import { Dialog } from "radix-ui";
import { Suspense, useEffect, useRef, useState } from "react";
import { storedIn } from "../fields/types";
import { fetchBytes, needsGrant } from "../lib/api";
import { viewAs } from "../lib/fileKinds";
import { downloadFile, refHref, refPath, useFileUrl, useFileViewing, viewFiles, type ViewedFile } from "../lib/files";
import { lazyNamed } from "../lib/lazy";
import type { FileRef } from "../lib/types";
import { cx, formatBytes, formatDate } from "../lib/util";
import { FileThumb, FileTypeTile } from "./FileThumb";
import { useConfirm } from "./ui/confirm";
import { ActionMenu } from "./ui/menu";
import { Spinner } from "./ui/primitives";
import { useToast } from "./ui/toast";

const PdfView = lazyNamed(() => import("./PdfView"), "PdfView");

const TEXT_MAX = 1024 * 1024;
const ZOOMS = [0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4];
const SWIPE = 60;

/** The viewer for `viewFiles`: files opened from a cell, the item panel, anywhere. */
export function FileViewerHost() {
  const v = useFileViewing();
  return <FileViewer files={v?.files ?? []} at={v?.at ?? null} onAt={(at) => v && viewFiles({ ...v, at })} onClose={() => viewFiles(null)} />;
}

export function FileViewer({ files, at, onAt, onClose }: { files: ViewedFile[]; at: string | null; onAt: (key: string) => void; onClose: () => void }) {
  const i = files.findIndex((f) => f.key === at);
  return (
    <Dialog.Root open={i >= 0} onOpenChange={(o) => !o && onClose()}>
      <Dialog.Portal>
        <Dialog.Content className="viewer" aria-describedby={undefined} onContextMenu={(e) => e.stopPropagation()}
          onOpenAutoFocus={(e) => { e.preventDefault(); (e.currentTarget as HTMLElement).focus(); }}>
          {i >= 0 && <ViewerBody files={files} i={i} onAt={onAt} onClose={onClose} />}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function ViewerBody({ files, i, onAt, onClose }: { files: ViewedFile[]; i: number; onAt: (key: string) => void; onClose: () => void }) {
  const confirm = useConfirm();
  const toast = useToast();
  const v = files[i];
  const { file } = v;
  const as = viewAs(file);
  const [zoom, setZoom] = useState(1);
  useEffect(() => setZoom(1), [v.key]);
  const go = (n: number) => { const next = files[i + n]; if (next) onAt(next.key); };
  const zooms = as === "pdf" || as === "image" || as === "large";
  const step = (n: number) => setZoom((z) => {
    const at = ZOOMS.findIndex((x) => x >= z);
    return ZOOMS[Math.min(ZOOMS.length - 1, Math.max(0, (at < 0 ? ZOOMS.length - 1 : at) + n))];
  });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement;
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || el.closest?.("video, audio, input, textarea, [role=menu], [role=dialog]:not(.viewer)")) return;
      if (e.key === "ArrowLeft") go(-1);
      else if (e.key === "ArrowRight") go(1);
      else if (zooms && (e.key === "+" || e.key === "=")) step(1);
      else if (zooms && e.key === "-") step(-1);
      else if (zooms && e.key === "0") setZoom(1);
      else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });
  const touch = useRef<{ x: number; y: number } | null>(null);
  const save = () => downloadFile(file, v.rowId).catch((e) => toast.error("Couldn't download the file", e));
  const remove = async () => {
    const service = file.remote?.service;
    const description = [v.item && `It’s taken off ${v.item}.`, service && `It stays in ${service}.`].filter(Boolean).join(" ") || undefined;
    if (!(await confirm({ title: `${service ? "Unlink" : "Remove"} “${file.name}”?`, description, confirm: service ? "Unlink" : "Remove", danger: true }))) return;
    const next = files[i + 1] ?? files[i - 1];
    if (next) onAt(next.key); else onClose();
    v.remove!();
  };
  const kept = storedIn(file);
  const details = [v.column, file.size > 0 && formatBytes(file.size), file.created_at && `${file.remote ? "Modified" : "Added"} ${formatDate(file.created_at, true)}`,
    kept && `In ${kept}`].filter(Boolean).join(" · ");
  const remote = file.remote;
  return (
    <>
      <header className="viewer-head">
        <div className="viewer-name">
          <Dialog.Title className="truncate">{file.name}</Dialog.Title>
          <div className="viewer-details truncate">
            {v.item && (v.open
              ? <button className="viewer-item truncate" onClick={v.open} title={`Open ${v.item}`}>{v.item} <OpenInNewWindowIcon width={12} height={12} /></button>
              : <span className="truncate">{v.item}</span>)}
            <span className="truncate">{details}</span>
          </div>
        </div>
        {files.length > 1 && <span className="viewer-count">{i + 1} of {files.length}</span>}
        {zooms && (
          <span className="viewer-zoom">
            <button className="btn ghost icon sm" onClick={() => step(-1)} disabled={zoom <= ZOOMS[0]} aria-label="Zoom out"><MinusIcon /></button>
            <button className="btn ghost sm" onClick={() => setZoom(1)} title="Back to fit">{Math.round(zoom * 100)}%</button>
            <button className="btn ghost icon sm" onClick={() => step(1)} disabled={zoom >= ZOOMS[ZOOMS.length - 1]} aria-label="Zoom in"><PlusIcon /></button>
          </span>
        )}
        <button className="btn ghost icon" onClick={save} title="Download" aria-label="Download"><DownloadIcon /></button>
        {(v.remove || !needsGrant()) && (
          <ActionMenu align="end" items={[
            !!remote?.url && { label: `Open in ${remote.service}`, icon: <ExternalLinkIcon />, onSelect: () => window.open(remote.url!, "_blank", "noopener,noreferrer") },
            !needsGrant() && { label: "Open in a new tab", icon: <ExternalLinkIcon />, onSelect: () => window.open(refHref(file, { row: v.rowId }), "_blank", "noopener") },
            !!v.remove && { label: remote ? "Unlink from the item" : "Remove from the item", icon: <TrashIcon />, danger: true, onSelect: remove },
          ]}>
            <button className="btn ghost icon" aria-label="More"><DotsHorizontalIcon /></button>
          </ActionMenu>
        )}
        <Dialog.Close asChild><button className="btn ghost icon" aria-label="Close"><Cross2Icon /></button></Dialog.Close>
      </header>
      <div className="viewer-stage" onClick={(e) => e.target === e.currentTarget && onClose()}
        onPointerDown={(e) => { touch.current = e.pointerType === "touch" && e.isPrimary && zoom === 1 ? { x: e.clientX, y: e.clientY } : null; }}
        onPointerUp={(e) => {
          const from = touch.current;
          touch.current = null;
          if (!from) return;
          const dx = e.clientX - from.x;
          if (Math.abs(dx) > SWIPE && Math.abs(dx) > 2 * Math.abs(e.clientY - from.y)) go(dx < 0 ? 1 : -1);
        }}>
        <Shown key={v.key} v={v} as={as} zoom={zoom} setZoom={setZoom} onClose={onClose} />
        {i > 0 && <button className="viewer-nav prev" onClick={() => go(-1)} aria-label="Previous file"><ChevronLeftIcon width={22} height={22} /></button>}
        {i < files.length - 1 && <button className="viewer-nav next" onClick={() => go(1)} aria-label="Next file"><ChevronRightIcon width={22} height={22} /></button>}
      </div>
    </>
  );
}

function Shown({ v, as, zoom, setZoom, onClose }: { v: ViewedFile; as: ReturnType<typeof viewAs>; zoom: number; setZoom: (z: number) => void; onClose: () => void }) {
  const { file, rowId } = v;
  if (as === "image" || as === "large") {
    return <Picture file={file} path={refPath(file, { row: rowId, preview: as === "large" ? "large" : undefined })} zoom={zoom} setZoom={setZoom} rowId={rowId} onClose={onClose} />;
  }
  if (as === "pdf") return <Suspense fallback={<div className="viewer-note"><Spinner /></div>}><PdfView path={refPath(file, { row: rowId })} zoom={zoom} /></Suspense>;
  if (as === "text") return <TextFile file={file} rowId={rowId} />;
  if (as === "video" || as === "audio") return <Media file={file} rowId={rowId} as={as} />;
  return <Unshown file={file} rowId={rowId} />;
}

/** A click zooms in and back; zoomed in, it scrolls. */
function Picture({ file, path, zoom, setZoom, rowId, onClose }: {
  file: FileRef; path: string; zoom: number; setZoom: (z: number) => void; rowId?: string; onClose: () => void;
}) {
  const url = useFileUrl(path);
  const [natural, setNatural] = useState<[number, number] | null>(null);
  const [failed, setFailed] = useState(false);
  const [room, setRoom] = useState<[number, number] | null>(null);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const ro = new ResizeObserver(() => box.current && setRoom([box.current.clientWidth - 32, box.current.clientHeight - 32]));
    ro.observe(box.current!);
    return () => ro.disconnect();
  }, []);
  // Vectors may have no size of their own; small pictures show at theirs.
  const [w, h] = natural && natural[0] && natural[1] ? natural : [800, 600];
  const fit = room ? Math.min(1, room[0] / w, room[1] / h) : 0;
  if (failed || url === undefined) return <Unshown file={file} rowId={rowId} />;
  return (
    <div className="viewer-picture" ref={box} onClick={(e) => e.target === e.currentTarget && onClose()}>
      {!natural && <div className="viewer-note"><Spinner /></div>}
      {url && (
        <img src={url} alt={file.name} draggable={false} className={cx(zoom > 1 && "zoomed")}
          style={natural && fit ? { width: w * fit * zoom, height: h * fit * zoom } : { visibility: "hidden", position: "absolute" }}
          onLoad={(e) => setNatural([e.currentTarget.naturalWidth, e.currentTarget.naturalHeight])} onError={() => setFailed(true)}
          onClick={() => setZoom(zoom > 1 ? 1 : 2)} />
      )}
    </div>
  );
}

function TextFile({ file, rowId }: { file: FileRef; rowId?: string }) {
  const [text, setText] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const cut = file.size > TEXT_MAX;
  useEffect(() => {
    let gone = false;
    fetchBytes(refPath(file, { row: rowId }), cut ? { headers: { Range: `bytes=0-${TEXT_MAX - 1}` } } : {})
      .then((r) => r.text()).then((t) => { if (!gone) setText(t); }, () => { if (!gone) setFailed(true); });
    return () => { gone = true; };
  }, [file, rowId, cut]);
  if (failed) return <Unshown file={file} rowId={rowId} />;
  if (text === null) return <div className="viewer-note"><Spinner /></div>;
  return (
    <div className="viewer-text" tabIndex={0}>
      <pre>{text}</pre>
      {cut && <p className="hint">The first {formatBytes(TEXT_MAX)} of {formatBytes(file.size)}. Download the file for the rest.</p>}
    </div>
  );
}

function Media({ file, rowId, as }: { file: FileRef; rowId?: string; as: "video" | "audio" }) {
  const url = useFileUrl(refPath(file, { row: rowId }));
  const [failed, setFailed] = useState(false);
  if (failed || url === undefined) return <Unshown file={file} rowId={rowId} note="This browser can't play this file." />;
  if (!url) return <div className="viewer-note"><Spinner /></div>;
  return as === "video"
    ? <video className="viewer-video" src={url} controls autoPlay playsInline onError={() => setFailed(true)} />
    : <div className="viewer-unshown"><FileTypeTile file={file} /><audio src={url} controls autoPlay onError={() => setFailed(true)} /></div>;
}

function Unshown({ file, rowId, note = "This file can't be shown here." }: { file: FileRef; rowId?: string; note?: string }) {
  const toast = useToast();
  return (
    <div className="viewer-unshown">
      <span className="viewer-unshown-tile"><FileThumb file={file} rowId={rowId} fit /></span>
      <p>{note}</p>
      <button className="btn primary" onClick={() => downloadFile(file, rowId).catch((e) => toast.error("Couldn't download the file", e))}><DownloadIcon /> Download{file.size > 0 && ` · ${formatBytes(file.size)}`}</button>
    </div>
  );
}
