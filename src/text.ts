import type { Entry, SchemaDescriptor } from './input';
import { formatValue, parseValue } from './value';

/**
 * The plain text of entries, as copied and pasted: one `key: value` per line,
 * with `// ` before a line that is off. Quotes keep text that would read back
 * as something else, so what is copied is what is pasted.
 */

/** What stands before a line that is off. */
const COMMENT = '//';
const QUOTED_KEY = /^\s*("(?:[^"\\]|\\.)*")\s*:/;

export interface EntryTextParts {
  key: string;
  value: string;
  /** Where the value starts, or -1 without a separator. */
  valueStart: number;
}

/** Splits an entry's own text. Its value starts right after the colon, spaces included. */
export function splitEntryText(text: string): EntryTextParts {
  const quoted = QUOTED_KEY.exec(text);
  const key = quoted ? parseQuoted(quoted[1]) : undefined;

  if (quoted && key !== undefined) {
    return { key, value: text.slice(quoted[0].length), valueStart: quoted[0].length };
  }

  const colon = text.indexOf(':');

  return colon === -1
    ? { key: text.trim(), value: '', valueStart: -1 }
    : { key: text.slice(0, colon).trim(), value: text.slice(colon + 1), valueStart: colon + 1 };
}

/** A key as an entry spells it: in quotes when it has a colon, or would read as something else. */
export function formatKey(key: string): string {
  return key !== key.trim() || /[:\n]|^"/.test(key) || key.startsWith(COMMENT)
    ? JSON.stringify(key)
    : key;
}

/** One entry on one line. */
export function entryToLine(
  entry: Entry,
  descriptor: SchemaDescriptor | undefined,
): string {
  const key = formatKey(entry.key);
  const value = lineValue(entry.value, descriptor);
  const line = entry.value === '' && !entry.hasSeparator
    ? entry.key
    : value === '' ? `${key}:` : `${key}: ${value}`;

  return entry.disabled ? `${COMMENT} ${line}` : line;
}

/**
 * Reads lines as entries. A value that opens a list or object may go on over
 * the next lines. `describe` gets the field of a key, and the value that a
 * key without a field was given.
 */
export function linesToEntries(
  text: string,
  describe: (key: string, value: string) => SchemaDescriptor | undefined,
): Entry[] {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const entries: Entry[] = [];

  for (let index = 0; index < lines.length; index++) {
    if (!lines[index].trim()) {
      continue;
    }

    const { disabled, content } = splitComment(lines[index]);
    const { key, value, valueStart } = splitEntryText(content);

    if (valueStart === -1) {
      entries.push({ key, value: '', ...(disabled ? { disabled } : {}) });
      continue;
    }

    let written = value.startsWith(' ') ? value.slice(1) : value;
    const end = disabled ? index : jsonEnd(written, lines, index);

    if (end > index) {
      written = [written, ...lines.slice(index + 1, end + 1)].join('\n');
      index = end;
    }

    const plain = entryValue(written, describe(key, written));
    entries.push({
      key,
      value: plain,
      ...(plain === '' ? { hasSeparator: true } : {}),
      ...(disabled ? { disabled } : {}),
    });
  }

  return entries;
}

/** Whether every line is a `key: value`, so a paste makes entries and not one long value. */
export function looksLikeEntries(text: string): boolean {
  const lines = text.split(/\r\n?|\n/);
  let count = 0;

  for (let index = 0; index < lines.length; index++) {
    if (!lines[index].trim()) {
      continue;
    }

    const { content } = splitComment(lines[index]);
    const { key, value, valueStart } = splitEntryText(content);

    // `https://…` and `9:30` are text, not a key and its value.
    if (valueStart === -1 || !key || (value !== '' && !/^\s/.test(value))) {
      return false;
    }

    index = jsonEnd(value.trim(), lines, index);
    count += 1;
  }

  return count > 0;
}

function splitComment(line: string): { disabled: boolean; content: string } {
  const content = line.trimStart();

  return content.startsWith(COMMENT)
    ? { disabled: true, content: content.slice(COMMENT.length).replace(/^ /, '') }
    : { disabled: false, content };
}

/** The last line of a list or object that starts at `index`, or `index` when it ends there or never. */
function jsonEnd(value: string, lines: string[], index: number): number {
  if (!/^\s*[[{]/.test(value)) {
    return index;
  }

  let text = value;

  for (let end = index; end < lines.length; end++) {
    if (end > index) {
      text += `\n${lines[end]}`;
    }

    try {
      JSON.parse(text);
      return end;
    } catch {
      // Not whole yet.
    }
  }

  return index;
}

/** Fields whose value is the text itself, so quotes around it are not part of it. */
function holdsText(descriptor: SchemaDescriptor | undefined): boolean {
  return !['number', 'boolean', 'json', 'any'].includes(descriptor?.type ?? 'string');
}

/** A value's text on one line, which reads as the same type without its field. */
function lineValue(text: string, descriptor: SchemaDescriptor | undefined): string {
  if (holdsText(descriptor)) {
    const isPlain =
      !text.includes('\n') &&
      text === text.trim() &&
      parseValue(text, { type: 'any' }).value === text;

    return isPlain ? text : JSON.stringify(text);
  }

  if (descriptor?.type === 'any' && (text.includes('\n') || text !== text.trim())) {
    const { value } = parseValue(text, descriptor);

    if (typeof value === 'string') {
      return JSON.stringify(value);
    }
  }

  if (!text.includes('\n')) {
    return text.trim();
  }

  try {
    return JSON.stringify(JSON.parse(text));
  } catch {
    // Not valid yet. JSON has no line breaks that matter, so it stays the same mistake.
    return text.replace(/\s*\n\s*/g, ' ').trim();
  }
}

/** The text that an entry holds for a value written on a line. */
function entryValue(written: string, descriptor: SchemaDescriptor | undefined): string {
  if (holdsText(descriptor)) {
    return (written.trim().startsWith('"') ? parseQuoted(written.trim()) : undefined) ?? written;
  }

  if (descriptor?.type !== 'json') {
    return written;
  }

  const { value, error } = parseValue(written, { type: 'json' });

  return error || value === undefined ? written : formatValue(value, descriptor);
}

function parseQuoted(text: string): string | undefined {
  try {
    const value: unknown = JSON.parse(text);

    return typeof value === 'string' ? value : undefined;
  } catch {
    return undefined;
  }
}
