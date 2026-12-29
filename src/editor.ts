import {
  Fragment,
  type ResolvedPos,
  Schema,
  Slice,
  type Node as ProseMirrorNode,
} from 'prosemirror-model';
import {
  EditorState,
  Plugin,
  PluginKey,
  Selection,
  TextSelection,
  type Transaction,
} from 'prosemirror-state';
import {
  Decoration,
  DecorationSet,
  EditorView,
  type NodeView,
} from 'prosemirror-view';
import { keymap } from 'prosemirror-keymap';
import { closeHistory, history, redo, undo } from 'prosemirror-history';
import {
  ReplaceStep,
  Step,
  StepMap,
  StepResult,
  type Mappable,
} from 'prosemirror-transform';
import { EntryStamper, orderBetween } from './id';
import { diffEntries, type ChangeRecord } from './changes';
import { formatValue, isPatternValid, parseValue, valuesEqual, type ParsedValue } from './value';
import type {
  Entry,
  IdGenerator,
  InputOption,
  InputWidgetContext,
  RawEntry,
  SchemaDescriptor,
  SchemaDescriptorMap,
  WidgetCleanup,
  WidgetState,
  WidgetUpdateCallback,
} from './input';

export { isPatternValid };

interface EntryCursorSnapshot {
  id: string;
  offset: number;
}

export type EntryChangeHandler = (
  entries: RawEntry[],
  editor: EntryEditor,
) => void;

export interface EntryEditorInputDetail {
  editor: EntryEditor;
  changes: ChangeRecord[];
}

export type EntryEditorInputEvent = CustomEvent<EntryEditorInputDetail>;
export type EntryEditorInputEventListener = (
  this: EntryEditor,
  event: EntryEditorInputEvent,
) => void;

export interface EntrySelectionSnapshot {
  entryId: string;
  key: string;
  field: 'key' | 'value';
  offset: number;
}

export interface EntryEditorSelectionDetail {
  editor: EntryEditor;
  selection: EntrySelectionSnapshot | null;
}

export type EntryEditorSelectionEvent = CustomEvent<EntryEditorSelectionDetail>;
export type EntryEditorSelectionEventListener = (
  this: EntryEditor,
  event: EntryEditorSelectionEvent,
) => void;

export interface EntryEditorOptions {
  entries?: readonly Entry[];
  schema?: SchemaDescriptorMap;
  onChange?: EntryChangeHandler;
  onSave?: EntryChangeHandler;
  className?: string;
  idGenerator?: IdGenerator;
  /** The editor's accessible name. */
  ariaLabel?: string;
  /** Show the text and widgets, but allow no edits. */
  readOnly?: boolean;
  /**
   * Show each key as a fixed label and make only the values editable. Entries
   * can't be added, removed, or split.
   */
  lockKeys?: boolean;
  /** Describes keys that the schema doesn't have. With it, they get no warning style. */
  unknown?: SchemaDescriptor;
  /** Keep an undo history (the default). A nested editor leaves it to the outer one. */
  history?: boolean;
  /** Reads an entry's value. `Informe` uses it to keep untouched values exact. */
  resolveValue?: (entry: Entry, descriptor: SchemaDescriptor | undefined) => ParsedValue;
}

/** A dot next to a field's name, such as "edited". Style it by `[data-marker=name]`. */
export interface InformeMarker {
  name: string;
  label: string;
}

export interface EntryError {
  id: string;
  key: string;
  text: string;
  message: string;
}

/** What the plugins share with the editor. The editor changes it, then redraws. */
interface EditorContext {
  readOnly: boolean;
  lockKeys: boolean;
  unknown: SchemaDescriptor | undefined;
  markers: Record<string, readonly InformeMarker[]>;
  resolveValue: NonNullable<EntryEditorOptions['resolveValue']>;
}

const entrySchema = new Schema({
  nodes: {
    doc: { content: 'entry+' },
    entry: {
      content: 'inline*',
      attrs: {
        disabled: { default: false },
        id: { default: null },
        order: { default: null },
        // A locked entry's key. Its content is then the value alone.
        key: { default: null },
      },
      toDOM(node) {
        const attrs: Record<string, string> = {
          class: `informe-entry${node.attrs.disabled ? ' informe-entry--disabled' : ''}`,
        };

        if (node.attrs.id) {
          attrs['data-entry-id'] = String(node.attrs.id);
        }

        if (node.attrs.order) {
          attrs['data-entry-order'] = String(node.attrs.order);
        }

        return ['div', attrs, 0];
      },
      parseDOM: [
        {
          tag: 'div.informe-entry',
          getAttrs(dom) {
            const element = dom as HTMLElement;

            return {
              disabled: element.classList.contains('informe-entry--disabled'),
              id: element.dataset.entryId ?? null,
              order: element.dataset.entryOrder ?? null,
            };
          },
        },
      ],
    },
    text: { group: 'inline' },
    hard_break: {
      inline: true,
      group: 'inline',
      selectable: false,
      parseDOM: [{ tag: 'br' }],
      toDOM() {
        return ['br'];
      },
    },
  },
});

export function parseEntryText(text: string): { key: string; value: string } {
  const index = text.indexOf(':');

  if (index === -1) {
    return { key: text.trim(), value: '' };
  }

  return {
    key: text.slice(0, index).trim(),
    value: text.slice(index + 1),
  };
}

function parseEntryNodeText(text: string): Entry {
  const index = text.indexOf(':');

  if (index === -1) {
    return { key: text.trim(), value: '' };
  }

  const value = text.slice(index + 1);
  const entry: Entry = {
    key: text.slice(0, index).trim(),
    value,
  };

  if (value === '') {
    entry.hasSeparator = true;
  }

  return entry;
}

/** Where an entry's key and value are in its text. Offsets match document offsets, as a line break is one of each. */
interface EntryParts {
  text: string;
  key: string;
  value: string;
  /** Where the value starts, or -1 without a separator. */
  valueStart: number;
  locked: boolean;
}

function entryParts(node: ProseMirrorNode): EntryParts {
  const text = entryNodeToText(node);

  if (node.attrs.key != null) {
    return {
      text,
      key: String(node.attrs.key),
      value: text,
      valueStart: 0,
      locked: true,
    };
  }

  const colonIndex = text.indexOf(':');

  return {
    text,
    key: (colonIndex === -1 ? text : text.slice(0, colonIndex)).trim(),
    value: colonIndex === -1 ? '' : text.slice(colonIndex + 1),
    valueStart: colonIndex === -1 ? -1 : colonIndex + 1,
    locked: false,
  };
}

function isReplaced(descriptor: SchemaDescriptor | undefined): boolean {
  return descriptor?.widget != null && descriptor.widgetDisplay === 'replace';
}

function entriesToDoc(entries: readonly Entry[], lockKeys = false): ProseMirrorNode {
  const nodes = entries.map((entry) => {
    const text = lockKeys
      ? entry.value
      : entry.value === '' && !entry.hasSeparator
        ? entry.key
        : `${entry.key}:${entry.value}`;
    const content = entryTextToContent(text);

    return entrySchema.nodes.entry.create(
      {
        disabled: entry.disabled ?? false,
        id: entry.id ?? null,
        order: entry.order ?? null,
        key: lockKeys ? entry.key : null,
      },
      content,
    );
  });

  if (nodes.length === 0) {
    nodes.push(entrySchema.nodes.entry.create({}, []));
  }

  return entrySchema.nodes.doc.create(null, nodes);
}

function entryTextToContent(text: string): ProseMirrorNode[] {
  if (!text) {
    return [];
  }

  const content: ProseMirrorNode[] = [];
  const segments = text.split('\n');

  for (const [index, segment] of segments.entries()) {
    if (index > 0) {
      content.push(entrySchema.nodes.hard_break.create());
    }

    if (segment) {
      content.push(entrySchema.text(segment));
    }
  }

  return content;
}

function entryTextToSlice(text: string): Slice {
  return new Slice(Fragment.fromArray(entryTextToContent(text)), 0, 0);
}

class CommitOptionPreviewStep extends Step {
  constructor(
    readonly from: number,
    readonly to: number,
    readonly originalValue: string,
  ) {
    super();
  }

  apply(doc: ProseMirrorNode): StepResult {
    return StepResult.ok(doc);
  }

  getMap(): StepMap {
    return StepMap.empty;
  }

  invert(): Step {
    return new ReplaceStep(
      this.from,
      this.to,
      entryTextToSlice(this.originalValue),
    );
  }

  map(mapping: Mappable): Step | null {
    const from = mapping.mapResult(this.from, 1);
    const to = mapping.mapResult(this.to, -1);

    if (from.deletedAcross && to.deletedAcross) {
      return null;
    }

    return new CommitOptionPreviewStep(from.pos, to.pos, this.originalValue);
  }

  toJSON(): {
    stepType: string;
    from: number;
    to: number;
    originalValue: string;
  } {
    return {
      stepType: 'informeCommitOptionPreview',
      from: this.from,
      to: this.to,
      originalValue: this.originalValue,
    };
  }

  static fromJSON(
    _schema: Schema,
    json: { from: number; to: number; originalValue: string },
  ): CommitOptionPreviewStep {
    return new CommitOptionPreviewStep(
      json.from,
      json.to,
      json.originalValue,
    );
  }
}

Step.jsonID('informeCommitOptionPreview', CommitOptionPreviewStep);

/** The key and value of an entry node, without its id, order, and state. */
function entryText(node: ProseMirrorNode): Entry {
  return node.attrs.key == null
    ? parseEntryNodeText(entryNodeToText(node))
    : { key: String(node.attrs.key), value: entryNodeToText(node) };
}

function entryNodeToText(node: ProseMirrorNode): string {
  let text = '';

  node.forEach((child) => {
    if (child.type === entrySchema.nodes.hard_break) {
      text += '\n';
      return;
    }

    text += child.textContent;
  });

  return text;
}

function docToEntries(doc: ProseMirrorNode): RawEntry[] {
  const entries: RawEntry[] = [];

  doc.forEach((node) => {
    const entry = entryText(node);

    if (node.attrs.id) {
      entry.id = node.attrs.id as string;
    }

    if (node.attrs.order) {
      entry.order = node.attrs.order as string;
    }

    if (node.attrs.disabled) {
      entry.disabled = true;
    }

    entries.push(entry as RawEntry);
  });

  return entries;
}

const replaceEntriesKey = new PluginKey('replaceEntries');
const schemaHintsKey = new PluginKey<DecorationSet>('schemaHints');
const focusedEntryKey = new PluginKey<DecorationSet>('focusedEntry');
const schemaKeyTypeaheadKey = new PluginKey<SchemaKeyTypeaheadPluginState>(
  'schemaKeyTypeahead',
);
export const schemaValueTypeaheadKey =
  new PluginKey<SchemaValueTypeaheadPluginState>('schemaValueTypeahead');

interface SchemaKeyTypeaheadPluginState {
  openRequested: boolean;
  excludeExistingKeysWhenEmpty: boolean;
}

interface SchemaValueTypeaheadPluginState {
  openRequested: boolean;
  previewRequested: boolean;
  showAllOptions: boolean;
}

const inactiveSchemaKeyTypeaheadState: SchemaKeyTypeaheadPluginState = {
  openRequested: false,
  excludeExistingKeysWhenEmpty: false,
};

const inactiveSchemaValueTypeaheadState: SchemaValueTypeaheadPluginState = {
  openRequested: false,
  previewRequested: false,
  showAllOptions: false,
};

export interface SchemaKeyTypeaheadMatch {
  query: string;
  keyText: string;
  replaceFromOffset: number;
  replaceToOffset: number;
}

export interface SchemaKeySuggestion {
  key: string;
  label?: string;
  description?: string;
  type?: string;
  required: boolean;
}

export interface SchemaKeySuggestionOptions {
  excludeKeysWhenQueryEmpty?: ReadonlySet<string>;
}

function hasTooltipContent(descriptor: SchemaDescriptor): boolean {
  return Boolean(
    descriptor.label ||
    descriptor.description ||
    descriptor.required ||
    descriptor.min != null ||
    descriptor.max != null ||
    descriptor.step != null ||
    descriptor.minLength != null ||
    descriptor.maxLength != null ||
    descriptor.pattern != null ||
    descriptor.default != null ||
    descriptor.placeholder != null,
  );
}

function createOptionsButton(
  view: EditorView,
  getPos: () => number | undefined,
  key: string,
): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.contentEditable = 'false';
  button.tabIndex = 0;
  button.className = 'informe-entry-options-button';
  button.setAttribute('aria-label', `Show options for ${key}`);
  button.setAttribute('aria-haspopup', 'listbox');
  button.title = `Show options for ${key}`;

  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');

  const chevron = document.createElementNS(
    'http://www.w3.org/2000/svg',
    'path',
  );
  chevron.setAttribute('d', 'M2.5 5 8 10.5 13.5 5Z');
  svg.append(chevron);
  button.append(svg);

  button.addEventListener('mousedown', (event) => {
    event.preventDefault();
    event.stopPropagation();
  });

  button.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    view.focus();

    const widgetPosition = getPos();
    if (widgetPosition == null) {
      return;
    }

    const { state } = view;
    const $widgetPosition = state.doc.resolve(widgetPosition);
    if ($widgetPosition.parent.type !== entrySchema.nodes.entry) {
      return;
    }

    const valueEnd = $widgetPosition.end();
    const transaction = state.tr
      .setSelection(Selection.near(state.doc.resolve(valueEnd)))
      .setMeta(schemaValueTypeaheadKey, {
        openRequested: true,
        showAllOptions: true,
      });
    view.dispatch(transaction);
  });

  return button;
}

function addValueWhitespaceDecorations(
  decorations: Decoration[],
  value: string,
  valueFrom: number,
): void {
  let leadingSpaces = 0;

  while (value[leadingSpaces] === ' ') {
    leadingSpaces += 1;
  }

  let trailingSpaces = 0;

  while (
    trailingSpaces < value.length - leadingSpaces &&
    value[value.length - trailingSpaces - 1] === ' '
  ) {
    trailingSpaces += 1;
  }

  const decorate = (charOffset: number) => {
    const from = valueFrom + charOffset;
    decorations.push(
      Decoration.inline(from, from + 1, {
        class: 'informe-entry-ws-dot',
      }),
    );
  };

  for (let index = 0; index < leadingSpaces; index++) {
    decorate(index);
  }

  const trailingStart = value.length - trailingSpaces;

  for (let index = trailingStart; index < value.length; index++) {
    decorate(index);
  }
}

function addValueNewlineDecorations(
  decorations: Decoration[],
  value: string,
  valueFrom: number,
): void {
  for (let index = 0; index < value.length; index++) {
    if (value[index] !== '\n') {
      continue;
    }

    decorations.push(
      Decoration.widget(
        valueFrom + index,
        () => {
          const span = document.createElement('span');
          span.contentEditable = 'false';
          span.className = 'informe-entry-newline-marker';
          span.textContent = '\u21B5';
          span.setAttribute('aria-hidden', 'true');
          return span;
        },
        {
          side: -1,
          ignoreSelection: true,
          key: `informe-entry-newline-marker-${index}`,
        },
      ),
    );
  }
}

interface WidgetInstance {
  key: string;
  element: HTMLElement;
  descriptor: SchemaDescriptor;
  offset: number;
  value: string;
  /** What the widget last drew with, to skip updates that change nothing. */
  state: WidgetState;
  /** Set by the widget, for a problem that the text doesn't show. */
  error: string | null;
  updateCallbacks: WidgetUpdateCallback[];
  currentCleanups: Array<WidgetCleanup | void>;
  destroyCallbacks: WidgetCleanup[];
}

interface WidgetEntrySnapshot {
  key: string;
  value: string;
  state: WidgetState;
  descriptor: SchemaDescriptor;
  offset: number;
}

class WidgetInstanceController {
  private readonly instances = new Map<string, WidgetInstance>();
  private view: EditorView | undefined;

  constructor(private readonly context: EditorContext) {}

  /** The widget of an entry, for moving focus to it. */
  elementFor(entryId: string): HTMLElement | undefined {
    return this.instances.get(`id:${entryId}`)?.element;
  }

  errorFor(entryId: string): string | null {
    return this.instances.get(`id:${entryId}`)?.error ?? null;
  }

  setView(view: EditorView): void {
    this.view = view;
  }

  sync(doc: ProseMirrorNode, schema: SchemaDescriptorMap): void {
    const snapshots = this.getWidgetEntrySnapshots(doc, schema);
    const activeKeys = new Set<string>();

    for (const snapshot of snapshots) {
      activeKeys.add(snapshot.key);
      const instance = this.instances.get(snapshot.key);

      if (!instance) {
        continue;
      }

      if (instance.descriptor !== snapshot.descriptor) {
        this.destroyInstance(instance);
        this.instances.delete(snapshot.key);
        continue;
      }

      instance.offset = snapshot.offset;
      this.refreshInstance(instance, snapshot.value, snapshot.state);
    }

    for (const [key, instance] of this.instances) {
      if (!activeKeys.has(key)) {
        this.destroyInstance(instance);
        this.instances.delete(key);
      }
    }
  }

  destroyAll(): void {
    for (const instance of this.instances.values()) {
      this.destroyInstance(instance);
    }

    this.instances.clear();
  }

  getOrCreate(
    key: string,
    descriptor: SchemaDescriptor,
    value: string,
    state: WidgetState,
    offset: number,
    view: EditorView,
    label: string,
  ): HTMLElement {
    this.view = view;
    const existing = this.instances.get(key);

    if (existing && existing.descriptor === descriptor) {
      existing.offset = offset;
      this.refreshInstance(existing, value, state);

      return existing.element;
    }

    if (existing) {
      this.destroyInstance(existing);
      this.instances.delete(key);
    }

    const instance = this.createInstance(key, descriptor, value, state, offset, label);
    this.instances.set(key, instance);
    return instance.element;
  }

  private createInstance(
    key: string,
    descriptor: SchemaDescriptor,
    value: string,
    state: WidgetState,
    offset: number,
    label: string,
  ): WidgetInstance {
    if (!descriptor.widget) {
      throw new Error('Cannot create informe widget without a widget factory.');
    }

    const instance: WidgetInstance = {
      key,
      element: document.createElement('span'),
      descriptor,
      offset,
      value,
      state,
      error: null,
      updateCallbacks: [],
      currentCleanups: [],
      destroyCallbacks: [],
    };
    const context: InputWidgetContext = {
      descriptor,
      label,
      setValue: (nextValue, { group = false } = {}) => {
        this.setText(instance, formatValue(nextValue, descriptor), group);
      },
      setText: (text) => {
        this.setText(instance, text, true);
      },
      setError: (message) => {
        this.setError(instance, message);
      },
      onUpdate: (callback) => {
        instance.updateCallbacks.push(callback);
        instance.currentCleanups.push(undefined);
      },
      onDestroy: (callback) => {
        instance.destroyCallbacks.push(callback);
      },
    };

    instance.element = descriptor.widget(context);
    instance.element.contentEditable = 'false';
    this.updateInstance(instance, value, state);

    return instance;
  }

  private refreshInstance(
    instance: WidgetInstance,
    value: string,
    state: WidgetState,
  ): void {
    if (
      instance.value !== value ||
      instance.state.readOnly !== state.readOnly ||
      instance.state.error !== state.error ||
      !valuesEqual(instance.state.value, state.value)
    ) {
      this.updateInstance(instance, value, state);
    }
  }

  private updateInstance(
    instance: WidgetInstance,
    value: string,
    state: WidgetState,
  ): void {
    instance.value = value;
    instance.state = state;
    const errors: unknown[] = [];

    for (const [index, callback] of instance.updateCallbacks.entries()) {
      this.runCleanup(instance.currentCleanups[index], instance, errors);

      try {
        instance.currentCleanups[index] = callback(value, state);
      } catch (error) {
        this.reportCallbackError(instance, error);
        errors.push(error);
        instance.currentCleanups[index] = undefined;
      }
    }

    this.throwCollectedErrors(errors);
  }

  private destroyInstance(instance: WidgetInstance): void {
    const errors: unknown[] = [];

    for (let index = instance.currentCleanups.length - 1; index >= 0; index--) {
      this.runCleanup(instance.currentCleanups[index], instance, errors);
    }

    for (let index = instance.destroyCallbacks.length - 1; index >= 0; index--) {
      this.runCleanup(instance.destroyCallbacks[index], instance, errors);
    }

    instance.element.remove();
    this.throwCollectedErrors(errors);
  }

  private runCleanup(
    cleanup: WidgetCleanup | void,
    instance: WidgetInstance,
    errors: unknown[],
  ): void {
    if (!cleanup) {
      return;
    }

    try {
      cleanup();
    } catch (error) {
      this.reportCallbackError(instance, error);
      errors.push(error);
    }
  }

  private reportCallbackError(instance: WidgetInstance, error: unknown): void {
    console.error(
      `Informe widget callback failed for type "${String(instance.descriptor.type ?? 'unknown')}".`,
      error,
    );
  }

  private throwCollectedErrors(errors: unknown[]): void {
    if (errors.length === 0) {
      return;
    }

    if (errors.length === 1) {
      throw errors[0];
    }

    throw new AggregateError(errors, 'Informe widget callbacks failed.');
  }

  private setError(instance: WidgetInstance, message: string | null): void {
    if (instance.error === message) {
      return;
    }

    instance.error = message;
    this.view?.dispatch(this.view.state.tr.setMeta(schemaHintsKey, true));
  }

  private setText(instance: WidgetInstance, value: string, group: boolean): void {
    const view = this.view;

    if (!view || this.context.readOnly) {
      return;
    }

    const node = view.state.doc.nodeAt(instance.offset);

    if (!node || node.type !== entrySchema.nodes.entry) {
      return;
    }

    const parts = entryParts(node);

    if (parts.valueStart === -1 || parts.value === value) {
      return;
    }

    const from = instance.offset + 1 + parts.valueStart;
    const to = instance.offset + 1 + parts.text.length;
    // Focus and selection stay where they are: the person is using the widget.
    const transaction = view.state.tr.replaceWith(
      from,
      to,
      entryTextToContent(value),
    );
    view.dispatch(group ? transaction : closeHistory(transaction));
  }

  private getWidgetEntrySnapshots(
    doc: ProseMirrorNode,
    schema: SchemaDescriptorMap,
  ): WidgetEntrySnapshot[] {
    const snapshots: WidgetEntrySnapshot[] = [];

    doc.forEach((node, offset) => {
      if (node.attrs.disabled) {
        return;
      }

      const { key, value, valueStart } = entryParts(node);
      const descriptor = key ? schema[key] : undefined;

      if (valueStart === -1 || !descriptor?.widget) {
        return;
      }

      snapshots.push({
        key: widgetInstanceKey(node, offset, key),
        value,
        state: widgetState(node, descriptor, this.context),
        descriptor,
        offset,
      });
    });

    return snapshots;
  }
}

function widgetState(
  node: ProseMirrorNode,
  descriptor: SchemaDescriptor,
  context: EditorContext,
): WidgetState {
  return {
    ...context.resolveValue(entryFromNode(node), descriptor),
    readOnly: context.readOnly,
  };
}

function widgetInstanceKey(
  node: ProseMirrorNode,
  offset: number,
  key: string,
): string {
  return node.attrs.id ? `id:${String(node.attrs.id)}` : `pos:${offset}:${key}`;
}

/** What the entry's node view draws around the text. It travels on a node decoration. */
interface EntryDetails {
  label?: string;
  markers: readonly InformeMarker[];
  error?: string;
}

const NO_MARKERS: readonly InformeMarker[] = [];

/** Later entries win, so earlier enabled ones with the same key have no effect. */
function overriddenOffsets(doc: ProseMirrorNode): Set<number> {
  const lastByKey = new Map<string, number>();
  const overridden = new Set<number>();

  doc.forEach((node, offset) => {
    const { key } = entryParts(node);

    if (!key || node.attrs.disabled) {
      return;
    }

    const previous = lastByKey.get(key);

    if (previous != null) {
      overridden.add(previous);
    }

    lastByKey.set(key, offset);
  });

  return overridden;
}

function buildDecorations(
  doc: ProseMirrorNode,
  schema: SchemaDescriptorMap,
  context: EditorContext,
  widgetController: WidgetInstanceController,
): DecorationSet {
  const decorations: Decoration[] = [];
  const warnUnknown = !context.unknown && Object.keys(schema).length > 0;
  const overridden = overriddenOffsets(doc);

  doc.forEach((node, offset) => {
    const parts = entryParts(node);
    const { text, key, value, valueStart, locked } = parts;

    if (!text && !locked) {
      return;
    }

    const known = key && Object.hasOwn(schema, key) ? schema[key] : undefined;
    const descriptor = known ?? context.unknown;
    const enabled = !node.attrs.disabled;
    const hasValue = valueStart !== -1;
    const replaced = enabled && hasValue && isReplaced(descriptor);
    const entryId = node.attrs.id ? String(node.attrs.id) : '';
    const error = enabled && hasValue
      ? entryError(node, descriptor, context) ?? widgetController.errorFor(entryId) ?? undefined
      : undefined;
    const markers = context.markers[key] ?? NO_MARKERS;
    const classes = [
      overridden.has(offset) && 'informe-entry--overridden',
      replaced && 'informe-entry--replaced',
      error && 'informe-entry--invalid',
      descriptor?.type === 'json' && 'informe-entry--json',
      locked && !value && !replaced && 'informe-entry--blank',
    ].filter(Boolean).join(' ');
    const attrs: Record<string, string> = {};
    const details: EntryDetails = {
      markers,
      error,
      ...(locked ? { label: descriptor?.label ?? key } : {}),
    };

    if (classes) {
      attrs.class = classes;
    }

    if (hasValue && !locked) {
      attrs.style = `--informe-entry-continuation-indent: ${valueStart + 1}ch;`;
    }

    if (locked && descriptor?.placeholder) {
      attrs['data-placeholder'] = descriptor.placeholder;
    }

    decorations.push(
      Decoration.node(offset, offset + node.nodeSize, attrs, { details }),
    );

    const contentFrom = offset + 1;

    if (!locked) {
      const keyEnd = hasValue ? valueStart - 1 : text.length;

      if (key && warnUnknown && !known) {
        decorations.push(
          Decoration.inline(contentFrom, contentFrom + keyEnd, {
            class: 'informe-entry-key--unknown',
            spellcheck: 'false',
          }),
        );
      }

      if (!hasValue) {
        return;
      }

      decorations.push(
        Decoration.inline(contentFrom, contentFrom + keyEnd, {
          class:
            descriptor && hasTooltipContent(descriptor)
              ? 'informe-entry-key informe-entry-key--has-info'
              : 'informe-entry-key',
          spellcheck: 'false',
        }),
        Decoration.inline(contentFrom + keyEnd, contentFrom + valueStart, {
          class: 'informe-entry-separator',
        }),
        Decoration.widget(
          contentFrom + valueStart,
          () => {
            const span = document.createElement('span');
            span.contentEditable = 'false';
            span.className = 'informe-entry-separator-gap';
            span.textContent = ' ';
            return span;
          },
          {
            side: -2,
            ignoreSelection: true,
            key: 'informe-entry-separator-gap',
          },
        ),
      );
    }

    const valueFrom = contentFrom + valueStart;

    if (
      descriptor?.options &&
      descriptor.options.length > 0 &&
      enabled &&
      !replaced &&
      !context.readOnly
    ) {
      decorations.push(
        Decoration.widget(
          valueFrom + value.length,
          (view, getPos) => createOptionsButton(view, getPos, descriptor.label ?? key),
          {
            side: 1,
            ignoreSelection: true,
            stopEvent: () => true,
            key: [
              'informe-entry-options',
              widgetInstanceKey(node, offset, key),
              key,
            ].join('-'),
          },
        ),
      );
    }

    if (known?.widget && enabled) {
      const widgetKey = widgetInstanceKey(node, offset, key);

      decorations.push(
        Decoration.widget(
          valueFrom,
          (view) =>
            widgetController.getOrCreate(
              widgetKey,
              known,
              value,
              widgetState(node, known, context),
              offset,
              view,
              known.label ?? key,
            ),
          {
            side: -1,
            ignoreSelection: true,
            // The widget's own controls handle their keys, clicks, and pastes.
            stopEvent: () => true,
            key: `informe-entry-widget-${widgetKey}`,
          },
        ),
      );
    }

    if (!value) {
      return;
    }

    decorations.push(
      Decoration.inline(valueFrom, valueFrom + value.length, {
        class: replaced
          ? 'informe-entry-value informe-entry-value--replaced'
          : 'informe-entry-value',
        ...(descriptor?.type && descriptor.type !== 'string' && descriptor.type !== 'any'
          ? { spellcheck: 'false' }
          : {}),
      }),
    );

    if (!replaced) {
      addValueWhitespaceDecorations(decorations, value, valueFrom);

      if (descriptor?.type !== 'json') {
        addValueNewlineDecorations(decorations, value, valueFrom);
      }
    }
  });

  return DecorationSet.create(doc, decorations);
}

function entryError(
  node: ProseMirrorNode,
  descriptor: SchemaDescriptor | undefined,
  context: EditorContext,
): string | undefined {
  return context.resolveValue(entryFromNode(node), descriptor).error;
}

function schemaHintsPlugin(
  schemaRef: { current: SchemaDescriptorMap },
  context: EditorContext,
  widgetController: WidgetInstanceController,
): Plugin {
  return new Plugin({
    key: schemaHintsKey,
    state: {
      init(_, state) {
        return buildDecorations(state.doc, schemaRef.current, context, widgetController);
      },
      apply(transaction, oldDecorations) {
        if (transaction.docChanged || transaction.getMeta(schemaHintsKey)) {
          return buildDecorations(
            transaction.doc,
            schemaRef.current,
            context,
            widgetController,
          );
        }

        return oldDecorations.map(transaction.mapping, transaction.doc);
      },
    },
    props: {
      decorations(state) {
        return schemaHintsKey.getState(state);
      },
    },
    view(view) {
      widgetController.setView(view);

      return {
        // Here, not in `apply`: widgets run host code, which may write back.
        update(updatedView, previousState) {
          widgetController.setView(updatedView);

          if (
            schemaHintsKey.getState(updatedView.state) !==
            schemaHintsKey.getState(previousState)
          ) {
            widgetController.sync(updatedView.state.doc, schemaRef.current);
          }
        },
        destroy() {
          widgetController.destroyAll();
        },
      };
    },
  });
}

function buildFocusedEntryDecorations(state: EditorState): DecorationSet {
  if (!state.selection.empty) {
    return DecorationSet.empty;
  }

  const { $from } = state.selection;
  let depth = $from.depth;

  while (depth > 0 && $from.node(depth).type !== entrySchema.nodes.entry) {
    depth--;
  }

  if (depth === 0) {
    return DecorationSet.empty;
  }

  const from = $from.before(depth);
  const node = $from.node(depth);

  return DecorationSet.create(state.doc, [
    Decoration.node(from, from + node.nodeSize, {
      class: 'informe-entry--focused',
    }),
  ]);
}

function focusedEntryPlugin(): Plugin {
  let focused = false;

  return new Plugin({
    key: focusedEntryKey,
    state: {
      init() {
        return DecorationSet.empty;
      },
      apply(transaction, oldDecorations, _, state) {
        const meta = transaction.getMeta(focusedEntryKey);

        if (meta?.focused === true) {
          focused = true;
          return buildFocusedEntryDecorations(state);
        }

        if (meta?.focused === false) {
          focused = false;
          return DecorationSet.empty;
        }

        if (transaction.docChanged || transaction.selectionSet) {
          return focused
            ? buildFocusedEntryDecorations(state)
            : DecorationSet.empty;
        }

        return focused
          ? oldDecorations.map(transaction.mapping, transaction.doc)
          : DecorationSet.empty;
      },
    },
    props: {
      decorations(state) {
        return focusedEntryKey.getState(state);
      },
      handleDOMEvents: {
        focus(view) {
          view.dispatch(view.state.tr.setMeta(focusedEntryKey, { focused: true }));
          return false;
        },
        blur(view) {
          view.dispatch(view.state.tr.setMeta(focusedEntryKey, { focused: false }));
          return false;
        },
      },
    },
  });
}

export function getSchemaKeyTypeaheadMatch(
  text: string,
  cursorOffset: number,
): SchemaKeyTypeaheadMatch | undefined {
  if (cursorOffset < 0 || cursorOffset > text.length) {
    return undefined;
  }

  const colonIndex = text.indexOf(':');

  if (colonIndex !== -1) {
    return undefined;
  }

  return {
    query: text.slice(0, cursorOffset).trim(),
    keyText: text,
    replaceFromOffset: 0,
    replaceToOffset: cursorOffset,
  };
}

export function getSchemaKeySuggestions(
  schema: SchemaDescriptorMap,
  query: string,
  options: SchemaKeySuggestionOptions = {},
): SchemaKeySuggestion[] {
  const normalizedQuery = query.trim().toLowerCase();
  const excludeKeys =
    normalizedQuery === '' ? options.excludeKeysWhenQueryEmpty : undefined;
  const suggestions: Array<{
    index: number;
    rank: number;
    suggestion: SchemaKeySuggestion;
  }> = [];

  for (const [index, [key, descriptor]] of Object.entries(schema).entries()) {
    if (excludeKeys?.has(key)) {
      continue;
    }

    const suggestion: SchemaKeySuggestion = {
      key,
      label:
        descriptor.label == null ? undefined : String(descriptor.label),
      description:
        descriptor.description == null
          ? undefined
          : String(descriptor.description),
      type: descriptor.type == null ? undefined : String(descriptor.type),
      required: descriptor.required === true,
    };
    const rank = schemaKeySuggestionRank(suggestion, normalizedQuery);

    if (rank != null) {
      suggestions.push({ index, rank, suggestion });
    }
  }

  suggestions.sort((left, right) => {
    return left.rank - right.rank || left.index - right.index;
  });

  return suggestions.map(({ suggestion }) => suggestion);
}

function schemaKeySuggestionRank(
  suggestion: SchemaKeySuggestion,
  query: string,
): number | undefined {
  if (!query) {
    return 0;
  }

  const key = suggestion.key.toLowerCase();
  const label = suggestion.label?.toLowerCase();

  if (key.startsWith(query)) {
    return 0;
  }

  if (label?.startsWith(query)) {
    return 1;
  }

  if (key.includes(query)) {
    return 2;
  }

  if (label?.includes(query)) {
    return 3;
  }

  return undefined;
}

export interface SchemaValueTypeaheadMatch {
  query: string;
  replaceFromOffset: number;
  replaceToOffset: number;
}

export interface SchemaValueSuggestion {
  label?: string;
  value: string;
}

export function getSchemaValueTypeaheadMatch(
  text: string,
  cursorOffset: number,
): SchemaValueTypeaheadMatch | undefined {
  if (cursorOffset < 0 || cursorOffset > text.length) {
    return undefined;
  }

  const colonIndex = text.indexOf(':');

  if (colonIndex === -1 || cursorOffset <= colonIndex) {
    return undefined;
  }

  const valueStart = colonIndex + 1;

  return {
    query: text.slice(valueStart, cursorOffset),
    replaceFromOffset: valueStart,
    replaceToOffset: text.length,
  };
}

function valueTypeaheadMatchAt(
  node: ProseMirrorNode,
  offset: number,
): SchemaValueTypeaheadMatch | undefined {
  const { text, locked } = entryParts(node);

  return locked
    ? { query: text.slice(0, offset), replaceFromOffset: 0, replaceToOffset: text.length }
    : getSchemaValueTypeaheadMatch(text, offset);
}

function normalizeInputOption(option: string | InputOption): SchemaValueSuggestion {
  if (typeof option === 'string') {
    return { value: option };
  }

  return { label: option.label, value: option.value };
}

function schemaValueSuggestionRank(
  suggestion: SchemaValueSuggestion,
  query: string,
): number | undefined {
  if (!query) {
    return 0;
  }

  const value = suggestion.value.toLowerCase();
  const label = suggestion.label?.toLowerCase();

  if (value.startsWith(query)) {
    return 0;
  }

  if (label?.startsWith(query)) {
    return 1;
  }

  if (value.includes(query)) {
    return 2;
  }

  if (label?.includes(query)) {
    return 3;
  }

  return undefined;
}

export function getSchemaValueSuggestions(
  descriptor: SchemaDescriptor,
  query: string,
): SchemaValueSuggestion[] {
  const options = descriptor.options;

  if (!options || options.length === 0) {
    return [];
  }

  const normalizedQuery = query.trim().toLowerCase();
  const suggestions: Array<{
    index: number;
    rank: number;
    suggestion: SchemaValueSuggestion;
  }> = [];

  for (const [index, option] of options.entries()) {
    const suggestion = normalizeInputOption(option);
    const rank = schemaValueSuggestionRank(suggestion, normalizedQuery);

    if (rank != null) {
      suggestions.push({ index, rank, suggestion });
    }
  }

  suggestions.sort((left, right) => {
    return left.rank - right.rank || left.index - right.index;
  });

  return suggestions.map(({ suggestion }) => suggestion);
}

interface ActiveSchemaKeyTypeahead extends SchemaKeyTypeaheadMatch {
  from: number;
  to: number;
  anchor: number;
  signature: string;
  suggestions: SchemaKeySuggestion[];
}

function getActiveSchemaKeyTypeahead(
  state: EditorState,
  schema: SchemaDescriptorMap,
  options: { excludeExistingKeysWhenEmpty: boolean },
): ActiveSchemaKeyTypeahead | undefined {
  if (!state.selection.empty || Object.keys(schema).length === 0) {
    return undefined;
  }

  const { $from } = state.selection;

  if ($from.parent.type !== entrySchema.nodes.entry) {
    return undefined;
  }

  if ($from.parent.attrs.key != null) {
    return undefined;
  }

  const match = getSchemaKeyTypeaheadMatch(
    entryNodeToText($from.parent),
    $from.parentOffset,
  );

  if (!match) {
    return undefined;
  }

  const suggestions = getSchemaKeySuggestions(schema, match.query, {
    excludeKeysWhenQueryEmpty: options.excludeExistingKeysWhenEmpty
      ? getEntryKeys(state.doc)
      : undefined,
  });

  if (suggestions.length === 0) {
    return undefined;
  }

  const entryStart = $from.start();
  const from = entryStart + match.replaceFromOffset;
  const to = entryStart + match.replaceToOffset;

  return {
    ...match,
    from,
    to,
    anchor: state.selection.from,
    suggestions,
    signature: [
      from,
      to,
      state.selection.from,
      match.query,
      suggestions.map(({ key }) => key).join('\0'),
    ].join(':'),
  };
}

function getEntryKeys(doc: ProseMirrorNode): ReadonlySet<string> {
  const keys = new Set<string>();

  doc.forEach((node) => {
    const { key } = entryParts(node);

    if (key) {
      keys.add(key);
    }
  });

  return keys;
}

let schemaKeyTypeaheadInstanceCounter = 0;

class SchemaKeyTypeaheadView {
  private readonly element: HTMLDivElement;
  private readonly listElement: HTMLDivElement;
  private readonly detailsElement: HTMLDivElement;
  private readonly detailsId: string;
  private active: ActiveSchemaKeyTypeahead | undefined;
  private dismissedSignature: string | undefined;
  private openRequest = inactiveSchemaKeyTypeaheadState;
  private excludeExistingKeysWhenEmpty = false;
  private selectedIndex = 0;
  private view: EditorView;

  constructor(
    view: EditorView,
    private readonly schemaRef: { current: SchemaDescriptorMap },
  ) {
    this.view = view;
    schemaKeyTypeaheadInstanceCounter += 1;
    this.detailsId = `informe-schema-typeahead-details-${schemaKeyTypeaheadInstanceCounter}`;

    this.element = document.createElement('div');
    this.element.className = 'informe-schema-typeahead';

    this.listElement = document.createElement('div');
    this.listElement.className = 'informe-schema-typeahead-list';
    this.listElement.setAttribute('role', 'listbox');

    this.detailsElement = document.createElement('div');
    this.detailsElement.className = 'informe-schema-typeahead-details';
    this.detailsElement.id = this.detailsId;
    this.detailsElement.setAttribute('role', 'tooltip');

    this.element.append(this.listElement, this.detailsElement);
    this.element.addEventListener('mousedown', this.handleMouseDown);
    this.element.addEventListener('mouseover', this.handleMouseOver);
    document.body.append(this.element);
    window.addEventListener('scroll', this.handleScroll, true);
    window.addEventListener('resize', this.handleScroll);
    this.update(view, inactiveSchemaKeyTypeaheadState);
  }

  update(view: EditorView, openRequest: SchemaKeyTypeaheadPluginState): void {
    this.view = view;
    const shouldOpen =
      openRequest.openRequested || this.openRequest.openRequested;

    if (shouldOpen) {
      this.excludeExistingKeysWhenEmpty =
        openRequest.excludeExistingKeysWhenEmpty ||
        this.openRequest.excludeExistingKeysWhenEmpty;
    }

    this.openRequest = inactiveSchemaKeyTypeaheadState;
    const next = getActiveSchemaKeyTypeahead(
      view.state,
      this.schemaRef.current,
      { excludeExistingKeysWhenEmpty: this.excludeExistingKeysWhenEmpty },
    );

    if (!next || !view.hasFocus() || (!this.active && !shouldOpen)) {
      this.active = undefined;
      this.excludeExistingKeysWhenEmpty = false;
      this.hide();
      return;
    }

    if (shouldOpen && !this.excludeExistingKeysWhenEmpty) {
      this.excludeExistingKeysWhenEmpty = false;
    }

    if (next.query) {
      this.excludeExistingKeysWhenEmpty = false;
    }

    if (
      this.dismissedSignature &&
      this.dismissedSignature !== next.signature
    ) {
      this.dismissedSignature = undefined;
    }

    if (this.dismissedSignature === next.signature) {
      this.active = undefined;
      this.hide();
      return;
    }

    if (this.active?.signature !== next.signature) {
      this.selectedIndex = 0;
    }

    this.active = next;
    this.selectedIndex = Math.min(
      this.selectedIndex,
      next.suggestions.length - 1,
    );
    this.render();
  }

  destroy(): void {
    this.element.removeEventListener('mousedown', this.handleMouseDown);
    this.element.removeEventListener('mouseover', this.handleMouseOver);
    window.removeEventListener('scroll', this.handleScroll, true);
    window.removeEventListener('resize', this.handleScroll);
    this.element.remove();
  }

  hide(): void {
    this.element.classList.remove('informe-schema-typeahead--visible');
    this.listElement.replaceChildren();
    this.detailsElement.replaceChildren();
    this.detailsElement.classList.remove(
      'informe-schema-typeahead-details--visible',
    );
  }

  close(): void {
    this.active = undefined;
    this.excludeExistingKeysWhenEmpty = false;
    this.hide();
  }

  handleKeyDown(event: KeyboardEvent): boolean {
    if (!this.active) {
      return false;
    }

    if (event.key === 'ArrowDown') {
      event.preventDefault();
      this.selectedIndex =
        (this.selectedIndex + 1) % this.active.suggestions.length;
      this.render();
      this.scrollSelectedListItemIntoView();
      return true;
    }

    if (event.key === 'ArrowUp') {
      event.preventDefault();
      this.selectedIndex =
        (this.selectedIndex - 1 + this.active.suggestions.length) %
        this.active.suggestions.length;
      this.render();
      this.scrollSelectedListItemIntoView();
      return true;
    }

    if ((event.key === 'Enter' && !event.shiftKey) || event.key === 'Tab') {
      event.preventDefault();
      this.acceptSelectedSuggestion();
      return true;
    }

    if (event.key === 'Escape') {
      // The list takes this one. The page may use the next Escape for something else.
      event.preventDefault();
      event.stopPropagation();
      this.dismissedSignature = this.active.signature;
      this.active = undefined;
      this.hide();
      return true;
    }

    return false;
  }

  requestOpenAfterTextInput(text: string): void {
    if (text.includes(':')) {
      return;
    }

    const { state } = this.view;

    if (!state.selection.empty) {
      return;
    }

    const { $from } = state.selection;

    if ($from.parent.type !== entrySchema.nodes.entry) {
      return;
    }

    if (
      getSchemaKeyTypeaheadMatch(entryNodeToText($from.parent), $from.parentOffset)
    ) {
      this.openRequest = {
        openRequested: true,
        excludeExistingKeysWhenEmpty: false,
      };
    }
  }

  /** The popup is fixed to the window, so it follows the caret when anything but its own list scrolls. */
  private readonly handleScroll = (event: Event) => {
    if (!(event.target instanceof Node && this.element.contains(event.target))) {
      this.position();
    }
  };

  private readonly handleMouseDown = (event: MouseEvent) => {
    const item = (event.target as HTMLElement).closest(
      '[data-informe-schema-typeahead-index]',
    ) as HTMLElement | null;

    if (!item || !this.active) {
      return;
    }

    event.preventDefault();
    this.selectedIndex = Number(item.dataset.informeSchemaTypeaheadIndex);
    this.acceptSelectedSuggestion();
  };

  private readonly handleMouseOver = (event: MouseEvent) => {
    const item = (event.target as HTMLElement).closest(
      '[data-informe-schema-typeahead-index]',
    ) as HTMLElement | null;

    if (!item || !this.active) {
      return;
    }

    const index = Number(item.dataset.informeSchemaTypeaheadIndex);

    if (Number.isNaN(index) || index === this.selectedIndex) {
      return;
    }

    this.selectedIndex = index;
    this.render();
  };

  private acceptSelectedSuggestion(): void {
    const active = this.active;
    if (!active) {
      return;
    }

    const suggestion = active.suggestions[this.selectedIndex];

    if (!suggestion) {
      return;
    }

    const descriptor = this.schemaRef.current[suggestion.key];
    const hasOptions =
      descriptor?.options != null && descriptor.options.length > 0;

    const replacement = `${suggestion.key}:`;
    const position = active.from + replacement.length;
    const transaction = this.view.state.tr.insertText(
      replacement,
      active.from,
      active.to,
    );

    transaction.setSelection(Selection.near(transaction.doc.resolve(position)));

    if (hasOptions) {
      transaction.setMeta(schemaValueTypeaheadKey, { openRequested: true });
    }

    this.view.dispatch(transaction.scrollIntoView());
    this.view.focus();
  }

  private render(): void {
    if (!this.active) {
      this.hide();
      return;
    }

    this.listElement.replaceChildren(
      ...this.active.suggestions.map((suggestion, index) =>
        this.renderListItem(suggestion, index),
      ),
    );
    this.renderDetails();
    this.position();
  }

  private renderDetails(): void {
    const suggestion = this.active?.suggestions[this.selectedIndex];
    const descriptor = suggestion
      ? this.schemaRef.current[suggestion.key]
      : undefined;

    if (!descriptor || !hasTooltipContent(descriptor)) {
      this.detailsElement.replaceChildren();
      this.detailsElement.classList.remove(
        'informe-schema-typeahead-details--visible',
      );
      return;
    }

    this.detailsElement.replaceChildren(...buildSchemaDetailNodes(descriptor));
    this.detailsElement.classList.add(
      'informe-schema-typeahead-details--visible',
    );
  }

  private position(): void {
    if (!this.active) {
      return;
    }

    try {
      this.element.classList.add('informe-schema-typeahead--visible');
      placePopup(this.element, this.view.coordsAtPos(this.active.anchor), this.view.dom);
    } catch {
      this.hide();
    }
  }

  private scrollSelectedListItemIntoView(): void {
    const selectedItem = this.listElement.querySelector<HTMLElement>(
      `[data-informe-schema-typeahead-index="${this.selectedIndex}"]`,
    );

    if (!selectedItem) {
      return;
    }

    const itemTop = selectedItem.offsetTop;
    const itemBottom = itemTop + selectedItem.offsetHeight;
    const style = getComputedStyle(this.listElement);
    const scrollPaddingTop = cssPixelValue(style.scrollPaddingTop);
    const scrollPaddingBottom = cssPixelValue(style.scrollPaddingBottom);
    const visibleTop = this.listElement.scrollTop + scrollPaddingTop;
    const visibleBottom =
      this.listElement.scrollTop +
      this.listElement.clientHeight -
      scrollPaddingBottom;

    if (itemTop < visibleTop) {
      this.listElement.scrollTop = itemTop - scrollPaddingTop;
    } else if (itemBottom > visibleBottom) {
      this.listElement.scrollTop =
        itemBottom - this.listElement.clientHeight + scrollPaddingBottom;
    }
  }

  private renderListItem(
    suggestion: SchemaKeySuggestion,
    index: number,
  ): HTMLElement {
    const item = document.createElement('button');
    item.type = 'button';
    item.className =
      index === this.selectedIndex
        ? 'informe-schema-typeahead-item informe-schema-typeahead-item--active'
        : 'informe-schema-typeahead-item';
    item.dataset.informeSchemaTypeaheadIndex = String(index);
    item.setAttribute('role', 'option');
    item.setAttribute('aria-selected', String(index === this.selectedIndex));
    item.setAttribute('aria-describedby', this.detailsId);

    const key = document.createElement('span');
    key.className = 'informe-schema-typeahead-key';
    key.textContent = suggestion.key;
    item.append(key);

    if (suggestion.label && suggestion.label !== suggestion.key) {
      const label = document.createElement('span');
      label.className = 'informe-schema-typeahead-label';
      label.textContent = suggestion.label;
      item.append(label);
    }

    if (suggestion.required) {
      const required = document.createElement('span');
      required.className = 'informe-schema-typeahead-required';
      required.setAttribute('aria-label', 'required');
      required.textContent = '*';
      item.append(required);
    }

    return item;
  }
}

interface CaretRect {
  top: number;
  bottom: number;
  left: number;
}

/** Below the caret, or above it when there is more room there. Hidden when the caret scrolls out of view. */
function placePopup(popup: HTMLElement, rect: CaretRect, editor: HTMLElement): void {
  copyTheme(editor, popup);
  const margin = 8;
  const gap = 4;
  const height = popup.offsetHeight;
  const roomBelow = window.innerHeight - rect.bottom - gap - margin;
  const above = height > roomBelow && rect.top > window.innerHeight - rect.bottom;
  const maxLeft = window.innerWidth - popup.offsetWidth - margin;

  popup.style.visibility = isScrolledAway(editor, rect) ? 'hidden' : '';
  popup.style.top = `${above ? Math.max(margin, rect.top - gap - height) : rect.bottom + gap}px`;
  popup.style.left = `${Math.max(margin, Math.min(rect.left, maxLeft))}px`;
}

function isScrolledAway(editor: HTMLElement, rect: CaretRect): boolean {
  for (let parent = editor.parentElement; parent; parent = parent.parentElement) {
    if (parent.scrollHeight <= parent.clientHeight || parent === document.documentElement) {
      continue;
    }

    if (!/auto|scroll/.test(getComputedStyle(parent).overflowY)) {
      continue;
    }

    const box = parent.getBoundingClientRect();

    if (rect.bottom <= box.top || rect.top >= box.bottom) {
      return true;
    }
  }

  return false;
}

const THEME_VARIABLES = [
  '--informe-font-family',
  '--informe-font-mono',
  '--informe-bg-primary',
  '--informe-bg-secondary',
  '--informe-border-color',
  '--informe-text-primary',
  '--informe-text-secondary',
  '--informe-key-color',
];

/** Popups are children of the body, so they don't inherit the editor's variables. */
function copyTheme(editor: HTMLElement, popup: HTMLElement): void {
  const style = getComputedStyle(editor);

  for (const name of THEME_VARIABLES) {
    popup.style.setProperty(name, style.getPropertyValue(name));
  }
}

function cssPixelValue(value: string): number {
  const parsed = Number.parseFloat(value);

  return Number.isFinite(parsed) ? parsed : 0;
}

function schemaKeyTypeaheadPlugin(schemaRef: {
  current: SchemaDescriptorMap;
}): Plugin {
  let typeaheadView: SchemaKeyTypeaheadView | undefined;

  return new Plugin({
    key: schemaKeyTypeaheadKey,
    state: {
      init() {
        return inactiveSchemaKeyTypeaheadState;
      },
      apply(transaction) {
        const meta = transaction.getMeta(schemaKeyTypeaheadKey);

        if (meta?.openRequested !== true) {
          return inactiveSchemaKeyTypeaheadState;
        }

        return {
          openRequested: true,
          excludeExistingKeysWhenEmpty:
            meta.excludeExistingKeysWhenEmpty === true,
        };
      },
    },
    props: {
      handleKeyDown(_, event) {
        return typeaheadView?.handleKeyDown(event) ?? false;
      },
      handleTextInput(_, __, ___, text) {
        typeaheadView?.requestOpenAfterTextInput(text);
        return false;
      },
      handleDOMEvents: {
        blur() {
          typeaheadView?.close();
          return false;
        },
        focus(view) {
          typeaheadView?.update(view, inactiveSchemaKeyTypeaheadState);
          return false;
        },
      },
    },
    view(view) {
      typeaheadView = new SchemaKeyTypeaheadView(view, schemaRef);

      return {
        update(updatedView) {
          typeaheadView?.update(
            updatedView,
            schemaKeyTypeaheadKey.getState(updatedView.state)
              ?? inactiveSchemaKeyTypeaheadState,
          );
        },
        destroy() {
          typeaheadView?.destroy();
          typeaheadView = undefined;
        },
      };
    },
  });
}

interface ActiveSchemaValueTypeahead extends SchemaValueTypeaheadMatch {
  from: number;
  to: number;
  anchor: number;
  currentValue: string;
  key: string;
  selectedOptionIndex: number;
  signature: string;
  suggestions: SchemaValueSuggestion[];
}

function getActiveSchemaValueTypeahead(
  state: EditorState,
  schema: SchemaDescriptorMap,
  options: {
    allowExactMatch?: boolean;
    showAllOptions: boolean;
    suggestions?: SchemaValueSuggestion[];
  },
): ActiveSchemaValueTypeahead | undefined {
  if (!state.selection.empty) {
    return undefined;
  }

  const { $from } = state.selection;

  if ($from.parent.type !== entrySchema.nodes.entry) {
    return undefined;
  }

  const { key, value: currentValue } = entryParts($from.parent);
  const match = valueTypeaheadMatchAt($from.parent, $from.parentOffset);

  if (!match) {
    return undefined;
  }

  const descriptor = key ? schema[key] : undefined;

  if (!descriptor || isReplaced(descriptor) || !descriptor.options || descriptor.options.length === 0) {
    return undefined;
  }

  const suggestions =
    options.suggestions
    ?? getSchemaValueSuggestions(
      descriptor,
      options.showAllOptions ? '' : match.query,
    );

  if (suggestions.length === 0) {
    return undefined;
  }

  const normalizedQuery = match.query.toLowerCase();
  const isExactMatch = suggestions.some(
    (s) => s.value.toLowerCase() === normalizedQuery,
  );

  if (isExactMatch && !options.showAllOptions && !options.allowExactMatch) {
    return undefined;
  }

  const entryStart = $from.start();
  const from = entryStart + match.replaceFromOffset;
  const to = entryStart + match.replaceToOffset;

  return {
    ...match,
    from,
    to,
    key,
    anchor: state.selection.from,
    currentValue,
    selectedOptionIndex: suggestions.findIndex(
      (suggestion) => suggestion.value === currentValue,
    ),
    suggestions,
    signature: [
      from,
      to,
      state.selection.from,
      match.query,
      options.showAllOptions,
      suggestions.map(({ value }) => value).join('\0'),
    ].join(':'),
  };
}

let schemaValueTypeaheadInstanceCounter = 0;

interface SchemaValueTypeaheadSession {
  hasPreview: boolean;
  originalValue: string;
  showAllOptions: boolean;
  suggestions: SchemaValueSuggestion[];
}

class SchemaValueTypeaheadView {
  private readonly element: HTMLDivElement;
  private readonly listElement: HTMLDivElement;
  private active: ActiveSchemaValueTypeahead | undefined;
  private dismissedSignature: string | undefined;
  private openRequest = inactiveSchemaValueTypeaheadState;
  private selectedIndex = 0;
  private session: SchemaValueTypeaheadSession | undefined;
  private view: EditorView;

  constructor(
    view: EditorView,
    private readonly schemaRef: { current: SchemaDescriptorMap },
  ) {
    this.view = view;
    schemaValueTypeaheadInstanceCounter += 1;

    this.element = document.createElement('div');
    this.element.className = 'informe-schema-typeahead';

    this.listElement = document.createElement('div');
    this.listElement.className = 'informe-schema-typeahead-list';
    this.listElement.setAttribute('role', 'listbox');

    this.element.append(this.listElement);
    this.element.addEventListener('mousedown', this.handleMouseDown);
    this.element.addEventListener('mouseover', this.handleMouseOver);
    document.body.append(this.element);
    window.addEventListener('scroll', this.handleScroll, true);
    window.addEventListener('resize', this.handleScroll);
    this.update(view, inactiveSchemaValueTypeaheadState);
  }

  update(
    view: EditorView,
    openRequest: SchemaValueTypeaheadPluginState,
    previousState?: EditorState,
  ): void {
    this.view = view;
    const shouldOpen =
      openRequest.openRequested || this.openRequest.openRequested;
    const showAllOptions =
      openRequest.showAllOptions || this.openRequest.showAllOptions;
    const isPreviewUpdate =
      openRequest.previewRequested && this.session != null;

    this.openRequest = inactiveSchemaValueTypeaheadState;
    if (
      this.session &&
      !isPreviewUpdate &&
      !shouldOpen &&
      previousState &&
      (
        !view.state.doc.eq(previousState.doc)
        || !view.state.selection.eq(previousState.selection)
      )
    ) {
      this.forgetSession();
      return;
    }

    const next = getActiveSchemaValueTypeahead(
      view.state,
      this.schemaRef.current,
      {
        allowExactMatch: isPreviewUpdate,
        showAllOptions:
          isPreviewUpdate && this.session
            ? this.session.showAllOptions
            : showAllOptions,
        suggestions:
          isPreviewUpdate && this.session
            ? this.session.suggestions
            : undefined,
      },
    );

    if (!view.hasFocus()) {
      this.hide();
      return;
    }

    if (!next || (!this.active && !shouldOpen)) {
      this.forgetSession();
      return;
    }

    if (showAllOptions) {
      this.dismissedSignature = undefined;
    }

    if (
      this.dismissedSignature &&
      this.dismissedSignature !== next.signature
    ) {
      this.dismissedSignature = undefined;
    }

    if (this.dismissedSignature === next.signature) {
      this.forgetSession();
      return;
    }

    if (shouldOpen && !this.session) {
      this.session = {
        hasPreview: false,
        originalValue: next.currentValue,
        showAllOptions,
        suggestions: next.suggestions,
      };
    }

    if (!isPreviewUpdate && this.active?.signature !== next.signature) {
      this.selectedIndex =
        showAllOptions && next.selectedOptionIndex >= 0
          ? next.selectedOptionIndex
          : 0;
    }

    this.active = next;
    this.selectedIndex = Math.min(
      this.selectedIndex,
      next.suggestions.length - 1,
    );
    this.render();
  }

  destroy(): void {
    this.element.removeEventListener('mousedown', this.handleMouseDown);
    this.element.removeEventListener('mouseover', this.handleMouseOver);
    window.removeEventListener('scroll', this.handleScroll, true);
    window.removeEventListener('resize', this.handleScroll);
    this.element.remove();
  }

  hide(): void {
    this.element.classList.remove('informe-schema-typeahead--visible');
    this.listElement.replaceChildren();
  }

  close(): void {
    this.finishSession();
  }

  handleEditorInteraction(): void {
    this.finishSession();
  }

  private forgetSession(): void {
    this.active = undefined;
    this.session = undefined;
    this.dismissedSignature = undefined;
    this.hide();
  }

  private finishSession(): void {
    const active = this.active;
    const session = this.session;
    this.forgetSession();

    if (!active || !session?.hasPreview) {
      return;
    }

    const transaction = this.view.state.tr.step(
      new CommitOptionPreviewStep(
        active.from,
        active.to,
        session.originalValue,
      ),
    );
    closeHistory(transaction);
    this.view.dispatch(transaction);
  }

  private restoreSession(): void {
    const active = this.active;
    const session = this.session;
    this.forgetSession();

    if (!active || !session) {
      return;
    }

    const position = active.from + session.originalValue.length;
    const transaction = this.view.state.tr.replaceWith(
      active.from,
      active.to,
      entryTextToContent(session.originalValue),
    );
    transaction.setSelection(Selection.near(transaction.doc.resolve(position)));
    transaction.setMeta('addToHistory', false);
    this.view.dispatch(transaction.scrollIntoView());
    this.view.focus();
  }

  private previewSelectedSuggestion(): void {
    const active = this.active;
    const session = this.session;
    const suggestion = active?.suggestions[this.selectedIndex];

    if (!active || !session || !suggestion) {
      return;
    }

    session.hasPreview = true;
    const position = active.from + suggestion.value.length;
    const transaction = this.view.state.tr.replaceWith(
      active.from,
      active.to,
      entryTextToContent(suggestion.value),
    );
    transaction.setSelection(Selection.near(transaction.doc.resolve(position)));
    transaction.setMeta('addToHistory', false);
    transaction.setMeta(schemaValueTypeaheadKey, { previewRequested: true });
    this.view.dispatch(transaction.scrollIntoView());
    this.view.focus();
  }

  handleKeyDown(event: KeyboardEvent): boolean {
    if (!this.active) {
      return false;
    }

    if (
      event.key === 'ArrowDown'
      && !event.altKey
      && !event.ctrlKey
      && !event.metaKey
      && !event.shiftKey
    ) {
      event.preventDefault();
      this.selectedIndex =
        (this.selectedIndex + 1) % this.active.suggestions.length;
      this.previewSelectedSuggestion();
      this.scrollSelectedListItemIntoView();
      return true;
    }

    if (
      event.key === 'ArrowUp'
      && !event.altKey
      && !event.ctrlKey
      && !event.metaKey
      && !event.shiftKey
    ) {
      event.preventDefault();
      this.selectedIndex =
        (this.selectedIndex - 1 + this.active.suggestions.length) %
        this.active.suggestions.length;
      this.previewSelectedSuggestion();
      this.scrollSelectedListItemIntoView();
      return true;
    }

    if ((event.key === 'Enter' && !event.shiftKey) || event.key === 'Tab') {
      event.preventDefault();
      if (this.session) {
        this.previewSelectedSuggestion();
        this.finishSession();
      } else {
        this.acceptSelectedSuggestion();
      }
      return true;
    }

    if (event.key === 'Escape') {
      // The list takes this one. The page may use the next Escape for something else.
      event.preventDefault();
      event.stopPropagation();
      this.restoreSession();
      return true;
    }

    if (
      (event.key === 'Enter' && event.shiftKey)
      || event.altKey
      || event.metaKey
      || event.ctrlKey
      || [
        'ArrowLeft',
        'ArrowRight',
        'ArrowDown',
        'ArrowUp',
        'Backspace',
        'Delete',
        'End',
        'Home',
        'PageDown',
        'PageUp',
      ].includes(event.key)
    ) {
      this.finishSession();
    }

    return false;
  }

  requestOpenAfterTextInput(text: string): void {
    this.finishSession();

    if (!text.includes(':') && !this.isInValuePosition()) {
      return;
    }

    const { state } = this.view;

    if (!state.selection.empty) {
      return;
    }

    const { $from } = state.selection;

    if ($from.parent.type !== entrySchema.nodes.entry) {
      return;
    }

    if (
      valueTypeaheadMatchAt($from.parent, $from.parentOffset)
    ) {
      this.openRequest = {
        openRequested: true,
        previewRequested: false,
        showAllOptions: false,
      };
    }
  }

  private isInValuePosition(): boolean {
    const { state } = this.view;

    if (!state.selection.empty) {
      return false;
    }

    const { $from } = state.selection;

    if ($from.parent.type !== entrySchema.nodes.entry) {
      return false;
    }

    return (
      valueTypeaheadMatchAt($from.parent, $from.parentOffset) != null
    );
  }

  /** The popup is fixed to the window, so it follows the caret when anything but its own list scrolls. */
  private readonly handleScroll = (event: Event) => {
    if (!(event.target instanceof Node && this.element.contains(event.target))) {
      this.position();
    }
  };

  private readonly handleMouseDown = (event: MouseEvent) => {
    const item = (event.target as HTMLElement).closest(
      '[data-informe-schema-typeahead-index]',
    ) as HTMLElement | null;

    if (!item || !this.active) {
      return;
    }

    event.preventDefault();
    this.selectedIndex = Number(item.dataset.informeSchemaTypeaheadIndex);
    if (this.session) {
      this.previewSelectedSuggestion();
      this.finishSession();
    } else {
      this.acceptSelectedSuggestion();
    }
  };

  private readonly handleMouseOver = (event: MouseEvent) => {
    const item = (event.target as HTMLElement).closest(
      '[data-informe-schema-typeahead-index]',
    ) as HTMLElement | null;

    if (!item || !this.active) {
      return;
    }

    const index = Number(item.dataset.informeSchemaTypeaheadIndex);

    if (Number.isNaN(index) || index === this.selectedIndex) {
      return;
    }

    this.selectedIndex = index;
    this.render();
  };

  private acceptSelectedSuggestion(): void {
    const active = this.active;
    if (!active) {
      return;
    }

    const suggestion = active.suggestions[this.selectedIndex];

    if (!suggestion) {
      return;
    }

    this.forgetSession();
    const position = active.from + suggestion.value.length;
    const transaction = this.view.state.tr.replaceWith(
      active.from,
      active.to,
      entryTextToContent(suggestion.value),
    );

    transaction.setSelection(Selection.near(transaction.doc.resolve(position)));
    this.view.dispatch(transaction.scrollIntoView());
    this.view.focus();
  }

  private render(): void {
    if (!this.active) {
      this.hide();
      return;
    }

    this.listElement.replaceChildren(
      ...this.active.suggestions.map((suggestion, index) =>
        this.renderListItem(suggestion, index),
      ),
    );
    this.position();
  }

  private position(): void {
    if (!this.active) {
      return;
    }

    try {
      this.element.classList.add('informe-schema-typeahead--visible');
      placePopup(this.element, this.view.coordsAtPos(this.active.anchor), this.view.dom);
    } catch {
      this.hide();
    }
  }

  private scrollSelectedListItemIntoView(): void {
    const selectedItem = this.listElement.querySelector<HTMLElement>(
      `[data-informe-schema-typeahead-index="${this.selectedIndex}"]`,
    );

    if (!selectedItem) {
      return;
    }

    const itemTop = selectedItem.offsetTop;
    const itemBottom = itemTop + selectedItem.offsetHeight;
    const style = getComputedStyle(this.listElement);
    const scrollPaddingTop = cssPixelValue(style.scrollPaddingTop);
    const scrollPaddingBottom = cssPixelValue(style.scrollPaddingBottom);
    const visibleTop = this.listElement.scrollTop + scrollPaddingTop;
    const visibleBottom =
      this.listElement.scrollTop +
      this.listElement.clientHeight -
      scrollPaddingBottom;

    if (itemTop < visibleTop) {
      this.listElement.scrollTop = itemTop - scrollPaddingTop;
    } else if (itemBottom > visibleBottom) {
      this.listElement.scrollTop =
        itemBottom - this.listElement.clientHeight + scrollPaddingBottom;
    }
  }

  private renderListItem(
    suggestion: SchemaValueSuggestion,
    index: number,
  ): HTMLElement {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'informe-schema-typeahead-item';
    if (index === this.selectedIndex) {
      item.classList.add('informe-schema-typeahead-item--active');
    }
    const isSelected = index === this.active?.selectedOptionIndex;
    if (isSelected) {
      item.classList.add('informe-schema-typeahead-item--selected');
    }
    item.dataset.informeSchemaTypeaheadIndex = String(index);
    item.setAttribute('role', 'option');
    item.setAttribute('aria-selected', String(isSelected));

    const primaryText = suggestion.label ?? suggestion.value;
    const primary = document.createElement('span');
    primary.className = 'informe-schema-typeahead-option-primary';
    primary.textContent = primaryText;
    item.append(primary);

    if (suggestion.label && suggestion.label !== suggestion.value) {
      const secondary = document.createElement('span');
      secondary.className = 'informe-schema-typeahead-label informe-schema-typeahead-value-secondary';
      secondary.textContent = suggestion.value;
      item.append(secondary);
    }

    if (isSelected) {
      const check = document.createElement('span');
      check.className = 'informe-schema-typeahead-selected-check';
      check.setAttribute('aria-hidden', 'true');
      check.textContent = '✓';
      item.append(check);
    }

    return item;
  }
}

function schemaValueTypeaheadPlugin(schemaRef: {
  current: SchemaDescriptorMap;
}): Plugin {
  let typeaheadView: SchemaValueTypeaheadView | undefined;

  return new Plugin({
    key: schemaValueTypeaheadKey,
    state: {
      init() {
        return inactiveSchemaValueTypeaheadState;
      },
      apply(transaction) {
        const meta = transaction.getMeta(schemaValueTypeaheadKey);

        if (meta?.previewRequested === true) {
          return {
            openRequested: false,
            previewRequested: true,
            showAllOptions: false,
          };
        }

        if (meta?.openRequested !== true) {
          return inactiveSchemaValueTypeaheadState;
        }

        return {
          openRequested: true,
          previewRequested: false,
          showAllOptions: meta.showAllOptions === true,
        };
      },
    },
    props: {
      handleKeyDown(_, event) {
        return typeaheadView?.handleKeyDown(event) ?? false;
      },
      handleTextInput(_, __, ___, text) {
        typeaheadView?.requestOpenAfterTextInput(text);
        return false;
      },
      handleDOMEvents: {
        beforeinput() {
          typeaheadView?.handleEditorInteraction();
          return false;
        },
        blur() {
          typeaheadView?.close();
          return false;
        },
        compositionstart() {
          typeaheadView?.handleEditorInteraction();
          return false;
        },
        drop() {
          typeaheadView?.handleEditorInteraction();
          return false;
        },
        focus(view) {
          typeaheadView?.update(view, inactiveSchemaValueTypeaheadState);
          return false;
        },
        mousedown() {
          typeaheadView?.handleEditorInteraction();
          return false;
        },
        paste() {
          typeaheadView?.handleEditorInteraction();
          return false;
        },
      },
    },
    view(view) {
      typeaheadView = new SchemaValueTypeaheadView(view, schemaRef);

      return {
        update(updatedView, previousState) {
          typeaheadView?.update(
            updatedView,
            schemaValueTypeaheadKey.getState(updatedView.state)
              ?? inactiveSchemaValueTypeaheadState,
            previousState,
          );
        },
        destroy() {
          typeaheadView?.destroy();
          typeaheadView = undefined;
        },
      };
    },
  });
}

/** The entry that holds a position, or undefined when the position is between entries. */
function entryAt($position: ResolvedPos): { node: ProseMirrorNode; start: number; parts: EntryParts } | undefined {
  const node = $position.parent;

  return node.type === entrySchema.nodes.entry
    ? { node, start: $position.start(), parts: entryParts(node) }
    : undefined;
}

function spansEntries({ $from, $to }: Selection): boolean {
  return !$from.sameParent($to);
}

/**
 * Deletes the selected text. Locked entries lose their text but stay, and
 * entries that a widget stands in for keep their value.
 */
function deleteSelectedText(state: EditorState, schema: SchemaDescriptorMap): Transaction {
  const { selection } = state;
  const transaction = state.tr;

  if (!spansEntries(selection) || state.doc.firstChild?.attrs.key == null) {
    return transaction.deleteSelection();
  }

  const ranges: Array<[number, number]> = [];

  state.doc.forEach((node, offset) => {
    const from = Math.max(selection.from, offset + 1);
    const to = Math.min(selection.to, offset + 1 + node.content.size);

    if (from < to && !isReplaced(schema[entryParts(node).key])) {
      ranges.push([from, to]);
    }
  });

  for (const [from, to] of ranges.reverse()) {
    transaction.delete(from, to);
  }

  return transaction.setSelection(
    Selection.near(transaction.doc.resolve(transaction.mapping.map(selection.from))),
  );
}

/** Inserts text with its line breaks, in one entry. */
function insertValueText(state: EditorState, text: string): Transaction {
  const { from, to } = state.selection;
  const transaction = state.tr.replaceWith(from, to, entryTextToContent(text));

  return transaction
    .setSelection(Selection.near(transaction.doc.resolve(from + text.length)))
    .scrollIntoView();
}

/** A line break that keeps the current line's indent, for JSON and other multi-line values. */
function insertIndentedNewline(state: EditorState): Transaction {
  const { parentOffset, parent } = state.selection.$from;
  const before = entryNodeToText(parent).slice(0, parentOffset);
  const line = before.slice(before.lastIndexOf('\n') + 1);
  const indent = /^ */.exec(line)?.[0] ?? '';
  const isOpen = /[[{]\s*$/.test(line);

  return insertValueText(state, `\n${indent}${isOpen ? '  ' : ''}`);
}

/** The value's text as a selection, as when Tab enters a form field. */
function valueSelection(doc: ProseMirrorNode, offset: number): TextSelection | undefined {
  const node = doc.nodeAt(offset);

  if (!node) {
    return undefined;
  }

  const { valueStart, text } = entryParts(node);
  const start = offset + 1;

  return TextSelection.create(
    doc,
    start + Math.max(0, valueStart),
    start + text.length,
  );
}

function insertEntry(
  state: EditorState,
  dispatch?: (transaction: Transaction) => void,
): boolean {
  const { $from } = state.selection;

  if ($from.parent.type !== entrySchema.nodes.entry) {
    return false;
  }

  if (!dispatch) {
    return true;
  }

  const transaction = state.tr;

  if (!state.selection.empty) {
    transaction.deleteSelection();
  }

  const splitAtEnd =
    state.selection.empty && $from.parentOffset === $from.parent.content.size;

  transaction.split(transaction.mapping.map(state.selection.from), 1, [
    {
      type: entrySchema.nodes.entry,
      attrs: {
        disabled: splitAtEnd ? false : $from.parent.attrs.disabled,
        id: null,
        order: null,
      },
    },
  ]);
  transaction.setMeta(schemaKeyTypeaheadKey, {
    openRequested: true,
    excludeExistingKeysWhenEmpty: true,
  });
  dispatch(transaction.scrollIntoView());

  return true;
}

function insertValueNewline(
  state: EditorState,
  dispatch?: (transaction: Transaction) => void,
): boolean {
  if (!state.selection.empty) {
    return false;
  }

  const { $from } = state.selection;

  if ($from.parent.type !== entrySchema.nodes.entry) {
    return false;
  }

  const { valueStart } = entryParts($from.parent);

  if (valueStart === -1 || $from.parentOffset < valueStart) {
    return false;
  }

  if (!dispatch) {
    return true;
  }

  dispatch(
    state.tr
      .replaceSelectionWith(entrySchema.nodes.hard_break.create())
      .scrollIntoView(),
  );

  return true;
}

function deleteEmptyEntry(
  state: EditorState,
  dispatch?: (transaction: Transaction) => void,
): boolean {
  const { $from } = state.selection;

  if (
    $from.parent.type !== entrySchema.nodes.entry ||
    entryNodeToText($from.parent).length > 0 ||
    state.doc.childCount <= 1
  ) {
    return false;
  }

  if (!dispatch) {
    return true;
  }

  dispatch(state.tr.delete($from.before(), $from.after()).scrollIntoView());

  return true;
}

/** Delete at the end of an entry brings the next one up. */
function joinWithNextEntry(
  state: EditorState,
  dispatch?: (transaction: Transaction) => void,
): boolean {
  const { $from, empty } = state.selection;

  if (
    !empty ||
    $from.parent.type !== entrySchema.nodes.entry ||
    $from.parentOffset !== $from.parent.content.size ||
    $from.after() >= state.doc.content.size
  ) {
    return false;
  }

  const next = state.doc.nodeAt($from.after());

  if ($from.parent.content.size === 0) {
    dispatch?.(state.tr.delete($from.before(), $from.after()).scrollIntoView());
  } else if (next) {
    dispatch?.(state.tr.join($from.after()).scrollIntoView());
  }

  return true;
}

function deleteNonEmptySelection(
  state: EditorState,
  dispatch?: (transaction: Transaction) => void,
): boolean {
  if (state.selection.empty) {
    return false;
  }

  if (!dispatch) {
    return true;
  }

  dispatch(state.tr.deleteSelection().scrollIntoView());

  return true;
}

function deleteSeparatorBeforeValue(
  state: EditorState,
  dispatch?: (transaction: Transaction) => void,
): boolean {
  if (!state.selection.empty) {
    return false;
  }

  const { $from } = state.selection;

  if ($from.parent.type !== entrySchema.nodes.entry) {
    return false;
  }

  const text = entryNodeToText($from.parent);
  const colonIndex = text.indexOf(':');

  if (colonIndex === -1 || $from.parentOffset !== colonIndex + 1) {
    return false;
  }

  if (!dispatch) {
    return true;
  }

  const position = $from.pos;
  dispatch(state.tr.delete(position - 1, position).scrollIntoView());

  return true;
}

function joinWithPreviousEntry(
  state: EditorState,
  dispatch?: (transaction: Transaction) => void,
): boolean {
  if (!state.selection.empty) {
    return false;
  }

  const { $from } = state.selection;

  if ($from.parent.type !== entrySchema.nodes.entry) {
    return false;
  }

  if ($from.parentOffset !== 0) {
    return false;
  }

  const currentEntryPos = $from.before();

  let prevEntryNode: ProseMirrorNode | undefined;
  let prevEntryPos = -1;

  state.doc.forEach((node, offset) => {
    if (offset + node.nodeSize === currentEntryPos) {
      prevEntryNode = node;
      prevEntryPos = offset;
    }
  });

  if (!prevEntryNode) {
    return false;
  }

  if (!dispatch) {
    return true;
  }

  const prevText = entryNodeToText(prevEntryNode);
  const transaction = state.tr;

  if (prevText.length === 0) {
    transaction.delete(prevEntryPos, prevEntryPos + prevEntryNode.nodeSize);
    const newPos = prevEntryPos + 1;
    transaction.setSelection(Selection.near(transaction.doc.resolve(newPos)));
  } else {
    const cursorAfterJoin = prevEntryPos + 1 + prevEntryNode.content.size;
    transaction.join(currentEntryPos);
    transaction.setSelection(Selection.near(transaction.doc.resolve(cursorAfterJoin)));
  }

  dispatch(transaction.scrollIntoView());
  return true;
}

function backspaceCommand(
  state: EditorState,
  dispatch?: (transaction: Transaction) => void,
): boolean {
  return (
    deleteNonEmptySelection(state, dispatch) ||
    deleteSeparatorBeforeValue(state, dispatch) ||
    joinWithPreviousEntry(state, dispatch) ||
    deleteEmptyEntry(state, dispatch)
  );
}

function toggleDisabled(
  state: EditorState,
  dispatch?: (transaction: Transaction) => void,
): boolean {
  const { $from } = state.selection;
  let depth = $from.depth;

  while (depth > 0 && $from.node(depth).type !== entrySchema.nodes.entry) {
    depth--;
  }

  if (depth === 0) {
    return false;
  }

  if (!dispatch) {
    return true;
  }

  const entryNode = $from.node(depth);
  dispatch(
    state.tr.setNodeMarkup($from.before(depth), undefined, {
      ...entryNode.attrs,
      disabled: !entryNode.attrs.disabled,
    }),
  );

  return true;
}

function decorationClasses(decorations: readonly Decoration[]): string {
  let className = '';

  for (const decoration of decorations) {
    const decorationClass = (
      decoration as unknown as { type?: { attrs?: { class?: string } } }
    ).type?.attrs?.class;

    if (decorationClass) {
      className += ` ${decorationClass}`;
    }
  }

  return className;
}

function decorationStyle(decorations: readonly Decoration[]): string {
  let style = '';

  for (const decoration of decorations) {
    const decorationStyleValue = (
      decoration as unknown as { type?: { attrs?: { style?: string } } }
    ).type?.attrs?.style;

    if (decorationStyleValue) {
      style += decorationStyleValue.endsWith(';')
        ? decorationStyleValue
        : `${decorationStyleValue};`;
    }
  }

  return style;
}

function entryDetails(decorations: readonly Decoration[]): EntryDetails | undefined {
  for (const decoration of decorations) {
    if (decoration.spec.details) {
      return decoration.spec.details as EntryDetails;
    }
  }

  return undefined;
}

function decorationPlaceholder(decorations: readonly Decoration[]): string | undefined {
  for (const decoration of decorations) {
    const placeholder = (
      decoration as unknown as { type?: { attrs?: Record<string, string> } }
    ).type?.attrs?.['data-placeholder'];

    if (placeholder) {
      return placeholder;
    }
  }

  return undefined;
}

function renderMarkers(markers: readonly InformeMarker[]): HTMLElement[] {
  return markers.map(({ name, label }) => {
    const marker = document.createElement('span');
    marker.className = 'informe-marker';
    marker.dataset.marker = name;
    marker.title = label;
    marker.setAttribute('role', 'img');
    marker.setAttribute('aria-label', label);
    return marker;
  });
}

function applyEntryDecorationAttrs(
  dom: HTMLElement,
  disabled: boolean,
  locked: boolean,
  decorations: readonly Decoration[],
): void {
  dom.className = `informe-entry${locked ? ' informe-entry--locked' : ''}${disabled ? ' informe-entry--disabled' : ''}${decorationClasses(decorations)}`;

  const style = decorationStyle(decorations);

  if (style) {
    dom.setAttribute('style', style);
  } else {
    dom.removeAttribute('style');
  }
}

interface EntryGutterSlotBinding {
  entry: Entry;
  entryElement: HTMLElement;
  slotElement: HTMLElement;
}

interface EntryNodeViewHooks {
  isReadOnly: () => boolean;
  registerGutterSlot: (
    entryId: string,
    binding: EntryGutterSlotBinding,
  ) => void;
  unregisterGutterSlot: (entryId: string, slotElement: HTMLElement) => void;
}

function createEntryNodeView(
  node: ProseMirrorNode,
  view: EditorView,
  getPosition: () => number | undefined,
  decorations: readonly Decoration[],
  hooks: EntryNodeViewHooks,
): NodeView {
  const dom = document.createElement('div');
  const locked = node.attrs.key != null;

  const toggleWrapper = document.createElement('span');
  toggleWrapper.contentEditable = 'false';
  toggleWrapper.className = 'informe-entry-toggle-wrapper';

  const gutterSlot = document.createElement('span');
  gutterSlot.className = 'informe-entry-gutter-slot';
  toggleWrapper.append(gutterSlot);

  const toggle = document.createElement('input');
  toggle.type = 'checkbox';
  toggle.className = 'informe-entry-toggle';
  toggle.tabIndex = -1;
  toggle.setAttribute('aria-label', 'Use this entry');
  toggle.checked = !node.attrs.disabled;
  toggle.addEventListener('mousedown', (event) => {
    event.preventDefault();

    const position = getPosition();

    if (position == null || hooks.isReadOnly()) {
      return;
    }

    const currentNode = view.state.doc.nodeAt(position);

    if (!currentNode) {
      return;
    }

    view.dispatch(
      view.state.tr.setNodeMarkup(position, undefined, {
        ...currentNode.attrs,
        disabled: !currentNode.attrs.disabled,
      }),
    );
  });
  toggle.addEventListener('click', (event) => {
    event.preventDefault();
  });
  toggleWrapper.append(toggle);

  const contentDOM = document.createElement('div');
  contentDOM.className = 'informe-entry-content';

  const label = document.createElement('span');
  label.className = 'informe-entry-label';
  label.contentEditable = 'false';
  const labelText = document.createElement('span');
  labelText.className = 'informe-entry-label-text';
  const markers = document.createElement('span');
  markers.className = 'informe-entry-markers';
  markers.contentEditable = 'false';
  const error = document.createElement('div');
  error.className = 'informe-entry-error';
  error.contentEditable = 'false';
  error.setAttribute('role', 'status');

  if (locked) {
    label.append(labelText, markers);
    dom.append(toggleWrapper, label, contentDOM);
  } else {
    dom.append(toggleWrapper, markers, contentDOM);
  }

  let drawnDetails: string | undefined;

  const drawDecorations = (
    disabled: boolean,
    nextDecorations: readonly Decoration[],
  ): void => {
    applyEntryDecorationAttrs(dom, disabled, locked, nextDecorations);
    const placeholder = decorationPlaceholder(nextDecorations);

    if (placeholder) {
      contentDOM.dataset.placeholder = placeholder;
    } else {
      delete contentDOM.dataset.placeholder;
    }

    // Nobody types in a locked entry that a widget stands in for.
    if (locked) {
      const isIsland = dom.classList.contains('informe-entry--replaced');
      contentDOM.contentEditable = isIsland ? 'false' : 'inherit';
    }

    const details = entryDetails(nextDecorations);
    const signature = JSON.stringify(details);

    if (signature === drawnDetails) {
      return;
    }

    drawnDetails = signature;
    labelText.textContent = details?.label ?? '';
    markers.replaceChildren(...renderMarkers(details?.markers ?? []));

    if (details?.error) {
      error.textContent = details.error;
      dom.append(error);
    } else {
      error.remove();
    }
  };

  drawDecorations(Boolean(node.attrs.disabled), decorations);

  const applyEntryDatasetAttrs = (entryNode: ProseMirrorNode): void => {
    if (entryNode.attrs.id) {
      dom.dataset.entryId = String(entryNode.attrs.id);
    } else {
      delete dom.dataset.entryId;
    }

    if (entryNode.attrs.order) {
      dom.dataset.entryOrder = String(entryNode.attrs.order);
    } else {
      delete dom.dataset.entryOrder;
    }
  };

  applyEntryDatasetAttrs(node);

  let mountedEntryId = node.attrs.id ? String(node.attrs.id) : undefined;
  if (mountedEntryId) {
    hooks.registerGutterSlot(mountedEntryId, {
      entry: entryFromNode(node),
      entryElement: dom,
      slotElement: gutterSlot,
    });
  }

  return {
    dom,
    contentDOM,
    update(updatedNode, updatedDecorations) {
      if (
        updatedNode.type !== entrySchema.nodes.entry ||
        (updatedNode.attrs.key != null) !== locked
      ) {
        return false;
      }

      const disabled = Boolean(updatedNode.attrs.disabled);
      drawDecorations(disabled, updatedDecorations);
      applyEntryDatasetAttrs(updatedNode);
      toggle.checked = !disabled;

      const nextEntryId = updatedNode.attrs.id
        ? String(updatedNode.attrs.id)
        : undefined;

      if (mountedEntryId && mountedEntryId !== nextEntryId) {
        hooks.unregisterGutterSlot(mountedEntryId, gutterSlot);
        mountedEntryId = undefined;
      }

      if (nextEntryId) {
        mountedEntryId = nextEntryId;
        hooks.registerGutterSlot(nextEntryId, {
          entry: entryFromNode(updatedNode),
          entryElement: dom,
          slotElement: gutterSlot,
        });
      }

      return true;
    },
    // Everything but the text is drawn here, so its changes are not edits.
    ignoreMutation(mutation) {
      return mutation.type === 'selection'
        ? false
        : !contentDOM.contains(mutation.target) ||
            (mutation.type === 'attributes' && mutation.target === contentDOM);
    },
    destroy() {
      if (mountedEntryId) {
        hooks.unregisterGutterSlot(mountedEntryId, gutterSlot);
      }
    },
  };
}

function buildSchemaDetailNodes(descriptor: SchemaDescriptor): HTMLElement[] {
  const nodes: HTMLElement[] = [];

  if (descriptor.label) {
    const label = document.createElement('div');
    label.className = 'informe-schema-detail-label';
    label.textContent = String(descriptor.label);
    nodes.push(label);
  }

  if (descriptor.description) {
    const description = document.createElement('div');
    description.className = 'informe-schema-detail-description';
    description.textContent = String(descriptor.description);
    nodes.push(description);
  }

  const metaItems: string[] = [];

  if (descriptor.type) {
    metaItems.push(String(descriptor.type));
  }

  if (descriptor.required) {
    metaItems.push('required');
  }

  if (metaItems.length > 0) {
    const meta = document.createElement('div');
    meta.className = 'informe-schema-detail-meta';

    for (const item of metaItems) {
      const tag = document.createElement('span');
      tag.className = 'informe-schema-detail-tag';
      tag.textContent = item;
      meta.append(tag);
    }

    nodes.push(meta);
  }

  const constraints: string[] = [];

  if (descriptor.min != null) {
    constraints.push(`min: ${descriptor.min}`);
  }

  if (descriptor.max != null) {
    constraints.push(`max: ${descriptor.max}`);
  }

  if (descriptor.step != null) {
    constraints.push(`step: ${descriptor.step}`);
  }

  if (descriptor.minLength != null) {
    constraints.push(`minLength: ${descriptor.minLength}`);
  }

  if (descriptor.maxLength != null) {
    constraints.push(`maxLength: ${descriptor.maxLength}`);
  }

  if (descriptor.pattern != null) {
    constraints.push(`pattern: ${descriptor.pattern}`);
  }

  if (descriptor.default != null) {
    constraints.push(`default: ${JSON.stringify(descriptor.default)}`);
  }

  if (descriptor.placeholder != null) {
    constraints.push(`placeholder: "${descriptor.placeholder}"`);
  }

  if (constraints.length > 0) {
    const element = document.createElement('div');
    element.className = 'informe-schema-detail-constraints';
    element.textContent = constraints.join(', ');
    nodes.push(element);
  }

  return nodes;
}

function entryFromNode(node: ProseMirrorNode): Entry {
  const entry = entryText(node);

  if (node.attrs.id) {
    entry.id = String(node.attrs.id);
  }

  if (node.attrs.order) {
    entry.order = String(node.attrs.order);
  }

  if (node.attrs.disabled) {
    entry.disabled = true;
  }

  return entry;
}

/** Copied entries get new ids and orders where they land, so no two entries share one. */
function unstampSlice(slice: Slice): Slice {
  const nodes: ProseMirrorNode[] = [];

  slice.content.forEach((node) => {
    if (node.type !== entrySchema.nodes.entry) {
      nodes.push(node);
      return;
    }

    const content = node.attrs.key == null
      ? node.content
      : Fragment.fromArray(entryTextToContent(`${node.attrs.key}:`)).append(node.content);
    nodes.push(
      entrySchema.nodes.entry.create({ disabled: node.attrs.disabled }, content),
    );
  });

  return new Slice(Fragment.fromArray(nodes), slice.openStart, slice.openEnd);
}

/** One entry per line. In `key: value`, the space after the colon is for reading, not part of the value. */
function linesToSlice(text: string, startsInValue: boolean): Slice {
  const lines = text.split(/\n+/).filter((line, index) => line || index === 0);
  const nodes = lines.map((line, index) => entrySchema.nodes.entry.create(
    null,
    entryTextToContent(
      index === 0 && startsInValue ? line : line.replace(/^([^:]+): /, '$1:'),
    ),
  ));

  return new Slice(Fragment.fromArray(nodes), 1, 1);
}

/** Copied text as it looks: `key: value` for whole entries, or just the text within one. */
function sliceToText(slice: Slice): string {
  if (slice.content.childCount <= 1) {
    return slice.content.firstChild ? entryNodeToText(slice.content.firstChild) : '';
  }

  const lines: string[] = [];

  slice.content.forEach((node) => {
    const { key, value, valueStart } = entryParts(node);
    lines.push(valueStart === -1 ? key : `${key}: ${value}`);
  });

  return lines.join('\n');
}

/** Text to paste into one value. Only multi-line values keep line breaks. */
function cleanPastedValue(text: string, descriptor: SchemaDescriptor | undefined): string {
  if (keepsLines(descriptor) || descriptor?.type === 'any') {
    return text;
  }

  const line = text.replace(/^\n+|\n+$/g, '').replace(/\s*\n\s*/g, ' ');

  return descriptor?.type && descriptor.type !== 'string' ? line.trim() : line;
}

function keepsLines(descriptor: SchemaDescriptor | undefined): boolean {
  return descriptor?.multiline === true || descriptor?.type === 'json';
}

/** Whether both documents have the same locked entries in the same order. */
function hasSameKeys(left: ProseMirrorNode, right: ProseMirrorNode): boolean {
  if (left.childCount !== right.childCount) {
    return false;
  }

  for (let index = 0; index < left.childCount; index++) {
    if (left.child(index).attrs.key !== right.child(index).attrs.key) {
      return false;
    }
  }

  return true;
}

/**
 * Changes only the part of the document that differs, so the selection, a
 * running composition, and the undo history of other entries survive.
 */
function replaceDifference(state: EditorState, next: ProseMirrorNode): Transaction {
  const transaction = state.tr;
  const start = state.doc.content.findDiffStart(next.content);
  const end = state.doc.content.findDiffEnd(next.content);

  if (start != null && end) {
    const overlap = Math.max(0, start - Math.min(end.a, end.b));
    transaction.replace(
      start,
      end.a + overlap,
      next.slice(start, end.b + overlap),
    );
  }

  if (transaction.doc.eq(next)) {
    return transaction;
  }

  const whole = state.tr.replaceWith(0, state.doc.content.size, next.content);
  restoreEntryCursor(whole, captureEntryCursor(state));
  return whole;
}

const editorsByElement = new WeakMap<Element, EntryEditor>();

const CONTROLS = 'a[href], button, input, select, textarea, [tabindex], .ProseMirror';

/** A place where Tab stops: an entry's text, or a control in it. */
interface TabStop {
  index: number;
  control: HTMLElement | null;
}

function captureEntryCursor(state: EditorState): EntryCursorSnapshot | undefined {
  if (!state.selection.empty) {
    return undefined;
  }

  const { $from } = state.selection;
  let depth = $from.depth;

  while (depth > 0 && $from.node(depth).type !== entrySchema.nodes.entry) {
    depth--;
  }

  if (depth === 0) {
    return undefined;
  }

  const node = $from.node(depth);
  const id = node.attrs.id;

  if (!id) {
    return undefined;
  }

  return {
    id: String(id),
    offset: $from.pos - $from.start(depth),
  };
}

function getEntrySelectionSnapshot(
  state: EditorState,
): EntrySelectionSnapshot | null {
  const { $from } = state.selection;
  let depth = $from.depth;

  while (depth > 0 && $from.node(depth).type !== entrySchema.nodes.entry) {
    depth--;
  }

  if (depth === 0) {
    return null;
  }

  const node = $from.node(depth);
  const entryId = node.attrs.id;

  if (!entryId) {
    return null;
  }

  const { key, valueStart } = entryParts(node);
  const offset = Math.max(0, $from.pos - $from.start(depth));
  const field: 'key' | 'value' = valueStart === -1 || offset < valueStart
    ? 'key'
    : 'value';

  return {
    entryId: String(entryId),
    key,
    field,
    offset,
  };
}

function restoreEntryCursor(
  transaction: Transaction,
  cursor: EntryCursorSnapshot | undefined,
): void {
  if (!cursor) {
    return;
  }

  transaction.doc.forEach((node, offset) => {
    if (node.type !== entrySchema.nodes.entry || node.attrs.id !== cursor.id) {
      return;
    }

    const position = offset + 1 + Math.min(cursor.offset, node.content.size);
    transaction.setSelection(Selection.near(transaction.doc.resolve(position)));
  });
}

function nextEntryOrder(
  entries: Array<{ entry: Entry }>,
  startIndex: number,
): string | undefined {
  for (let index = startIndex + 1; index < entries.length; index++) {
    const order = entries[index].entry.order;

    if (order) {
      return order;
    }
  }

  return undefined;
}

function canTabTo(control: HTMLElement): boolean {
  return (
    !control.matches(':disabled') &&
    control.closest('[hidden]') === null &&
    (control.tabIndex >= 0 || control.classList.contains('ProseMirror'))
  );
}

export class EntryEditor extends EventTarget {
  private readonly container: HTMLElement;
  private readonly schemaRef: { current: SchemaDescriptorMap };
  private readonly onChangeRef: { current?: EntryChangeHandler };
  private stamper: EntryStamper;
  private readonly tooltip: HTMLDivElement;
  private readonly handleMouseOver: (event: MouseEvent) => void;
  private readonly handleMouseOut: (event: MouseEvent) => void;
  private readonly context: EditorContext;
  private readonly widgets: WidgetInstanceController;
  private readonly lockKeys: boolean;
  private ariaLabel: string | undefined;
  private pointerIsDown = false;
  private lastInput = '';
  private gutterContent = new Map<string, HTMLElement>();
  private entryGutterSlots = new Map<string, EntryGutterSlotBinding>();
  private lastSelectionSignature: string | null = null;
  private isFocused = false;
  private view: EditorView;

  constructor(container: HTMLElement, options: EntryEditorOptions = {}) {
    super();

    this.container = container;
    this.schemaRef = { current: options.schema ?? {} };
    this.onChangeRef = { current: options.onChange ?? options.onSave };
    this.stamper = new EntryStamper(options.idGenerator);

    this.lockKeys = options.lockKeys === true;
    this.ariaLabel = options.ariaLabel;
    this.context = {
      readOnly: options.readOnly === true,
      lockKeys: this.lockKeys,
      unknown: options.unknown,
      markers: {},
      resolveValue:
        options.resolveValue ??
        ((entry, descriptor) => parseValue(entry.value, descriptor)),
    };
    this.widgets = new WidgetInstanceController(this.context);

    container.classList.add('informe-entry-editor');

    if (options.className) {
      container.classList.add(
        ...options.className.split(/\s+/).filter(Boolean),
      );
    }

    const state = EditorState.create({
      doc: entriesToDoc(this.stamper.stampEntries(options.entries ?? []), this.lockKeys),
      plugins: [
        schemaValueTypeaheadPlugin(this.schemaRef),
        ...(options.history === false ? [] : [history()]),
        schemaHintsPlugin(this.schemaRef, this.context, this.widgets),
        focusedEntryPlugin(),
        schemaKeyTypeaheadPlugin(this.schemaRef),
        keymap({
          'Shift-Enter': (state, dispatch) =>
            this.takesNoLineBreak(state) || insertValueNewline(state, dispatch),
          Enter: (state, dispatch) => this.handleEnter(state, dispatch),
          Backspace: (state, dispatch) => this.handleBackspace(state, dispatch),
          'Alt-Backspace': (state, dispatch) => this.handleWordBackspace(state, dispatch),
          'Ctrl-Backspace': (state, dispatch) => this.handleWordBackspace(state, dispatch),
          'Cmd-Backspace': (state, dispatch) => this.handleLineBackspace(state, dispatch),
          Delete: (state, dispatch) => this.handleDelete(state, dispatch),
          'Mod-a': (state, dispatch) => this.selectValue(state, dispatch),
          'Mod-/': (state, dispatch) => this.toggleEntry(state, dispatch),
          'Cmd-Enter': (state, dispatch) => this.toggleEntry(state, dispatch),
          'Mod-Enter': (state, dispatch) => this.toggleEntry(state, dispatch),
          ...(options.history === false
            ? {}
            : { 'Mod-z': undo, 'Mod-Shift-z': redo, 'Mod-y': redo }),
        }),
        new Plugin({
          filterTransaction: (transaction, state) =>
            !this.lockKeys ||
            !transaction.docChanged ||
            transaction.getMeta(replaceEntriesKey) === true ||
            hasSameKeys(state.doc, transaction.doc),
          props: {
            handleTextInput: (editorView, _from, _to, text) =>
              this.handleTextInput(editorView.state, text),
            handlePaste: (editorView, event) => this.handlePaste(editorView, event),
            handleTripleClick: (editorView, position) => this.selectClicked(editorView, position),
            transformPasted: unstampSlice,
            clipboardTextSerializer: sliceToText,
            handleDOMEvents: {
              focus: () => {
                this.redirectFocus();
                return false;
              },
            },
          },
        }),
      ],
    });

    let view!: EditorView;
    view = new EditorView(container, {
      state,
      editable: () => !this.context.readOnly,
      attributes: (current) => this.rootAttributes(current),
      nodeViews: {
        entry: (node, entryView, getPosition, decorations) => (
          createEntryNodeView(
            node,
            entryView,
            getPosition,
            decorations,
            {
              isReadOnly: () => this.context.readOnly || this.lockKeys,
              registerGutterSlot: (entryId, binding) => {
                this.entryGutterSlots.set(entryId, binding);
                this.renderGutterSlot(entryId);
              },
              unregisterGutterSlot: (entryId, slotElement) => {
                const current = this.entryGutterSlots.get(entryId);
                if (current && current.slotElement !== slotElement) {
                  return;
                }
                this.clearGutterSlot(entryId);
                this.entryGutterSlots.delete(entryId);
              },
            },
          )
        ),
      },
      dispatchTransaction: (transaction) => {
        const previousEntries = transaction.docChanged
          ? docToEntries(view.state.doc)
          : undefined;
        const focusMeta = transaction.getMeta(focusedEntryKey) as
          | { focused?: boolean }
          | undefined;
        if (typeof focusMeta?.focused === 'boolean') {
          this.isFocused = focusMeta.focused;
        }
        let nextState = view.state.apply(transaction);
        const stampTransaction = transaction.docChanged
          ? this.createStampTransaction(nextState)
          : undefined;

        if (stampTransaction) {
          const schemaKeyTypeaheadMeta = transaction.getMeta(
            schemaKeyTypeaheadKey,
          );
          if (schemaKeyTypeaheadMeta !== undefined) {
            stampTransaction.setMeta(
              schemaKeyTypeaheadKey,
              schemaKeyTypeaheadMeta,
            );
          }
          const schemaValueTypeaheadMeta = transaction.getMeta(
            schemaValueTypeaheadKey,
          );
          if (schemaValueTypeaheadMeta !== undefined) {
            stampTransaction.setMeta(
              schemaValueTypeaheadKey,
              schemaValueTypeaheadMeta,
            );
          }
          nextState = nextState.apply(stampTransaction);
        }

        view.updateState(nextState);

        if (transaction.docChanged && transaction.getMeta(replaceEntriesKey) !== true) {
          this.emitMutation(previousEntries ?? []);
        }

        this.emitSelectionChange();
      },
    });
    this.view = view;
    editorsByElement.set(view.dom, this);
    container.addEventListener('keydown', this.handleContainerKeyDown);
    container.addEventListener('pointerdown', this.handlePointerDown, true);

    this.tooltip = document.createElement('div');
    this.tooltip.className = 'informe-schema-tooltip';
    document.body.append(this.tooltip);

    this.handleMouseOver = (event) => {
      const target = (event.target as HTMLElement).closest?.(
        '.informe-entry-key, .informe-entry-label',
      ) as HTMLElement | null;

      if (target && this.container.contains(target)) {
        this.showTooltip(target);
      }
    };

    this.handleMouseOut = (event) => {
      const related = (event.relatedTarget as HTMLElement | null)?.closest?.(
        '.informe-entry-key, .informe-entry-label',
      );

      if (!related) {
        this.hideTooltip();
      }
    };

    container.addEventListener('mouseover', this.handleMouseOver);
    container.addEventListener('mouseout', this.handleMouseOut);
  }

  getEntries(): RawEntry[] {
    return docToEntries(this.view.state.doc);
  }

  setEntries(entries: readonly Entry[], options: { emitInput?: boolean } = {}): void {
    const nextDoc = entriesToDoc(this.stamper.stampEntries(entries), this.lockKeys);

    if (nextDoc.eq(this.view.state.doc)) {
      return;
    }

    const transaction = replaceDifference(this.view.state, nextDoc);
    transaction.setMeta('addToHistory', false);

    if (options.emitInput === false) {
      transaction.setMeta(replaceEntriesKey, true);
    }

    this.view.dispatch(transaction);
  }

  /** Entries whose text can't be used, in document order. */
  getErrors(): EntryError[] {
    return this.findErrors(this.view.state.doc);
  }

  setReadOnly(readOnly: boolean): void {
    if (this.context.readOnly === readOnly) {
      return;
    }

    this.context.readOnly = readOnly;
    this.redraw();
  }

  /** Dots next to the names of fields, by key. */
  setMarkers(markers: Record<string, readonly InformeMarker[]>): void {
    if (JSON.stringify(markers) === JSON.stringify(this.context.markers)) {
      return;
    }

    this.context.markers = markers;
    this.redraw();
  }

  /** Read every value again, after what `resolveValue` returns has changed. */
  redraw(): void {
    this.view.dispatch(this.view.state.tr.setMeta(schemaHintsKey, true));
  }

  setSchema(schema: SchemaDescriptorMap): void {
    this.schemaRef.current = schema;
    this.view.dispatch(this.view.state.tr.setMeta(schemaHintsKey, true));
  }

  setOptions(options: EntryEditorOptions): void {
    if ('onChange' in options || 'onSave' in options) {
      this.onChangeRef.current = options.onChange ?? options.onSave;
    }

    if ('idGenerator' in options) {
      this.stamper = new EntryStamper(options.idGenerator);
      this.setEntries(this.getEntries());
    }

    if ('ariaLabel' in options) {
      this.ariaLabel = options.ariaLabel;
      this.redraw();
    }

    if (options.readOnly != null) {
      this.setReadOnly(options.readOnly);
    }

    if (options.schema) {
      this.setSchema(options.schema);
    }

    if (options.entries) {
      this.setEntries(options.entries);
    }
  }

  focus(): void {
    this.view.focus();
  }

  getSelectionSnapshot(): EntrySelectionSnapshot | null {
    return this.isFocused
      ? getEntrySelectionSnapshot(this.view.state)
      : null;
  }

  /**
   * Low-level gutter primitive: place a pre-built element into each entry's
   * gutter slot, keyed by entry id. Diffs by element identity so an entry whose
   * element is unchanged is not re-attached. The presence layer builds on top
   * of this; it is not a public presence interface.
   */
  setGutterContents(contents: Map<string, HTMLElement>): void {
    const previous = this.gutterContent;
    this.gutterContent = new Map(contents);

    const entryIds = new Set<string>([
      ...previous.keys(),
      ...this.gutterContent.keys(),
    ]);

    for (const entryId of entryIds) {
      if (previous.get(entryId) === this.gutterContent.get(entryId)) {
        continue;
      }

      this.renderGutterSlot(entryId);
    }
  }

  addEventListener(
    type: 'input',
    listener: EntryEditorInputEventListener | null,
    options?: boolean | AddEventListenerOptions,
  ): void;
  addEventListener(
    type: 'selectionchange',
    listener: EntryEditorSelectionEventListener | null,
    options?: boolean | AddEventListenerOptions,
  ): void;
  addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions,
  ): void;
  addEventListener(
    type: string,
    listener:
      | EventListenerOrEventListenerObject
      | EntryEditorInputEventListener
      | EntryEditorSelectionEventListener
      | null,
    options?: boolean | AddEventListenerOptions,
  ): void {
    super.addEventListener(
      type,
      listener as EventListenerOrEventListenerObject | null,
      options,
    );
  }

  removeEventListener(
    type: 'input',
    listener: EntryEditorInputEventListener | null,
    options?: boolean | EventListenerOptions,
  ): void;
  removeEventListener(
    type: 'selectionchange',
    listener: EntryEditorSelectionEventListener | null,
    options?: boolean | EventListenerOptions,
  ): void;
  removeEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | EventListenerOptions,
  ): void;
  removeEventListener(
    type: string,
    listener:
      | EventListenerOrEventListenerObject
      | EntryEditorInputEventListener
      | EntryEditorSelectionEventListener
      | null,
    options?: boolean | EventListenerOptions,
  ): void {
    super.removeEventListener(
      type,
      listener as EventListenerOrEventListenerObject | null,
      options,
    );
  }

  destroy(): void {
    this.container.removeEventListener('keydown', this.handleContainerKeyDown);
    this.container.removeEventListener('pointerdown', this.handlePointerDown, true);
    this.container.removeEventListener('mouseover', this.handleMouseOver);
    this.container.removeEventListener('mouseout', this.handleMouseOut);
    this.hideTooltip();
    this.tooltip.remove();
    this.entryGutterSlots.clear();
    this.gutterContent.clear();

    this.view.destroy();
  }

  /** Moves to the first or last stop, as when Tab enters a form. */
  enter(direction: 1 | -1): void {
    const stop = this.tabStops().at(direction === 1 ? 0 : -1);

    if (stop) {
      this.goToStop(stop, direction);
    } else {
      this.focus();
    }
  }

  private descriptorFor(key: string): SchemaDescriptor | undefined {
    return Object.hasOwn(this.schemaRef.current, key)
      ? this.schemaRef.current[key]
      : this.context.unknown;
  }

  private findErrors(doc: ProseMirrorNode): EntryError[] {
    const errors: EntryError[] = [];

    doc.forEach((node) => {
      const { key, value, valueStart } = entryParts(node);
      const id = node.attrs.id ? String(node.attrs.id) : '';

      if (node.attrs.disabled || !key || valueStart === -1) {
        return;
      }

      const message =
        entryError(node, this.descriptorFor(key), this.context) ??
        this.widgets.errorFor(id);

      if (message) {
        errors.push({ id, key, text: value, message });
      }
    });

    return errors;
  }

  private rootAttributes(state: EditorState): Record<string, string> {
    return {
      role: 'textbox',
      'aria-multiline': 'true',
      ...(this.ariaLabel ? { 'aria-label': this.ariaLabel } : {}),
      ...(this.context.readOnly ? { 'aria-readonly': 'true', tabindex: '0' } : {}),
      ...(this.findErrors(state.doc).length > 0 ? { 'aria-invalid': 'true' } : {}),
    };
  }

  /** The text at the caret belongs to a widget, or to several locked entries at once. */
  private isTextLocked(state: EditorState): boolean {
    const entry = entryAt(state.selection.$from);

    if (!entry) {
      return this.lockKeys;
    }

    return (
      (entry.parts.locked && spansEntries(state.selection)) ||
      (isReplaced(this.descriptorFor(entry.parts.key)) &&
        entry.parts.valueStart !== -1 &&
        state.selection.$from.parentOffset >= entry.parts.valueStart)
    );
  }

  private takesNoLineBreak(state: EditorState): boolean {
    const entry = entryAt(state.selection.$from);

    if (!entry?.parts.locked) {
      return false;
    }

    const type = this.descriptorFor(entry.parts.key)?.type ?? 'string';

    return spansEntries(state.selection) || !['string', 'json', 'any'].includes(type);
  }

  private handleEnter(state: EditorState, dispatch?: EditorView['dispatch']): boolean {
    const entry = entryAt(state.selection.$from);

    if (!entry) {
      return false;
    }

    const { locked, text, valueStart, key } = entry.parts;
    const { parentOffset } = state.selection.$from;
    const isInValue = valueStart !== -1 && parentOffset >= valueStart;

    if (locked && spansEntries(state.selection)) {
      return true;
    }

    // In a free entry, Enter after the value still starts the next entry.
    if (
      keepsLines(this.descriptorFor(key)) &&
      isInValue &&
      (locked || parentOffset < text.length)
    ) {
      dispatch?.(insertIndentedNewline(state));
      return true;
    }

    if (locked) {
      this.moveStop(1, null);
      return true;
    }

    return insertEntry(state, dispatch);
  }

  private handleBackspace(state: EditorState, dispatch?: EditorView['dispatch']): boolean {
    if (!state.selection.empty) {
      dispatch?.(deleteSelectedText(state, this.schemaRef.current).scrollIntoView());
      return true;
    }

    const entry = entryAt(state.selection.$from);
    const { parentOffset } = state.selection.$from;

    if (entry?.parts.locked) {
      return parentOffset === 0;
    }

    if (entry && parentOffset > entry.parts.valueStart && this.isTextLocked(state)) {
      return true;
    }

    return backspaceCommand(state, dispatch);
  }

  /** The browser would delete past the start of the value, into the key. */
  private handleWordBackspace(state: EditorState, dispatch?: EditorView['dispatch']): boolean {
    const entry = entryAt(state.selection.$from);
    const { parentOffset } = state.selection.$from;

    return state.selection.empty &&
      (parentOffset === 0 || parentOffset === entry?.parts.valueStart)
      ? this.handleBackspace(state, dispatch)
      : false;
  }

  private handleLineBackspace(state: EditorState, dispatch?: EditorView['dispatch']): boolean {
    const entry = entryAt(state.selection.$from);
    const { parentOffset, pos } = state.selection.$from;

    if (!entry || !state.selection.empty) {
      return this.handleBackspace(state, dispatch);
    }

    const { text, valueStart } = entry.parts;
    const lineStart = text.lastIndexOf('\n', parentOffset - 1) + 1;
    const start = parentOffset >= valueStart ? Math.max(lineStart, valueStart) : 0;

    if (start === parentOffset || parentOffset === 0) {
      return this.handleBackspace(state, dispatch);
    }

    dispatch?.(state.tr.delete(pos - parentOffset + start, pos).scrollIntoView());
    return true;
  }

  private handleDelete(state: EditorState, dispatch?: EditorView['dispatch']): boolean {
    if (!state.selection.empty) {
      return this.handleBackspace(state, dispatch);
    }

    const entry = entryAt(state.selection.$from);

    if (this.isTextLocked(state)) {
      return true;
    }

    return entry?.parts.locked
      ? state.selection.$from.parentOffset === entry.parts.text.length
      : joinWithNextEntry(state, dispatch);
  }

  /** A locked entry is a field of its own, so select all stays in it. */
  private selectValue(state: EditorState, dispatch?: EditorView['dispatch']): boolean {
    const { $from } = state.selection;

    if (!entryAt($from)?.parts.locked) {
      return false;
    }

    const value = valueSelection(state.doc, $from.before());

    if (value) {
      dispatch?.(state.tr.setSelection(value));
    }

    return true;
  }

  private handleTextInput(state: EditorState, text: string): boolean {
    if (this.isTextLocked(state)) {
      return true;
    }

    // People type "key: value". The editor already shows that space, so it isn't part of the value.
    const isSpaceAfterSeparator = text === ' ' && this.lastInput === ':';
    this.lastInput = text;
    const entry = entryAt(state.selection.$from);

    return (
      isSpaceAfterSeparator &&
      entry?.parts.value === '' &&
      state.selection.$from.parentOffset === entry.parts.valueStart
    );
  }

  private toggleEntry(state: EditorState, dispatch?: EditorView['dispatch']): boolean {
    return this.lockKeys || toggleDisabled(state, dispatch);
  }

  /** A native triple click also takes the start of the next entry, so typing would join the two. */
  private selectClicked(view: EditorView, position: number): boolean {
    const entry = entryAt(view.state.doc.resolve(position));

    if (!entry) {
      return false;
    }

    const { start, parts } = entry;
    const isInValue = parts.valueStart !== -1 && position - start >= parts.valueStart;
    const from = isInValue ? start + parts.valueStart : start;
    const to = isInValue || parts.valueStart === -1
      ? start + parts.text.length
      : start + parts.valueStart - 1;
    view.dispatch(
      view.state.tr.setSelection(TextSelection.create(view.state.doc, from, to)),
    );
    return true;
  }

  private handlePaste(view: EditorView, event: ClipboardEvent): boolean {
    const { state } = view;
    const entry = entryAt(state.selection.$from);
    const text = (event.clipboardData?.getData('text/plain') ?? '').replace(/\r\n?/g, '\n');

    if (!entry || this.isTextLocked(state)) {
      return this.isTextLocked(state);
    }

    const { locked, key, valueStart } = entry.parts;
    const descriptor = this.descriptorFor(key);
    const isInValue = valueStart !== -1 && state.selection.$from.parentOffset >= valueStart;

    // Entries copied from an editor keep their line breaks and state in the HTML.
    if (!locked && event.clipboardData?.getData('text/html').includes('data-pm-slice')) {
      return false;
    }

    if (locked || (isInValue && (keepsLines(descriptor) || !text.includes('\n')))) {
      view.dispatch(insertValueText(state, cleanPastedValue(text, descriptor)));
      return true;
    }

    view.dispatch(
      state.tr.replaceSelection(linesToSlice(text, isInValue)).scrollIntoView(),
    );
    return true;
  }

  private readonly handlePointerDown = (): void => {
    this.pointerIsDown = true;
    window.addEventListener('pointerup', this.handlePointerUp, { once: true });
    window.addEventListener('pointercancel', this.handlePointerUp, { once: true });
  };

  private readonly handlePointerUp = (): void => {
    this.pointerIsDown = false;
  };

  /** Focus from the keyboard goes to the widget when the caret is in an entry without text. */
  private redirectFocus(): void {
    const { $from } = this.view.state.selection;
    const entry = entryAt($from);

    if (
      this.pointerIsDown ||
      !entry?.parts.locked ||
      !isReplaced(this.descriptorFor(entry.parts.key))
    ) {
      return;
    }

    const index = $from.index(0);
    this.tabStops().find((stop) => stop.index === index)?.control?.focus();
  }

  /** Runs after the text and the widgets have seen the key. */
  private readonly handleContainerKeyDown = (event: KeyboardEvent): void => {
    if (event.isComposing || this.context.readOnly) {
      return;
    }

    if (event.target !== this.view.dom && this.undoFromWidget(event)) {
      event.preventDefault();
      return;
    }

    if (
      event.key !== 'Tab' ||
      event.defaultPrevented ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey
    ) {
      return;
    }

    if (this.moveStop(event.shiftKey ? -1 : 1, event.target as Node)) {
      event.preventDefault();
    } else if (!this.container.parentElement?.closest('.informe-entry-editor')) {
      this.letFocusLeave();
    }
  };

  /**
   * A widget's own controls have no undo that knows about the entry. This is
   * so for a nested editor too, which also stops the browser's undo.
   */
  private undoFromWidget(event: KeyboardEvent): boolean {
    if (!(event.metaKey || event.ctrlKey) || event.altKey) {
      return false;
    }

    const key = event.key.toLowerCase();
    const command = key === 'z' ? (event.shiftKey ? redo : undo) : key === 'y' ? redo : undefined;

    return command?.(this.view.state, this.view.dispatch) ?? false;
  }

  private tabStops(): TabStop[] {
    const stops: TabStop[] = [];

    for (const [index, element] of [...this.view.dom.children].entries()) {
      const node = this.view.state.doc.maybeChild(index);

      if (!node) {
        break;
      }

      const { key, locked } = entryParts(node);

      if (!locked || !isReplaced(this.descriptorFor(key))) {
        stops.push({ index, control: null });
      }

      for (const control of element.querySelectorAll<HTMLElement>(CONTROLS)) {
        // A nested editor is one stop here. It moves between its own.
        if (control.parentElement?.closest('.ProseMirror') === this.view.dom && canTabTo(control)) {
          stops.push({ index, control });
        }
      }
    }

    return stops;
  }

  /** Moves from the entry or control that has focus to the next one. False at the end. */
  private moveStop(direction: 1 | -1, target: Node | null): boolean {
    const stops = this.tabStops();
    const { $from } = this.view.state.selection;
    const index = $from.index(0);
    const isInText = target === null || target === this.view.dom;
    const entry = entryAt($from);

    if (
      isInText &&
      direction === 1 &&
      entry &&
      $from.parentOffset < entry.parts.valueStart &&
      !isReplaced(this.descriptorFor(entry.parts.key))
    ) {
      this.goToStop({ index, control: null }, direction);
      return true;
    }

    const current = stops.findIndex((stop) =>
      isInText
        ? stop.index === index && stop.control === null
        : stop.control?.contains(target),
    );
    const next = current === -1 ? undefined : stops[current + direction];

    if (!next) {
      return false;
    }

    this.goToStop(next, direction);
    return true;
  }

  private goToStop({ index, control }: TabStop, direction: 1 | -1): void {
    if (control) {
      const nested = editorsByElement.get(control);

      if (nested) {
        nested.enter(direction);
        return;
      }

      control.focus();

      if (control instanceof HTMLInputElement && /^(text|number|search|url)$/.test(control.type)) {
        control.select();
      }

      return;
    }

    const { doc } = this.view.state;
    let offset = 0;

    for (let child = 0; child < index; child++) {
      offset += doc.child(child).nodeSize;
    }

    const parts = entryParts(doc.child(index));
    const selection = isReplaced(this.descriptorFor(parts.key))
      ? TextSelection.create(doc, offset + 1, offset + Math.max(1, parts.valueStart))
      : valueSelection(doc, offset);

    if (selection) {
      this.view.dispatch(this.view.state.tr.setSelection(selection).scrollIntoView());
    }

    this.view.focus();
  }

  /**
   * The controls are inside the text's element, so the browser's own Tab
   * would go back to the first of them. It skips them while they are not
   * tabbable, which lasts until its Tab is done.
   */
  private letFocusLeave(): void {
    const elements = [
      this.view.dom,
      ...this.view.dom.querySelectorAll<HTMLElement>(CONTROLS),
    ].map((element) => ({ element, tabindex: element.getAttribute('tabindex') }));

    for (const { element } of elements) {
      element.setAttribute('tabindex', '-1');
    }

    setTimeout(() => {
      for (const { element, tabindex } of elements) {
        if (tabindex === null) {
          element.removeAttribute('tabindex');
        } else {
          element.setAttribute('tabindex', tabindex);
        }
      }
    });
  }

  private emitSelectionChange(): void {
    const snapshot = this.getSelectionSnapshot();
    const signature = snapshot ? JSON.stringify(snapshot) : null;

    if (signature === this.lastSelectionSignature) {
      return;
    }

    this.lastSelectionSignature = signature;
    this.dispatchEvent(
      new CustomEvent<EntryEditorSelectionDetail>('selectionchange', {
        detail: {
          editor: this,
          selection: snapshot,
        },
      }),
    );
  }

  private clearGutterSlot(entryId: string): void {
    const binding = this.entryGutterSlots.get(entryId);

    if (!binding) {
      return;
    }

    binding.slotElement.replaceChildren();
    binding.entryElement.classList.remove('informe-entry--has-gutter-item');
  }

  private renderGutterSlot(entryId: string): void {
    let binding = this.entryGutterSlots.get(entryId);

    if (!binding) {
      binding = this.lookupGutterSlotBinding(entryId);
      if (binding) {
        this.entryGutterSlots.set(entryId, binding);
      }
    }

    if (!binding) {
      return;
    }

    const element = this.gutterContent.get(entryId);

    if (!element) {
      this.clearGutterSlot(entryId);
      return;
    }

    binding.slotElement.replaceChildren(element);
    binding.entryElement.classList.add('informe-entry--has-gutter-item');
  }

  private lookupGutterSlotBinding(entryId: string): EntryGutterSlotBinding | undefined {
    const entries = this.container.querySelectorAll<HTMLElement>('.informe-entry');

    for (const entryElement of entries) {
      if (entryElement.dataset.entryId !== entryId) {
        continue;
      }

      const slotElement = entryElement.querySelector<HTMLElement>('.informe-entry-gutter-slot');

      if (!slotElement) {
        continue;
      }

      const parsed = parseEntryText(entryElement.textContent ?? '');
      return {
        entry: {
          id: entryId,
          order: entryElement.dataset.entryOrder ?? '',
          key: parsed.key,
          value: parsed.value,
          disabled: entryElement.classList.contains('informe-entry--disabled'),
        },
        entryElement,
        slotElement,
      };
    }

    return undefined;
  }

  private emitMutation(previousEntries: readonly RawEntry[]): void {
    const entries = this.getEntries();
    const changes = diffEntries(previousEntries, entries);

    if (changes.length === 0) {
      return;
    }

    this.dispatchEvent(
      new CustomEvent<EntryEditorInputDetail>('input', {
        detail: {
          editor: this,
          changes,
        },
      }),
    );
    this.onChangeRef.current?.(entries, this);
  }

  private createStampTransaction(state: EditorState): Transaction | undefined {
    const entries: Array<{ node: ProseMirrorNode; offset: number; entry: Entry }> = [];
    const usedIds = new Set<string>();

    state.doc.forEach((node, offset) => {
      if (node.type !== entrySchema.nodes.entry) {
        return;
      }

      const entry = entryFromNode(node);
      entries.push({ node, offset, entry });

      if (entry.id) {
        usedIds.add(entry.id);
      }
    });

    let transaction: Transaction | undefined;

    for (let index = 0; index < entries.length; index++) {
      const item = entries[index];
      const needsId = !item.entry.id;
      const needsOrder = !item.entry.order;

      if (!needsId && !needsOrder) {
        continue;
      }

      const id = needsId
        ? this.stamper.generateId(usedIds)
        : item.entry.id as string;
      const order = needsOrder
        ? orderBetween(
            entries[index - 1]?.entry.order,
            nextEntryOrder(entries, index),
          )
        : item.entry.order as string;

      item.entry.id = id;
      item.entry.order = order;
      usedIds.add(id);
      transaction ??= state.tr;
      transaction.setNodeMarkup(item.offset, undefined, {
        ...item.node.attrs,
        id,
        order,
      });
    }

    if (!transaction) {
      return undefined;
    }

    transaction.setMeta('addToHistory', false);
    return transaction;
  }

  private showTooltip(target: HTMLElement): void {
    const entryElement = target.closest('.informe-entry');
    const index = entryElement ? [...this.view.dom.children].indexOf(entryElement) : -1;
    const node = index === -1 ? null : this.view.state.doc.maybeChild(index);

    if (!node) {
      return;
    }

    const { key, locked } = entryParts(node);
    const descriptor = this.schemaRef.current[key];
    // A locked entry already shows its label.
    const nodes = descriptor && (locked ? descriptor.description : hasTooltipContent(descriptor))
      ? buildSchemaDetailNodes(descriptor)
      : [];

    if (nodes.length === 0) {
      return;
    }

    const rect = target.getBoundingClientRect();
    this.tooltip.replaceChildren(...nodes);
    this.tooltip.classList.add('informe-schema-tooltip--visible');
    placePopup(this.tooltip, rect, this.view.dom);
  }

  private hideTooltip(): void {
    this.tooltip.classList.remove('informe-schema-tooltip--visible');
  }
}

export function createEntryEditor(
  container: HTMLElement,
  options?: EntryEditorOptions,
): EntryEditor {
  return new EntryEditor(container, options);
}
