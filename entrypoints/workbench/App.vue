<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, shallowReactive, shallowRef, watch } from 'vue';
import { Text } from '@codemirror/state';
import { browser } from 'wxt/browser';
import DocumentPane from '@/components/DocumentPane.vue';
import { localeNames } from '@/lib/i18n/locale';
import { useWorkbenchI18n } from '@/lib/i18n/workbench';
import type { MessageSchema } from '@/lib/i18n/workbench';
import { COPY_NODE_MESSAGE } from '@/lib/workbench/context-menu';
import type { CopyNodeKind } from '@/lib/workbench/context-menu';
import {
  downloadBlob, hasIsolatedSurrogates, MAX_INLINE_PASTE, MAX_OUTPUT_BYTES, readSource, WorkbenchError,
} from '@/lib/workbench/document';
import type { DocumentData, Source } from '@/lib/workbench/document';
import type { Comparison } from '@/lib/workbench/diff';
import type { JsonLocation } from '@/lib/workbench/json-path';
import type { Failure, Position, Transform } from '@/lib/workbench/protocol';
import type { Match } from '@/lib/workbench/search';
import { JobFailure, wasCancelled, WorkerClient } from '@/lib/workbench/worker-client';

type Mode = 'transform' | 'compare';
type Slot = 'input' | 'output' | 'left' | 'right';
type FocusKind = 'search' | 'difference' | 'error';

interface Document {
  data: EditorDocument;
  name?: string;
}

interface EditorDocument {
  text: Text;
  wrapColumns: number;
  source?: Source;
}

type EditorComparison = Omit<Comparison, 'left' | 'right'> & Record<'left' | 'right', EditorDocument>;

interface ViewPosition {
  range: Match;
  kind: FocusKind;
}

type Notice =
  | { key: keyof MessageSchema['status']; count?: number }
  | { failure: Failure; slot?: Slot };

const { t, n, locale } = useWorkbenchI18n();
const defaultTabTitle = 'JSON Forge';
const titleEditor = ref<HTMLDivElement>();
const titleButton = ref<HTMLButtonElement>();
const titleInput = ref<HTMLInputElement>();
const titleOpen = ref(false);
const titleDraft = ref('');
const emptyDocument: EditorDocument = { text: Text.empty, wrapColumns: 0 };
const actions: Transform[] = ['format', 'minify', 'escape', 'unescape'];
const mode = ref<Mode>('transform');
const documents = shallowReactive<Record<Slot, Document>>({
  input: { data: emptyDocument }, output: { data: emptyDocument },
  left: { data: emptyDocument }, right: { data: emptyDocument },
});
const paneEditors: Partial<Record<Slot, InstanceType<typeof DocumentPane>>> = {};
const view = shallowReactive<Partial<Record<Slot, ViewPosition>>>({});
const importers = { input: new WorkerClient(), output: new WorkerClient(), left: new WorkerClient(), right: new WorkerClient() };
const importing = shallowReactive<Partial<Record<Slot, object>>>({});
const engine = new WorkerClient();
const searchWorker = new WorkerClient();
const nodeWorker = new WorkerClient();
const exporter = new WorkerClient();
const active = shallowRef<{ mode: Mode }>();
const comparison = shallowRef<EditorComparison>();
const outputName = ref('');
let outputEdited = false;
const differenceIndex = ref(-1);
const notice = shallowRef<Notice>();
const noticeError = computed(() => notice.value && 'failure' in notice.value ? notice.value : undefined);
const noticeMessage = computed(() => {
  const current = notice.value;
  if (!current) return '';
  if ('failure' in current) {
    const { failure, slot } = current;
    const { line, column } = failure;
    const message = failureMessage(failure);
    const located = line !== undefined && column !== undefined
      ? t('status.withLocation', { message, location: t('status.location', { line: n(line), column: n(column) }) })
      : message;
    return slot ? t('status.inPane', { pane: t(`panes.${slot}`), message: located }) : located;
  }
  return current.count === undefined
    ? t(`status.${current.key}`)
    : t(`status.${current.key}`, { formattedCount: n(current.count) }, current.count);
});
const currentPanes = computed<Slot[]>(() => mode.value === 'transform' ? ['input', 'output'] : ['left', 'right']);
const pendingImport = computed(() => currentPanes.value.some((slot) => importing[slot] !== undefined));
const activePane = ref<Slot>('input');
let workbenchTabId: number | undefined;
let contextTarget: { slot: Slot; data: EditorDocument; offset: number } | undefined;

function visibleData(slot: Slot): EditorDocument {
  if (slot === 'left' || slot === 'right') return comparison.value?.[slot] ?? documents[slot].data;
  return documents[slot].data;
}

async function prepareDocument(data: DocumentData): Promise<EditorDocument> {
  const text = typeof data.source === 'string' ? data.source : await readSource(data.source, MAX_OUTPUT_BYTES);
  // Split on LF only so CodeMirror and the worker use the same original UTF-16 offsets.
  return { ...data, text: Text.of(text.split('\n')) };
}

function operationSource(data: EditorDocument): Source {
  return data.source ?? data.text.toString();
}

function clearComparison() {
  comparison.value = undefined;
  differenceIndex.value = -1;
  delete view.left;
  delete view.right;
}

function cancelOperation() {
  engine.cancel();
  active.value = undefined;
  notice.value = { key: 'cancelled' };
}

function cancelSlotOperation(slot: Slot) {
  if (active.value?.mode === (slot === 'left' || slot === 'right' ? 'compare' : 'transform')) cancelOperation();
}

function setDocument(slot: Slot, data: EditorDocument, name?: string) {
  cancelSlotOperation(slot);
  documents[slot] = { data, name };
  if ((slot === 'left' || slot === 'right') && comparison.value) {
    const other = slot === 'left' ? 'right' : 'left';
    documents[other] = { ...documents[other], data: comparison.value[other] };
    clearComparison();
  } else if (slot === 'output') {
    outputEdited = true;
    outputName.value ||= 'json-forge.txt';
  } else if (slot === 'input' && !outputEdited) {
    documents.output = { data: emptyDocument };
    outputName.value = '';
    delete view.output;
  }
  delete view[slot];
  notice.value = undefined;
}

function edit(slot: Slot, text: Text, wrapColumns: number) {
  importers[slot].cancel();
  delete importing[slot];
  setDocument(slot, { text, wrapColumns }, documents[slot].name);
}

function paste(slot: Slot, from: number, to: number, value: string) {
  const { text } = visibleData(slot);
  void loadDocument(slot, text.sliceString(0, from) + value + text.sliceString(to), documents[slot].name);
}

function clearDocument(slot: Slot) {
  importers[slot].cancel();
  delete importing[slot];
  setDocument(slot, emptyDocument);
}

function describe(error: unknown): Failure {
  if (error instanceof JobFailure || error instanceof WorkbenchError) return error.detail;
  return { code: 'operationFailed' };
}

function failureMessage({ code, params }: Failure): string {
  const values = Object.fromEntries(Object.entries(params ?? {}).map(([key, value]) => [key, n(value)]));
  return t(`errors.${code}`, values);
}

function positionLabel(current: number, total: number): string {
  return t('ui.progress', { current: n(current), total: n(total) });
}

function report(error: unknown, defaultSlot?: Slot) {
  if (wasCancelled(error)) return;
  const failure = describe(error);
  notice.value = { failure, slot: failure.side ?? defaultSlot };
}

function locateError() {
  const current = noticeError.value;
  const offset = current?.failure.offset;
  if (current?.slot && offset !== undefined) showPosition(current.slot, { from: offset, to: offset + 1 }, 'error');
}

async function loadDocument(slot: Slot, source: Source, name?: string) {
  const worker = importers[slot];
  const ticket = {};
  cancelSlotOperation(slot);
  worker.cancel();
  importing[slot] = ticket;
  notice.value = undefined;
  try {
    const result = await worker.run('import', { source, maxBytes: slot === 'output' ? MAX_OUTPUT_BYTES : undefined });
    if (importing[slot] !== ticket) return;
    const data = await prepareDocument(result);
    if (importing[slot] === ticket) setDocument(slot, data, name);
  } catch (error) {
    if (importing[slot] === ticket) report(error, slot);
  } finally {
    if (importing[slot] === ticket) delete importing[slot];
  }
}

function cancelCurrent() {
  if (active.value) cancelOperation();
  for (const slot of currentPanes.value) {
    if (importing[slot] === undefined) continue;
    importers[slot].cancel();
    delete importing[slot];
    notice.value = { key: 'importCancelled' };
  }
}

async function transform(operation: Transform) {
  if (active.value) return;
  const ticket = { mode: 'transform' as const };
  const original = documents.input;
  active.value = ticket;
  notice.value = undefined;
  try {
    const result = await engine.run('transform', { operation, source: operationSource(original.data) });
    if (active.value !== ticket || documents.input !== original) return;
    const data = await prepareDocument(result);
    if (active.value !== ticket || documents.input !== original) return;
    delete view.output;
    documents.output = { data };
    outputEdited = false;
    const extension = operation === 'format' || operation === 'minify' ? '.json' : '.txt';
    const base = original.name?.replace(/\.[^.]+$/, '') || 'json-forge';
    outputName.value = base + '-' + operation + extension;
    notice.value = { key: operation };
  } catch (error) {
    if (active.value === ticket) report(error, 'input');
  } finally {
    if (active.value === ticket) active.value = undefined;
  }
}

async function compare() {
  if (active.value) return;
  const ticket = { mode: 'compare' as const };
  const left = documents.left;
  const right = documents.right;
  active.value = ticket;
  clearComparison();
  notice.value = undefined;
  try {
    const result = await engine.run('compare', { left: operationSource(left.data), right: operationSource(right.data) }, 10000);
    if (active.value !== ticket || documents.left !== left || documents.right !== right) return;
    const [leftData, rightData] = await Promise.all([prepareDocument(result.left), prepareDocument(result.right)]);
    if (active.value !== ticket || documents.left !== left || documents.right !== right) return;
    comparison.value = { ...result, left: leftData, right: rightData };
    const count = result.differences.length;
    notice.value = count ? { key: 'differences', count } : { key: 'identical' };
    if (result.differences.length) navigateDifference(0);
  } catch (error) {
    if (active.value === ticket) report(error);
  } finally {
    if (active.value === ticket) active.value = undefined;
  }
}

function showPosition(slot: Slot, range: Match, kind: FocusKind) {
  view[slot] = { range: { ...range }, kind };
}

const differenceMarks = computed(() => ({
  left: comparison.value?.differences.map(({ left }) => left),
  right: comparison.value?.differences.map(({ right }) => right),
}));

function navigateDifference(index: number) {
  const differences = comparison.value?.differences;
  if (!differences?.length) return;
  const wrapped = (index + differences.length) % differences.length;
  const difference = differences[wrapped];
  if (!difference) return;
  differenceIndex.value = wrapped;
  showPosition('left', difference.left, 'difference');
  showPosition('right', difference.right, 'difference');
}

function download(source: Source, name: string) {
  const url = URL.createObjectURL(downloadBlob(source));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

async function downloadResult() {
  const data = documents.output.data;
  const name = outputName.value;
  try {
    download(await exportSource(data), name);
  } catch (error) {
    report(error, 'output');
  }
}

async function exportSource({ source, text }: EditorDocument): Promise<Source> {
  if (source !== undefined) return source;
  const value = text.toString();
  return text.length <= MAX_INLINE_PASTE ? value : exporter.run('export', { source: value });
}

async function copy() {
  const data = documents.output.data;
  try {
    const source = await exportSource(data);
    if (typeof source === 'string' || hasIsolatedSurrogates(source)) {
      await navigator.clipboard.writeText(typeof source === 'string' ? source : data.text.toString());
    } else {
      await navigator.clipboard.write([new ClipboardItem({ 'text/plain': source.slice(0, source.size, 'text/plain') })]);
    }
    notice.value = { key: 'copied' };
  } catch (error) {
    if (error instanceof JobFailure || error instanceof WorkbenchError) report(error, 'output');
    else notice.value = { failure: { code: 'clipboard' } };
  }
}

const searchOpen = ref(false);
const searchMode = ref<'text' | 'path'>('text');
const searchInput = ref<HTMLInputElement>();
const searchTarget = ref<Slot>('input');
const textQuery = ref('');
const pathQuery = ref('');
const textReplacement = ref('');
const pathReplacement = ref('');
const query = computed({
  get: () => searchMode.value === 'path' ? pathQuery.value : textQuery.value,
  set: (value: string) => {
    if (searchMode.value === 'path') pathQuery.value = value;
    else textQuery.value = value;
  },
});
const replacement = computed({
  get: () => searchMode.value === 'path' ? pathReplacement.value : textReplacement.value,
  set: (value: string) => {
    if (searchMode.value === 'path') pathReplacement.value = value;
    else textReplacement.value = value;
  },
});
const caseSensitive = ref(false);
const useRegex = ref(false);
const REGEX_TIMEOUT = 5000;
const matchTotal = ref<number>();
const matchIndex = ref(-1);
const pathMatch = shallowRef<JsonLocation>();
const navigating = ref(false);
const replacing = ref(false);
const canReplace = computed(() => !!matchTotal.value && !navigating.value && !replacing.value);
const searchState = shallowRef<'searching' | 'noMatches' | Failure>();
const searchMessage = computed(() => {
  if (replacing.value) return t('search.replacing');
  const state = searchState.value;
  if (typeof state === 'string') return t(`search.${state}`);
  if (!state) return '';
  const message = failureMessage(state);
  if (state.line === undefined || state.column === undefined) return message;
  return t('status.withLocation', {
    message, location: t('status.location', { line: n(state.line), column: n(state.column) }),
  });
});
const searchData = computed(() => visibleData(searchTarget.value));
const searchImport = computed(() => importing[searchTarget.value]);
const searchRevision = ref(0);
let searchTimer: ReturnType<typeof setTimeout> | undefined;
let searchGeneration = 0;
let navigationGeneration = 0;
let searchResume: { offset: number; after: Position } | undefined;

function presentMatch(slot: Slot, position: Position) {
  const { from, to, path } = position.match;
  pathMatch.value = path === undefined ? undefined : { from, to, path };
  showPosition(slot, { from, to }, 'search');
  matchIndex.value = position.index;
}

async function copyLocation(kind: CopyNodeKind, data: EditorDocument, node: JsonLocation) {
  try {
    await navigator.clipboard.writeText(kind === 'path' ? node.path : data.text.sliceString(node.from, node.to));
    notice.value = { key: kind === 'path' ? 'pathCopied' : 'nodeCopied' };
  } catch {
    notice.value = { failure: { code: 'nodeClipboard' } };
  }
}

async function copyNode(slot: Slot, kind: CopyNodeKind, offset: number) {
  const data = visibleData(slot);
  nodeWorker.cancel();
  try {
    const node = await nodeWorker.run('jsonNode', { source: operationSource(data), offset });
    if (currentPanes.value.includes(slot) && visibleData(slot) === data) await copyLocation(kind, data, node);
  } catch (error) {
    if (currentPanes.value.includes(slot) && visibleData(slot) === data) report(error, slot);
  }
}

function saveContextTarget(slot: Slot, offset: number) {
  contextTarget = { slot, data: visibleData(slot), offset };
}

function clearContextTarget() {
  contextTarget = undefined;
}

function handleContextCommand(message: unknown) {
  if (!message || typeof message !== 'object' || !('type' in message) || message.type !== COPY_NODE_MESSAGE ||
    !('tabId' in message) || workbenchTabId === undefined || message.tabId !== workbenchTabId ||
    !('kind' in message) || (message.kind !== 'path' && message.kind !== 'value')) return;
  const target = contextTarget;
  clearContextTarget();
  if (target && currentPanes.value.includes(target.slot) && visibleData(target.slot) === target.data) {
    void copyNode(target.slot, message.kind, target.offset);
  }
}

function copyPathMatch(kind: CopyNodeKind) {
  if (pathMatch.value) void copyLocation(kind, searchData.value, pathMatch.value);
}

watch([searchOpen, searchMode, searchTarget, searchData, searchImport, query, caseSensitive, useRegex, searchRevision], () => {
  const generation = ++searchGeneration;
  const resume = searchResume;
  searchResume = undefined;
  clearTimeout(searchTimer);
  searchWorker.cancel();
  navigating.value = false;
  replacing.value = false;
  matchIndex.value = -1;
  matchTotal.value = undefined;
  pathMatch.value = undefined;
  for (const slot of currentPanes.value) {
    if (view[slot]?.kind === 'search') delete view[slot];
  }
  searchState.value = undefined;
  if (!searchOpen.value || !query.value || searchImport.value) return;
  const slot = searchTarget.value;
  const data = searchData.value;
  const keyword = query.value;
  const exact = caseSensitive.value;
  const regex = useRegex.value;
  const pathSearch = searchMode.value === 'path';
  searchState.value = 'searching';
  searchTimer = setTimeout(async () => {
    try {
      const source = operationSource(data);
      const result = pathSearch
        ? await searchWorker.run('jsonPath', { source, query: keyword, after: resume?.after })
        : await searchWorker.run('search', {
          source, query: keyword, caseSensitive: exact, regex, offset: resume?.offset,
        }, regex ? REGEX_TIMEOUT : 30000);
      if (generation !== searchGeneration) return;
      matchTotal.value = result.total;
      searchState.value = result.total ? undefined : 'noMatches';
      if (result.position) presentMatch(slot, result.position);
    } catch (error) {
      if (generation === searchGeneration && !wasCancelled(error)) searchState.value = describe(error);
    }
  }, 100);
}, { flush: 'sync' });

async function navigateSearch(direction: number) {
  if (!matchTotal.value || replacing.value) return;
  const generation = searchGeneration;
  const navigation = ++navigationGeneration;
  navigating.value = true;
  const slot = searchTarget.value;
  const index = (matchIndex.value + direction + matchTotal.value) % matchTotal.value;
  matchIndex.value = index;
  try {
    const position = await searchWorker.run('position', { index }, searchMode.value === 'text' && useRegex.value ? REGEX_TIMEOUT : undefined);
    if (generation === searchGeneration && navigation === navigationGeneration) presentMatch(slot, position);
  } catch (error) {
    if (generation === searchGeneration && navigation === navigationGeneration && !wasCancelled(error)) {
      matchTotal.value = undefined;
      matchIndex.value = -1;
      pathMatch.value = undefined;
      if (view[slot]?.kind === 'search') delete view[slot];
      searchState.value = describe(error);
    }
  } finally {
    if (generation === searchGeneration && navigation === navigationGeneration) navigating.value = false;
  }
}

async function replaceSearch(all: boolean) {
  if (!canReplace.value) return;
  const generation = searchGeneration;
  const slot = searchTarget.value;
  const original = searchData.value;
  const index = all ? undefined : matchIndex.value;
  const pathSearch = searchMode.value === 'path';
  replacing.value = true;
  notice.value = undefined;
  try {
    const result = await searchWorker.run('replace', { value: replacement.value, index },
      !pathSearch && useRegex.value ? REGEX_TIMEOUT : 30000);
    if (generation !== searchGeneration) return;
    if (result.document) {
      const data = await prepareDocument(result.document);
      if (generation !== searchGeneration) return;
      const { from, to, end } = result.change;
      if (index !== undefined) {
        searchResume = {
          offset: end + (from === to ? 1 : 0),
          after: { index, match: { from, to: end } },
        };
      }
      const applied = paneEditors[slot]?.replaceRange(original.text, { from, to }, data.text.slice(from, end));
      if (!applied) return;
    } else if (!all) {
      replacing.value = false;
      void navigateSearch(1);
    }
    notice.value = { key: 'replaced', count: result.count };
  } catch (error) {
    if (generation !== searchGeneration || wasCancelled(error)) return;
    const failure = describe(error);
    if (failure.code === 'workerTimeout' || failure.code === 'workerInterrupted' || failure.code === 'staleMatch') {
      searchRevision.value++;
    }
    notice.value = { failure };
  } finally {
    searchResume = undefined;
    if (generation === searchGeneration) replacing.value = false;
  }
}

async function openSearch(kind: 'text' | 'path' = 'text') {
  if (!searchOpen.value || searchMode.value !== kind) searchTarget.value = activePane.value;
  searchMode.value = kind;
  searchOpen.value = true;
  await nextTick();
  searchInput.value?.focus();
  searchInput.value?.select();
}

function setMode(next: Mode) {
  if (mode.value === next) return;
  if (active.value) cancelOperation();
  searchOpen.value = false;
  mode.value = next;
  activePane.value = next === 'transform' ? 'input' : 'left';
  notice.value = undefined;
}

async function toggleTitleEditor() {
  if (titleOpen.value) {
    closeTitleEditor();
    return;
  }
  titleDraft.value = document.title;
  titleOpen.value = true;
  await nextTick();
  titleInput.value?.focus();
  titleInput.value?.select();
}

function closeTitleEditor(restoreFocus = true) {
  titleOpen.value = false;
  if (restoreFocus) titleButton.value?.focus();
}

function saveTabTitle() {
  document.title = titleDraft.value.trim() || defaultTabTitle;
  closeTitleEditor();
}

function dismissTitleEditor(event: PointerEvent) {
  if (titleOpen.value && event.target instanceof Node && !titleEditor.value?.contains(event.target)) {
    closeTitleEditor(false);
  }
}

function keyboard(event: KeyboardEvent) {
  if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'f') {
    event.preventDefault();
    void openSearch();
  } else if (event.key === 'Escape' && titleOpen.value) {
    event.preventDefault();
    closeTitleEditor();
  } else if (event.key === 'Escape' && searchOpen.value) {
    event.preventDefault();
    searchOpen.value = false;
  }
}

onMounted(() => {
  window.addEventListener('keydown', keyboard);
  window.addEventListener('pointerdown', dismissTitleEditor);
  window.addEventListener('contextmenu', clearContextTarget, true);
  if (!browser?.runtime?.id) return;
  browser.runtime.onMessage.addListener(handleContextCommand);
  void browser.tabs.getCurrent().then((tab) => { workbenchTabId = tab?.id; })
    .catch((error: unknown) => console.error('Unable to identify the JSON Forge tab', error));
});
onUnmounted(() => {
  window.removeEventListener('keydown', keyboard);
  window.removeEventListener('pointerdown', dismissTitleEditor);
  window.removeEventListener('contextmenu', clearContextTarget, true);
  browser?.runtime?.onMessage?.removeListener(handleContextCommand);
  clearTimeout(searchTimer);
  searchGeneration++;
  for (const worker of [engine, searchWorker, nodeWorker, exporter, ...Object.values(importers)]) worker.cancel();
});
</script>

<template>
  <main class="workbench">
    <header class="masthead">
      <div class="brand">
        <span class="brand-mark" aria-hidden="true">{ }</span><h1>{{ defaultTabTitle }}</h1>
        <div ref="titleEditor" class="tab-title-editor">
          <button ref="titleButton" type="button" class="tab-title-button" :aria-label="t('ui.renameTab')"
            :title="t('ui.renameTab')" :aria-expanded="titleOpen" :aria-controls="titleOpen ? 'tab-title-form' : undefined"
            @click="toggleTitleEditor">
            <svg class="pencil-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor"
              stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="m14.5 5 4 4M4 20l4.5-1 11-11a2.8 2.8 0 0 0-4-4l-11 11L4 20Z" />
            </svg>
          </button>
          <form v-if="titleOpen" id="tab-title-form" class="tab-title-form" @submit.prevent="saveTabTitle">
            <label for="tab-title">{{ t('ui.tabTitle') }}</label>
            <input id="tab-title" ref="titleInput" v-model="titleDraft" type="text" :placeholder="defaultTabTitle">
            <div class="tab-title-actions">
              <button type="button" @click="closeTitleEditor()">{{ t('ui.cancelTabTitle') }}</button>
              <button type="submit" class="primary">{{ t('ui.saveTabTitle') }}</button>
            </div>
          </form>
        </div>
      </div>
      <nav class="mode-switch" :aria-label="t('ui.mode')">
        <button type="button" :aria-pressed="mode === 'transform'" @click="setMode('transform')">{{ t('ui.transform') }}</button>
        <button type="button" :aria-pressed="mode === 'compare'" @click="setMode('compare')">{{ t('ui.compareMode') }}</button>
      </nav>
      <div class="header-actions">
        <button type="button" class="search-toggle" aria-keyshortcuts="Control+F Meta+F" @click="openSearch('text')">
          {{ t('search.open') }} <kbd>Ctrl / ⌘ + F</kbd>
        </button>
        <button type="button" :aria-expanded="searchOpen && searchMode === 'path'" @click="openSearch('path')">{{ t('jsonPath.open') }}</button>
        <span class="language-picker">
          <span class="language-icon" aria-hidden="true"></span>
          <select v-model="locale" :aria-label="t('ui.language')">
            <option v-for="(name, code) in localeNames" :key="code" :value="code" :lang="code">{{ name }}</option>
          </select>
        </span>
      </div>
    </header>

    <div class="toolbar" :aria-label="t('ui.toolbar')">
      <template v-if="mode === 'transform'">
        <div class="toolbar-group">
          <button v-for="action in actions" :key="action" type="button"
            :class="{ primary: action === 'format' }" :disabled="!!active || pendingImport" @click="transform(action)">
            {{ t(`actions.${action}`) }}
          </button>
        </div>
        <div class="toolbar-group export">
          <button type="button" :disabled="!outputName || !!importing.output" @click="copy">{{ t('ui.copy') }}</button>
          <button type="button" :disabled="!outputName || !!importing.output" @click="downloadResult">{{ t('ui.download') }}</button>
        </div>
      </template>
      <template v-else>
        <div class="toolbar-group">
          <button class="primary" type="button" :disabled="!!active || pendingImport" @click="compare">{{ t('ui.compare') }}</button>
          <template v-if="comparison?.differences.length">
            <button type="button" @click="navigateDifference(differenceIndex - 1)">{{ t('ui.previousDiff') }}</button>
            <span class="position-label">{{ positionLabel(differenceIndex + 1, comparison.differences.length) }}</span>
            <button type="button" @click="navigateDifference(differenceIndex + 1)">{{ t('ui.nextDiff') }}</button>
          </template>
        </div>
        <div class="toolbar-group export">
          <button type="button" :disabled="!comparison?.patch"
            @click="comparison?.patch && download(comparison.patch, 'json-forge.diff')">{{ t('ui.downloadDiff') }}</button>
        </div>
      </template>
      <button v-if="active || pendingImport" type="button" @click="cancelCurrent">{{ t('ui.cancel') }}</button>
    </div>

    <div v-if="searchOpen" class="search-bar" role="search" :aria-label="t(searchMode === 'path' ? 'jsonPath.open' : 'search.label')">
      <select v-model="searchTarget" :aria-label="t('search.scope')">
        <option v-for="pane in currentPanes" :key="pane" :value="pane">{{ t(`panes.${pane}`) }}</option>
      </select>
      <input ref="searchInput" v-model="query" type="search" maxlength="1024" :aria-label="t(searchMode === 'path' ? 'jsonPath.open' : 'search.query')"
        :placeholder="searchMode === 'path' ? 'items[*].name' : t(useRegex ? 'search.regexPlaceholder' : 'search.textPlaceholder')"
        @keydown.enter.prevent="navigateSearch($event.shiftKey ? -1 : 1)">
      <template v-if="searchMode === 'text'">
        <label class="search-option"><input v-model="caseSensitive" type="checkbox">{{ t('search.caseSensitive') }}</label>
        <label class="search-option"><input v-model="useRegex" type="checkbox">{{ t('search.regex') }}</label>
      </template>
      <span aria-live="polite" class="position-label">{{ searchMessage || (matchTotal ? positionLabel(matchIndex + 1, matchTotal) : '') }}</span>
      <button type="button" :disabled="!matchTotal || replacing" @click="navigateSearch(-1)">{{ t('search.previous') }}</button>
      <button type="button" :disabled="!matchTotal || replacing" @click="navigateSearch(1)">{{ t('search.next') }}</button>
      <button type="button" @click="searchOpen = false">{{ t('search.close') }}</button>
      <div v-if="pathMatch" class="path-result">
        <code :title="pathMatch.path">{{ pathMatch.path }}</code>
        <button type="button" @click="copyPathMatch('path')">{{ t('jsonPath.copyPath') }}</button>
        <button type="button" @click="copyPathMatch('value')">{{ t('jsonPath.copyValue') }}</button>
      </div>
      <div class="replacement-row">
        <textarea v-model="replacement" rows="1" :disabled="replacing" :aria-label="t('search.replacement')"
          :placeholder="t(searchMode === 'path' ? 'jsonPath.replacementPlaceholder' : 'search.replacementPlaceholder')"></textarea>
        <button type="button" :disabled="!canReplace" @click="replaceSearch(false)">{{ t('search.replaceCurrent') }}</button>
        <button type="button" :disabled="!canReplace" @click="replaceSearch(true)">{{ t('search.replaceAll') }}</button>
      </div>
    </div>

    <div class="status" :class="{ 'status-error': noticeError }" role="status">
      <template v-if="active || pendingImport"><span class="busy-dot"></span>{{ t(pendingImport ? 'status.opening' : 'status.working') }}</template>
      <template v-else-if="notice">
        {{ noticeMessage }}
        <button v-if="noticeError?.slot && noticeError.failure.offset !== undefined" type="button" class="text-button"
          @click="locateError">
          {{ t('ui.locate') }}
        </button>
      </template>
      <template v-else>{{ t(mode === 'transform' ? 'status.transformHint' : 'status.compareHint') }}</template>
    </div>

    <div class="panes">
      <DocumentPane v-for="pane in currentPanes" :key="pane" :title="t(`panes.${pane}`)"
        :ref="instance => paneEditors[pane] = (instance as InstanceType<typeof DocumentPane> | null) ?? undefined"
        :text="visibleData(pane).text" :wrap-columns="visibleData(pane).wrapColumns" :file-name="documents[pane].name"
        :allow-file="pane !== 'output'"
        :changes="pane === 'left' || pane === 'right' ? differenceMarks[pane] : undefined"
        :change-kind="pane === 'left' ? 'removed' : 'added'"
        :focus-range="view[pane]?.range" :focus-kind="view[pane]?.kind"
        @activate="activePane = pane"
        @context-target="offset => saveContextTarget(pane, offset)"
        @copy-node="(kind, offset) => copyNode(pane, kind, offset)"
        @edit="(text, wrapColumns) => edit(pane, text, wrapColumns)" @clear="clearDocument(pane)"
        @large-paste="(from, to, text) => paste(pane, from, to, text)"
        @import-source="loadDocument(pane, $event, $event.name)" />
    </div>
  </main>
</template>
