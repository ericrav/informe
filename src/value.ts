import type { InformeFieldValue, SchemaDescriptor } from './input';

/**
 * Entries hold text. These functions are the only place where text becomes a
 * typed value and back, so the editor, the widgets, and `Informe` all agree.
 */
export interface ParsedValue {
  /** `undefined` when the text is blank for its type, or can't be read as it. */
  value: InformeFieldValue | undefined;
  /** Why the text is not acceptable. A text that breaks a rule such as `max` still has its value. */
  error?: string;
}

const NUMBER = /^[+-]?(?:(?:0|[1-9]\d*)(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATETIME = /^(\d{4}-\d{2}-\d{2})T([01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?$/;
const HEX_COLOR = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;

export function parseValue(
  text: string,
  descriptor: SchemaDescriptor = {},
): ParsedValue {
  const trimmed = text.trim();

  if (!trimmed && descriptor.nullable) {
    return { value: null };
  }

  switch (descriptor.type) {
    case 'number':
      return parseNumber(trimmed, descriptor);
    case 'boolean':
      return parseBoolean(trimmed);
    case 'json':
      return parseJson(trimmed, descriptor);
    case 'any':
      return parseAny(text);
    case 'date':
      return parseDate(text, isDate, 'Enter a date as YYYY-MM-DD', descriptor);
    case 'datetime':
      return parseDate(
        text,
        isDatetime,
        'Enter a date and time as YYYY-MM-DDTHH:MM',
        descriptor,
      );
    case 'color':
      return !trimmed || isColor(trimmed)
        ? { value: text }
        : { value: text, error: 'Enter a color' };
    default:
      return { value: text, error: textError(text, descriptor) };
  }
}

/**
 * The text for a value. `parseValue` reads it back as the same value, as long
 * as the value is of the descriptor's type.
 */
export function formatValue(
  value: unknown,
  descriptor: SchemaDescriptor = {},
): string {
  if (value === undefined) {
    return '';
  }

  if (value === null) {
    return descriptor.type === 'json' && !descriptor.nullable ? 'null' : '';
  }

  if (descriptor.type === 'json') {
    return formatJson(value);
  }

  if (typeof value === 'string') {
    // Quotes keep text such as "2026" or "true" from being read as another type.
    return descriptor.type === 'any' && parseAny(value).value !== value
      ? JSON.stringify(value)
      : value;
  }

  return typeof value === 'object' ? formatJson(value) : String(value);
}

export function valuesEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right) || left === right) {
    return true;
  }

  if (
    typeof left !== 'object' ||
    typeof right !== 'object' ||
    left === null ||
    right === null ||
    Array.isArray(left) !== Array.isArray(right)
  ) {
    return false;
  }

  const leftKeys = Object.keys(left);

  return (
    leftKeys.length === Object.keys(right).length &&
    leftKeys.every(
      (key) =>
        Object.prototype.hasOwnProperty.call(right, key) &&
        valuesEqual(
          (left as Record<string, unknown>)[key],
          (right as Record<string, unknown>)[key],
        ),
    )
  );
}

export function isDate(text: string): boolean {
  const match = DATE.exec(text);

  if (!match) {
    return false;
  }

  const [year, month, day] = match.slice(1).map(Number);

  return (
    month >= 1 &&
    month <= 12 &&
    day >= 1 &&
    day <= new Date(Date.UTC(2000, month, 0)).getUTCDate() &&
    (month !== 2 || day < 29 || new Date(Date.UTC(year, 1, 29)).getUTCDate() === 29)
  );
}

export function isHexColor(text: string): boolean {
  return HEX_COLOR.test(text);
}

export function isDatetime(text: string): boolean {
  const match = DATETIME.exec(text);

  return match != null && isDate(match[1]);
}

function isColor(text: string): boolean {
  if (isHexColor(text) || typeof CSS === 'undefined' || !CSS.supports) {
    // Without CSS.supports, only a broken hex color is certain to be wrong.
    return isHexColor(text) || !text.startsWith('#');
  }

  return CSS.supports('color', text);
}

function parseNumber(trimmed: string, descriptor: SchemaDescriptor): ParsedValue {
  if (!trimmed) {
    return { value: undefined };
  }

  const value = Number(trimmed);

  if (!Number.isFinite(value)) {
    return { value: undefined, error: 'Enter a number' };
  }

  return { value, error: rangeError(value, descriptor) };
}

function rangeError(
  value: number | string,
  { min, max }: SchemaDescriptor,
): string | undefined {
  if (min != null && value < min) {
    return `Must be ${min} or more`;
  }

  return max != null && value > max ? `Must be ${max} or less` : undefined;
}

function parseBoolean(trimmed: string): ParsedValue {
  if (!trimmed) {
    return { value: undefined };
  }

  const lower = trimmed.toLowerCase();

  return lower === 'true' || lower === 'false'
    ? { value: lower === 'true' }
    : { value: undefined, error: 'Enter true or false' };
}

function parseJson(trimmed: string, descriptor: SchemaDescriptor): ParsedValue {
  if (!trimmed) {
    return {
      value: undefined,
      error: descriptor.required || descriptor.nullable === false ? 'Enter JSON, such as []' : undefined,
    };
  }

  let value: InformeFieldValue;

  try {
    value = JSON.parse(trimmed) as InformeFieldValue;
  } catch {
    return { value: undefined, error: 'Not valid JSON' };
  }

  if (descriptor.shape === 'array' && !Array.isArray(value)) {
    return { value, error: 'Must be a list, such as [1, 2]' };
  }

  if (
    descriptor.shape === 'object' &&
    (typeof value !== 'object' || value === null || Array.isArray(value))
  ) {
    return { value, error: 'Must be an object, such as {"a": 1}' };
  }

  return { value };
}

/** Blank is null, then a number, then JSON (so quotes keep text as text), else text. */
function parseAny(text: string): ParsedValue {
  const trimmed = text.trim();

  if (!trimmed) {
    return { value: null };
  }

  if (NUMBER.test(trimmed) && Number.isFinite(Number(trimmed))) {
    return { value: Number(trimmed) };
  }

  try {
    const value = JSON.parse(trimmed) as InformeFieldValue;
    // JSON.parse reads 1e999 as Infinity, which JSON can't write back.
    return typeof value === 'number' ? { value: text } : { value };
  } catch {
    return /^[[{]/.test(trimmed)
      ? { value: undefined, error: 'Not valid JSON. Put text in quotes to start it with a bracket.' }
      : { value: text };
  }
}

function parseDate(
  text: string,
  isValid: (text: string) => boolean,
  error: string,
  descriptor: SchemaDescriptor,
): ParsedValue {
  if (!text.trim()) {
    return { value: text };
  }

  return isValid(text)
    ? { value: text, error: rangeError(text, descriptor) }
    : { value: text, error };
}

function textError(text: string, descriptor: SchemaDescriptor): string | undefined {
  if (!isPatternValid(text, descriptor)) {
    return "Doesn't match the expected format";
  }

  if (!text) {
    return undefined;
  }

  if (descriptor.minLength != null && text.length < descriptor.minLength) {
    return `Use ${descriptor.minLength} characters or more`;
  }

  return descriptor.maxLength != null && text.length > descriptor.maxLength
    ? `Use ${descriptor.maxLength} characters or fewer`
    : undefined;
}

export function isPatternValid(
  value: string,
  descriptor: SchemaDescriptor,
): boolean {
  if (descriptor.pattern == null || descriptor.type !== 'string') {
    return true;
  }

  if (value.trim() === '') {
    return false;
  }

  const regex =
    descriptor.pattern instanceof RegExp
      ? descriptor.pattern
      : new RegExp(`^(?:${descriptor.pattern})$`);

  regex.lastIndex = 0;

  return regex.test(value);
}

/** One line when it fits on one, else indented. */
function formatJson(value: unknown): string {
  const line = JSON.stringify(value);
  const isFlat =
    typeof value !== 'object' ||
    value === null ||
    Object.values(value).every((item) => typeof item !== 'object' || item === null);

  return isFlat && line.length <= 40 ? line : JSON.stringify(value, null, 2);
}
