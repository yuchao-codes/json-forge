import assert from 'node:assert/strict';
import test from 'node:test';
import { foldEffect, foldedRanges } from '@codemirror/language';
import { EditorState } from '@codemirror/state';
import { applyPatch } from 'diff';
import { compareJson } from '../lib/workbench/diff.ts';
import { downloadBlob, makeDocument, readSource } from '../lib/workbench/document.ts';
import { escapeText, rewriteJson, unescapeText } from '../lib/workbench/json-text.ts';
import { jsonFolding, revealFoldedRange } from '../lib/workbench/folding.ts';
import { TextSearch } from '../lib/workbench/search.ts';
import { JsonPathSearch, jsonNodeAt } from '../lib/workbench/json-path.ts';
import { replaceMatches } from '../lib/workbench/replacement.ts';

test('copies caret nodes by key or value without changing source JSON', () => {
  const raw = ' { "a.b": [{"q\\\"": 9007199254740993}, null], "a.b": "last" } ';
  const first = jsonNodeAt(raw, raw.indexOf('q'));
  assert.equal(first.path, '$["a.b"][0]["q\\\""]');
  assert.equal(raw.slice(first.from, first.to), '9007199254740993');
  assert.deepEqual(new JsonPathSearch(raw, first.path).at(0), first);
  const last = jsonNodeAt(raw, raw.indexOf('last'));
  assert.equal(last.path, '$["a.b"]');
  assert.equal(raw.slice(last.from, last.to), '"last"');
  const duplicates = new JsonPathSearch(raw, last.path);
  assert.equal(duplicates.total, 2);
  assert.deepEqual(duplicates.at(1), last);
  assert.deepEqual(jsonNodeAt('  false  ', 3), { from: 2, to: 7, path: '$' });
});

test('JSONPath selects source ranges in selector order and distinguishes malformed input', () => {
  const raw = '{"items":[{"id":1,"price":7},{"id":2,"price":12},{"id":3,"price":15}],"limit":10,"id":0,"x.y":true}';
  const values = (query) => {
    const matches = new JsonPathSearch(raw, query);
    return Array.from({ length: matches.total }, (_, i) => {
      const { from, to } = matches.at(i);
      return raw.slice(from, to);
    });
  };
  assert.deepEqual(values('$..id'), ['0', '1', '2', '3']);
  assert.deepEqual(values('$.items[0,-1,0].id'), ['1', '3', '1']);
  assert.deepEqual(values('$.items[::-1].id'), ['3', '2', '1']);
  assert.deepEqual(values('$.items[0:3:2].id'), ['1', '3']);
  assert.deepEqual(values('$.items[?(@.price >= $.limit && (@.id != 2 || @.other))].id'), ['3']);
  assert.deepEqual(values('$.items[?!@.other].id'), ['1', '2', '3']);
  assert.deepEqual(values("$.items[*]['id']"), ['1', '2', '3']);
  assert.deepEqual(values("$['x.y']"), ['true']);
  assert.deepEqual(values('$.items[::0]'), []);
  assert.deepEqual(values('$.absent'), []);
  assert.deepEqual(values('items[*].id'), values('$.items[*].id'));
  assert.deepEqual(values('items[?(@.price >= $.limit)].id'), ['2', '3']);
  assert.deepEqual(values('.items[-1].id'), ['3']);
  assert.deepEqual(values('..id'), values('$..id'));
  assert.deepEqual(values("['x.y']"), ['true']);
  assert.deepEqual(values('*'), values('$.*'));
  assert.throws(() => values('  '), { detail: { code: 'invalidJsonPath', params: { column: 3 } } });
  assert.throws(() => values('$items'), { detail: { code: 'invalidJsonPath', params: { column: 2 } } });
  assert.throws(() => values('items['), { detail: { code: 'invalidJsonPath', params: { column: 7 } } });
  assert.throws(() => values('$.items[?foo()]'), { detail: { code: 'invalidJsonPath', params: { column: 10 } } });
  assert.throws(() => new JsonPathSearch('[1,]', '$[*]'), { detail: { code: 'invalidValue', line: 1, column: 4, offset: 3 } });
});

test('formats JSON without replacing number spellings, duplicate keys or escape sequences', () => {
  const raw = '{"k":9007199254740993,"k":-0,"content":["a b","\\u0061",-2.0E+01,false,null,{}]}';
  const pretty = rewriteJson(' \n' + raw + '\t', true);
  assert.match(pretty, /\n  "k": 9007199254740993,\n  "k": -0,/);
  assert.equal(rewriteJson(pretty, false), raw);
  for (const text of ['"a b"', '9007199254740993', 'null', 'true', 'false', '{}', '[]']) {
    assert.equal(rewriteJson(' \r\n' + text + '\t', true), text);
  }
});

test('strict syntax rejects malformed numbers, strings, delimiters and extra values', () => {
  for (const text of ['{} []', '[1,]', '{"a":1,}', '/*comment*/{}', '01', '-01', '1.', '1e+',
    '"bad\\x"', '"bad\\u1z00"', '"a\tb"', '\u00a0false', '[}', '{"k" 4}', '', '{}\u0000']) {
    assert.throws(() => rewriteJson(text, false), (error) => error.detail?.line >= 1 && error.detail?.column >= 1, text);
  }
  assert.throws(() => rewriteJson('{\r\n  "k": }', true), {
    detail: { code: 'invalidValue', line: 2, column: 8, offset: 10 },
  });
  assert.throws(() => rewriteJson('['.repeat(4500) + ']'.repeat(4500), true), {
    detail: { code: 'depthLimit', params: { limit: 4096 } },
  });
});

test('unescapes exactly once and retains arbitrary string contents', () => {
  const text = '引号"\\ \r\n\t😃\u0000\ud800 ';
  assert.equal(unescapeText(escapeText(text)), text);
  assert.equal(unescapeText(escapeText(text).slice(1, -1)), text);
  assert.equal(unescapeText('  plain text  '), '  plain text  ');
  assert.equal(unescapeText('  "quoted"  '), 'quoted');
  assert.equal(unescapeText(JSON.stringify(JSON.stringify(text))), JSON.stringify(text));
  assert.throws(() => unescapeText('{"k":"x"}'), { detail: { code: 'invalidJsonString' } });
  assert.throws(() => unescapeText('"\\q"'), { detail: { code: 'invalidJsonString' } });
  assert.throws(() => unescapeText('\\q'), { detail: { code: 'invalidJsonString' } });
});

test('large escaping is byte-for-byte equivalent across a surrogate-pair boundary', () => {
  const text = ' '.repeat(65535) + '😃' + '\\\n\u0000雪'.repeat(300000);
  assert.equal(escapeText(text), JSON.stringify(text));
});

test('text download preserves a decoded isolated surrogate', async () => {
  const value = unescapeText('"\\ud800"');
  const { source } = makeDocument(value);
  const blob = downloadBlob(source);
  assert.deepEqual(new Uint8Array(await blob.arrayBuffer()), Uint8Array.of(0xff, 0xfe, 0, 0xd8));
  assert.equal(await readSource(blob), value);
});

test('large documents retain all text and only require wrapping if a line is long', async () => {
  for (const [text, wrapColumns] of [
    ['{"key":"😃"}\r\n'.repeat(30000), 0],
    ['first\n' + 'x'.repeat(200000) + '😃\nlast', 1],
  ]) {
    const data = makeDocument(text);
    assert.ok(data.source instanceof Blob);
    assert.equal(data.wrapColumns, wrapColumns);
    assert.equal(await readSource(data.source), text);
  }
  await assert.rejects(readSource(new File([Uint8Array.of(0xc3, 0x28)], 'bad.json')), {
    detail: { code: 'invalidUtf8' },
  });
});

test('revealing a search position unfolds its ancestors while preserving sibling folds', () => {
  const doc = '{"first":[{"match":1}],"second":[2]}';
  const outer = { from: doc.indexOf('[') + 1, to: doc.indexOf(']') };
  const inner = { from: doc.indexOf('{', 1) + 1, to: doc.indexOf('}') };
  const sibling = { from: doc.lastIndexOf('[') + 1, to: doc.lastIndexOf(']') };
  const state = EditorState.create({ doc, extensions: jsonFolding }).update({
    effects: [outer, inner, sibling].map((range) => foldEffect.of(range)),
  }).state;
  const next = state.update({ effects: revealFoldedRange(state, { from: inner.from, to: inner.from }) }).state;
  const remaining = [];
  foldedRanges(next).between(0, doc.length, (from, to) => remaining.push({ from, to }));
  assert.deepEqual(remaining, [sibling]);
  assert.equal(next.doc, state.doc);
});

test('comparison skips whitespace, marks reordered keys, and exports a real unified patch', async () => {
  const left = '{"a":[1,2],"b":"before","c":true}';
  const right = '{"b":"after","a":[1,3],"d":null}';
  assert.equal((await compareJson(left, ' ' + rewriteJson(left, true) + '\n')).differences.length, 0);
  const reordered = await compareJson('{"a":1,"b":2}', '{"b":2,"a":1}');
  assert.ok(reordered.differences.length > 0);
  const result = await compareJson(left, right);
  assert.equal(applyPatch(rewriteJson(left, true), await result.patch.text()), rewriteJson(right, true));
  assert.ok(result.differences.every((difference) => difference.left.from <= difference.left.to
    && difference.right.from <= difference.right.to));
  await assert.rejects(compareJson(left, '[1,]'), {
    detail: { code: 'invalidValue', side: 'right', line: 1, column: 4, offset: 3 },
  });
  await assert.rejects(compareJson(left, right, { timeout: 1, maxEditLength: 1 }), {
    detail: { code: 'diffWorkLimit' },
  });
});

test('literal search counts across segment boundaries and keeps original match offsets', async () => {
  const start = 256 * 1024 - 3;
  const text = 'x'.repeat(start) + '😃.FOO ' + '😃.foo';
  const insensitive = new TextSearch(text, '😃.foo', false);
  assert.equal(await insensitive.build(() => true), true);
  assert.equal(insensitive.total, 2);
  assert.deepEqual(insensitive.at(0), { from: start, to: start + 6 });
  assert.deepEqual(insensitive.at(1), { from: start + 7, to: start + 13 });
  const sensitive = new TextSearch(text, '😃.foo', true);
  await sensitive.build(() => true);
  assert.equal(sensitive.total, 1);
  assert.equal(sensitive.at(0).from, start + 7);
});

test('search navigates across checkpoints without retaining every match and can be interrupted', async () => {
  const text = 'x'.repeat(450000);
  const index = new TextSearch(text, 'x', true);
  await index.build(() => true);
  assert.equal(index.total, text.length);
  assert.deepEqual(index.at(449999), { from: 449999, to: 450000 });
  const interrupted = new TextSearch(text, 'x', true);
  assert.equal(await interrupted.build(() => false), false);
  assert.ok(interrupted.total < text.length);
});

test('regex search supports line anchors, case options and lookarounds across the whole document', async () => {
  const lineText = 'Foo 12\nfoo 34\nbar 56';
  const insensitive = new TextSearch(lineText, '^foo \\d+$', false, true);
  await insensitive.build(() => true);
  assert.equal(insensitive.total, 2);
  assert.deepEqual(insensitive.at(0), { from: 0, to: 6 });
  assert.deepEqual(insensitive.at(1), { from: 7, to: 13 });
  const sensitive = new TextSearch(lineText, '^foo \\d+$', true, true);
  await sensitive.build(() => true);
  assert.equal(sensitive.total, 1);
  assert.deepEqual(sensitive.at(0), { from: 7, to: 13 });

  const boundary = 256 * 1024;
  const text = 'x'.repeat(boundary - 5) + '<\n' + 'y'.repeat(boundary) + '\n>';
  const spanning = new TextSearch(text, '(?<=<)\\s+y+\\s+(?=>)', true, true);
  await spanning.build(() => true);
  assert.equal(spanning.total, 1);
  assert.deepEqual(spanning.at(0), { from: boundary - 4, to: text.length - 1 });
  assert.throws(() => new TextSearch(text, '[', true, true), { detail: { code: 'invalidRegex' } });
});

test('regex empty matches advance across Unicode characters and can be revisited', async () => {
  const text = '😃'.repeat(1030);
  const index = new TextSearch(text, '(?=.)|$', false, true);
  await index.build(() => true);
  assert.equal(index.total, 1031);
  for (const match of [0, 1, 1024, 1029, 1030]) {
    assert.deepEqual(index.at(match), { from: match * 2, to: match * 2 });
  }
  const empty = new TextSearch('', '^$', true, true);
  await empty.build(() => true);
  assert.equal(empty.total, 1);
  assert.deepEqual(empty.at(0), { from: 0, to: 0 });
});

test('text replacement uses original match positions and preserves literal replacement text', async () => {
  const text = 'Foo foo foO';
  const search = new TextSearch(text, 'foo', false);
  await search.build(() => true);
  const current = replaceMatches(text, search, 'new foo', 1);
  assert.equal(current.document.source, 'Foo new foo foO');
  assert.equal(current.count, 1);
  assert.deepEqual(current.change, { from: 4, to: 7, end: 11 });
  const updated = new TextSearch(current.document.source, 'foo', false);
  await updated.build(() => true);
  assert.equal(updated.indexAtOrAfter(current.change.end), 2);
  const all = replaceMatches(text, search, '$&');
  assert.equal(all.document.source, '$& $& $&');
  assert.equal(all.count, 3);
  assert.equal(replaceMatches(text, search, '').document.source, '  ');
});

test('regex replacement expands captures and handles zero-width matches without rescanning inserted text', async () => {
  const text = 'id=123; id=46';
  const pattern = 'id=(?<number>\\d+)(x)?';
  const value = '$<number>/$1/$2/$13/$&/$$';
  const search = new TextSearch(text, pattern, true, true);
  await search.build(() => true);
  assert.equal(replaceMatches(text, search, value).document.source, text.replace(new RegExp(pattern, 'gmu'), value));
  assert.equal(replaceMatches(text, search, '[$1]', 1).document.source, 'id=123; [46]');
  assert.equal(replaceMatches(text, search, '$&').document, undefined);

  const zeroWidth = new TextSearch('😃A', '(?=.)|$', true, true);
  await zeroWidth.build(() => true);
  assert.equal(replaceMatches('😃A', zeroWidth, '-').document.source, '-😃-A-');
});

test('JSONPath replaces one value in selector order and batches distinct outermost nodes', () => {
  const text = ' { "items": [{"id":1},{"id":2}], "large": 9007199254740993 } ';
  const reversed = new JsonPathSearch(text, '$.items[::-1]');
  const single = replaceMatches(text, reversed, '[false, null]', 0);
  assert.equal(single.document.source, ' { "items": [{"id":1},[false, null]], "large": 9007199254740993 } ');
  const updated = new JsonPathSearch(single.document.source, '$.items[::-1]');
  assert.equal(updated.indexAfterReplacement(0, { from: single.change.from, to: single.change.end }), 1);
  const repeated = new JsonPathSearch(text, '$.items[1,0,1]');
  assert.equal(replaceMatches(text, repeated, 'null').count, 2);
  assert.equal(replaceMatches(text, repeated, 'null').document.source,
    ' { "items": [null,null], "large": 9007199254740993 } ');
  const nested = new JsonPathSearch(text, '$..*');
  assert.equal(replaceMatches(text, nested, '-0').count, 2);
  assert.equal(replaceMatches(text, nested, '-0').document.source, ' { "items": -0, "large": -0 } ');
  assert.equal(replaceMatches(text, new JsonPathSearch(text, '$'), 'true').document.source, ' true ');
  assert.throws(() => replaceMatches(text, repeated, '[1,]'),
    { detail: { code: 'invalidJsonReplacement', line: 1, column: 4 } });
});
