import type { AlignmentMode, DerivedSeriesSpec, Sample } from '@panodash/widget-sdk';
import { alignSeries, DEFAULT_CARRY_ALIGNMENT } from './align';
import type { Point } from './series';

/**
 * CSP-safe expression parser and time-series evaluator (zero eval / Function).
 * Supports arithmetic (+, -, *, /, unary -), parentheses, point-wise functions
 * (sum, avg, min, max, abs, round, clamp, pctDiff), and rolling window series
 * functions (delta, rollingAvg, rollingSum, index100).
 */

export class ExpressionSyntaxError extends Error {
  constructor(
    message: string,
    readonly position: number,
  ) {
    super(message);
    this.name = 'ExpressionSyntaxError';
  }
}

export type ExprNode =
  | { type: 'number'; value: number }
  | { type: 'string'; value: string }
  | { type: 'ident'; name: string }
  | { type: 'unary'; op: '-'; arg: ExprNode }
  | { type: 'binary'; op: '+' | '-' | '*' | '/'; left: ExprNode; right: ExprNode }
  | { type: 'call'; name: string; args: ExprNode[] };

type Token =
  | { kind: 'number'; value: number; pos: number }
  | { kind: 'string'; value: string; pos: number }
  | { kind: 'ident'; value: string; pos: number }
  | { kind: 'op'; value: '+' | '-' | '*' | '/'; pos: number }
  | { kind: 'lparen' | 'rparen' | 'comma'; pos: number }
  | { kind: 'eof'; pos: number };

const KNOWN_FUNCTIONS = new Set([
  'sum',
  'avg',
  'min',
  'max',
  'abs',
  'round',
  'clamp',
  'pctDiff',
  'delta',
  'rollingAvg',
  'rollingSum',
  'index100',
]);

export interface FormulaPreset {
  id: string;
  label: string;
  expression: string;
  minSources: number;
  description: string;
}

export const FORMULA_PRESETS: FormulaPreset[] = [
  {
    id: 'diff',
    label: 'A − B (Difference)',
    expression: 'a - b',
    minSources: 2,
    description: 'Subtract source B from source A over time.',
  },
  {
    id: 'sum',
    label: 'A + B (Total)',
    expression: 'a + b',
    minSources: 2,
    description: 'Combine two sources into one total series.',
  },
  {
    id: 'ratio',
    label: 'A ÷ B (Ratio)',
    expression: 'a / b',
    minSources: 2,
    description: 'Ratio of source A to source B.',
  },
  {
    id: 'pct-diff',
    label: '% Difference (A vs B)',
    expression: 'pctDiff(a, b)',
    minSources: 2,
    description: 'Percentage difference of A relative to B.',
  },
  {
    id: 'diff-7d-avg',
    label: '7-day average of (A − B)',
    expression: "rollingAvg(a - b, '7d')",
    minSources: 2,
    description: 'Smoothed 7-day rolling spread between A and B.',
  },
  {
    id: 'daily-change',
    label: '24h change in A',
    expression: "delta(a, '24h')",
    minSources: 1,
    description: 'Change in source A over the trailing 24 hours.',
  },
  {
    id: 'weekly-avg',
    label: '7-day average of A',
    expression: "rollingAvg(a, '7d')",
    minSources: 1,
    description: 'Trailing 7-day moving average of source A.',
  },
  {
    id: 'indexed-spread',
    label: 'Indexed spread (A vs B, base 100)',
    expression: 'index100(a) - index100(b)',
    minSources: 2,
    description: 'Compare relative growth of two metrics with different units.',
  },
];

function tokenize(input: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;

  while (i < input.length) {
    const ch = input[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === '(') {
      tokens.push({ kind: 'lparen', pos: i++ });
      continue;
    }
    if (ch === ')') {
      tokens.push({ kind: 'rparen', pos: i++ });
      continue;
    }
    if (ch === ',') {
      tokens.push({ kind: 'comma', pos: i++ });
      continue;
    }
    if (ch === '+' || ch === '-' || ch === '*' || ch === '/') {
      tokens.push({ kind: 'op', value: ch, pos: i++ });
      continue;
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      const start = i++;
      let value = '';
      while (i < input.length && input[i] !== quote) {
        value += input[i++];
      }
      if (i >= input.length) {
        throw new ExpressionSyntaxError('Unterminated string literal', start);
      }
      i += 1;
      tokens.push({ kind: 'string', value, pos: start });
      continue;
    }
    if (/[0-9.]/.test(ch)) {
      const start = i;
      let sawDot = false;
      while (i < input.length && (/[0-9]/.test(input[i]) || (!sawDot && input[i] === '.'))) {
        if (input[i] === '.') sawDot = true;
        i += 1;
      }
      const raw = input.slice(start, i);
      const value = Number(raw);
      if (!Number.isFinite(value)) {
        throw new ExpressionSyntaxError(`Invalid number '${raw}'`, start);
      }
      tokens.push({ kind: 'number', value, pos: start });
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      const start = i;
      while (i < input.length && /[A-Za-z0-9_]/.test(input[i])) i += 1;
      tokens.push({ kind: 'ident', value: input.slice(start, i), pos: start });
      continue;
    }
    throw new ExpressionSyntaxError(`Unexpected character '${ch}'`, i);
  }

  tokens.push({ kind: 'eof', pos: input.length });
  return tokens;
}

export function parseExpression(input: string): ExprNode {
  const trimmed = input.trim();
  if (!trimmed) throw new ExpressionSyntaxError('Expression cannot be empty', 0);
  const tokens = tokenize(trimmed);
  let pos = 0;

  const peek = () => tokens[pos];
  const next = () => tokens[pos++];

  function parseAddSub(): ExprNode {
    let left = parseMulDiv();
    while (true) {
      const tok = peek();
      if (tok.kind !== 'op' || (tok.value !== '+' && tok.value !== '-')) break;
      next();
      const right = parseMulDiv();
      left = { type: 'binary', op: tok.value, left, right };
    }
    return left;
  }

  function parseMulDiv(): ExprNode {
    let left = parseUnary();
    while (true) {
      const tok = peek();
      if (tok.kind !== 'op' || (tok.value !== '*' && tok.value !== '/')) break;
      next();
      const right = parseUnary();
      left = { type: 'binary', op: tok.value, left, right };
    }
    return left;
  }

  function parseUnary(): ExprNode {
    const tok = peek();
    if (tok.kind === 'op' && tok.value === '-') {
      next();
      return { type: 'unary', op: '-', arg: parseUnary() };
    }
    if (tok.kind === 'op' && tok.value === '+') {
      next();
      return parseUnary();
    }
    return parsePrimary();
  }

  function parsePrimary(): ExprNode {
    const tok = peek();
    if (tok.kind === 'number') {
      next();
      return { type: 'number', value: tok.value };
    }
    if (tok.kind === 'string') {
      next();
      return { type: 'string', value: tok.value };
    }
    if (tok.kind === 'ident') {
      next();
      if (peek().kind === 'lparen') {
        next();
        const args: ExprNode[] = [];
        if (peek().kind !== 'rparen') {
          args.push(parseAddSub());
          while (peek().kind === 'comma') {
            next();
            args.push(parseAddSub());
          }
        }
        if (peek().kind !== 'rparen') {
          throw new ExpressionSyntaxError(`Expected ')' after arguments to ${tok.value}`, peek().pos);
        }
        next();
        return { type: 'call', name: tok.value, args };
      }
      return { type: 'ident', name: tok.value };
    }
    if (tok.kind === 'lparen') {
      next();
      const inner = parseAddSub();
      if (peek().kind !== 'rparen') {
        throw new ExpressionSyntaxError("Expected closing ')'", peek().pos);
      }
      next();
      return inner;
    }
    throw new ExpressionSyntaxError('Expected a number, source alias, or expression', tok.pos);
  }

  const ast = parseAddSub();
  if (peek().kind !== 'eof') {
    throw new ExpressionSyntaxError('Unexpected trailing input', peek().pos);
  }
  return ast;
}

/** Parse window duration strings like '1h', '24h', '7d', '30d', '1w'. */
export function parseDurationMs(spec: string): number | null {
  const match = /^(\d+(?:\.\d+)?)\s*(m|h|d|w)$/i.exec(spec.trim());
  if (!match) return null;
  const amount = Number(match[1]);
  if (!Number.isFinite(amount) || amount <= 0) return null;
  const unit = match[2].toLowerCase();
  const mult =
    unit === 'm'
      ? 60_000
      : unit === 'h'
        ? 3_600_000
        : unit === 'd'
          ? 86_400_000
          : 7 * 86_400_000;
  return amount * mult;
}

export function validateExpression(
  input: string,
  allowedAliases: string[],
): { valid: true; aliases: string[] } | { valid: false; error: string } {
  let ast: ExprNode;
  try {
    ast = parseExpression(input);
  } catch (err) {
    return { valid: false, error: err instanceof Error ? err.message : String(err) };
  }

  const allowed = new Set(allowedAliases);
  const used = new Set<string>();

  function walk(node: ExprNode): string | null {
    switch (node.type) {
      case 'number':
      case 'string':
        return null;
      case 'ident':
        if (!allowed.has(node.name)) {
          return `Unknown source alias '${node.name}' (available: ${allowedAliases.join(', ') || 'none'})`;
        }
        used.add(node.name);
        return null;
      case 'unary':
        return walk(node.arg);
      case 'binary':
        return walk(node.left) ?? walk(node.right);
      case 'call': {
        if (!KNOWN_FUNCTIONS.has(node.name)) {
          return `Unknown function '${node.name}()'`;
        }
        if (node.name === 'delta' || node.name === 'rollingAvg' || node.name === 'rollingSum') {
          if (node.args.length !== 2) {
            return `${node.name}() expects 2 arguments: (series, '7d')`;
          }
          const dur = node.args[1];
          if (dur.type !== 'string' || parseDurationMs(dur.value) === null) {
            return `${node.name}() second argument must be a duration string like '24h' or '7d'`;
          }
          return walk(node.args[0]);
        }
        if (node.name === 'index100' || node.name === 'abs') {
          if (node.args.length !== 1) return `${node.name}() expects 1 argument`;
          return walk(node.args[0]);
        }
        if (node.name === 'pctDiff') {
          if (node.args.length !== 2) return 'pctDiff() expects 2 arguments: (a, b)';
          return walk(node.args[0]) ?? walk(node.args[1]);
        }
        if (node.name === 'round') {
          if (node.args.length < 1 || node.args.length > 2) return 'round() expects 1 or 2 arguments';
          return node.args.map(walk).find(Boolean) ?? null;
        }
        if (node.name === 'clamp') {
          if (node.args.length !== 3) return 'clamp() expects 3 arguments: (value, min, max)';
          return node.args.map(walk).find(Boolean) ?? null;
        }
        if (node.args.length === 0) return `${node.name}() expects at least 1 argument`;
        return node.args.map(walk).find(Boolean) ?? null;
      }
    }
  }

  const err = walk(ast);
  if (err) return { valid: false, error: err };
  return { valid: true, aliases: [...used] };
}

type EvalValue =
  | { kind: 'scalar'; value: number }
  | { kind: 'string'; value: string }
  | { kind: 'series'; points: Point[] };

function applyBinaryScalar(op: '+' | '-' | '*' | '/', a: number, b: number): number | undefined {
  let out: number;
  switch (op) {
    case '+':
      out = a + b;
      break;
    case '-':
      out = a - b;
      break;
    case '*':
      out = a * b;
      break;
    case '/':
      if (b === 0) return undefined;
      out = a / b;
      break;
  }
  return Number.isFinite(out) ? out : undefined;
}

function applyPointwiseFn(name: string, nums: number[]): number | undefined {
  let out: number;
  switch (name) {
    case 'sum':
      out = nums.reduce((a, b) => a + b, 0);
      break;
    case 'avg':
      if (nums.length === 0) return undefined;
      out = nums.reduce((a, b) => a + b, 0) / nums.length;
      break;
    case 'min':
      if (nums.length === 0) return undefined;
      out = Math.min(...nums);
      break;
    case 'max':
      if (nums.length === 0) return undefined;
      out = Math.max(...nums);
      break;
    case 'abs':
      out = Math.abs(nums[0]);
      break;
    case 'round': {
      const factor = Math.pow(10, Math.max(0, Math.min(6, Math.round(nums[1] ?? 0))));
      out = Math.round(nums[0] * factor) / factor;
      break;
    }
    case 'clamp':
      out = Math.min(nums[2], Math.max(nums[1], nums[0]));
      break;
    case 'pctDiff': {
      const [a, b] = nums;
      if (b === 0) return undefined;
      out = ((a - b) / Math.abs(b)) * 100;
      break;
    }
    default:
      return undefined;
  }
  return Number.isFinite(out) ? out : undefined;
}

function evalWindowFn(name: 'delta' | 'rollingAvg' | 'rollingSum', pts: Point[], windowMs: number): Point[] {
  const ordered = [...pts].sort((a, b) => a.t - b.t);
  if (ordered.length === 0) return [];
  const out: Point[] = [];

  if (name === 'delta') {
    for (let i = 1; i < ordered.length; i++) {
      const cur = ordered[i];
      const target = cur.t - windowMs;
      let ref = ordered[0];
      for (let j = 0; j < i; j++) {
        if (Math.abs(ordered[j].t - target) <= Math.abs(ref.t - target)) {
          ref = ordered[j];
        }
      }
      const diff = cur.value - ref.value;
      if (Number.isFinite(diff)) out.push({ t: cur.t, value: diff });
    }
    return out;
  }

  for (let i = 0; i < ordered.length; i++) {
    const cur = ordered[i];
    const start = cur.t - windowMs;
    let sum = 0;
    let count = 0;
    for (let j = i; j >= 0; j--) {
      if (ordered[j].t <= start) break;
      sum += ordered[j].value;
      count += 1;
    }
    if (count > 0) {
      const val = name === 'rollingAvg' ? sum / count : sum;
      if (Number.isFinite(val)) out.push({ t: cur.t, value: val });
    }
  }
  return out;
}

function evalIndex100(pts: Point[]): Point[] {
  const ordered = [...pts].sort((a, b) => a.t - b.t);
  const base = ordered.find((p) => p.value !== 0);
  if (!base) return [];
  return ordered
    .map((p) => ({ t: p.t, value: (p.value * 100) / Math.abs(base.value) }))
    .filter((p) => Number.isFinite(p.value));
}

function evalNode(
  node: ExprNode,
  rawSeries: Record<string, Point[]>,
  alignment: AlignmentMode,
): EvalValue {
  switch (node.type) {
    case 'number':
      return { kind: 'scalar', value: node.value };
    case 'string':
      return { kind: 'string', value: node.value };
    case 'ident': {
      const pts = rawSeries[node.name] ?? [];
      return { kind: 'series', points: [...pts].sort((a, b) => a.t - b.t) };
    }
    case 'unary': {
      const inner = evalNode(node.arg, rawSeries, alignment);
      if (inner.kind === 'scalar') return { kind: 'scalar', value: -inner.value };
      if (inner.kind === 'series') {
        return { kind: 'series', points: inner.points.map((p) => ({ t: p.t, value: -p.value })) };
      }
      return { kind: 'series', points: [] };
    }
    case 'binary': {
      const left = evalNode(node.left, rawSeries, alignment);
      const right = evalNode(node.right, rawSeries, alignment);
      if (left.kind === 'scalar' && right.kind === 'scalar') {
        const v = applyBinaryScalar(node.op, left.value, right.value);
        return v !== undefined ? { kind: 'scalar', value: v } : { kind: 'series', points: [] };
      }
      if (left.kind === 'series' && right.kind === 'scalar') {
        const points: Point[] = [];
        for (const p of left.points) {
          const v = applyBinaryScalar(node.op, p.value, right.value);
          if (v !== undefined) points.push({ t: p.t, value: v });
        }
        return { kind: 'series', points };
      }
      if (left.kind === 'scalar' && right.kind === 'series') {
        const points: Point[] = [];
        for (const p of right.points) {
          const v = applyBinaryScalar(node.op, left.value, p.value);
          if (v !== undefined) points.push({ t: p.t, value: v });
        }
        return { kind: 'series', points };
      }
      if (left.kind === 'series' && right.kind === 'series') {
        const rows = alignSeries({ __l: left.points, __r: right.points }, alignment);
        const points: Point[] = [];
        for (const row of rows) {
          const v = applyBinaryScalar(node.op, row.values.__l, row.values.__r);
          if (v !== undefined) points.push({ t: row.t, value: v });
        }
        return { kind: 'series', points };
      }
      return { kind: 'series', points: [] };
    }
    case 'call': {
      if (node.name === 'delta' || node.name === 'rollingAvg' || node.name === 'rollingSum') {
        const target = evalNode(node.args[0], rawSeries, alignment);
        const durArg = node.args[1];
        const ms = durArg?.type === 'string' ? parseDurationMs(durArg.value) : null;
        if (target.kind !== 'series' || !ms) return { kind: 'series', points: [] };
        return { kind: 'series', points: evalWindowFn(node.name, target.points, ms) };
      }
      if (node.name === 'index100') {
        const target = evalNode(node.args[0], rawSeries, alignment);
        if (target.kind !== 'series') return { kind: 'series', points: [] };
        return { kind: 'series', points: evalIndex100(target.points) };
      }

      const evaluated = node.args.map((arg) => evalNode(arg, rawSeries, alignment));
      if (evaluated.some((v) => v.kind === 'string')) return { kind: 'series', points: [] };

      const seriesEntries: Record<string, Point[]> = {};
      evaluated.forEach((v, idx) => {
        if (v.kind === 'series') seriesEntries[`_${idx}`] = v.points;
      });
      const seriesKeys = Object.keys(seriesEntries);

      if (seriesKeys.length === 0) {
        const nums = evaluated.map((v) => (v as { kind: 'scalar'; value: number }).value);
        const out = applyPointwiseFn(node.name, nums);
        return out !== undefined ? { kind: 'scalar', value: out } : { kind: 'series', points: [] };
      }

      const rows = alignSeries(seriesEntries, alignment);
      const points: Point[] = [];
      for (const row of rows) {
        const nums = evaluated.map((v, idx) =>
          v.kind === 'scalar' ? v.value : row.values[`_${idx}`],
        );
        const out = applyPointwiseFn(node.name, nums);
        if (out !== undefined) points.push({ t: row.t, value: out });
      }
      return { kind: 'series', points };
    }
  }
}

/** Evaluate a single point-in-time scalar expression against `{ alias: number }`. */
export function evaluateScalar(
  expr: string | ExprNode,
  env: Record<string, number>,
): number | undefined {
  const ast = typeof expr === 'string' ? parseExpression(expr) : expr;
  const now = 0;
  const rawSeries: Record<string, Point[]> = {};
  for (const [k, v] of Object.entries(env)) {
    if (Number.isFinite(v)) rawSeries[k] = [{ t: now, value: v }];
  }
  const result = evalNode(ast, rawSeries, DEFAULT_CARRY_ALIGNMENT);
  if (result.kind === 'scalar') return Number.isFinite(result.value) ? result.value : undefined;
  if (result.kind === 'series' && result.points.length > 0) {
    const v = result.points[result.points.length - 1].value;
    return Number.isFinite(v) ? v : undefined;
  }
  return undefined;
}

/**
 * Evaluate a DerivedSeriesSpec across raw historical series from multiple
 * streams/accounts, returning aligned time-series Samples ready for charts,
 * sparklines, deltas, goals, and CSV export.
 */
export function evaluateDerivedSeries(
  spec: DerivedSeriesSpec,
  rawSeries: Record<string, Point[]>,
): Sample[] {
  let ast: ExprNode;
  try {
    ast = parseExpression(spec.expression);
  } catch {
    return [];
  }
  const result = evalNode(ast, rawSeries, spec.alignment);
  if (result.kind === 'series') {
    return result.points.map((p) => ({ seriesKey: spec.id, t: p.t, value: p.value }));
  }
  if (result.kind === 'scalar') {
    const timestamps = Object.values(rawSeries)
      .flat()
      .map((p) => p.t);
    const t = timestamps.length > 0 ? Math.max(...timestamps) : Date.now();
    return [{ seriesKey: spec.id, t, value: result.value }];
  }
  return [];
}
