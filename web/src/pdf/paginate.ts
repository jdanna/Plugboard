/** Where a PDF's pages start, for content drawn as one tall sheet (notebooks, panes), and how a board's rows fill pages
 *  under repeated column headers. Pure, so they're tested (pdf.test.ts). Lengths are CSS pixels. */

export interface Span { top: number; bottom: number }

/** Page starts (the first is 0) for a sheet `total` tall and pages `pageH` tall: each page ends at the latest `candidate`
 *  that fits, skipping any that would cut through one of `blocks`; with none, it cuts at the page's end. */
export function pageStarts(total: number, pageH: number, candidates: number[], blocks: Span[]): number[] {
  const valid = [...new Set(candidates)].filter((y) => y > 0 && y < total && !blocks.some((b) => b.top < y - 0.5 && y + 0.5 < b.bottom))
    .sort((a, b) => a - b);
  const starts = [0];
  let s = 0;
  while (s + pageH < total) {
    const fits = valid.filter((y) => y > s + 1 && y <= s + pageH);
    s = fits.length ? fits[fits.length - 1] : s + pageH;
    starts.push(s);
  }
  return starts;
}

/** One group's rows on one page; `heading` when the group's title starts there. */
export interface Segment { section: number; heading: boolean; rows: number[] }

/** A board's rows on pages `pageH` tall. The first page starts below `headH` (the title); a group's title (`titleH`) stays
 *  with its first row; every table on a page repeats the column headers (`theadH`). A row taller than a page gets one. */
export function boardPages(sections: { rows: number[]; titled: boolean }[], rowH: number[], pageH: number,
  sizes: { headH: number; titleH: number; theadH: number }): Segment[][] {
  const pages: Segment[][] = [[]];
  let used = sizes.headH;
  sections.forEach((sec, si) => {
    let seg: Segment | null = null;
    sec.rows.forEach((r, i) => {
      const heading = i === 0 && sec.titled;
      const need = rowH[r] + (seg ? 0 : sizes.theadH) + (heading ? sizes.titleH : 0);
      const page = pages[pages.length - 1];
      if (used + need > pageH && page.length) {
        pages.push([]);
        used = 0;
        seg = null;
      }
      if (!seg) {
        seg = { section: si, heading, rows: [] };
        pages[pages.length - 1].push(seg);
        used += sizes.theadH + (heading ? sizes.titleH : 0);
      }
      seg.rows.push(r);
      used += rowH[r];
    });
  });
  return pages;
}
