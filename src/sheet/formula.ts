import {
  a1, activeSheet, cellKey, colName, getCell, normalizeRange,
  type Sheet, type SheetCellStyle, type SheetRange, type SpreadsheetContent,
} from "./model";

export type SheetScalar = string | number | boolean | null;
export type SheetValue = SheetScalar | SheetScalar[];

export interface EvalContext {
  book: SpreadsheetContent;
  sheet: Sheet;
  resolveExternal?: (pageRef: string) => SpreadsheetContent | null;
  stack?: string[];
  memo?: Map<string, SheetValue>;
}

type Tok =
  | { t: "num"; v: number }
  | { t: "str"; v: string }
  | { t: "ident"; v: string }
  | { t: "ref"; row: number; col: number; sheet?: string; page?: string }
  | { t: "op"; v: string }
  | { t: "lp" } | { t: "rp" } | { t: "comma" } | { t: "colon" };

function isDigit(ch: string): boolean {
  return ch >= "0" && ch <= "9";
}

function isIdentStart(ch: string): boolean {
  return /[A-Za-z_]/.test(ch);
}

function readCellRef(src: string, pos: number): { row: number; col: number; end: number } | null {
  const m = /^\$?([A-Za-z]{1,3})\$?([0-9]+)/.exec(src.slice(pos));
  if (!m) return null;
  const end = pos + m[0].length;
  const next = src[end] ?? "";
  if (isIdentStart(next) || isDigit(next)) return null;
  let col = 0;
  const letters = m[1]!.toUpperCase();
  for (let i = 0; i < letters.length; i++) col = col * 26 + letters.charCodeAt(i) - 64;
  return { row: Number(m[2]) - 1, col: col - 1, end };
}

function readSheetCell(src: string, pos: number, page?: string, sheet?: string): { tok: Tok; end: number } | null {
  const cell = readCellRef(src, pos);
  if (!cell) return null;
  return { tok: { t: "ref", row: cell.row, col: cell.col, page, sheet }, end: cell.end };
}

function tokenize(src: string): Tok[] | string {
  const out: Tok[] = [];
  for (let i = 0; i < src.length;) {
    const ch = src[i]!;
    if (/\s/.test(ch)) { i++; continue; }
    if (ch === "\"") {
      let text = "";
      let j = i + 1;
      let closed = false;
      for (; j < src.length; j++) {
        if (src[j] === "\"") {
          if (src[j + 1] === "\"") { text += "\""; j++; }
          else { closed = true; break; }
        } else text += src[j];
      }
      if (!closed) return "#ERROR!";
      out.push({ t: "str", v: text });
      i = j + 1;
      continue;
    }
    if (src.startsWith("[[", i)) {
      const close = src.indexOf("]]", i + 2);
      if (close < 0) return "#ERROR!";
      const page = src.slice(i + 2, close).trim();
      let j = close + 2;
      if (src[j] === "!") {
        j++;
        let sheet: string | undefined;
        if (src[j] === "'") {
          const endQuote = src.indexOf("'", j + 1);
          if (endQuote > j) {
            sheet = src.slice(j + 1, endQuote).replace(/''/g, "'");
            j = endQuote + 1;
            if (src[j] === "!") j++;
          }
        } else {
          const m = /^[A-Za-z0-9_ .-]+?(?=!)/.exec(src.slice(j));
          if (m) {
            sheet = m[0].trim();
            j += m[0].length + 1;
          }
        }
        const ref = readSheetCell(src, j, page, sheet);
        if (ref) {
          out.push(ref.tok);
          i = ref.end;
          continue;
        }
      }
      out.push({ t: "str", v: `[[${page}]]` });
      i = j;
      continue;
    }
    if (ch === "'") {
      const endQuote = src.indexOf("'", i + 1);
      if (endQuote > i && src[endQuote + 1] === "!") {
        const sheet = src.slice(i + 1, endQuote).replace(/''/g, "'");
        const ref = readSheetCell(src, endQuote + 2, undefined, sheet);
        if (ref) {
          out.push(ref.tok);
          i = ref.end;
          continue;
        }
      }
    }
    if (isDigit(ch) || (ch === "." && isDigit(src[i + 1] ?? ""))) {
      let j = i;
      let dot = false;
      for (; j < src.length; j++) {
        if (isDigit(src[j]!)) continue;
        if (src[j] === "." && !dot) { dot = true; continue; }
        break;
      }
      if ((src[j] === "e" || src[j] === "E") && /[+-]?[0-9]/.test(src.slice(j + 1, j + 3))) {
        j++;
        if (src[j] === "+" || src[j] === "-") j++;
        for (; j < src.length && isDigit(src[j]!); j++) {}
      }
      out.push({ t: "num", v: Number(src.slice(i, j)) });
      i = j;
      continue;
    }
    if (isIdentStart(ch)) {
      let j = i;
      for (; j < src.length && /[A-Za-z0-9_.]/.test(src[j]!); j++) {}
      const word = src.slice(i, j);
      if (src[j] === "!") {
        const ref = readSheetCell(src, j + 1, undefined, word);
        if (ref) {
          out.push(ref.tok);
          i = ref.end;
          continue;
        }
      }
      const ref = readCellRef(src, i);
      if (ref && ref.end === j) {
        out.push({ t: "ref", row: ref.row, col: ref.col });
        i = j;
        continue;
      }
      out.push({ t: "ident", v: word });
      i = j;
      continue;
    }
    if (ch === "(") { out.push({ t: "lp" }); i++; continue; }
    if (ch === ")") { out.push({ t: "rp" }); i++; continue; }
    if (ch === ",") { out.push({ t: "comma" }); i++; continue; }
    if (ch === ":") { out.push({ t: "colon" }); i++; continue; }
    const two = src.slice(i, i + 2);
    if (["<=", ">=", "<>", "!="].includes(two)) { out.push({ t: "op", v: two === "!=" ? "<>" : two }); i += 2; continue; }
    if ("+-*/^&%=< >".includes(ch) && ch !== " ") { out.push({ t: "op", v: ch }); i++; continue; }
    return "#ERROR!";
  }
  return out;
}

interface RefValue {
  row: number;
  col: number;
  sheet?: string;
  page?: string;
}

type Ast =
  | { t: "num"; v: number }
  | { t: "str"; v: string }
  | { t: "bool"; v: boolean }
  | { t: "ref"; ref: RefValue }
  | { t: "range"; a: RefValue; b: RefValue }
  | { t: "call"; name: string; args: Ast[] }
  | { t: "unary"; op: string; x: Ast }
  | { t: "binary"; op: string; a: Ast; b: Ast }
  | { t: "percent"; x: Ast }
  | { t: "error" };

class Parser {
  pos = 0;
  constructor(private toks: Tok[]) {}

  peek(): Tok | undefined {
    return this.toks[this.pos];
  }

  take(): Tok | undefined {
    return this.toks[this.pos++];
  }

  parse(): Ast {
    const x = this.compare();
    return this.pos >= this.toks.length ? x : { t: "error" };
  }

  compare(): Ast {
    let x = this.concat();
    for (;;) {
      const t = this.peek();
      if (t?.t !== "op" || !["=", "<>", "<", ">", "<=", ">="].includes(t.v)) return x;
      this.take();
      x = { t: "binary", op: t.v, a: x, b: this.concat() };
    }
  }

  concat(): Ast {
    let x = this.additive();
    for (;;) {
      const t = this.peek();
      if (t?.t !== "op" || t.v !== "&") return x;
      this.take();
      x = { t: "binary", op: "&", a: x, b: this.additive() };
    }
  }

  additive(): Ast {
    let x = this.multiplicative();
    for (;;) {
      const t = this.peek();
      if (t?.t !== "op" || (t.v !== "+" && t.v !== "-")) return x;
      this.take();
      x = { t: "binary", op: t.v, a: x, b: this.multiplicative() };
    }
  }

  multiplicative(): Ast {
    let x = this.power();
    for (;;) {
      const t = this.peek();
      if (t?.t !== "op" || (t.v !== "*" && t.v !== "/")) return x;
      this.take();
      x = { t: "binary", op: t.v, a: x, b: this.power() };
    }
  }

  power(): Ast {
    const x = this.unary();
    const t = this.peek();
    if (t?.t !== "op" || t.v !== "^") return x;
    this.take();
    return { t: "binary", op: "^", a: x, b: this.power() };
  }

  unary(): Ast {
    const t = this.peek();
    if (t?.t === "op" && (t.v === "-" || t.v === "+")) {
      this.take();
      return { t: "unary", op: t.v, x: this.unary() };
    }
    return this.postfix();
  }

  postfix(): Ast {
    let x = this.primary();
    for (;;) {
      const t = this.peek();
      if (t?.t !== "op" || t.v !== "%") return x;
      this.take();
      x = { t: "percent", x };
    }
  }

  primary(): Ast {
    const t = this.take();
    if (!t) return { t: "error" };
    if (t.t === "num") return { t: "num", v: t.v };
    if (t.t === "str") return { t: "str", v: t.v };
    if (t.t === "ref") {
      const a: RefValue = { row: t.row, col: t.col, sheet: t.sheet, page: t.page };
      if (this.peek()?.t === "colon") {
        this.take();
        const end = this.take();
        if (end?.t === "ref") {
          return { t: "range", a, b: { row: end.row, col: end.col, sheet: end.sheet ?? a.sheet, page: end.page ?? a.page } };
        }
        return { t: "error" };
      }
      return { t: "ref", ref: a };
    }
    if (t.t === "ident") {
      const upper = t.v.toUpperCase();
      if (upper === "TRUE") return { t: "bool", v: true };
      if (upper === "FALSE") return { t: "bool", v: false };
      if (this.peek()?.t === "lp") {
        this.take();
        const args: Ast[] = [];
        if (this.peek()?.t !== "rp") {
          for (;;) {
            args.push(this.compare());
            if (this.peek()?.t !== "comma") break;
            this.take();
          }
        }
        if (this.peek()?.t === "rp") this.take();
        else return { t: "error" };
        return { t: "call", name: upper, args };
      }
      return { t: "error" };
    }
    if (t.t === "lp") {
      const x = this.compare();
      if (this.peek()?.t === "rp") this.take();
      else return { t: "error" };
      return x;
    }
    return { t: "error" };
  }
}

function flatten(value: SheetValue): SheetScalar[] {
  return Array.isArray(value) ? value : [value];
}

function scalar(value: SheetValue): SheetScalar {
  return Array.isArray(value) ? (value[0] ?? null) : value;
}

function numberValue(value: SheetValue): number {
  const v = scalar(value);
  if (typeof v === "number") return v;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return 0;
}

function textValue(value: SheetValue): string {
  const v = scalar(value);
  if (v == null) return "";
  if (typeof v === "boolean") return v ? "TRUE" : "FALSE";
  return String(v);
}

function boolValue(value: SheetValue): boolean {
  const v = scalar(value);
  if (typeof v === "boolean") return v;
  if (typeof v === "number") return v !== 0;
  if (typeof v === "string") {
    const s = v.trim().toUpperCase();
    if (s === "TRUE") return true;
    if (s === "FALSE" || s === "") return false;
  }
  return !!v;
}

function numericArgs(args: SheetValue[]): number[] {
  const out: number[] = [];
  args.forEach((arg) => {
    flatten(arg).forEach((v) => {
      if (typeof v === "number" && Number.isFinite(v)) out.push(v);
      else if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) out.push(Number(v));
      else if (typeof v === "boolean") out.push(v ? 1 : 0);
    });
  });
  return out;
}

function isSheetError(value: unknown): value is string {
  return typeof value === "string" && /^#(?:DIV\/0!|NAME\?|REF!|VALUE!|NUM!|N\/A|NULL!|ERROR!|CYCLE!)$/.test(value);
}

function errorValue(value: SheetValue): string | null {
  const v = scalar(value);
  return isSheetError(v) ? v : null;
}

function compareValues(a: SheetScalar, b: SheetScalar): number {
  if (typeof a === "number" && typeof b === "number") return a - b;
  if (typeof a === "boolean" || typeof b === "boolean") return Number(boolValue(a)) - Number(boolValue(b));
  return textValue(a).localeCompare(textValue(b), undefined, { numeric: true, sensitivity: "base" });
}

function resolveSheet(ctx: EvalContext, ref: RefValue): { book: SpreadsheetContent; sheet: Sheet } | null {
  if (ref.page) {
    const book = ctx.resolveExternal?.(ref.page) ?? null;
    if (!book) return null;
    const sheet = ref.sheet
      ? book.sheets.find(s => s.name.toLowerCase() === ref.sheet!.toLowerCase())
      : activeSheet(book);
    return sheet ? { book, sheet } : null;
  }
  if (ref.sheet) {
    const sheet = ctx.book.sheets.find(s => s.name.toLowerCase() === ref.sheet!.toLowerCase());
    return sheet ? { book: ctx.book, sheet } : null;
  }
  return { book: ctx.book, sheet: ctx.sheet };
}

function evaluateCellIn(ctx: EvalContext, target: { book: SpreadsheetContent; sheet: Sheet }, row: number, col: number): SheetValue {
  const key = `${target.book === ctx.book ? "" : "ext:"}${target.sheet.id}!${cellKey(row, col)}`;
  if (ctx.memo?.has(key)) return ctx.memo.get(key)!;
  const stack = ctx.stack ?? [];
  if (stack.includes(key)) return "#CYCLE!";
  const cell = getCell(target.sheet, row, col);
  const raw = cell?.v ?? "";
  let out: SheetValue = null;
  if (!raw.startsWith("=")) {
    out = parseLiteral(raw);
  } else {
    const toks = tokenize(raw.slice(1));
    if (typeof toks === "string") out = toks;
    else {
      const ast = new Parser(toks).parse();
      const nested: EvalContext = { ...ctx, book: target.book, sheet: target.sheet, stack: [...stack, key], memo: ctx.memo };
      out = evaluateAst(ast, nested);
    }
  }
  ctx.memo?.set(key, out);
  return out;
}

function evaluateRef(ref: RefValue, ctx: EvalContext): SheetValue {
  const target = resolveSheet(ctx, ref);
  if (!target) return "#REF!";
  return evaluateCellIn(ctx, target, ref.row, ref.col);
}

function evaluateRange(a: RefValue, b: RefValue, ctx: EvalContext): SheetValue {
  if ((a.page ?? "") !== (b.page ?? "") || (a.sheet ?? "") !== (b.sheet ?? "")) return "#REF!";
  const target = resolveSheet(ctx, a);
  if (!target) return "#REF!";
  const range = normalizeRange({ r0: a.row, c0: a.col, r1: b.row, c1: b.col });
  const out: SheetScalar[] = [];
  for (let row = range.r0; row <= range.r1; row++) {
    for (let col = range.c0; col <= range.c1; col++) {
      out.push(evaluateCellIn(ctx, target, row, col) as SheetScalar);
    }
  }
  return out;
}

function evaluateAst(ast: Ast, ctx: EvalContext): SheetValue {
  switch (ast.t) {
    case "num": return ast.v;
    case "str": return ast.v;
    case "bool": return ast.v;
    case "ref": return evaluateRef(ast.ref, ctx);
    case "range": return evaluateRange(ast.a, ast.b, ctx);
    case "error": return "#ERROR!";
    case "unary": {
      const n = numberValue(evaluateAst(ast.x, ctx));
      return ast.op === "-" ? -n : n;
    }
    case "percent": return numberValue(evaluateAst(ast.x, ctx)) / 100;
    case "binary": {
      const av = evaluateAst(ast.a, ctx);
      const bv = evaluateAst(ast.b, ctx);
      const err = errorValue(av) ?? errorValue(bv);
      if (err) return err;
      if (ast.op === "&") return textValue(av) + textValue(bv);
      if (["=", "<>", "<", ">", "<=", ">="].includes(ast.op)) {
        const cmp = compareValues(scalar(av), scalar(bv));
        if (ast.op === "=") return cmp === 0;
        if (ast.op === "<>") return cmp !== 0;
        if (ast.op === "<") return cmp < 0;
        if (ast.op === ">") return cmp > 0;
        if (ast.op === "<=") return cmp <= 0;
        return cmp >= 0;
      }
      const a = numberValue(av);
      const b = numberValue(bv);
      if (ast.op === "+") return a + b;
      if (ast.op === "-") return a - b;
      if (ast.op === "*") return a * b;
      if (ast.op === "/") return b === 0 ? "#DIV/0!" : a / b;
      if (ast.op === "^") return Math.pow(a, b);
      return "#ERROR!";
    }
    case "call": {
      if (ast.name === "IF") {
        const cond = evaluateAst(ast.args[0] ?? { t: "bool", v: false }, ctx);
        const err = errorValue(cond);
        if (err) return err;
        const branch = boolValue(cond) ? ast.args[1] : ast.args[2];
        return branch ? evaluateAst(branch, ctx) : boolValue(cond);
      }
      return callFunction(ast.name, ast.args.map(x => evaluateAst(x, ctx)), ctx);
    }
  }
}

function callFunction(name: string, args: SheetValue[], ctx: EvalContext): SheetValue {
  const nums = numericArgs(args);
  const first = args[0] ?? null;
  switch (name) {
    case "SUM": return nums.reduce((a, b) => a + b, 0);
    case "AVERAGE": return nums.length ? nums.reduce((a, b) => a + b, 0) / nums.length : "#DIV/0!";
    case "MIN": return nums.length ? Math.min(...nums) : 0;
    case "MAX": return nums.length ? Math.max(...nums) : 0;
    case "COUNT": return nums.length;
    case "COUNTA": return args.reduce<number>((n, arg) => n + flatten(arg).filter(v => v !== null && v !== "").length, 0);
    case "COUNTBLANK": return args.reduce<number>((n, arg) => n + flatten(arg).filter(v => v === null || v === "").length, 0);
    case "IF": return boolValue(first) ? (args[1] ?? true) : (args[2] ?? false);
    case "AND": return args.every(boolValue);
    case "OR": return args.some(boolValue);
    case "NOT": return !boolValue(first);
    case "ABS": return Math.abs(numberValue(first));
    case "ROUND": {
      const digits = numberValue(args[1] ?? 0);
      const m = Math.pow(10, digits);
      return Math.round(numberValue(first) * m) / m;
    }
    case "ROUNDUP": {
      const digits = numberValue(args[1] ?? 0);
      const m = Math.pow(10, digits);
      const n = numberValue(first);
      return (n < 0 ? -Math.ceil(-n * m) : Math.ceil(n * m)) / m;
    }
    case "ROUNDDOWN": {
      const digits = numberValue(args[1] ?? 0);
      const m = Math.pow(10, digits);
      return Math.trunc(numberValue(first) * m) / m;
    }
    case "FLOOR": return Math.floor(numberValue(first));
    case "CEILING": case "CEIL": return Math.ceil(numberValue(first));
    case "SQRT": return Math.sqrt(numberValue(first));
    case "POWER": return Math.pow(numberValue(first), numberValue(args[1] ?? 0));
    case "MOD": {
      const b = numberValue(args[1] ?? 0);
      return b === 0 ? "#DIV/0!" : numberValue(first) % b;
    }
    case "MEDIAN": {
      if (!nums.length) return "#DIV/0!";
      const sorted = [...nums].sort((a, b) => a - b);
      const mid = Math.floor(sorted.length / 2);
      return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
    }
    case "STDEV": case "STDEVP": case "STDEV.P": {
      if (nums.length < 2) return "#DIV/0!";
      const mean = nums.reduce((a, b) => a + b, 0) / nums.length;
      return Math.sqrt(nums.reduce((a, b) => a + (b - mean) * (b - mean), 0) / nums.length);
    }
    case "VAR": case "VARP": case "VAR.P": {
      if (nums.length < 2) return "#DIV/0!";
      const mean = nums.reduce((a, b) => a + b, 0) / nums.length;
      return nums.reduce((a, b) => a + (b - mean) * (b - mean), 0) / nums.length;
    }
    case "CONCAT": case "CONCATENATE": return args.map(textValue).join("");
    case "TEXTJOIN": {
      const delim = textValue(first);
      const skipEmpty = boolValue(args[1] ?? true);
      return args.slice(2).flatMap(flatten).map(v => v == null ? "" : String(v)).filter(v => v !== "" || !skipEmpty).join(delim);
    }
    case "LEN": return textValue(first).length;
    case "LOWER": return textValue(first).toLowerCase();
    case "UPPER": return textValue(first).toUpperCase();
    case "TRIM": return textValue(first).trim().replace(/\s+/g, " ");
    case "LEFT": return textValue(first).slice(0, Math.max(0, numberValue(args[1] ?? 1)));
    case "RIGHT": {
      const text = textValue(first);
      return text.slice(Math.max(0, text.length - Math.max(0, numberValue(args[1] ?? 1))));
    }
    case "MID": {
      const text = textValue(first);
      const start = Math.max(1, numberValue(args[1] ?? 1)) - 1;
      return text.slice(start, start + Math.max(0, numberValue(args[2] ?? 1)));
    }
    case "ISNUMBER": return typeof scalar(first) === "number";
    case "ISTEXT": return typeof scalar(first) === "string";
    case "ISBLANK": return scalar(first) == null || scalar(first) === "";
    case "ROW": return null;
    case "COLUMN": return null;
    default:
      void ctx;
      return "#NAME?";
  }
}

export function parseLiteral(raw: string): SheetScalar {
  if (raw === "") return null;
  if (/^true$/i.test(raw)) return true;
  if (/^false$/i.test(raw)) return false;
  if (/^-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(raw.trim())) return Number(raw);
  if (/^-?(?:\d+\.?\d*|\.\d+)%$/.test(raw.trim())) return Number(raw.trim().slice(0, -1)) / 100;
  return raw;
}

export function evaluateCell(ctx: EvalContext, row: number, col: number): SheetValue {
  const memo = ctx.memo ?? new Map<string, SheetValue>();
  const nested: EvalContext = { ...ctx, memo, stack: ctx.stack ?? [] };
  return evaluateCellIn(nested, { book: ctx.book, sheet: ctx.sheet }, row, col);
}

export function evaluateRangeValues(ctx: EvalContext, range: SheetRange): SheetScalar[][] {
  const r = normalizeRange(range);
  const memo = new Map<string, SheetValue>();
  const out: SheetScalar[][] = [];
  for (let row = r.r0; row <= r.r1; row++) {
    const line: SheetScalar[] = [];
    for (let col = r.c0; col <= r.c1; col++) {
      const v = evaluateCell({ ...ctx, memo }, row, col);
      line.push(scalar(v));
    }
    out.push(line);
  }
  return out;
}

export function scalarDisplay(value: SheetValue): string {
  const v = scalar(value);
  if (v == null) return "";
  if (typeof v === "boolean") return v ? "TRUE" : "FALSE";
  if (typeof v === "number") {
    if (!Number.isFinite(v)) return "#NUM!";
    const rounded = Math.round(v * 1e10) / 1e10;
    return String(rounded);
  }
  return v;
}

export function formatCellDisplay(value: SheetValue, style?: SheetCellStyle): string {
  const v = scalar(value);
  if (v == null) return "";
  if (isSheetError(v)) return v;
  const format = style?.format ?? "auto";
  if (format === "text") return scalarDisplay(value);
  if (typeof v === "number") {
    if (format === "currency") {
      return new Intl.NumberFormat(undefined, { style: "currency", currency: "USD", maximumFractionDigits: 2 }).format(v);
    }
    if (format === "percent") {
      return new Intl.NumberFormat(undefined, { style: "percent", maximumFractionDigits: 2 }).format(v);
    }
    if (format === "number") {
      return new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format(v);
    }
    if (format === "date") {
      const date = new Date(Math.round((v - 25569) * 86400 * 1000));
      return Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 10) : scalarDisplay(value);
    }
  }
  return scalarDisplay(value);
}

export function referenceLabel(row: number, col: number): string {
  return a1(row, col);
}

export function columnLabel(col: number): string {
  return colName(col);
}
