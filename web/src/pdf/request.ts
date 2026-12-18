/** Asking for a PDF export from anywhere (the Export page, the ⋯ menus of boards, notebooks and panes, the long text
 *  editor's ⋯ menu). Light: the shell imports it; the code that makes PDFs (PdfMaker.tsx) loads when the first is asked
 *  for, mounted once by AppShell, which makes them one at a time and downloads each. */
import { useSyncExternalStore } from "react";
import type { PageKind } from "../layout/pageTypes";
import type { BoardSelection } from "../pages/exportOptions";

/** A page. `selection`: a board's items and columns (a view, or chosen ones); ignored for notebooks and panes. */
export interface PagePdf { kind: PageKind; id: string; name: string; selection?: BoardSelection }
/** A long text cell's Markdown as the editor holds it (saved or not). `name` names the file; `title` heads the document
 *  (the item's name) and `subtitle` names the column. */
export interface LongTextPdf { kind: "long_text"; name: string; title: string; subtitle?: string; text: string; workspaceId: string }
export type PdfJob = PagePdf | LongTextPdf;

/** `key` tells requests apart (the same page twice is two PDFs). */
export type QueuedPdf = PdfJob & { key: number };

let queue: QueuedPdf[] = [];
let next = 0;
const listeners = new Set<() => void>();
const set = (v: QueuedPdf[]) => { queue = v; listeners.forEach((l) => l()); };

export const exportPdf = (job: PdfJob) => set([...queue, { ...job, key: ++next }]);
/** The one being made has finished (or failed). */
export const pdfDone = () => set(queue.slice(1));
const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };
const snapshot = () => queue;

/** The PDFs asked for, the one being made first. */
export const usePdfQueue = () => useSyncExternalStore(subscribe, snapshot);
