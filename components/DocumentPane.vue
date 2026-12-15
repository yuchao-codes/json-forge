<script setup lang="ts">
import { onMounted, onUnmounted, ref, watch } from 'vue';
import { defaultKeymap, history, historyKeymap, isolateHistory } from '@codemirror/commands';
import { json } from '@codemirror/lang-json';
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { Compartment, EditorState, StateEffect, StateField, Transaction } from '@codemirror/state';
import type { Extension, Text } from '@codemirror/state';
import { Decoration, EditorView, keymap, lineNumbers, WidgetType } from '@codemirror/view';
import type { DecorationSet } from '@codemirror/view';
import { tags } from '@lezer/highlight';
import { useWorkbenchI18n } from '@/lib/i18n/workbench';
import type { CopyNodeKind } from '@/lib/workbench/context-menu';
import { MAX_INLINE_PASTE, wrapColumnsFor } from '@/lib/workbench/document';
import { jsonFolding, revealFoldedRange } from '@/lib/workbench/folding';
import type { Match } from '@/lib/workbench/search';

const props = defineProps<{
  title: string;
  text: Text;
  wrapColumns: number;
  fileName?: string;
  allowFile?: boolean;
  changes?: readonly Match[];
  changeKind?: 'added' | 'removed';
  focusRange?: Match;
  focusKind?: 'search' | 'error' | 'difference';
}>();

const emit = defineEmits<{
  edit: [text: Text, wrapColumns: number];
  largePaste: [from: number, to: number, text: string];
  clear: [];
  importSource: [value: File];
  activate: [];
  copyNode: [kind: CopyNodeKind, offset: number];
  contextTarget: [offset: number];
}>();

const host = ref<HTMLDivElement>();
const chooseFile = ref<HTMLInputElement>();
const { t, n, locale } = useWorkbenchI18n();
const wrapping = new Compartment();
const localization = new Compartment();
const noWrapping: Extension = [];
const marksEffect = StateEffect.define<DecorationSet>();
const searchCaret = new class extends WidgetType {
  toDOM(view: EditorView) {
    const marker = view.dom.ownerDocument.createElement('span');
    marker.className = 'mark-search-caret';
    marker.setAttribute('aria-hidden', 'true');
    return marker;
  }
}();
const marksField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, transaction) {
    const effect = transaction.effects.find((entry) => entry.is(marksEffect));
    return effect ? effect.value : value.map(transaction.changes);
  },
  provide: (field) => EditorView.decorations.from(field),
});
const highlight = HighlightStyle.define([
  { tag: tags.propertyName, color: '#8bc6ff' },
  { tag: tags.string, color: '#9fe0b1' },
  { tag: tags.number, color: '#f5bf86' },
  { tag: [tags.bool, tags.null], color: '#cbaaff' },
]);
let view: EditorView | undefined;

function decorations() {
  const length = props.text.length;
  function mark(range: Match, kind: string) {
    const from = Math.max(0, range.from);
    const to = Math.min(length, range.to);
    return from < to ? [Decoration.mark({ class: 'mark-' + kind }).range(from, to)] : [];
  }
  const ranges = (props.changes ?? []).flatMap((range) => mark(range, props.changeKind ?? 'added'));
  const { focusRange, focusKind } = props;
  if (focusRange && focusKind !== 'difference') {
    if (focusKind === 'search' && focusRange.from === focusRange.to) {
      if (focusRange.from <= length) {
        ranges.push(Decoration.widget({ widget: searchCaret }).range(focusRange.from));
      }
    } else {
      ranges.push(...mark(focusRange, focusKind ?? 'search'));
    }
  }
  return Decoration.set(ranges, true);
}

function synchronize(previousFocus?: Match) {
  if (!view) return;
  const { text, focusRange } = props;
  const replaced = view.state.doc !== text;
  if (replaced) {
    view.setState(createState());
    view.scrollDOM.scrollTop = 0;
    view.scrollDOM.scrollLeft = 0;
  }
  const wrap = props.wrapColumns > 0 ? EditorView.lineWrapping : noWrapping;
  view.dispatch({
    effects: [
      ...(wrapping.get(view.state) !== wrap ? [wrapping.reconfigure(wrap)] : []),
      marksEffect.of(decorations()),
      ...(focusRange && (replaced || focusRange !== previousFocus)
        ? [...revealFoldedRange(view.state, focusRange),
          EditorView.scrollIntoView(Math.min(text.length, focusRange.from), { y: 'center', x: 'center' })]
        : []),
    ],
    annotations: Transaction.addToHistory.of(false),
  });
}

function editorLocalization(): Extension {
  return [
    EditorView.contentAttributes.of({ 'aria-label': props.title, spellcheck: 'false', tabindex: '0' }),
    EditorState.phrases.of({
      'Collapse array': t('editor.collapseArray'),
      'Collapse object': t('editor.collapseObject'),
      'Expand array': t('editor.expandArray'),
      'Expand object': t('editor.expandObject'),
      'Selection deleted': t('editor.selectionDeleted'),
      'Control character': t('editor.controlCharacter'),
      'Folded lines': t('editor.foldedLines'),
      'Unfolded lines': t('editor.unfoldedLines'),
      to: t('editor.to'),
      'folded code': t('editor.foldedCode'),
      'Fold line': t('editor.foldLine'),
      'Unfold line': t('editor.unfoldLine'),
      unfold: t('editor.unfold'),
      close: t('search.close'),
    }),
  ];
}

function createState() {
  return EditorState.create({
    doc: props.text,
    extensions: [
      EditorState.lineSeparator.of('\n'),
      localization.of(editorLocalization()),
      lineNumbers(),
      wrapping.of(props.wrapColumns > 0 ? EditorView.lineWrapping : noWrapping),
      marksField,
      json(),
      jsonFolding,
      syntaxHighlighting(highlight),
      history(),
      keymap.of([...defaultKeymap, ...historyKeymap]),
      EditorView.updateListener.of((update) => {
        if (!update.docChanged) return;
        const { doc } = update.state;
        let wrapColumns = Math.min(props.wrapColumns, wrapColumnsFor(doc.length));
        update.changes.iterChangedRanges((_from, _to, from, to) => {
          while (from <= to) {
            const line = doc.lineAt(from);
            wrapColumns = Math.max(wrapColumns, wrapColumnsFor(line.length));
            from = line.to + 1;
          }
        });
        emit('edit', doc, wrapColumns);
      }),
      EditorView.domEventHandlers({
        focus: () => { emit('activate'); },
        paste: (event, editor) => {
          const paste = event.clipboardData?.getData('text/plain');
          if (paste === undefined) return false;
          const selection = editor.state.selection.main;
          event.preventDefault();
          if (paste.length > MAX_INLINE_PASTE) {
            emit('largePaste', selection.from, selection.to, paste);
          } else {
            editor.dispatch({
              changes: { from: selection.from, to: selection.to, insert: paste },
              selection: { anchor: selection.from + paste.length },
              scrollIntoView: true,
              userEvent: 'input.paste',
            });
          }
          return true;
        },
      }),
    ],
  });
}

onMounted(() => {
  view = new EditorView({ parent: host.value, state: createState() });
  synchronize();
});

watch(() => [props.text, props.wrapColumns, props.focusRange, props.focusKind, props.changes] as const,
  (_values, previous) => synchronize(previous[2]));
watch([locale, () => props.title], () => {
  if (!view) return;
  const scroll = view.scrollSnapshot();
  view.dispatch({ effects: localization.reconfigure(editorLocalization()) });
  // CodeMirror redraws its view when the phrase table changes.
  view.dispatch({ effects: scroll });
});
onUnmounted(() => view?.destroy());

function onFile(event: Event) {
  const input = event.currentTarget as HTMLInputElement;
  const file = input.files?.[0];
  if (file) emit('importSource', file);
  input.value = '';
}

function captureContextTarget(event: MouseEvent) {
  if (!view || !(event.target instanceof Element) || !view.contentDOM.contains(event.target)) return;
  let offset = view.state.selection.main.head;
  if (event.button === 2 || (event instanceof PointerEvent && event.pointerType)) {
    const placeholder = event.target.closest('.json-fold-placeholder');
    if (placeholder) {
      // The placeholder begins just after its container's opening bracket.
      offset = view.posAtDOM(placeholder) - 1;
    } else {
      const { pos, assoc } = view.posAndSideAtCoords({ x: event.clientX, y: event.clientY }, false);
      offset = Math.max(0, assoc < 0 ? pos - 1 : pos);
    }
  }
  emit('contextTarget', offset);
}

function copyNode(kind: CopyNodeKind) {
  if (view) emit('copyNode', kind, view.state.selection.main.from);
}

function replaceRange(original: Text, { from, to }: Match, insert: Text): boolean {
  if (!view || view.state.doc !== original) return false;
  view.dispatch({
    changes: { from, to, insert },
    selection: { anchor: from },
    scrollIntoView: true,
    annotations: isolateHistory.of('full'),
    userEvent: 'input.replace',
  });
  return true;
}

defineExpose({ replaceRange });
</script>

<template>
  <section class="document-pane" :aria-label="title">
    <header class="pane-header">
      <div class="pane-title">
        <h2>{{ title }}</h2>
        <span v-if="fileName" class="file-name" :title="fileName">{{ fileName }}</span>
      </div>
      <div v-if="allowFile || text.length" class="pane-actions">
        <input v-if="allowFile" ref="chooseFile" class="visually-hidden" tabindex="-1" type="file"
          :aria-label="t('ui.openPaneFile', { pane: title })" @change="onFile">
        <button v-if="allowFile" class="text-button" type="button" @click="chooseFile?.click()">{{ t('ui.openFile') }}</button>
        <button v-if="text.length" class="text-button" type="button" @click="emit('clear')">{{ t('ui.clear') }}</button>
      </div>
    </header>
    <div ref="host" class="editor-host" :style="{ '--editor-wrap-width': wrapColumns + 'ch' }"
      @contextmenu.capture="captureContextTarget"></div>
    <footer class="pane-footer">
      <span>{{ t('ui.characters', { formattedCount: n(text.length) }, text.length) }}</span>
      <div v-if="text.length" class="pane-actions">
        <button type="button" class="text-button" :title="t('jsonPath.cursorHint')" @click="copyNode('path')">{{ t('jsonPath.copyPath') }}</button>
        <button type="button" class="text-button" :title="t('jsonPath.cursorHint')" @click="copyNode('value')">{{ t('jsonPath.copyValue') }}</button>
      </div>
    </footer>
  </section>
</template>
