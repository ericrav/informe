import {
  Fragment,
  type ResolvedPos,
  Schema,
  Slice,
  type Node as ProseMirrorNode,
} from 'prosemirror-model';
import {
  AllSelection,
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
import {
  entryToLine,
  formatKey,
  linesToEntries,
  looksLikeEntries,
  splitEntryText,
  type EntryTextParts,
} from './text';
import { formatValue, isPatternValid, parseValue, valuesEqual, type ParsedValue } from './value';
import type {
  Entry,
  IdGenerator,
  InformeFieldValue,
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
  /** Describes keys that the schema doesn't have. With it, they get no warning style. */
  unknown?: SchemaDescriptor;
  /**
   * The field for a key that the schema doesn't have, by the value it came
   * with in a paste. Without it, or when it returns nothing, `unknown` applies.
   */
  describeUnknown?: (key: string, value: InformeFieldValue) => SchemaDescriptor | undefined;
  /** What `describeUnknown` found, by key. `Informe` shares it to read values the same way. */
  inferred?: SchemaDescriptorMap;
  /** Why a key can't be used, or nothing when it can. The reason shows under its line. */
  checkKey?: (key: string) => string | undefined;
  /** Text of a button under the entries that adds one. No button without it. */
  addLabel?: string;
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
  schema: SchemaDescriptorMap;
  inferred: SchemaDescriptorMap;
  unknown: SchemaDescriptor | undefined;
  checkKey: EntryEditorOptions['checkKey'];
  markers: Record<string, readonly InformeMarker[]>;
  /** The entry whose value is being typed. It shows its text, and its widget comes back when the caret leaves. */
  typedEntry: string | null;
  resolveValue: NonNullable<EntryEditorOptions['resolveValue']>;
}

function describe(context: EditorContext, key: string): SchemaDescriptor | undefined {
  return ownDescriptor(context.schema, key) ?? ownDescriptor(context.inferred, key) ?? context.unknown;
}

function ownDescriptor(schema: SchemaDescriptorMap, key: string): SchemaDescriptor | undefined {
  return Object.hasOwn(schema, key) ? schema[key] : undefined;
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
  const { key, value } = splitEntryText(text);

  return { key, value };
}

function parseEntryNodeText(text: string): Entry {
  const { key, value, valueStart } = splitEntryText(text);

  return value === '' && valueStart !== -1
    ? { key, value, hasSeparator: true }
    : { key, value };
}

/** Where an entry's key and value are in its text. Offsets match document offsets, as a line break is one of each. */
interface EntryParts extends EntryTextParts {
  text: string;
}

function entryParts(node: ProseMirrorNode): EntryParts {
  const text = entryNodeToText(node);

  return { text, ...splitEntryText(text) };
}

/** Whether a widget stands in for the entry's value right now. */
function showsWidget(node: ProseMirrorNode, context: EditorContext): boolean {
  const { key, valueStart } = entryParts(node);

  return (
    valueStart !== -1 &&
    !node.attrs.disabled &&
    (context.typedEntry === null || node.attrs.id !== context.typedEntry) &&
    isReplaced(describe(context, key))
  );
}

function isReplaced(descriptor: SchemaDescriptor | undefined): boolean {
  return descriptor?.widget != null && descriptor.widgetDisplay === 'replace';
}

function entriesToDoc(entries: readonly Entry[]): ProseMirrorNode {
  const nodes = entries.map((entry) => {
    const text = entry.value === '' && !entry.hasSeparator
      ? entry.key
      : `${formatKey(entry.key)}:${entry.value}`;
    const content = entryTextToContent(text);

    return entrySchema.nodes.entry.create(
      {
        disabled: entry.disabled ?? false,
        id: entry.id ?? null,
        order: entry.order ?? null,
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

try {
  Step.jsonID('informeCommitOptionPreview', CommitOptionPreviewStep);
} catch {
  // A dev server that reloads this module keeps ProseMirror, which has the id already.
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
    const entry = parseEntryNodeText(entryNodeToText(node));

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
    descriptor.default != null,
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

  sync(doc: ProseMirrorNode): void {
    const snapshots = this.getWidgetEntrySnapshots(doc);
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

  private getWidgetEntrySnapshots(doc: ProseMirrorNode): WidgetEntrySnapshot[] {
    const snapshots: WidgetEntrySnapshot[] = [];

    doc.forEach((node, offset) => {
      if (node.attrs.disabled) {
        return;
      }

      const { key, value, valueStart } = entryParts(node);
      const descriptor = key ? describe(this.context, key) : undefined;

      if (
        valueStart === -1 ||
        !descriptor?.widget ||
        (isReplaced(descriptor) && !showsWidget(node, this.context))
      ) {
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
  markers: readonly InformeMarker[];
  /** A quiet note after the text. */
  note?: string;
  error?: string;
}

const NO_MARKERS: readonly InformeMarker[] = [];
const MAX_INDENT = 18;

/** Later entries win, so earlier enabled ones with the same key have no effect. */
function overriddenOffsets(doc: ProseMirrorNode): Set<number> {
  const lastByKey = new Map<string, number>();
  const overridden = new Set<number>();

  doc.forEach((node, offset) => {
    const { key, valueStart } = entryParts(node);

    // A key with no colon yet is still being typed.
    if (!key || valueStart === -1 || node.attrs.disabled) {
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
  context: EditorContext,
  widgetController: WidgetInstanceController,
): DecorationSet {
  const decorations: Decoration[] = [];
  const warnUnknown = !context.unknown && Object.keys(context.schema).length > 0;
  const overridden = overriddenOffsets(doc);

  doc.forEach((node, offset) => {
    const { text, key, value, valueStart } = entryParts(node);

    if (!text) {
      return;
    }

    const descriptor = key ? describe(context, key) : context.unknown;
    const enabled = !node.attrs.disabled;
    const isOverridden = overridden.has(offset);
    const hasValue = valueStart !== -1;
    const replaced = showsWidget(node, context);
    const entryId = node.attrs.id ? String(node.attrs.id) : '';
    // A line with no effect can't be wrong.
    const error = enabled && hasValue && !isOverridden
      ? entryError(node, context) ?? widgetController.errorFor(entryId) ?? undefined
      : undefined;
    const classes = [
      isOverridden && 'informe-entry--overridden',
      replaced && 'informe-entry--replaced',
      error && 'informe-entry--invalid',
      descriptor?.type === 'json' && 'informe-entry--json',
    ].filter(Boolean).join(' ');
    const attrs: Record<string, string> = {};
    const details: EntryDetails = {
      markers: enabled && hasValue && !isOverridden ? context.markers[key] ?? NO_MARKERS : NO_MARKERS,
      note: isOverridden ? 'overridden' : enabled ? descriptor?.note : undefined,
      error,
    };

    if (classes) {
      attrs.class = classes;
    }

    if (hasValue) {
      // A long key would leave little room beside it, so what follows goes under it instead.
      attrs.style = `--informe-entry-continuation-indent: ${Math.min(valueStart + 1, MAX_INDENT)}ch;`;
    }

    decorations.push(
      Decoration.node(offset, offset + node.nodeSize, attrs, { details }),
    );

    const contentFrom = offset + 1;

    const keyEnd = hasValue ? valueStart - 1 : text.length;

    if (key && warnUnknown && !descriptor) {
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

          if (!value && !replaced && descriptor?.placeholder) {
            span.dataset.placeholder = descriptor.placeholder;
          }

          return span;
        },
        {
          side: -2,
          ignoreSelection: true,
          key: `informe-entry-separator-gap-${!value && !replaced}`,
        },
      ),
    );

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

    if (descriptor?.widget && enabled && (replaced || !isReplaced(descriptor))) {
      const widgetKey = widgetInstanceKey(node, offset, key);

      decorations.push(
        Decoration.widget(
          valueFrom,
          (view) =>
            widgetController.getOrCreate(
              widgetKey,
              descriptor,
              value,
              widgetState(node, descriptor, context),
              offset,
              view,
              descriptor.label ?? key,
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

function entryError(node: ProseMirrorNode, context: EditorContext): string | undefined {
  const entry = entryFromNode(node);

  return (
    (entry.key ? context.checkKey?.(entry.key) : undefined) ??
    context.resolveValue(entry, describe(context, entry.key)).error
  );
}

function schemaHintsPlugin(
  context: EditorContext,
  widgetController: WidgetInstanceController,
): Plugin {
  return new Plugin({
    key: schemaHintsKey,
    state: {
      init(_, state) {
        return buildDecorations(state.doc, context, widgetController);
      },
      apply(transaction, oldDecorations) {
        if (transaction.docChanged || transaction.getMeta(schemaHintsKey)) {
          return buildDecorations(transaction.doc, context, widgetController);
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
            widgetController.sync(updatedView.state.doc);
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

  if (splitEntryText(text).valueStart !== -1) {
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

  const { valueStart } = splitEntryText(text);

  if (valueStart === -1 || cursorOffset < valueStart) {
    return undefined;
  }

  return {
    query: text.slice(valueStart, cursorOffset),
    replaceFromOffset: valueStart,
    replaceToOffset: text.length,
  };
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

    const replacement = `${formatKey(suggestion.key)}:`;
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

    if (isReplaced(descriptor)) {
      editorsByElement.get(this.view.dom)?.focusWidget();
    }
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
  const match = getSchemaValueTypeaheadMatch(entryNodeToText($from.parent), $from.parentOffset);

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
      getSchemaValueTypeaheadMatch(entryNodeToText($from.parent), $from.parentOffset)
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
      getSchemaValueTypeaheadMatch(entryNodeToText($from.parent), $from.parentOffset) != null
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
 * Deletes the selection. When it ends at the start of an entry, that entry
 * stays whole: a plain delete would give its text the id and state of the
 * first selected one.
 */
function deleteSelected(state: EditorState): Transaction {
  const { selection } = state;
  const { $from, $to } = selection;
  const transaction = state.tr;

  if (!spansEntries(selection) || !entryAt($from) || !entryAt($to)) {
    return deleteAll(transaction, selection);
  }

  const startsWhole = $from.parentOffset === 0;

  if (startsWhole && $to.parentOffset === 0) {
    transaction.delete($from.before(), $to.before());
    return transaction.setSelection(TextSelection.create(transaction.doc, $from.pos));
  }

  if ($to.parentOffset === 0) {
    // The last line break isn't enough to join two entries.
    transaction.delete($from.pos, $to.before() - 1);
    return transaction;
  }

  transaction.deleteSelection();

  if (startsWhole && $to.parentOffset === $to.parent.content.size) {
    transaction.setNodeMarkup($from.before(), undefined, blankAttrs());
  } else if (startsWhole) {
    transaction.setNodeMarkup($from.before(), undefined, $to.parent.attrs);
  }

  return transaction;
}

function deleteAll(transaction: Transaction, selection: Selection): Transaction {
  if (selection instanceof TextSelection) {
    return transaction.deleteSelection();
  }

  const blank = entrySchema.nodes.entry.create(blankAttrs());
  transaction.replaceWith(0, transaction.doc.content.size, blank);
  return transaction.setSelection(TextSelection.create(transaction.doc, 1));
}

function blankAttrs(): { disabled: boolean; id: null; order: null } {
  return { disabled: false, id: null, order: null };
}

/** The entries that the selection touches. One that it only ends in front of is not among them. */
function selectedEntries(state: EditorState): Array<{ node: ProseMirrorNode; offset: number }> {
  const { from, to, empty } = state.selection;
  const entries: Array<{ node: ProseMirrorNode; offset: number }> = [];

  state.doc.forEach((node, offset) => {
    const start = offset + 1;
    const end = start + node.content.size;

    if (from <= end && (to > start || (to === start && (empty || from === start)))) {
      entries.push({ node, offset });
    }
  });

  return entries;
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

  const transaction = state.selection.empty ? state.tr : deleteSelected(state);

  // At the start of a line, the line moves down whole and keeps its id and state.
  if (state.selection.empty && $from.parentOffset === 0 && $from.parent.content.size > 0) {
    transaction.insert($from.before(), entrySchema.nodes.entry.create(blankAttrs()));
    dispatch(transaction.scrollIntoView());
    return true;
  }

  if (!state.selection.empty && transaction.selection.$from.parent.content.size === 0) {
    dispatch(transaction.scrollIntoView());
    return true;
  }

  const splitAtEnd =
    state.selection.empty && $from.parentOffset === $from.parent.content.size;

  transaction.split(transaction.selection.from, 1, [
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

function deleteSeparatorBeforeValue(
  state: EditorState,
  dispatch?: (transaction: Transaction) => void,
): boolean {
  const { $from, empty } = state.selection;

  if (!empty || $from.parentOffset !== entryAt($from)?.parts.valueStart) {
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
    deleteSeparatorBeforeValue(state, dispatch) ||
    joinWithPreviousEntry(state, dispatch) ||
    deleteEmptyEntry(state, dispatch)
  );
}

/** Turns the selected lines off, or on when all of them are off already. */
function toggleDisabled(
  state: EditorState,
  dispatch?: (transaction: Transaction) => void,
): boolean {
  const selected = selectedEntries(state);
  const lines = selected.length > 1
    ? selected.filter(({ node }) => node.content.size > 0)
    : selected;

  if (lines.length === 0) {
    return false;
  }

  const disabled = lines.some(({ node }) => !node.attrs.disabled);
  const transaction = state.tr;

  for (const { node, offset } of lines) {
    transaction.setNodeMarkup(offset, undefined, { ...node.attrs, disabled });
  }

  // Changing an entry's attributes replaces its outside, which can move a selection's ends.
  transaction.setSelection(
    state.selection instanceof TextSelection
      ? TextSelection.create(transaction.doc, state.selection.anchor, state.selection.head)
      : state.selection.map(transaction.doc, transaction.mapping),
  );
  dispatch?.(closeHistory(transaction));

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
  decorations: readonly Decoration[],
): void {
  dom.className = `informe-entry${disabled ? ' informe-entry--disabled' : ''}${decorationClasses(decorations)}`;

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

  const markers = document.createElement('span');
  markers.className = 'informe-entry-markers';
  markers.contentEditable = 'false';
  const error = document.createElement('div');
  error.className = 'informe-entry-error';
  error.contentEditable = 'false';
  error.setAttribute('role', 'status');
  const note = document.createElement('span');
  note.className = 'informe-entry-note';
  note.contentEditable = 'false';

  dom.append(toggleWrapper, contentDOM, markers);

  let drawnDetails: string | undefined;

  const drawDecorations = (
    disabled: boolean,
    nextDecorations: readonly Decoration[],
  ): void => {
    applyEntryDecorationAttrs(dom, disabled, nextDecorations);
    const details = entryDetails(nextDecorations);
    const signature = JSON.stringify(details);

    if (signature === drawnDetails) {
      return;
    }

    drawnDetails = signature;
    markers.replaceChildren(...renderMarkers(details?.markers ?? []));

    if (details?.note) {
      note.textContent = details.note;
      contentDOM.after(note);
    } else {
      note.remove();
    }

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
      if (updatedNode.type !== entrySchema.nodes.entry) {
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

  if (constraints.length > 0) {
    const element = document.createElement('div');
    element.className = 'informe-schema-detail-constraints';
    element.textContent = constraints.join(', ');
    nodes.push(element);
  }

  return nodes;
}

function entryFromNode(node: ProseMirrorNode): Entry {
  const entry = parseEntryNodeText(entryNodeToText(node));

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

/** Dropped entries get new ids and orders where they land, so no two entries share one. */
function unstampSlice(slice: Slice): Slice {
  const nodes: ProseMirrorNode[] = [];

  slice.content.forEach((node) => {
    nodes.push(
      node.type === entrySchema.nodes.entry
        ? node.type.create({ ...blankAttrs(), disabled: node.attrs.disabled }, node.content)
        : node,
    );
  });

  return new Slice(Fragment.fromArray(nodes), slice.openStart, slice.openEnd);
}

/** The selection as plain text: a line per entry, or the bare text of a part of one. */
function selectionToText(state: EditorState, context: EditorContext): string {
  const { from, to } = state.selection;
  const lines: string[] = [];

  state.doc.forEach((node, offset) => {
    const start = offset + 1;
    const end = start + node.content.size;

    if (from > end || to < start) {
      return;
    }

    const { text, key, valueStart } = entryParts(node);
    const first = Math.max(0, from - start);
    const last = Math.min(text.length, to - start);
    const holdsKey = first === 0 && last >= Math.max(1, valueStart);

    if (!holdsKey || (valueStart === -1 && last < text.length)) {
      const part = text.slice(first, last);
      lines.push(from >= start && to <= end ? part : part.replace(/\n/g, ' '));
      return;
    }

    const entry = entryFromNode(node);
    const value = valueStart === -1 ? '' : text.slice(valueStart, last);
    lines.push(entryToLine({ ...entry, value }, describe(context, key)));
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
  private readonly describeUnknown: EntryEditorOptions['describeUnknown'];
  private readonly addButton: HTMLButtonElement | undefined;
  private ariaLabel: string | undefined;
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

    this.describeUnknown = options.describeUnknown;
    this.ariaLabel = options.ariaLabel;
    this.context = {
      readOnly: options.readOnly === true,
      schema: this.schemaRef.current,
      inferred: options.inferred ?? {},
      unknown: options.unknown,
      checkKey: options.checkKey,
      markers: {},
      typedEntry: null,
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
      doc: entriesToDoc(this.stamper.stampEntries(options.entries ?? [])),
      plugins: [
        schemaValueTypeaheadPlugin(this.schemaRef),
        ...(options.history === false ? [] : [history()]),
        schemaHintsPlugin(this.context, this.widgets),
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
          'Mod-a': (state, dispatch) => {
            // Set here, so that a copy right after it doesn't wait for the browser's selection event.
            dispatch?.(state.tr.setSelection(new AllSelection(state.doc)));
            return true;
          },
          'Mod-/': (state, dispatch) => toggleDisabled(state, dispatch),
          'Cmd-Enter': (state, dispatch) => toggleDisabled(state, dispatch),
          'Mod-Enter': (state, dispatch) => toggleDisabled(state, dispatch),
          ...(options.history === false
            ? {}
            : { 'Mod-z': undo, 'Mod-Shift-z': redo, 'Mod-y': redo }),
        }),
        new Plugin({
          props: {
            handleTextInput: (editorView, _from, _to, text) =>
              this.handleTextInput(editorView, text),
            handlePaste: (editorView, event) => this.handlePaste(editorView, event),
            handleTripleClick: (editorView, position) => this.selectClicked(editorView, position),
            transformPasted: unstampSlice,
            handleDOMEvents: {
              copy: (editorView, event) => this.handleCopy(editorView, event),
              cut: (editorView, event) => {
                if (!this.handleCopy(editorView, event)) {
                  return false;
                }

                if (!this.context.readOnly) {
                  editorView.dispatch(closeHistory(deleteSelected(editorView.state)).scrollIntoView());
                }

                return true;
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
              isReadOnly: () => this.context.readOnly,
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
        this.endTyping();
      },
    });
    this.view = view;
    editorsByElement.set(view.dom, this);
    container.addEventListener('keydown', this.handleContainerKeyDown);

    if (options.addLabel) {
      this.addButton = document.createElement('button');
      this.addButton.type = 'button';
      this.addButton.className = 'informe-add';
      this.addButton.textContent = options.addLabel;
      this.addButton.hidden = this.context.readOnly;
      this.addButton.addEventListener('click', () => this.addEntry());
      container.append(this.addButton);
    }

    this.tooltip = document.createElement('div');
    this.tooltip.className = 'informe-schema-tooltip';
    document.body.append(this.tooltip);

    this.handleMouseOver = (event) => {
      const target = (event.target as HTMLElement).closest?.(
        '.informe-entry-key',
      ) as HTMLElement | null;

      if (target && this.container.contains(target)) {
        this.showTooltip(target);
      }
    };

    this.handleMouseOut = (event) => {
      const related = (event.relatedTarget as HTMLElement | null)?.closest?.(
        '.informe-entry-key',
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
    const nextDoc = entriesToDoc(this.stamper.stampEntries(entries));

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

    if (this.addButton) {
      this.addButton.hidden = readOnly;
    }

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
    this.context.schema = schema;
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
    this.addButton?.remove();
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

  /** Shows the widget again once the caret has left the value that was typed for it. */
  private endTyping(): void {
    const { typedEntry } = this.context;

    if (
      typedEntry !== null &&
      (!this.isFocused || entryAt(this.view.state.selection.$from)?.node.attrs.id !== typedEntry)
    ) {
      this.context.typedEntry = null;
      this.redraw();
    }
  }

  /** Whether the caret is on the first or last line, so that an arrow key leaves the editor. */
  isAtEdge(direction: 1 | -1): boolean {
    const { state } = this.view;
    const index = state.selection.$from.index(0);

    return (
      state.selection.empty &&
      index === (direction === 1 ? state.doc.childCount - 1 : 0) &&
      this.view.endOfTextblock(direction === 1 ? 'down' : 'up')
    );
  }

  /** Starts a new line at the end, with the known keys to choose from. */
  addEntry(): void {
    const { state } = this.view;
    const transaction = state.tr;
    const last = state.doc.lastChild;

    if (last && last.content.size > 0) {
      transaction.insert(state.doc.content.size, entrySchema.nodes.entry.create(blankAttrs()));
    }

    transaction.setSelection(Selection.atEnd(transaction.doc));
    this.view.focus();
    this.view.dispatch(
      transaction
        .setMeta(schemaKeyTypeaheadKey, {
          openRequested: true,
          excludeExistingKeysWhenEmpty: true,
        })
        .scrollIntoView(),
    );
  }

  /** Focus the widget of the entry with the caret. */
  focusWidget(): void {
    const index = this.view.state.selection.$from.index(0);
    const stop = this.tabStops().find((tabStop) => tabStop.index === index && tabStop.control);

    if (stop) {
      this.goToStop(stop, 1);
    }
  }

  private findErrors(doc: ProseMirrorNode): EntryError[] {
    const errors: EntryError[] = [];
    const overridden = overriddenOffsets(doc);

    doc.forEach((node, offset) => {
      const { key, value, valueStart } = entryParts(node);
      const id = node.attrs.id ? String(node.attrs.id) : '';

      if (node.attrs.disabled || !key || valueStart === -1 || overridden.has(offset)) {
        return;
      }

      const message = entryError(node, this.context) ?? this.widgets.errorFor(id);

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

  /** The caret is in the text that a widget stands in for. Nobody sees that text, so nobody edits it. */
  private isInWidget(state: EditorState): boolean {
    const entry = entryAt(state.selection.$from);

    return (
      entry != null &&
      state.selection.$from.parentOffset >= entry.parts.valueStart &&
      showsWidget(entry.node, this.context)
    );
  }

  private takesNoLineBreak(state: EditorState): boolean {
    const entry = entryAt(state.selection.$from);

    if (!entry || entry.parts.valueStart === -1) {
      return false;
    }

    const type = describe(this.context, entry.parts.key)?.type ?? 'string';

    return this.isInWidget(state) || !['string', 'json', 'any'].includes(type);
  }

  private handleEnter(state: EditorState, dispatch?: EditorView['dispatch']): boolean {
    const entry = entryAt(state.selection.$from);

    if (!entry || !state.selection.empty) {
      return insertEntry(state, dispatch);
    }

    const { text, valueStart, key } = entry.parts;
    const { parentOffset } = state.selection.$from;

    if (this.isInWidget(state)) {
      this.addEntryAfter(state, dispatch);
      return true;
    }

    // Enter after the value still starts the next entry.
    if (
      keepsLines(describe(this.context, key)) &&
      valueStart !== -1 &&
      parentOffset >= valueStart &&
      parentOffset < text.length
    ) {
      dispatch?.(insertIndentedNewline(state));
      return true;
    }

    return insertEntry(state, dispatch);
  }

  private addEntryAfter(state: EditorState, dispatch?: EditorView['dispatch']): void {
    const after = state.selection.$from.after();
    const transaction = state.tr.insert(after, entrySchema.nodes.entry.create(blankAttrs()));
    dispatch?.(
      transaction
        .setSelection(TextSelection.create(transaction.doc, after + 1))
        .setMeta(schemaKeyTypeaheadKey, {
          openRequested: true,
          excludeExistingKeysWhenEmpty: true,
        })
        .scrollIntoView(),
    );
  }

  private handleBackspace(state: EditorState, dispatch?: EditorView['dispatch']): boolean {
    if (!state.selection.empty) {
      const transaction = deleteSelected(state).scrollIntoView();
      dispatch?.(spansEntries(state.selection) ? closeHistory(transaction) : transaction);
      return true;
    }

    const { $from } = state.selection;

    if (this.isInWidget(state) && entryAt($from)?.parts.value) {
      dispatch?.(this.clearWidgetValue(state));
      return true;
    }

    // Joining to a widget's line would add to text that nobody sees.
    if ($from.parentOffset === 0 && $from.index(0) > 0) {
      const previous = state.doc.child($from.index(0) - 1);
      const { value, valueStart } = entryParts(previous);

      if (value && showsWidget(previous, this.context)) {
        const transaction = state.tr;

        if ($from.parent.content.size === 0) {
          transaction.delete($from.before(), $from.after());
        }

        dispatch?.(
          transaction.setSelection(
            TextSelection.create(
              transaction.doc,
              $from.before() - previous.nodeSize + 1 + valueStart,
            ),
          ),
        );
        return true;
      }
    }

    return backspaceCommand(state, dispatch);
  }

  private clearWidgetValue(state: EditorState): Transaction {
    const { $from } = state.selection;
    const start = $from.start();
    const valueStart = entryParts($from.parent).valueStart;

    return state.tr.delete(start + valueStart, $from.end());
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

    if (this.isInWidget(state) && entryAt(state.selection.$from)?.parts.value) {
      dispatch?.(this.clearWidgetValue(state));
      return true;
    }

    return joinWithNextEntry(state, dispatch);
  }

  private handleTextInput(view: EditorView, text: string): boolean {
    const { state } = view;
    const entry = entryAt(state.selection.$from);
    const previous = this.lastInput;
    this.lastInput = text;

    if (!entry || spansEntries(state.selection)) {
      view.dispatch(closeHistory(deleteSelected(state).insertText(text)).scrollIntoView());
      return true;
    }

    const { $from, empty } = state.selection;

    if (this.isInWidget(state)) {
      // The rest of a typed `key: value`. A widget with a value keeps it, as its text isn't in view.
      if (!entry.parts.value && text !== ' ') {
        this.context.typedEntry = String(entry.node.attrs.id);
        view.dispatch(state.tr.insertText(text).setMeta(schemaHintsKey, true));
      }

      return true;
    }

    // Typing `//` in front of a line turns it off, as in the text that a copy gives.
    if (empty && text === '/' && $from.parentOffset === 1 && entry.parts.text.startsWith('/')) {
      this.lastInput = '//';
      view.dispatch(
        state.tr
          .delete(entry.start, entry.start + 1)
          .setNodeMarkup($from.before(), undefined, { ...entry.node.attrs, disabled: true }),
      );
      return true;
    }

    // People type "key: value" and "// key". The editor already shows those spaces, so they are not text.
    return (
      text === ' ' &&
      empty &&
      ((previous === '//' && $from.parentOffset === 0) ||
        (previous === ':' &&
          entry.parts.value === '' &&
          $from.parentOffset === entry.parts.valueStart))
    );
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

  /** Plain text only. It says everything, and it is the same in an editor, a chat, and a text file. */
  private handleCopy(view: EditorView, event: ClipboardEvent): boolean {
    if (view.state.selection.empty || !event.clipboardData) {
      return false;
    }

    event.preventDefault();
    event.clipboardData.clearData();
    event.clipboardData.setData('text/plain', selectionToText(view.state, this.context));
    return true;
  }

  private handlePaste(view: EditorView, event: ClipboardEvent): boolean {
    const { state } = view;
    const { selection } = state;
    const text = (event.clipboardData?.getData('text/plain') ?? '').replace(/\r\n?/g, '\n');

    if (!text) {
      return true;
    }

    const entry = entryAt(selection.$from);
    const isWholeEntry =
      entry != null &&
      selection.$from.parentOffset === 0 &&
      selection.$to.parentOffset === entry.parts.text.length;

    if (entry && !spansEntries(selection) && !isWholeEntry) {
      const { key, valueStart } = entry.parts;
      const isInValue = valueStart !== -1 && selection.$from.parentOffset >= valueStart;
      const hasOneLine = !text.trim().includes('\n');

      if (this.isInWidget(state) ? hasOneLine && !looksLikeEntries(text) : hasOneLine || (isInValue && !looksLikeEntries(text))) {
        if (!this.isInWidget(state)) {
          const descriptor = isInValue ? describe(this.context, key) : undefined;
          view.dispatch(insertValueText(state, cleanPastedValue(text, descriptor)));
        }

        return true;
      }
    }

    view.dispatch(closeHistory(this.insertLines(state, text)));
    return true;
  }

  private insertLines(state: EditorState, text: string): Transaction {
    const entries = linesToEntries(text, (key, value) => this.describePasted(key, value));
    const transaction = state.selection.empty ? state.tr : deleteSelected(state);

    if (entries.length === 0) {
      return transaction;
    }

    const { $from } = transaction.selection;
    const nodes = entriesToDoc(entries).content;
    const isBlank = $from.parent.content.size === 0;
    const start = isBlank || $from.parentOffset === 0 ? $from.before() : $from.after();
    transaction.replaceWith(start, isBlank ? $from.after() : start, nodes);

    return transaction
      .setSelection(TextSelection.create(transaction.doc, start + nodes.size - 1))
      .scrollIntoView();
  }

  private describePasted(key: string, value: string): SchemaDescriptor | undefined {
    const { schema, inferred } = this.context;

    if (key && !ownDescriptor(schema, key) && !ownDescriptor(inferred, key)) {
      const parsed = parseValue(value, { type: 'any' });
      const descriptor = parsed.error
        ? undefined
        : this.describeUnknown?.(key, parsed.value ?? null);

      if (descriptor) {
        inferred[key] = descriptor;
      }
    }

    return describe(this.context, key);
  }

  /** Runs after the text and the widgets have seen the key. */
  private readonly handleContainerKeyDown = (event: KeyboardEvent): void => {
    // The button under the entries is a control like any other on the page.
    if (event.isComposing || this.context.readOnly || event.target === this.addButton) {
      return;
    }

    if (event.target !== this.view.dom && this.undoFromWidget(event)) {
      event.preventDefault();
      return;
    }

    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      this.leaveNested(event, event.key === 'ArrowDown' ? 1 : -1);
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

  /** An arrow key at the edge of an editor in a widget goes on to the next line here. */
  private leaveNested(event: KeyboardEvent, direction: 1 | -1): void {
    const root = (event.target as Element).closest('.ProseMirror');
    const nested = root && root !== this.view.dom ? editorsByElement.get(root) : undefined;
    const stop = this.tabStops().find(({ control }) => control?.contains(event.target as Node));

    if (!nested || !stop || event.shiftKey || !nested.isAtEdge(direction)) {
      return;
    }

    const { doc } = this.view.state;
    const index = direction === 1 ? stop.index + 1 : stop.index;

    if (index >= doc.childCount) {
      return;
    }

    let offset = 0;

    for (let child = 0; child < index; child++) {
      offset += doc.child(child).nodeSize;
    }

    event.preventDefault();
    this.view.dispatch(
      this.view.state.tr.setSelection(TextSelection.create(doc, offset + 1)).scrollIntoView(),
    );
    this.view.focus();
  }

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

      // A widget's line is one stop: the widget.
      if (!showsWidget(node, this.context)) {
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
      stops.some((stop) => stop.index === index && stop.control === null)
    ) {
      this.goToStop({ index, control: null }, direction);
      return true;
    }

    const current = stops.findIndex((stop) =>
      isInText
        ? stop.index === index && stop.control === null
        : stop.control?.contains(target),
    );
    const next = current !== -1
      ? stops[current + direction]
      // The caret is in the key of a widget's line, which is no stop of its own.
      : direction === 1
        ? stops.find((stop) => stop.index >= index)
        : stops.findLast((stop) => stop.index < index);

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

    const selection = valueSelection(doc, offset);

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

    const descriptor = describe(this.context, entryParts(node).key);
    const nodes = descriptor && hasTooltipContent(descriptor)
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
