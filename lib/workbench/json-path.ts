import { WorkbenchError } from './document.ts';
import { scanJson } from './json-text.ts';
import type { Match } from './search.ts';

export interface JsonLocation extends Match {
  path: string;
}

type Key = string | number;
interface Node extends Match {
  start: number;
  key?: Key;
  parent?: Node;
  children?: Node[];
  array: boolean;
}

const NODE_LIMIT = 1_000_000;
const WORK_LIMIT = 5_000_000;
const QUERY_LIMIT = 1024;

function checkLimit(reached: boolean) {
  if (reached) throw new WorkbenchError('jsonPathLimit');
}

function readTree(text: string): Node {
  let root!: Node;
  let parent: Node | undefined;
  let member: { key: string; start: number } | undefined;
  let count = 0;
  scanJson(text, {
    open(from, kind) {
      checkLimit(++count > NODE_LIMIT);
      const node: Node = {
        from, to: from, start: member?.start ?? from, key: member?.key ?? parent?.children?.length,
        parent, array: kind === 'array', children: kind === 'scalar' ? undefined : [],
      };
      if (parent) parent.children!.push(node);
      else root = node;
      parent = node;
      member = undefined;
    },
    key(from, to) {
      member = { start: from, key: JSON.parse(text.slice(from, to)) as string };
    },
    close(to) {
      parent!.to = to;
      parent = parent!.parent;
    },
  });
  return root;
}

function location(node: Node): JsonLocation {
  const { from, to } = node;
  const segments: string[] = [];
  for (let current = node; current.key !== undefined; current = current.parent!) {
    const { key } = current;
    segments.push(typeof key === 'number' ? '[' + key + ']' : '[' + JSON.stringify(key) + ']');
  }
  return { from, to, path: '$' + segments.reverse().join('') };
}

export function jsonNodeAt(text: string, offset: number): JsonLocation {
  let node = readTree(text);
  if (offset === node.to && !node.children) return location(node);
  if (offset < node.from || offset >= node.to) throw new WorkbenchError('noJsonNode');
  while (node.children?.length) {
    const children = node.children;
    let low = 0;
    let high = children.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (children[middle]!.start <= offset) low = middle + 1;
      else high = middle;
    }
    const child = children[low - 1];
    if (!child || offset >= child.to) break;
    node = child;
  }
  return location(node);
}

type Slice = { start?: number; end?: number; step: number };
type Filter = (candidate: Node, root: Node, work: () => void) => boolean;
type Selector = Key | { wildcard: true } | Slice | Filter;
interface Segment {
  deep: boolean;
  selectors: Selector[];
}

const wildcard = { wildcard: true } as const;
const missing = Symbol('missing');
type Operand = (candidate: Node, root: Node, work: () => void) => Node | string | number | boolean | null | typeof missing;

function parse(query: string, text: string): Segment[] {
  if (!query.length || query.length > QUERY_LIMIT) throw new WorkbenchError('invalidQueryLength');
  let offset = 0;

  function fail(): never {
    throw new WorkbenchError('invalidJsonPath', { params: { column: offset + 1 } });
  }

  function take(token: string) {
    if (!query.startsWith(token, offset)) return false;
    offset += token.length;
    return true;
  }

  function space() {
    while (/[ \r\n\t]/.test(query.charAt(offset))) offset++;
  }

  function match(pattern: RegExp) {
    pattern.lastIndex = offset;
    const result = pattern.exec(query)?.[0];
    if (result !== undefined) offset = pattern.lastIndex;
    return result;
  }

  function name() {
    return match(/[A-Za-z_\u0080-\u{10ffff}][A-Za-z_0-9\u0080-\u{10ffff}]*/uy) ?? fail();
  }

  function quoted(): string | undefined {
    const quote = query[offset];
    if (quote !== '"' && quote !== "'") return;
    const raw = match(quote === '"' ? /"(?:[^"\\\x00-\x1f]|\\.)*"/y : /'(?:[^'\\\x00-\x1f]|\\.)*'/y) ?? fail();
    const literal = quote === '"' ? raw : '"' + raw.slice(1, -1).replace(/\\.|"/g, (token) => {
      if (token === "\\'") return "'";
      if (token === '"') return '\\"';
      if (token === '\\"') fail();
      return token;
    }) + '"';
    try {
      return JSON.parse(literal) as string;
    } catch {
      return fail();
    }
  }

  function integer() {
    const token = match(/(?:0|-?[1-9][0-9]*)/y);
    if (token === undefined) return;
    const number = Number(token);
    return Number.isSafeInteger(number) ? number : fail();
  }

  function operand(): { read: Operand; path: boolean } {
    const absolute = take('$');
    if (absolute || take('@')) {
      const keys: Key[] = [];
      for (;;) {
        space();
        if (take('.')) keys.push(name());
        else if (take('[')) {
          space();
          keys.push(quoted() ?? integer() ?? fail());
          space();
          if (!take(']')) fail();
        } else break;
      }
      return { path: true, read: (candidate, root, work) => {
        let current: Node | undefined = absolute ? root : candidate;
        for (const key of keys) {
          current = singularChild(current, key, work);
          if (!current) return missing;
        }
        return current;
      } };
    }
    const literal = quoted();
    if (literal !== undefined) return { path: false, read: () => literal };
    const token = match(/true|false|null|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y) ?? fail();
    const value = JSON.parse(token) as number | boolean | null;
    return { path: false, read: () => value };
  }

  function scalar(value: ReturnType<Operand>) {
    if (value !== null && typeof value === 'object' && !value.children) {
      return JSON.parse(text.slice(value.from, value.to)) as string | number | boolean | null;
    }
    return value;
  }

  function filterAtom(): Filter {
    space();
    const negated = take('!');
    space();
    let condition: Filter;
    if (take('(')) {
      condition = filterOr();
      if (!take(')')) fail();
    } else {
      const left = operand();
      space();
      const operator = negated ? undefined : match(/==|!=|<=|>=|<|>/y);
      if (operator) {
        space();
        const right = operand();
        condition = (candidate, root, work) => {
          const a = scalar(left.read(candidate, root, work));
          const b = scalar(right.read(candidate, root, work));
          if (operator === '==') return a === b;
          if (operator === '!=') return a !== b;
          if (typeof a === 'number' && typeof b === 'number' || typeof a === 'string' && typeof b === 'string') {
            if (operator === '<') return a < b;
            if (operator === '<=') return a <= b;
            if (operator === '>') return a > b;
            return a >= b;
          }
          return false;
        };
      } else {
        if (!left.path) fail();
        condition = (candidate, root, work) => left.read(candidate, root, work) !== missing;
      }
    }
    space();
    return (candidate, root, work) => {
      work();
      return condition(candidate, root, work) !== negated;
    };
  }

  function filterAnd(): Filter {
    const conditions = [filterAtom()];
    while (take('&&')) conditions.push(filterAtom());
    return (candidate, root, work) => conditions.every((condition) => condition(candidate, root, work));
  }

  function filterOr(): Filter {
    const conditions = [filterAnd()];
    while (take('||')) conditions.push(filterAnd());
    return (candidate, root, work) => conditions.some((condition) => condition(candidate, root, work));
  }

  function selector(): Selector {
    if (take('*')) return wildcard;
    if (take('?')) return filterOr();
    const key = quoted();
    if (key !== undefined) return key;
    const start = integer();
    space();
    if (!take(':')) return start ?? fail();
    space();
    const end = integer();
    space();
    if (!take(':')) return { start, end, step: 1 };
    space();
    return { start, end, step: integer() ?? 1 };
  }

  const segments: Segment[] = [];
  space();
  // A leading member name or wildcard is shorthand for a root child segment.
  if (!take('$') && query[offset] !== '.' && query[offset] !== '[') {
    segments.push({ deep: false, selectors: [take('*') ? wildcard : name()] });
  }
  for (;;) {
    space();
    if (offset === query.length) return segments;
    const deep = take('..');
    const dot = !deep && take('.');
    if (!dot && take('[')) {
      const selectors: Selector[] = [];
      do {
        space();
        selectors.push(selector());
        space();
      } while (take(','));
      if (!take(']')) fail();
      segments.push({ deep, selectors });
    } else if (deep || dot) {
      segments.push({ deep, selectors: [take('*') ? wildcard : name()] });
    } else fail();
  }
}

function singularChild(node: Node | undefined, key: Key, work: () => void): Node | undefined {
  const children = node?.children;
  if (!children) return;
  if (typeof key === 'number') return node.array ? children[key < 0 ? key + children.length : key] : undefined;
  if (!node.array) return children.find((child) => { work(); return child.key === key; });
}

function selectSlice(children: Node[], { start, end, step }: Slice, add: (node: Node) => void) {
  if (step === 0) return;
  const size = children.length;
  const min = step > 0 ? 0 : -1;
  const max = step > 0 ? size : size - 1;
  const bound = (index: number) => Math.max(min, Math.min(max, index < 0 ? size + index : index));
  const limit = end === undefined ? (step > 0 ? max : min) : bound(end);
  for (let index = start === undefined ? (step > 0 ? min : max) : bound(start);
    step > 0 ? index < limit : index > limit; index += step) {
    add(children[index]!);
  }
}

export class JsonPathSearch {
  readonly #matches: Node[];

  constructor(text: string, query: string) {
    const segments = parse(query, text);
    const root = readTree(text);
    let operations = 0;
    const work = () => checkLimit(++operations > WORK_LIMIT);
    let matches = [root];
    for (const { deep, selectors } of segments) {
      const next: Node[] = [];
      const add = (node: Node) => {
        checkLimit(next.length >= NODE_LIMIT);
        next.push(node);
      };
      for (const match of matches) {
        const stack = [match];
        while (stack.length) {
          const node = stack.pop()!;
          const children = node.children;
          if (!children?.length) continue;
          for (const selector of selectors) {
            work();
            if (typeof selector === 'string') {
              if (!node.array) for (const child of children) {
                work();
                if (child.key === selector) add(child);
              }
            } else if (typeof selector === 'number') {
              const child = singularChild(node, selector, work);
              if (child) add(child);
            } else if (typeof selector === 'function') {
              for (const child of children) {
                work();
                if (selector(child, root, work)) add(child);
              }
            } else if ('wildcard' in selector) {
              for (const child of children) add(child);
            } else if (node.array) selectSlice(children, selector, add);
          }
          if (deep) {
            for (let index = children.length - 1; index >= 0; index--) {
              work();
              const child = children[index]!;
              if (child.children?.length) stack.push(child);
            }
          }
        }
      }
      matches = next;
    }
    this.#matches = matches;
  }

  get total() {
    return this.#matches.length;
  }

  at(index: number): JsonLocation | undefined {
    const node = this.#matches[index];
    return node && location(node);
  }

  *replacementMatches(index?: number): Generator<Match, void> {
    if (index !== undefined) {
      const node = this.#matches[index];
      if (node) yield node;
      return;
    }
    // A selected parent absorbs selections of its descendants. The same node may appear twice.
    const ordered = this.#matches.slice().sort((a, b) => a.from - b.from || b.to - a.to);
    let end = 0;
    for (const node of ordered) {
      if (node.from < end) continue;
      yield node;
      end = node.to;
    }
  }

  indexAfterReplacement(index: number, range: Match): number {
    if (!this.total) return 0;
    index %= this.total;
    for (let checked = 0; checked < this.total; checked++) {
      const match = this.#matches[index]!;
      if (match.from !== range.from || match.to !== range.to) return index;
      index = (index + 1) % this.total;
    }
    return index;
  }
}
