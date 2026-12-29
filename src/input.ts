import { formatValue } from './value';

export interface Entry {
  id?: string;
  key: string;
  value: string;
  hasSeparator?: boolean;
  disabled?: boolean;
  order?: string;
}

export interface RawEntry extends Entry {
  id: string;
  order: string;
}

export type IdGenerator = () => string;

/**
 * `any` reads the type from the text: blank is null, then a number, then JSON,
 * else text. `json` holds arrays, objects, and nested values.
 */
export type InformeInputType =
  | 'string'
  | 'number'
  | 'boolean'
  | 'color'
  | 'date'
  | 'datetime'
  | 'json'
  | 'any';
export type InformeFieldValue =
  | string
  | number
  | boolean
  | null
  | InformeFieldValue[]
  | { [key: string]: InformeFieldValue };

export type WidgetCleanup = () => void;

export interface WidgetState {
  /** The typed value, or undefined when the text is blank or can't be read. */
  value: InformeFieldValue | undefined;
  /** Why the value is not acceptable. The editor shows it under the entry. */
  error?: string;
  readOnly: boolean;
}

export type WidgetUpdateCallback = (
  text: string,
  state: WidgetState,
) => WidgetCleanup | void;

export interface WidgetSetOptions {
  /** Undo quick changes together, for a drag or for typing. Without it, each call is its own undo step. */
  group?: boolean;
}

export interface InputWidgetContext {
  descriptor: SchemaDescriptor;
  /** The entry's label, else its key. Use it to name the widget's controls. */
  label: string;
  /** Write a value. Does nothing while read-only. */
  setValue(newValue: InformeFieldValue, options?: WidgetSetOptions): void;
  /** Write the raw text, for a widget that lets people type. */
  setText(text: string): void;
  /** Report a problem that the text alone doesn't show. Null clears it. */
  setError(message: string | null): void;
  /** Runs once at the start, then each time the text, error, or read-only state changes. */
  onUpdate(callback: WidgetUpdateCallback): void;
  onDestroy(callback: WidgetCleanup): void;
}

export type InputWidget = (ctx: InputWidgetContext) => HTMLElement;

export interface InputOption {
  label: string;
  value: string;
}

export type InputOptionList = Array<string | InputOption>;

export interface SchemaDescriptor {
  type?: InformeInputType | string;
  label?: string;
  description?: string;
  required?: boolean;
  min?: string | number;
  max?: string | number;
  step?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string | RegExp;
  default?: unknown;
  placeholder?: string;
  /** A quiet note after the value, for something people should know while they edit. */
  note?: string;
  options?: InputOptionList;
  /** Blank text is null. For `json`, `false` makes blank text an error. */
  nullable?: boolean;
  /** Enter and paste keep line breaks. */
  multiline?: boolean;
  /** For `json`, what the outermost value must be. */
  shape?: 'array' | 'object';
  widget?: InputWidget;
  /** `before` (the default) sits next to the text. `replace` takes the text's place. */
  widgetDisplay?: 'before' | 'replace';
  [key: string]: unknown;
}

export type SchemaDescriptorMap = Record<string, SchemaDescriptor>;

const inputDescriptorKey = '__informeInput';

export interface InputOptions<
  TValue extends InformeFieldValue = InformeFieldValue,
> extends SchemaDescriptor {
  type?: 'string' | 'number' | 'boolean' | 'json' | 'any';
  default?: TValue;
  options?: InputOptionList;
}

export interface InputDescriptor<
  TValue extends InformeFieldValue = InformeFieldValue,
> extends Omit<InputOptions<TValue>, 'type'> {
  type?: InformeInputType | string;
  readonly __informeInput: true;
}

export type InformeFieldDefinition = InformeFieldValue | InputDescriptor;
export type InformeFieldMap = Record<string, InformeFieldDefinition>;

type WidenFieldValue<TValue> = TValue extends number
  ? number
  : TValue extends string
    ? string
    : TValue extends boolean
      ? boolean
      : InformeFieldValue;

type ExtractOptionValue<T> = T extends string
  ? T
  : T extends { readonly value: infer V extends string }
    ? V
    : never;

type InferOptionsValue<TOptions> = TOptions extends {
  readonly options: readonly (infer Option)[];
}
  ? ExtractOptionValue<Option>
  : never;

type InferInputOptionsValue<TOptions extends InputOptions> = TOptions extends {
  type: 'number';
}
  ? number
  : TOptions extends { type: 'boolean' }
    ? boolean
    : TOptions extends { type: 'json' | 'any' }
      ? InformeFieldValue
      : TOptions extends { readonly options: readonly unknown[] }
    ? InferOptionsValue<TOptions>
    : TOptions extends { default: infer TValue extends InformeFieldValue }
      ? WidenFieldValue<TValue>
      : string;

type InferInputValue<TDescriptor> =
  TDescriptor extends InputDescriptor<infer TValue> ? TValue : never;
type InferFieldValue<TField> = TField extends InputDescriptor
  ? InferInputValue<TField>
  : WidenFieldValue<TField>;

export type InformeValue<TFields extends InformeFieldMap> = {
  [Key in keyof TFields]: InferFieldValue<TFields[Key]> | undefined;
};
export type InformeFieldKey<TFields extends InformeFieldMap> = Extract<
  keyof TFields,
  string
>;
export type InformeResolvedValue<
  TFields extends InformeFieldMap,
  TKey extends InformeFieldKey<TFields>,
> = InferFieldValue<TFields[TKey]>;

export interface NormalizedFields {
  entries: Entry[];
  schema: SchemaDescriptorMap;
}

export function input<const TOptions extends InputOptions>(
  options: TOptions &
    (TOptions extends { type: 'number' } ? { options?: never } : unknown),
): InputDescriptor<InferInputOptionsValue<TOptions>> {
  const descriptor = {
    ...options,
    type: options.type ?? inferInputType(options.default) ?? 'string',
  };

  Object.defineProperty(descriptor, inputDescriptorKey, {
    value: true,
    enumerable: false,
  });

  return descriptor as unknown as InputDescriptor<
    InferInputOptionsValue<TOptions>
  >;
}

export function normalizeInformeFields(
  fields: InformeFieldMap,
): NormalizedFields {
  const entries: Entry[] = [];
  const schema: SchemaDescriptorMap = {};

  for (const [key, field] of Object.entries(fields)) {
    const descriptor = normalizeFieldDescriptor(field);
    schema[key] = descriptor;

    if (shouldCreateInitialEntry(field, descriptor)) {
      entries.push({ key, value: serializeInitialValue(descriptor) });
    }
  }

  return { entries, schema };
}

function isInputDescriptor(
  value: InformeFieldDefinition,
): value is InputDescriptor {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as InputDescriptor).__informeInput === true
  );
}

function hasOwnDefault(descriptor: SchemaDescriptor): boolean {
  return Object.prototype.hasOwnProperty.call(descriptor, 'default');
}

function inferInputType(value: unknown): InformeInputType | undefined {
  if (typeof value === 'number') {
    return 'number';
  }

  if (typeof value === 'string') {
    return 'string';
  }

  if (typeof value === 'boolean') {
    return 'boolean';
  }

  if (value === null) {
    return 'any';
  }

  return typeof value === 'object' ? 'json' : undefined;
}

function normalizeFieldDescriptor(
  field: InformeFieldDefinition,
): SchemaDescriptor {
  if (!isInputDescriptor(field)) {
    return {
      type: inferInputType(field) ?? 'string',
      default: field,
    };
  }

  const descriptor: SchemaDescriptor = { ...field };
  delete descriptor[inputDescriptorKey];
  const type =
    descriptor.type ?? inferInputType(descriptor.default) ?? 'string';

  return { ...descriptor, type };
}

function shouldCreateInitialEntry(
  field: InformeFieldDefinition,
  descriptor: SchemaDescriptor,
): boolean {
  return (
    !isInputDescriptor(field) ||
    hasOwnDefault(descriptor) ||
    descriptor.required === true
  );
}

function serializeInitialValue(descriptor: SchemaDescriptor): string {
  return formatValue(descriptor.default, descriptor);
}
