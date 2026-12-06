/** A minimal square cropper for profile pictures and workspace icons: drag to position, slider or wheel to zoom. Images with
 *  transparency (logos) can also zoom out past filling the square, down to half of fitting whole, the rest left clear. */
import { useEffect, useRef, useState } from "react";
import { cx } from "../../lib/util";
import { Modal } from "./primitives";

const VIEW = 280; // crop area on screen, px
const OUT = 512;  // exported image size, px
const MAX_ZOOM = 4;
/** Transparent images zoom out to this share of fitting whole. */
const MIN_FIT = 0.5;

export function ImageCropDialog({ file, round, title = "Crop picture", onCancel, onDone }: {
  file: File | null; round?: boolean; title?: string; onCancel: () => void; onDone: (image: File) => void;
}) {
  const [img, setImg] = useState<HTMLImageElement | null>(null);
  const [zoom, setZoom] = useState(1);
  // Zoom 1 fills the square; transparent images may go below, to MIN_FIT of fitting whole.
  const [minZoom, setMinZoom] = useState(1);
  const [pos, setPos] = useState({ x: 0, y: 0 });
  const drag = useRef<{ px: number; py: number; x: number; y: number } | null>(null);

  useEffect(() => {
    setImg(null);
    if (!file) return;
    const url = URL.createObjectURL(file);
    const el = new Image();
    el.onload = () => {
      const clear = hasTransparency(el);
      const fit = contain(el) / cover(el);
      // A transparent image (a logo) starts whole; others start filling the square, as before.
      const z = clear ? fit : 1;
      const s = cover(el) * z;
      setImg(el);
      setMinZoom(clear ? fit * MIN_FIT : 1);
      setZoom(z);
      setPos({ x: (VIEW - el.naturalWidth * s) / 2, y: (VIEW - el.naturalHeight * s) / 2 });
    };
    el.src = url;
    return () => URL.revokeObjectURL(url);
  }, [file]);

  const scale = img ? cover(img) * zoom : 1;
  // Keep the image covering the crop area along each side it's bigger than, and inside it along each it's smaller than.
  const clamp = (p: { x: number; y: number }, s = scale) => {
    if (!img) return p;
    const span = (at: number, size: number) => Math.min(Math.max(0, VIEW - size), Math.max(Math.min(0, VIEW - size), at));
    return { x: span(p.x, img.naturalWidth * s), y: span(p.y, img.naturalHeight * s) };
  };
  const setZoomAround = (z: number) => {
    if (!img) return;
    const next = Math.max(minZoom, Math.min(MAX_ZOOM, z));
    const ratio = (cover(img) * next) / scale;
    const c = VIEW / 2;
    setPos(clamp({ x: c - (c - pos.x) * ratio, y: c - (c - pos.y) * ratio }, cover(img) * next));
    setZoom(next);
  };

  const save = () => {
    if (!img || !file) return;
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = OUT;
    const g = canvas.getContext("2d");
    if (!g) return;
    g.imageSmoothingQuality = "high";
    // Placed as shown (the canvas starts clear, so a zoomed-out image keeps its transparent margin).
    const k = OUT / VIEW;
    g.drawImage(img, pos.x * k, pos.y * k, img.naturalWidth * scale * k, img.naturalHeight * scale * k);
    canvas.toBlob((blob) => {
      if (blob) onDone(new File([blob], file.name.replace(/\.\w+$/, "") + ".png", { type: "image/png" }));
    }, "image/png");
  };

  return (
    <Modal open={!!file} onOpenChange={(o) => !o && onCancel()} title={title} description="Drag to position, zoom to fit."
      footer={<>
        <button className="btn ghost" onClick={onCancel}>Cancel</button>
        <button className="btn primary" disabled={!img} onClick={save}>Save</button>
      </>}>
      <div className="crop-wrap">
        <div className={cx("crop-view", round && "round", minZoom < 1 && "clear")} style={{ width: VIEW, height: VIEW }}
          onPointerDown={(e) => {
            e.currentTarget.setPointerCapture(e.pointerId);
            drag.current = { px: e.clientX, py: e.clientY, ...pos };
          }}
          onPointerMove={(e) => {
            const d = drag.current;
            if (d) setPos(clamp({ x: d.x + e.clientX - d.px, y: d.y + e.clientY - d.py }));
          }}
          onPointerUp={() => { drag.current = null; }}
          onWheel={(e) => setZoomAround(zoom * (e.deltaY < 0 ? 1.08 : 1 / 1.08))}>
          {img && (
            <img src={img.src} alt="" draggable={false}
              style={{ width: img.naturalWidth * scale, height: img.naturalHeight * scale, transform: `translate(${pos.x}px, ${pos.y}px)` }} />
          )}
        </div>
        <input type="range" className="crop-zoom" min={minZoom} max={MAX_ZOOM} step={0.01} value={zoom} aria-label="Zoom"
          onChange={(e) => setZoomAround(Number(e.target.value))} />
      </div>
    </Modal>
  );
}

function cover(img: HTMLImageElement): number {
  return Math.max(VIEW / img.naturalWidth, VIEW / img.naturalHeight);
}

function contain(img: HTMLImageElement): number {
  return Math.min(VIEW / img.naturalWidth, VIEW / img.naturalHeight);
}

/** Whether any pixel is less than opaque (checked on a copy at most 256px across). */
function hasTransparency(img: HTMLImageElement): boolean {
  const k = Math.min(1, 256 / Math.max(img.naturalWidth, img.naturalHeight));
  const w = Math.max(1, Math.round(img.naturalWidth * k)), h = Math.max(1, Math.round(img.naturalHeight * k));
  const g = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
  if (!g) return false;
  g.canvas.width = w;
  g.canvas.height = h;
  g.drawImage(img, 0, 0, w, h);
  const data = g.getImageData(0, 0, w, h).data;
  for (let i = 3; i < data.length; i += 4) if (data[i] < 255) return true;
  return false;
}
