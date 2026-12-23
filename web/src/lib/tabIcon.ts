/** Show `url` as the browser tab's icon. index.html has two icon links (the ICO and the SVG) and a browser picks the
 *  one it likes best, so all of them leave the head while the custom icon shows. Returns the function that puts
 *  index.html's links back. The apple-touch-icon is not an `icon` link and stays. */
export function setTabIcon(url: string): () => void {
  const head = document.head;
  const before = [...head.querySelectorAll<HTMLLinkElement>("link[rel~='icon']")];
  const link = document.createElement("link");
  link.rel = "icon";
  link.href = url;
  head.insertBefore(link, before[0] ?? null);
  for (const l of before) l.remove();
  return () => {
    if (link.parentNode) for (const l of before) link.parentNode.insertBefore(l, link);
    else head.append(...before);
    link.remove();
  };
}
