import {
  EntryEditor,
  type EntryEditorInputEvent,
  type EntryEditorSelectionEvent,
  type EntryError,
  type EntrySelectionSnapshot,
  type InformeMarker,
} from './editor';
import { formatValue, parseValue, valuesEqual, type ParsedValue } from './value';
import {
  buildPeerStack,
  defaultRenderPeer,
  groupPeersByEntry,
  peerStackSignature,
  type InformePeer,
  type PeerRenderer,
} from './presence';
import {
  diffEntries,
  resolvedViewDiffers,
  type ChangeRecord,
  type ResolvedView,
} from './changes';
import { EntryStamper } from './id';
import {
  normalizeInformeFields,
  type Entry,
  type IdGenerator,
  type InformeFieldKey,
  type InformeFieldMap,
  type InformeFieldValue,
  type InformeResolvedValue,
  type RawEntry,
  type SchemaDescriptor,
  type SchemaDescriptorMap,
} from './input';

export interface InformeOptions {
  className?: string;
  idGenerator?: IdGenerator;
  /** How to render a single peer's avatar. Defaults to an initials badge. */
  renderPeer?: PeerRenderer;
  /** Avatars shown per entry before collapsing the rest into a +N chip. */
  maxPeersPerEntry?: number;
  /** The editor's accessible name. */
  ariaLabel?: string;
  /** Show the text and widgets, but allow no edits. */
  readOnly?: boolean;
  /** Describes keys that no field describes, such as `{type: 'any'}`. Set it at the start. */
  unknown?: SchemaDescriptor;
  /**
   * The field for a key that no field describes, by the value it was loaded or
   * pasted with. `inputFor` does this for any value. Set it at the start.
   */
  describeUnknown?: (key: string, value: InformeFieldValue) => SchemaDescriptor | undefined;
  /** Why a key can't be used, or nothing when it can. The reason is an error on its line. Set it at the start. */
  checkKey?: (key: string) => string | undefined;
  /** Text of a button under the entries that adds one, such as "Add field". Set it at the start. */
  addLabel?: string;
  /** Keep an undo history (the default). An editor inside a widget leaves it to the outer one. */
  history?: boolean;
}

export interface SetValuesOptions {
  /** Also replace text that has an error. Without it, that text stays while the values are the last good ones. */
  reset?: boolean;
}

/**
 * One line of the editor.
 *
 * - `active`: the value of its key.
 * - `overridden`: a later line has the same key.
 * - `disabled`: turned off, as a comment.
 * - `unfinished`: a key with no colon, or a value with no key.
 */
export interface InformeLine {
  id: string;
  /** A fractional index: sorting by it gives the lines in order. */
  order: string;
  key: string;
  /** Undefined when the text can't be read, or is blank for its type. */
  value: InformeFieldValue | undefined;
  text: string;
  error?: string;
  state: 'active' | 'overridden' | 'disabled' | 'unfinished';
}

/** A line to load. `value` is any value, `text` is raw text, and neither is a key with no colon. */
export interface InformeLineInput {
  id?: string;
  key: string;
  value?: InformeFieldValue;
  text?: string;
  disabled?: boolean;
  /** Kept when every line has one and they are in order. */
  order?: string;
}

/** The text that a stored value became. While the text is the same, so is the value. */
interface ValueSource {
  text: string;
  value: InformeFieldValue | undefined;
}

const DEFAULT_MAX_PEERS_PER_ENTRY = 3;

export interface InformeChangeDetail<
  TFields extends InformeFieldMap = InformeFieldMap,
> {
  informe: Informe<TFields>;
}

export interface InformeInputDetail<
  TFields extends InformeFieldMap = InformeFieldMap,
> {
  informe: Informe<TFields>;
  changes: ChangeRecord[];
}

export interface InformeSelectionDetail<
  TFields extends InformeFieldMap = InformeFieldMap,
> {
  informe: Informe<TFields>;
  selection: EntrySelectionSnapshot | null;
}

export type InformeInputEvent<
  TFields extends InformeFieldMap = InformeFieldMap,
> = CustomEvent<InformeInputDetail<TFields>>;
export type InformeInputEventListener<
  TFields extends InformeFieldMap = InformeFieldMap,
> = (this: Informe<TFields>, event: InformeInputEvent<TFields>) => void;
export type InformeChangeEvent<
  TFields extends InformeFieldMap = InformeFieldMap,
> = CustomEvent<InformeChangeDetail<TFields>>;
export type InformeChangeEventListener<
  TFields extends InformeFieldMap = InformeFieldMap,
> = (this: Informe<TFields>, event: InformeChangeEvent<TFields>) => void;
export type InformeSelectionEvent<
  TFields extends InformeFieldMap = InformeFieldMap,
> = CustomEvent<InformeSelectionDetail<TFields>>;
export type InformeSelectionEventListener<
  TFields extends InformeFieldMap = InformeFieldMap,
> = (this: Informe<TFields>, event: InformeSelectionEvent<TFields>) => void;

export interface InformeEventMap<
  TFields extends InformeFieldMap = InformeFieldMap,
> {
  input: InformeInputEvent<TFields>;
  change: InformeChangeEvent<TFields>;
  selectionchange: InformeSelectionEvent<TFields>;
}

export class Informe<
  TFields extends InformeFieldMap = InformeFieldMap,
> extends EventTarget {
  private entryList: Entry[];
  private presencePeers: InformePeer[] = [];
  private presenceElements = new Map<string, HTMLElement>();
  private presenceSignatures = new Map<string, string>();
  private renderPeer: PeerRenderer;
  private maxPeersPerEntry: number;
  private fields: TFields;
  private schema: SchemaDescriptorMap;
  private editor: EntryEditor | undefined;
  private stamper: EntryStamper;
  private options: InformeOptions;
  private markers: Record<string, readonly InformeMarker[]> = {};
  private sources = new Map<string, ValueSource>();
  /** Each entry's last value without an error, which is what a host has kept. */
  private accepted = new Map<string, InformeFieldValue | undefined>();
  /** Fields that `describeUnknown` gave, by key. The mounted editor adds to it. */
  private inferred: SchemaDescriptorMap = {};

  constructor(fields: TFields, options: InformeOptions = {}) {
    super();

    const normalized = normalizeInformeFields(fields);
    this.stamper = new EntryStamper(options.idGenerator);

    this.options = { ...options };
    this.entryList = this.stamper.stampEntries(normalized.entries);
    this.fields = fields;
    this.schema = normalized.schema;
    this.renderPeer = options.renderPeer ?? defaultRenderPeer;
    this.maxPeersPerEntry = options.maxPeersPerEntry ?? DEFAULT_MAX_PEERS_PER_ENTRY;
    this.acceptValues();
  }

  mount(container: HTMLElement): this {
    if (this.editor) {
      throw new Error('Informe is already mounted.');
    }

    this.editor = new EntryEditor(container, {
      entries: this.entryList,
      schema: this.schema,
      className: this.options.className,
      idGenerator: this.options.idGenerator,
      ariaLabel: this.options.ariaLabel,
      readOnly: this.options.readOnly,
      unknown: this.options.unknown,
      describeUnknown: this.options.describeUnknown,
      inferred: this.inferred,
      checkKey: this.options.checkKey,
      addLabel: this.options.addLabel,
      history: this.options.history,
      resolveValue: (entry) => this.parseEntry(entry),
    });
    this.editor.setMarkers(this.markers);
    this.editor.setGutterContents(this.presenceElements);
    this.editor.addEventListener('input', (event) => {
      this.handleEditorInput(event);
    });
    this.editor.addEventListener('selectionchange', (event) => {
      this.handleEditorSelection(event);
    });

    return this;
  }

  addEventListener(
    type: 'input',
    listener: InformeInputEventListener<TFields> | null,
    options?: boolean | AddEventListenerOptions,
  ): void;
  addEventListener(
    type: 'change',
    listener: InformeChangeEventListener<TFields> | null,
    options?: boolean | AddEventListenerOptions,
  ): void;
  addEventListener(
    type: 'selectionchange',
    listener: InformeSelectionEventListener<TFields> | null,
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
      | InformeInputEventListener<TFields>
      | InformeChangeEventListener<TFields>
      | InformeSelectionEventListener<TFields>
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
    listener: InformeInputEventListener<TFields> | null,
    options?: boolean | EventListenerOptions,
  ): void;
  removeEventListener(
    type: 'change',
    listener: InformeChangeEventListener<TFields> | null,
    options?: boolean | EventListenerOptions,
  ): void;
  removeEventListener(
    type: 'selectionchange',
    listener: InformeSelectionEventListener<TFields> | null,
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
      | InformeInputEventListener<TFields>
      | InformeChangeEventListener<TFields>
      | InformeSelectionEventListener<TFields>
      | null,
    options?: boolean | EventListenerOptions,
  ): void {
    super.removeEventListener(
      type,
      listener as EventListenerOrEventListenerObject | null,
      options,
    );
  }

  setFields<TNextFields extends InformeFieldMap>(
    fields: TNextFields,
  ): Informe<TNextFields> {
    const normalized = normalizeInformeFields(fields);
    const next = this as unknown as Informe<TNextFields>;

    next.fields = fields;
    next.schema = normalized.schema;
    next.editor?.setSchema(normalized.schema);
    next.entryList = next.stamper.stampEntries(normalized.entries);
    next.editor?.setEntries(next.entryList);
    next.acceptValues();

    return next;
  }

  setOptions(options: InformeOptions): void {
    if ('idGenerator' in options) {
      this.stamper = new EntryStamper(options.idGenerator);
      this.entryList = this.stamper.stampEntries(this.currentEntries());
    }

    this.options = { ...this.options, ...options };

    this.editor?.setOptions({
      ...('idGenerator' in options ? { idGenerator: options.idGenerator } : {}),
      ...('ariaLabel' in options ? { ariaLabel: options.ariaLabel } : {}),
      ...('readOnly' in options ? { readOnly: options.readOnly === true } : {}),
    });

    if ('renderPeer' in options) {
      this.renderPeer = options.renderPeer ?? defaultRenderPeer;
    }

    if ('maxPeersPerEntry' in options) {
      this.maxPeersPerEntry = options.maxPeersPerEntry ?? DEFAULT_MAX_PEERS_PER_ENTRY;
    }

    if ('renderPeer' in options || 'maxPeersPerEntry' in options) {
      this.presenceSignatures.clear();
      this.renderPresence();
    }
  }

  focus(): void {
    this.editor?.focus();
  }

  getSelectionSnapshot(): EntrySelectionSnapshot | null {
    return this.editor?.getSelectionSnapshot() ?? null;
  }

  /**
   * Publish where collaborating peers are. Informe groups peers by entry,
   * stacks their avatars (capped by `maxPeersPerEntry` with a +N chip), and
   * renders each via `renderPeer`. Pass `[]` to clear all presence.
   */
  setPresence(peers: readonly InformePeer[]): void {
    this.presencePeers = [...peers];
    this.renderPresence();
  }

  get size(): number {
    return this.resolvedKeyOrder().length;
  }

  get<TKey extends InformeFieldKey<TFields>>(
    key: TKey,
  ): InformeResolvedValue<TFields, TKey> | undefined;
  get(key: string): InformeFieldValue | undefined;
  get(key: string): InformeFieldValue | undefined {
    if (typeof key !== 'string') {
      throw new TypeError(`Failed to execute 'get' on 'Informe': 1 string argument required, but only ${typeof key} present.`);
    }

    return this.resolveLastEnabled(key);
  }

  getAll<TKey extends InformeFieldKey<TFields>>(
    key: TKey,
  ): Array<InformeResolvedValue<TFields, TKey> | undefined>;
  getAll(key: string): Array<InformeFieldValue | undefined> {
    if (typeof key !== 'string') {
      throw new TypeError(`Failed to execute 'getAll' on 'Informe': 1 string argument required, but only ${typeof key} present.`);
    }

    const values: Array<InformeFieldValue | undefined> = [];

    for (const entry of this.currentEntries()) {
      if (entry.disabled || entry.key !== key) {
        continue;
      }

      values.push(this.resolveEntryValue(entry));
    }

    return values;
  }

  has(key: string): boolean {
    return this.hasEnabledEntry(key);
  }

  set<TKey extends InformeFieldKey<TFields>>(
    key: TKey,
    value: InformeResolvedValue<TFields, TKey>,
  ): this;
  set(key: string, value: InformeFieldValue): this;
  set(key: string, value: InformeFieldValue): this {
    if (arguments.length < 2) {
      throw new TypeError(`Failed to execute 'set' on 'Informe': 2 arguments required, but only ${arguments.length - 1} present.`);
    }

    const previousEntries = this.currentEntries();
    const previousView = this.resolvedView(previousEntries);
    const entries: Entry[] = this.currentEntries();

    for (let index = entries.length - 1; index >= 0; index--) {
      const entry = entries[index];

      if (!entry.disabled && entry.key === key) {
        entries[index] = { ...entry, value: this.format(key, value) };
        this.entryList = entries;
        this.syncEntries(previousEntries, previousView);
        return this;
      }
    }

    entries.push({ key, value: this.format(key, value) });
    this.entryList = entries;
    this.syncEntries(previousEntries, previousView);
    return this;
  }

  append<TKey extends InformeFieldKey<TFields>>(
    key: TKey,
    value: InformeResolvedValue<TFields, TKey>,
  ): void;
  append(key: string, value: InformeFieldValue): void;
  append(key: string, value: InformeFieldValue): void {
    if (arguments.length < 2) {
      throw new TypeError(`Failed to execute 'append' on 'Informe': 2 arguments required, but only ${arguments.length - 1} present.`);
    }

    const previousEntries = this.currentEntries();
    const previousView = this.resolvedView(previousEntries);
    this.entryList = [
      ...previousEntries,
      { key, value: this.format(key, value) },
    ];
    this.syncEntries(previousEntries, previousView);
  }

  delete(key: string): void {
    if (typeof key !== 'string') {
      throw new TypeError(`Failed to execute 'delete' on 'Informe': 1 string argument required, but only ${typeof key} present.`);
    }

    const previousEntries = this.currentEntries();
    const previousView = this.resolvedView(previousEntries);
    this.entryList = previousEntries.filter((entry) => entry.key !== key);
    this.syncEntries(previousEntries, previousView);
  }

  clear(): void {
    const previousEntries = this.currentEntries();
    const previousView = this.resolvedView(previousEntries);
    this.entryList = [];
    this.syncEntries(previousEntries, previousView);
  }

  reset(): void {
    const previousEntries = this.currentEntries();
    const previousView = this.resolvedView(previousEntries);
    const normalized = normalizeInformeFields(this.fields);

    this.entryList = this.stamper.stampEntries(normalized.entries);
    this.schema = normalized.schema;
    this.editor?.setSchema(normalized.schema);
    this.syncEntries(previousEntries, previousView);
  }

  keys(): IterableIterator<string> {
    return this.resolvedKeyOrder()[Symbol.iterator]();
  }

  values(): IterableIterator<InformeFieldValue | undefined> {
    return this.resolvedValues()[Symbol.iterator]();
  }

  entries(): IterableIterator<[string, InformeFieldValue | undefined]> {
    return this.resolvedEntries()[Symbol.iterator]();
  }

  forEach(
    callback: (
      value: InformeFieldValue | undefined,
      key: string,
      informe: this,
    ) => void,
    thisArg?: unknown,
  ): void {
    for (const [key, value] of this.resolvedEntries()) {
      callback.call(thisArg, value, key, this);
    }
  }

  [Symbol.iterator](): IterableIterator<
    [string, InformeFieldValue | undefined]
  > {
    return this.entries();
  }

  rawEntries(): RawEntry[] {
    return this.currentEntries().map((entry) => ({ ...entry }));
  }

  setRawEntries(entries: readonly Entry[]): void {
    const previousEntries = this.currentEntries();
    const previousView = this.resolvedView(previousEntries);
    this.entryList = this.stamper.stampEntries(entries);
    this.syncEntries(previousEntries, previousView);
  }

  /**
   * Load values from outside, such as a stored record. This is not an edit: it
   * fires no events and undo doesn't return to what was there before.
   *
   * Call it as often as you like with the values that `change` gave you. Text
   * that already means the same value is left as it is, so nobody's typing is
   * reformatted. A value that no one edits comes back exactly as it was given,
   * even when it is not of its field's type.
   */
  setValues(
    values: Readonly<Record<string, unknown>>,
    { reset = false }: SetValuesOptions = {},
  ): void {
    const current = this.currentEntries();
    const lastByKey = new Map(
      current.filter((entry) => !entry.disabled).map((entry) => [entry.key, entry]),
    );
    const next = new Map<string, Entry>();
    const loaded: string[] = [];

    for (const key of Object.keys(values)) {
      const value = values[key] as InformeFieldValue | undefined;
      const entry = lastByKey.get(key);

      if (value === undefined) {
        continue;
      }

      if (entry && this.holdsValue(entry, value, reset)) {
        next.set(key, entry);
        continue;
      }

      this.inferField(key, value);
      const text = this.format(key, value);
      loaded.push(key);
      next.set(key, {
        id: entry?.id,
        order: entry?.order,
        key,
        value: text,
        ...(text === '' ? { hasSeparator: true } : {}),
      });
    }

    // Lines that stand for no value stay: ones that are off, and keys still being typed.
    const isEmpty = current.length === 1 && !current[0].key && isUnfinished(current[0]);
    const kept = reset || isEmpty
      ? []
      : current.filter((entry) => entry.disabled || isUnfinished(entry));
    const isKept = new Set(kept);
    const added = [...next].filter(([key]) => reset || !lastByKey.has(key));
    const entries = reset
      ? [...next.values()]
      : [
          ...current.flatMap((entry) => {
            if (isKept.has(entry)) {
              return [entry];
            }

            const replacement = lastByKey.get(entry.key) === entry ? next.get(entry.key) : undefined;
            return replacement ? [replacement] : [];
          }),
          ...added.map(([, entry]) => entry),
        ];

    // An entry's order may no longer fit its place, so a new list gets new ones.
    const keepsOrder = entries.length === current.length && added.length === 0;
    this.entryList = this.stamper.stampEntries(
      keepsOrder ? entries : entries.map((entry) => ({ ...entry, order: undefined })),
    );

    for (const entry of this.entryList) {
      if (loaded.includes(entry.key) && !entry.disabled) {
        this.sources.set(entry.id as string, {
          text: entry.value,
          value: values[entry.key] as InformeFieldValue | undefined,
        });
      }
    }

    this.editor?.setEntries(this.entryList, { emitInput: false });

    // The text may be the same while its value is not, as with "5" and 5.
    if (loaded.length > 0) {
      this.editor?.redraw();
    }

    this.acceptValues();
  }

  /** Every line that isn't blank, in order, with what it means. */
  lines(): InformeLine[] {
    const entries = this.currentEntries();
    const lastByKey = new Map<string, string>();

    for (const entry of entries) {
      if (entry.key && !entry.disabled && !isUnfinished(entry)) {
        lastByKey.set(entry.key, entry.id);
      }
    }

    const errors = new Map(this.errors().map(({ id, message }) => [id, message]));

    return entries.flatMap((entry): InformeLine[] => {
      if (!entry.key && entry.value === '' && !entry.hasSeparator) {
        return [];
      }

      const state = entry.disabled
        ? 'disabled'
        : !entry.key || isUnfinished(entry)
          ? 'unfinished'
          : lastByKey.get(entry.key) === entry.id ? 'active' : 'overridden';
      const parsed = isUnfinished(entry) ? undefined : this.parseEntry(entry);
      const error = errors.get(entry.id) ?? parsed?.error;

      return [{
        id: entry.id,
        order: entry.order,
        key: entry.key,
        value: parsed?.value,
        text: entry.value,
        ...(error ? { error } : {}),
        state,
      }];
    });
  }

  /**
   * Load whole lines from outside, with the ones that are off or overridden.
   * Like `setValues`, this is not an edit. It replaces everything, and an
   * untouched value comes back exactly as it was given.
   */
  setLines(lines: readonly InformeLineInput[]): void {
    for (const { key, value } of lines) {
      if (value !== undefined) {
        this.inferField(key, value);
      }
    }

    this.entryList = this.stamper.stampEntries(
      lines.map(({ id, key, value, text, disabled, order }): Entry => {
        const written = value === undefined ? text ?? '' : this.format(key, value);

        return {
          id,
          order,
          key,
          value: written,
          ...(written === '' && (value !== undefined || text !== undefined)
            ? { hasSeparator: true }
            : {}),
          ...(disabled ? { disabled } : {}),
        };
      }),
    );

    for (const [index, entry] of this.entryList.entries()) {
      const { value } = lines[index];

      if (value !== undefined) {
        this.sources.set(entry.id as string, { text: entry.value, value });
      }
    }

    this.editor?.setEntries(this.entryList, { emitInput: false });
    this.editor?.redraw();
    this.acceptValues();
  }

  /** Entries that can't be used as they are, such as text in a number field. */
  errors(): EntryError[] {
    if (this.editor) {
      return this.editor.getErrors();
    }

    return this.entryList.flatMap((entry) => {
      const error = this.options.checkKey?.(entry.key) ?? this.parseEntry(entry).error;

      return error && !entry.disabled
        ? [{ id: entry.id ?? '', key: entry.key, text: entry.value, message: error }]
        : [];
    });
  }

  /** Dots next to fields, such as "edited", by key. */
  setMarkers(markers: Record<string, readonly InformeMarker[]>): void {
    this.markers = markers;
    this.editor?.setMarkers(markers);
  }

  destroy(): void {
    if (!this.editor) {
      return;
    }

    this.entryList = this.editor.getEntries();
    this.editor.destroy();
    this.editor = undefined;
  }

  private resolveLastEnabled(
    key: string,
    entries = this.currentEntries(),
  ): InformeFieldValue | undefined {
    for (let index = entries.length - 1; index >= 0; index--) {
      const entry = entries[index];

      if (!entry.disabled && entry.key === key) {
        return this.resolveEntryValue(entry);
      }
    }

    return undefined;
  }

  private resolvedKeyOrder(entries = this.currentEntries()): string[] {
    const keys = new Set<string>();
    const activeKeys = new Set<string>();

    for (const entry of entries) {
      if (!entry.disabled && entry.key) {
        activeKeys.add(entry.key);
      }
    }

    for (const entry of entries) {
      if (entry.key && activeKeys.has(entry.key)) {
        keys.add(entry.key);
      }
    }

    return [...keys];
  }

  private resolvedValues(): Array<InformeFieldValue | undefined> {
    const entries = this.currentEntries();

    return this.resolvedKeyOrder(entries).map((key) => (
      this.resolveLastEnabled(key, entries)
    ));
  }

  private resolvedEntries(): Array<[string, InformeFieldValue | undefined]> {
    const entries = this.currentEntries();

    return this.resolvedKeyOrder(entries).map((key) => [
      key,
      this.resolveLastEnabled(key, entries),
    ]);
  }

  private resolveEntryValue(entry: Entry): InformeFieldValue | undefined {
    return this.parseEntry(entry).value;
  }

  private parseEntry(entry: Entry): ParsedValue {
    const source = entry.id ? this.sources.get(entry.id) : undefined;

    return source?.text === entry.value
      ? { value: source.value }
      : parseValue(entry.value, this.descriptorFor(entry.key));
  }

  private descriptorFor(key: string): SchemaDescriptor | undefined {
    for (const fields of [this.schema, this.inferred]) {
      if (Object.hasOwn(fields, key)) {
        return fields[key];
      }
    }

    return this.options.unknown;
  }

  private inferField(key: string, value: InformeFieldValue): void {
    if (Object.hasOwn(this.schema, key) || Object.hasOwn(this.inferred, key)) {
      return;
    }

    const descriptor = this.options.describeUnknown?.(key, value);

    if (descriptor) {
      this.inferred[key] = descriptor;
    }
  }

  private format(key: string, value: unknown): string {
    return formatValue(value, this.descriptorFor(key));
  }

  /** Whether an entry already stands for a value, so its text can stay. */
  private holdsValue(
    entry: RawEntry,
    value: InformeFieldValue | undefined,
    reset: boolean,
  ): boolean {
    const parsed = this.parseEntry(entry);

    return parsed.error
      ? !reset && valuesEqual(this.accepted.get(entry.id), value)
      : valuesEqual(parsed.value, value);
  }

  private acceptValues(): void {
    for (const entry of this.currentEntries()) {
      const { value, error } = this.parseEntry(entry);

      if (!error) {
        this.accepted.set(entry.id, value);
      }
    }
  }

  private hasEnabledEntry(key: string): boolean {
    return this.currentEntries().some(
      (entry) => !entry.disabled && entry.key === key,
    );
  }

  private currentEntries(): RawEntry[] {
    return (
      this.editor?.getEntries() ?? this.stamper.stampEntries(this.entryList)
    );
  }

  private syncEntries(
    previousEntries: readonly RawEntry[],
    previousView: ResolvedView,
  ): void {
    this.entryList = this.stamper.stampEntries(this.entryList);
    this.editor?.setEntries(this.entryList, { emitInput: false });
    this.entryList = this.editor?.getEntries() ?? this.entryList;
    this.dispatchMutation(previousEntries, previousView);
  }

  private handleEditorInput(event: EntryEditorInputEvent): void {
    const entries = this.editor?.getEntries() ?? this.currentEntries();
    const previousEntries = previousEntriesFromChanges(entries, event.detail.changes);
    const previousView = this.resolvedView(previousEntries);

    this.entryList = entries;
    this.dispatchMutation(previousEntries, previousView, event.detail.changes);
  }

  private handleEditorSelection(event: EntryEditorSelectionEvent): void {
    this.dispatchEvent(
      new CustomEvent<InformeSelectionDetail<TFields>>('selectionchange', {
        detail: {
          informe: this,
          selection: event.detail.selection,
        },
      }),
    );
  }

  private renderPresence(): void {
    const byEntry = groupPeersByEntry(this.presencePeers);
    const nextElements = new Map<string, HTMLElement>();
    const nextSignatures = new Map<string, string>();

    for (const [entryId, peers] of byEntry) {
      const signature = peerStackSignature(peers, this.maxPeersPerEntry);
      nextSignatures.set(entryId, signature);

      const reusable = this.presenceSignatures.get(entryId) === signature
        ? this.presenceElements.get(entryId)
        : undefined;

      nextElements.set(
        entryId,
        reusable ?? buildPeerStack(peers, this.renderPeer, this.maxPeersPerEntry),
      );
    }

    this.presenceElements = nextElements;
    this.presenceSignatures = nextSignatures;
    this.editor?.setGutterContents(this.presenceElements);
  }

  private dispatchMutation(
    previousEntries: readonly RawEntry[],
    previousView: ResolvedView,
    knownChanges?: ChangeRecord[],
  ): void {
    const changes = knownChanges ?? diffEntries(previousEntries, this.currentEntries());

    if (changes.length === 0) {
      return;
    }

    this.acceptValues();
    this.dispatchInput(changes);

    if (resolvedViewDiffers(previousView, this.resolvedView())) {
      this.dispatchChange();
    }
  }

  private dispatchInput(changes: ChangeRecord[]): void {
    this.dispatchEvent(
      new CustomEvent<InformeInputDetail<TFields>>('input', {
        detail: {
          informe: this,
          changes,
        },
      }),
    );
  }

  private dispatchChange(): void {
    this.dispatchEvent(
      new CustomEvent<InformeChangeDetail<TFields>>('change', {
        detail: {
          informe: this,
        },
      }),
    );
  }

  private resolvedView(entries = this.currentEntries()): ResolvedView {
    return Object.fromEntries(this.resolvedKeyOrder(entries).map((key) => [
      key,
      this.resolveLastEnabled(key, entries),
    ]));
  }
}

/** A key with no separator yet. */
function isUnfinished(entry: Entry): boolean {
  return entry.value === '' && !entry.hasSeparator;
}

function previousEntriesFromChanges(
  nextEntries: readonly RawEntry[],
  changes: readonly ChangeRecord[],
): RawEntry[] {
  const byId = new Map(nextEntries.map((entry) => [entry.id, { ...entry }]));

  for (const change of changes) {
    if (change.type === 'add') {
      byId.delete(change.newEntry.id);
      continue;
    }

    if (change.type === 'remove') {
      byId.set(change.oldEntry.id, { ...change.oldEntry });
      continue;
    }

    byId.set(change.oldEntry.id, { ...change.oldEntry });
  }

  return [...byId.values()].sort((left, right) => (
    left.order < right.order ? -1 : left.order > right.order ? 1 : 0
  ));
}
