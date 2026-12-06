/** Token templates for automations: "Hi {Owner}, {Name} is now {Status}" (formula/template.py).
 *  `{= expression}` evaluates an inline formula. `{Token+N}`/`{Token-N}` is a date token N days on. `{@Owner}` mentions the
 *  people a column names. `{{user:<id>}}` and the other double-brace references stay as written. */
import { evaluate } from "./evaluator";
import { parse, referencedTokens, tokenize } from "./parser";
import { FormulaError, toText } from "./values";

/** A comment mention or notebook reference: text, not a token. */
const REFERENCE = /\{\{[a-z]+:[A-Za-z0-9_-]{1,64}\}\}/y;

type Chunk = [literal: string, token: string | null, isExpr: boolean, start: number, end: number];

/** (literal, token|null, isExpression, start, end) chunks. `{Name}` is a token when the braces contain no other braces,
 *  quotes or newlines; `{= …}` is an inline formula whose braces may nest. Anything else (e.g. JSON) is literal. */
function* scan(template: string): Generator<Chunk> {
  let i = 0;
  const n = template.length;
  let buf: string[] = [];
  while (i < n) {
    const c = template[i];
    if (c === "\\" && i + 1 < n && "{}".includes(template[i + 1])) {
      buf.push(template[i + 1]);
      i += 2;
      continue;
    }
    if (c === "{") {
      REFERENCE.lastIndex = i;
      const ref = REFERENCE.exec(template);
      if (ref) {
        buf.push(ref[0]);
        i = REFERENCE.lastIndex;
        continue;
      }
      const rest = template.slice(i + 1).trimStart();
      if (rest.startsWith("=")) {
        let depth = 1;
        let j = i + 1;
        while (j < n && depth) {
          if (template[j] === "{") depth++;
          else if (template[j] === "}") depth--;
          j++;
        }
        if (!depth) {
          yield [buf.join(""), template.slice(i + 1, j - 1).trim(), true, i, j];
          buf = [];
          i = j;
          continue;
        }
      } else {
        const close = template.indexOf("}", i + 1);
        const inner = close !== -1 ? template.slice(i + 1, close) : "";
        // Quotes mean JSON or code, not a token; a mention's name may hold an apostrophe ({@Joey D'Anna}).
        const quotes = inner.trimStart().startsWith("@") ? '{"\n' : "{\"'\n";
        if (close !== -1 && inner.trim() && ![...quotes].some((ch) => inner.includes(ch))) {
          yield [buf.join(""), inner.trim(), false, i, close + 1];
          buf = [];
          i = close + 1;
          continue;
        }
      }
    }
    buf.push(c);
    i++;
  }
  yield [buf.join(""), null, false, n, n];
}

const OFFSET = /^(.*?\S)\s*([+-])\s*(\d{1,4})$/s;

/** [base token, days] for `Token+N` / `Token - N` (up to 9999 days), else null. */
export function splitOffset(token: string): [string, number] | null {
  const m = OFFSET.exec(token.trim());
  if (!m) return null;
  return [m[1], Number(m[3]) * (m[2] === "-" ? -1 : 1)];
}

export function templateTokens(template: string): Set<string> {
  const out = new Set<string>();
  for (const [, tok, isExpr] of scan(template || "")) {
    if (tok === null) continue;
    if (isExpr) {
      try {
        for (const t of referencedTokens(parse(tok.slice(1)))) out.add(t);
      } catch (e) {
        if (!(e instanceof FormulaError)) throw e;
      }
    } else out.add(tok);
  }
  return out;
}

/** The template with each `{token}`, and each in a `{= …}` formula, replaced by `change(token)` (null keeps it). */
export function rewriteTokens(template: string, change: (t: string) => string | null): string {
  template = template || "";
  const out: string[] = [];
  let last = 0;
  for (const [, tok, isExpr, start, end] of scan(template)) {
    if (tok === null) continue;
    let newSrc: string;
    if (isExpr) {
      const src = template.slice(start, end);
      const parts: string[] = [];
      let at = 0;
      const eq = src.indexOf("=") + 1;
      let found;
      try {
        found = tokenize(src.slice(eq, -1)).filter((t) => t.kind === "TOKEN");
      } catch (e) {
        if (e instanceof FormulaError) continue;
        throw e;
      }
      for (const t of found) {
        const nw = change(t.value);
        if (nw !== null) {
          parts.push(src.slice(at, eq + t.pos), `{${nw}}`);
          at = src.indexOf("}", eq + t.pos) + 1;
        }
      }
      newSrc = parts.join("") + src.slice(at);
    } else {
      const nw = change(tok);
      if (nw === null) continue;
      newSrc = `{${nw}}`;
    }
    out.push(template.slice(last, start), newSrc);
    last = end;
  }
  out.push(template.slice(last));
  return out.join("");
}

/** Render a template. `text(token)` returns display text for a token (falls back to toText(resolve(token))). `escape`
 *  is applied to every substituted value. */
export function renderTemplate(template: string, resolve: (t: string) => unknown,
  opts: { text?: (t: string) => string; escape?: (s: string) => string } = {}): string {
  if (!template) return "";
  const out: string[] = [];
  for (const [literal, tok, isExpr] of scan(template)) {
    out.push(literal);
    if (tok === null) continue;
    let value: string;
    try {
      value = isExpr ? toText(evaluate(tok.slice(1), resolve)) : opts.text ? opts.text(tok) : toText(resolve(tok));
    } catch (e) {
      if (!(e instanceof FormulaError)) throw e;
      value = `#ERROR(${e.message})`;
    }
    out.push(opts.escape ? opts.escape(value) : value);
  }
  return out.join("");
}
