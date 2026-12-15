import { makeDocument, MAX_OUTPUT_BYTES, outputSizeError, WorkbenchError } from './document.ts';
import type { DocumentData } from './document.ts';
import { JsonPathSearch } from './json-path.ts';
import { scanJson } from './json-text.ts';
import { TextSearch } from './search.ts';
import type { Match } from './search.ts';

export interface ReplacementResult {
  count: number;
  document?: DocumentData;
  change: Match & { end: number };
}

function expandRegex(value: string, match: RegExpExecArray, text: string, budget: number): string {
  let end = 0;
  return value.replace(/\$(\$|&|`|'|\d{1,2}|<[^>]*>)/g, (token: string, key: string, offset: number) => {
    let insert = token;
    if (key === '$') insert = '$';
    else if (key === '&') insert = match[0];
    else if (key === '`') insert = text.slice(0, match.index);
    else if (key === "'") insert = text.slice(match.index + match[0].length);
    else if (key.startsWith('<')) {
      if (match.groups) insert = match.groups[key.slice(1, -1)] ?? '';
    } else {
      const group = Number(key);
      const firstDigit = Number(key[0]);
      if (group > 0 && group < match.length) insert = match[group] ?? '';
      else if (key.length === 2 && firstDigit > 0 && firstDigit < match.length) {
        insert = (match[firstDigit] ?? '') + key[1];
      }
    }
    budget -= offset - end + insert.length;
    if (budget < 0) throw outputSizeError();
    end = offset + token.length;
    return insert;
  });
}

export function replaceMatches(text: string, search: TextSearch | JsonPathSearch, value: string, index?: number): ReplacementResult {
  if (value.length > MAX_OUTPUT_BYTES) throw outputSizeError();
  const pathSearch = search instanceof JsonPathSearch;
  if (pathSearch) {
    try {
      scanJson(value);
    } catch (error) {
      if (!(error instanceof WorkbenchError) || error.detail.line === undefined) throw error;
      throw new WorkbenchError('invalidJsonReplacement', { line: error.detail.line, column: error.detail.column });
    }
    value = value.trim();
  }

  const chunks: string[] = [];
  let buffer = '';
  let size = 0;
  function append(part: string) {
    size += part.length;
    if (size > MAX_OUTPUT_BYTES) throw outputSizeError();
    if (part.length >= 65536) {
      if (buffer) chunks.push(buffer);
      chunks.push(part);
      buffer = '';
    } else {
      buffer += part;
      if (buffer.length >= 65536) {
        chunks.push(buffer);
        buffer = '';
      }
    }
  }

  let count = 0;
  let from = 0;
  let to = 0;
  const matches: Iterable<Match & { captures?: RegExpExecArray }> = search.replacementMatches(index);
  for (const match of matches) {
    if (count === 0) from = match.from;
    append(text.slice(to, match.from));
    append(match.captures
      ? expandRegex(value, match.captures, text, MAX_OUTPUT_BYTES - size)
      : value);
    to = match.to;
    count++;
  }
  if (!count) throw new WorkbenchError('staleMatch');
  const change = { from, to, end: size };
  append(text.slice(to));
  chunks.push(buffer);
  const result = chunks.join('');
  if (result === text) return { count, change };
  if (pathSearch) scanJson(result);
  return { count, change, document: makeDocument(result) };
}
