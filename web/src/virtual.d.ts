/** Material Design Icons search index from vite.config.ts: one "name\taliases and tags" line per icon. */
declare module "virtual:mdi-index" {
  const index: string;
  export default index;
}

/** The folder pdf.js is served from (vite.config.ts). */
declare module "virtual:pdfjs" {
  const base: string;
  export default base;
}
