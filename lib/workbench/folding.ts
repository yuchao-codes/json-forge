import { codeFolding, foldEffect, foldedRanges, syntaxTree, unfoldEffect } from '@codemirror/language';
import type { EditorState, Range, StateEffect, Text } from '@codemirror/state';
import { Decoration, EditorView, ViewPlugin, WidgetType } from '@codemirror/view';
import type { ViewUpdate } from '@codemirror/view';
import type { Match } from './search.ts';

function foldAt(state: EditorState, start: number): Match | undefined {
  let range: Match | undefined;
  foldedRanges(state).between(start, start, (from, to) => {
    if (from === start) range = { from, to };
  });
  return range;
}

export function revealFoldedRange(state: EditorState, range: Match) {
  const start = Math.min(range.from, state.doc.length);
  const end = Math.min(range.to, state.doc.length);
  const effects: StateEffect<Match>[] = [];
  foldedRanges(state).between(start, end, (from, to) => {
    if (from < end && to > start || start === end && from <= start && start < to) {
      effects.push(unfoldEffect.of({ from, to }));
    }
  });
  return effects;
}

// The viewport parser may stop before a large container's closing delimiter.
async function findClosingBracket(doc: Text, open: number, current: () => boolean) {
  const expected: (']' | '}')[] = [];
  let inString = false;
  let escaped = false;
  const chunkSize = 128 * 1024;
  for (let offset = open; offset < doc.length && current(); offset += chunkSize) {
    const chunk = doc.sliceString(offset, Math.min(doc.length, offset + chunkSize));
    for (let index = 0; index < chunk.length; index++) {
      const char = chunk[index];
      if (inString) {
        if (escaped) escaped = false;
        else if (char === '\\') escaped = true;
        else if (char === '"') inString = false;
      } else if (char === '"') {
        inString = true;
      } else if (char === '{' || char === '[') {
        expected.push(char === '{' ? '}' : ']');
      } else if (char === '}' || char === ']') {
        if (expected.pop() !== char) return;
        if (!expected.length) return offset + index;
      }
    }
    if (offset + chunkSize < doc.length) await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
}

function foldButton(view: EditorView, array: boolean, expanded: boolean, action: (button: HTMLButtonElement) => void,
  placeholder = false) {
  const button = view.dom.ownerDocument.createElement('button');
  const phrase = expanded
    ? (array ? 'Collapse array' : 'Collapse object')
    : (array ? 'Expand array' : 'Expand object');
  const label = view.state.phrase(phrase);
  button.type = 'button';
  button.className = placeholder ? 'json-fold-button json-fold-placeholder' : 'json-fold-button json-fold-arrow';
  button.textContent = placeholder ? '…' : expanded ? '▾' : '▸';
  button.title = label;
  button.setAttribute('aria-label', label);
  button.setAttribute('aria-expanded', String(expanded));
  button.addEventListener('mousedown', (event) => event.preventDefault());
  button.addEventListener('click', () => {
    if (view.dom.ownerDocument.activeElement === button) view.focus();
    action(button);
  });
  return button;
}

class FoldControl extends WidgetType {
  readonly array: boolean;
  readonly expanded: boolean;
  readonly openOffset: number;
  readonly closeOffset: number | undefined;

  constructor(array: boolean, expanded: boolean, openOffset: number, closeOffset: number | undefined) {
    super();
    this.array = array;
    this.expanded = expanded;
    this.openOffset = openOffset;
    this.closeOffset = closeOffset;
  }

  override eq(other: FoldControl) {
    return this.array === other.array && this.expanded === other.expanded
      && this.openOffset === other.openOffset && this.closeOffset === other.closeOffset;
  }

  toDOM(view: EditorView) {
    const marker = view.dom.ownerDocument.createElement('span');
    marker.className = 'json-fold-marker';
    marker.append(foldButton(view, this.array, this.expanded, (button) => {
      const anchor = view.posAtDOM(marker);
      const open = anchor + this.openOffset;
      if (!this.expanded) {
        const range = foldAt(view.state, open + 1);
        if (range) view.dispatch({ effects: unfoldEffect.of(range) });
        return;
      }
      const { doc } = view.state;
      const fold = (to: number) => {
        const from = open + 1;
        if (to <= from) return;
        const { head } = view.state.selection.main;
        view.dispatch({
          effects: foldEffect.of({ from, to }),
          selection: from <= head && head < to ? { anchor: open } : undefined,
        });
      };
      if (this.closeOffset !== undefined) {
        fold(anchor + this.closeOffset);
        return;
      }
      const current = () => view.state.doc === doc && view.dom.isConnected;
      button.disabled = true;
      void findClosingBracket(doc, open, current).then((close) => {
        button.disabled = false;
        if (close !== undefined && current()) fold(close);
      });
    }));
    return marker;
  }
}

function foldControls(view: EditorView) {
  const { state } = view;
  const tree = syntaxTree(state);
  const controls: Range<Decoration>[] = [];
  for (const { from, to } of view.visibleRanges) {
    tree.iterate({
      from, to,
      enter(node) {
        if (node.from < from || node.from >= to) return;
        // Use the property as the anchor so the arrow stays before the key even if
        // the opening bracket is on another line. Root and array elements have no key.
        const property = node.name === 'Property';
        const container = property ? node.node.lastChild : node.node;
        const array = container?.name === 'Array';
        if (!container || (!array && container.name !== 'Object')) return;
        if (!property && container.parent?.name === 'Property') return;
        const close = container.lastChild;
        const complete = close?.name === (array ? ']' : '}');
        const expanded = !foldAt(state, container.from + 1);
        if (expanded && (complete ? close.from <= container.from + 1 : tree.length >= state.doc.length)) return;
        const openOffset = container.from - node.from;
        const closeOffset = complete ? close.from - node.from : undefined;
        controls.push(Decoration.widget({
          widget: new FoldControl(array, expanded, openOffset, closeOffset),
          side: 1,
        }).range(node.from));
      },
    });
  }
  return Decoration.set(controls, true);
}

export const jsonFolding = [
  codeFolding({
    preparePlaceholder: (state, { from }) => state.doc.sliceString(from - 1, from) === '[',
    placeholderDOM(view, _onclick, array: boolean) {
      return foldButton(view, array, false, (element) => {
        const range = foldAt(view.state, view.posAtDOM(element));
        if (range) view.dispatch({ effects: unfoldEffect.of(range) });
      }, true);
    },
  }),
  ViewPlugin.fromClass(class {
    decorations;

    constructor(view: EditorView) {
      this.decorations = foldControls(view);
    }

    update(update: ViewUpdate) {
      if (update.docChanged || update.viewportChanged ||
        syntaxTree(update.state) !== syntaxTree(update.startState) ||
        foldedRanges(update.state) !== foldedRanges(update.startState)) {
        this.decorations = foldControls(update.view);
      }
    }
  }, { decorations: (plugin) => plugin.decorations }),
];
