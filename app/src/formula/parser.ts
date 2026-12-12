/** Lexer and Pratt parser (formula/lexer.py, parser.py). The AST is arrays:
 *  ["num", n] ["str", s] ["bool", b] ["null"] ["tok", name] ["call", NAME, args] ["bin", op, l, r] ["un", op, x] */
import { FormulaError } from "./values";

export type Node =
  | ["num", number]
  | ["str", string]
  | ["bool", boolean]
  | ["null"]
  | ["tok", string]
  | ["call", string, Node[]]
  | ["bin", string, Node, Node]
  | ["un", string, Node];

/** The longest formula text. A longer text is refused before it is read. */
export const MAX_FORMULA_LENGTH = 20_000;
/** The deepest nesting of parentheses, calls and unary operators. The parser calls itself for each level. */
export const MAX_NESTING = 200;
/** The deepest tree that a formula may have. A chain of operators (`1+1+1+…`) is not nesting for the parser, but each
 *  operator is one more level of the tree. The evaluator calls itself for each level (formula/evaluator.ts MAX_DEPTH). */
export const MAX_TREE_DEPTH = 500;

const OPERATORS = ["<=", ">=", "<>", "!=", "==", "&&", "||", "+", "-", "*", "/", "%", "^", "&", "=", "<", ">", "!"];

interface Token {
  kind: "NUM" | "STR" | "TOKEN" | "IDENT" | "OP" | "LPAREN" | "RPAREN" | "COMMA" | "EOF";
  value: string;
  pos: number;
}

const isDigit = (c: string) => c >= "0" && c <= "9";
const isSpace = (c: string) => /\s/.test(c);
const isAlpha = (c: string) => /\p{L}/u.test(c);
const isAlnum = (c: string) => /[\p{L}\p{N}]/u.test(c);

export function tokenize(src: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    if (isSpace(c)) {
      i++;
      continue;
    }
    if (c === "{") {
      const end = src.indexOf("}", i + 1);
      if (end === -1) throw new FormulaError(`Unclosed '{' at position ${i + 1}`);
      const name = src.slice(i + 1, end).trim();
      if (!name) throw new FormulaError(`Empty field token at position ${i + 1}`);
      tokens.push({ kind: "TOKEN", value: name, pos: i });
      i = end + 1;
      continue;
    }
    if (isDigit(c) || (c === "." && i + 1 < n && isDigit(src[i + 1]))) {
      let j = i;
      let seenDot = false;
      while (j < n && (isDigit(src[j]) || (src[j] === "." && !seenDot))) {
        seenDot = seenDot || src[j] === ".";
        j++;
      }
      if (j < n && "eE".includes(src[j]) && j + 1 < n && (isDigit(src[j + 1]) || "+-".includes(src[j + 1]))) {
        j += 2;
        while (j < n && isDigit(src[j])) j++;
      }
      tokens.push({ kind: "NUM", value: src.slice(i, j), pos: i });
      i = j;
      continue;
    }
    if (c === '"' || c === "'") {
      let j = i + 1;
      const buf: string[] = [];
      while (j < n && src[j] !== c) {
        if (src[j] === "\\" && j + 1 < n) {
          const nxt = src[j + 1];
          buf.push(nxt === "n" ? "\n" : nxt === "t" ? "\t" : nxt);
          j += 2;
          continue;
        }
        buf.push(src[j]);
        j++;
      }
      if (j >= n) throw new FormulaError(`Unclosed string at position ${i + 1}`);
      tokens.push({ kind: "STR", value: buf.join(""), pos: i });
      i = j + 1;
      continue;
    }
    if (isAlpha(c) || c === "_") {
      let j = i;
      while (j < n && (isAlnum(src[j]) || src[j] === "_" || src[j] === ".")) j++;
      tokens.push({ kind: "IDENT", value: src.slice(i, j), pos: i });
      i = j;
      continue;
    }
    if (c === "(") {
      tokens.push({ kind: "LPAREN", value: c, pos: i++ });
      continue;
    }
    if (c === ")") {
      tokens.push({ kind: "RPAREN", value: c, pos: i++ });
      continue;
    }
    if (c === "," || c === ";") {
      tokens.push({ kind: "COMMA", value: c, pos: i++ });
      continue;
    }
    const op = OPERATORS.find((o) => src.startsWith(o, i));
    if (!op) throw new FormulaError(`Unexpected character '${c}' at position ${i + 1}`);
    tokens.push({ kind: "OP", value: op, pos: i });
    i += op.length;
  }
  tokens.push({ kind: "EOF", value: "", pos: n });
  return tokens;
}

const BINARY_PRECEDENCE: Record<string, number> = {
  or: 1, "||": 1, and: 2, "&&": 2,
  "=": 4, "==": 4, "!=": 4, "<>": 4, "<": 4, ">": 4, "<=": 4, ">=": 4,
  "&": 5, "+": 6, "-": 6, "*": 7, "/": 7, "%": 7, "^": 9,
};
const RIGHT_ASSOC = new Set(["^"]);
const UNARY_PRECEDENCE = 8;

class Parser {
  tokens: Token[];
  i = 0;
  private depth = 0;
  constructor(src: string) {
    this.tokens = tokenize(src);
  }
  peek(): Token {
    return this.tokens[this.i];
  }
  next(): Token {
    return this.tokens[this.i++];
  }
  expect(kind: Token["kind"]): Token {
    const tok = this.next();
    if (tok.kind !== kind) throw new FormulaError(`Expected ${kind.toLowerCase()} at position ${tok.pos + 1}, got '${tok.value || "end"}'`);
    return tok;
  }
  parse(): Node {
    if (this.peek().kind === "EOF") return ["null"];
    const node = this.expr(0);
    if (this.peek().kind !== "EOF") {
      const tok = this.peek();
      throw new FormulaError(`Unexpected '${tok.value}' at position ${tok.pos + 1}`);
    }
    if (treeDepth(node) > MAX_TREE_DEPTH) throw new FormulaError("Formula is nested too deeply");
    return node;
  }
  binaryOp(tok: Token): string | null {
    if (tok.kind === "OP" && tok.value in BINARY_PRECEDENCE) return tok.value;
    if (tok.kind === "IDENT" && ["and", "or"].includes(tok.value.toLowerCase())) return tok.value.toLowerCase();
    return null;
  }
  expr(minPrec: number): Node {
    if (++this.depth > MAX_NESTING) throw new FormulaError("Formula is nested too deeply");
    const node = this.binary(minPrec);
    this.depth--;
    return node;
  }
  private binary(minPrec: number): Node {
    let left = this.unary();
    for (;;) {
      const op = this.binaryOp(this.peek());
      if (op === null) break;
      const prec = BINARY_PRECEDENCE[op];
      if (prec < minPrec) break;
      this.next();
      const right = this.expr(RIGHT_ASSOC.has(op) ? prec : prec + 1);
      left = ["bin", op, left, right];
    }
    return left;
  }
  unary(): Node {
    const tok = this.peek();
    if (tok.kind === "OP" && ["-", "+", "!"].includes(tok.value)) {
      this.next();
      return ["un", tok.value, this.expr(UNARY_PRECEDENCE)];
    }
    if (tok.kind === "IDENT" && tok.value.toLowerCase() === "not" && this.tokens[this.i + 1].kind !== "LPAREN") {
      this.next();
      return ["un", "!", this.expr(3)];
    }
    return this.primary();
  }
  primary(): Node {
    const tok = this.next();
    if (tok.kind === "NUM") return ["num", Number(tok.value)];
    if (tok.kind === "STR") return ["str", tok.value];
    if (tok.kind === "TOKEN") return ["tok", tok.value];
    if (tok.kind === "LPAREN") {
      const node = this.expr(0);
      this.expect("RPAREN");
      return node;
    }
    if (tok.kind === "IDENT") {
      const upper = tok.value.toUpperCase();
      if (this.peek().kind === "LPAREN") {
        this.next();
        const args: Node[] = [];
        if (this.peek().kind !== "RPAREN") {
          for (;;) {
            args.push(this.expr(0));
            if (this.peek().kind === "COMMA") {
              this.next();
              continue;
            }
            break;
          }
        }
        this.expect("RPAREN");
        return ["call", upper, args];
      }
      if (upper === "TRUE") return ["bool", true];
      if (upper === "FALSE") return ["bool", false];
      if (["NULL", "BLANK", "EMPTY"].includes(upper)) return ["null"];
      throw new FormulaError(`Unknown name '${tok.value}' at position ${tok.pos + 1}. Wrap field names in {braces}.`);
    }
    throw new FormulaError(`Unexpected '${tok.value || "end of formula"}' at position ${tok.pos + 1}`);
  }
}

const cache = new Map<string, Node>();

/** Parse (memoized: formulas are parsed for every row otherwise). */
export function parse(src: string): Node {
  src = src || "";
  if (src.length > MAX_FORMULA_LENGTH) throw new FormulaError(`Formula is too long (up to ${MAX_FORMULA_LENGTH.toLocaleString("en-US")} characters)`);
  let n = cache.get(src);
  if (!n) {
    n = new Parser(src).parse();
    if (cache.size > 2000) cache.clear();
    cache.set(src, n);
  }
  return n;
}

/** The children of a node, in order. */
function children(n: Node): Node[] {
  if (n[0] === "call") return n[2];
  if (n[0] === "bin") return [n[2], n[3]];
  if (n[0] === "un") return [n[2]];
  return [];
}

/** The levels of a tree (a single node has 1). Without recursion, so a deep tree cannot overflow the stack. */
function treeDepth(root: Node): number {
  let max = 0;
  const stack: [Node, number][] = [[root, 1]];
  while (stack.length) {
    const [n, d] = stack.pop()!;
    if (d > max) max = d;
    for (const c of children(n)) stack.push([c, d + 1]);
  }
  return max;
}

/** Visit every node, parents before children and children in order. Without recursion: a stored formula from before
 *  MAX_TREE_DEPTH, or a tree built by hand, cannot overflow the stack. */
function walk(root: Node, visit: (n: Node) => void): void {
  const stack: Node[] = [root];
  while (stack.length) {
    const n = stack.pop()!;
    visit(n);
    const kids = children(n);
    for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
  }
}

/** Names of all functions an AST calls. */
export function calledFunctions(node: Node): Set<string> {
  const out = new Set<string>();
  walk(node, (n) => {
    if (n[0] === "call") out.add(n[1]);
  });
  return out;
}

/** All `{token}` names referenced by an AST. */
export function referencedTokens(node: Node): Set<string> {
  const out = new Set<string>();
  walk(node, (n) => {
    if (n[0] === "tok") out.add(n[1]);
  });
  return out;
}
