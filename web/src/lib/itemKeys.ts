/** Item keys of connected services (GitHub: `WEB-120`; app/src/integrations/github/keys.ts). The item view's "Copy key"
 *  and "Copy branch name" use them. The board's detail names the prefixes (`item_keys`). Same rule as the server:
 *  shared-cases/github-branch-names.json holds the cases. */

/** The longest branch name `branchName` gives. */
export const BRANCH_MAX = 60;

/** An item's key: `WEB-120`. */
export function itemKey(prefix: string, number: number): string {
  return `${String(prefix).toUpperCase()}-${Math.trunc(number)}`;
}

function slug(text: string): string {
  return String(text ?? "").normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase()
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

/** The branch name for an item: `web-120-fix-the-login`. At most BRANCH_MAX characters, cut at a `-` when the name is
 *  long; the key part always stays whole. */
export function branchName(prefix: string, number: number, itemName: string): string {
  const head = `${String(prefix).toLowerCase()}-${Math.trunc(number)}`;
  const tail = slug(itemName);
  if (!tail) return head;
  const full = `${head}-${tail}`;
  if (full.length <= BRANCH_MAX) return full;
  let out = full.slice(0, BRANCH_MAX);
  const cut = out.lastIndexOf("-");
  if (full[BRANCH_MAX] !== "-" && cut > head.length) out = out.slice(0, cut); // do not end inside a word
  return out.replace(/-+$/, "");
}
