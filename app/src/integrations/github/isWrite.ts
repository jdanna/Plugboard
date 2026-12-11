/** Which GitHub requests can change something (a read-only connection refuses those; http.ts repeats only reads after
 *  a 5xx). GraphQL reads are POSTs too, so the body decides: a document whose operations are all queries is a read, and
 *  any `mutation` or `subscription` (or a body that cannot be read) is a write.
 *
 *  The framework's `isWrite(method, url)` gets no body today. Use: `isGithubWrite(method, url, body)` once the hook
 *  passes the request body (a JSON text or the object before it is sent). */
import { GRAPHQL_URL } from "./graphql";

/** The operation keywords at the top level of a GraphQL document: `query`, `mutation`, `subscription`, `fragment`, or
 *  `{` for a query written without the keyword. Strings, block strings and comments are skipped. */
function operations(doc: string): string[] {
  const out: string[] = [];
  let depth = 0;
  for (let i = 0; i < doc.length;) {
    const c = doc[i];
    if (c === "#") {
      while (i < doc.length && doc[i] !== "\n" && doc[i] !== "\r") i++;
    } else if (doc.startsWith('"""', i)) {
      const end = doc.indexOf('"""', i + 3);
      i = end < 0 ? doc.length : end + 3;
    } else if (c === '"') {
      for (i++; i < doc.length && doc[i] !== '"' && doc[i] !== "\n"; i++) if (doc[i] === "\\") i++;
      i++;
    } else if (c === "{") {
      if (depth === 0) out.push("{");
      depth++;
      i++;
    } else if (c === "}") {
      depth = Math.max(0, depth - 1);
      i++;
    } else if (depth === 0 && /[A-Za-z_]/.test(c)) {
      let j = i;
      while (j < doc.length && /[A-Za-z0-9_]/.test(doc[j])) j++;
      const word = doc.slice(i, j);
      if (["query", "mutation", "subscription", "fragment"].includes(word)) {
        out.push(word);
        // Skip to the selection set of this definition: its `{` is not a shorthand query.
        let k = j, parens = 0;
        while (k < doc.length && !(doc[k] === "{" && parens === 0)) {
          if (doc[k] === "(") parens++;
          else if (doc[k] === ")") parens--;
          k++;
        }
        if (k < doc.length) {
          depth = 1;
          k++;
        }
        i = k;
        continue;
      }
      i = j;
    } else {
      i++;
    }
  }
  return out;
}

/** Whether a GraphQL request body only reads: `{ query: "query … { … }" }` (or its JSON text), with no mutation or
 *  subscription in the document. A body that cannot be read counts as a write. */
export function isGraphqlRead(body: unknown): boolean {
  let b = body;
  if (typeof b === "string") {
    try {
      b = JSON.parse(b);
    } catch {
      return false;
    }
  }
  if (b instanceof Uint8Array) return isGraphqlRead(new TextDecoder().decode(b));
  const doc = b && typeof b === "object" && !Array.isArray(b) ? (b as Record<string, unknown>).query : undefined;
  if (typeof doc !== "string") return false;
  const ops = operations(doc.replace(/^﻿/, "")).filter((o) => o !== "fragment");
  return ops.length > 0 && ops.every((o) => o === "query" || o === "{");
}

/** `Provider.isWrite` for GitHub, with the body: GET, HEAD and OPTIONS read; a POST to the GraphQL endpoint reads when
 *  `isGraphqlRead`; every other request writes. */
export function isGithubWrite(method: string, url: string, body?: unknown): boolean {
  const m = method.toUpperCase();
  if (["GET", "HEAD", "OPTIONS"].includes(m)) return false;
  if (m === "POST" && url.split("?")[0] === GRAPHQL_URL) return !isGraphqlRead(body);
  return true;
}
