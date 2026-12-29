import { color } from './color';
import { date } from './date';
import { Informe } from './informe';
import {
  input,
  type InformeFieldMap,
  type InformeFieldValue,
  type InputDescriptor,
  type InputWidget,
} from './input';
import { isDate, isHexColor, valuesEqual } from './value';
import { checkbox, widgetInput, type WidgetInputOptions } from './widgets';

export interface InputForOptions {
  label?: string;
  description?: string;
  placeholder?: string;
}

export interface ItemsInputOptions extends WidgetInputOptions {
  default?: Array<Record<string, InformeFieldValue>>;
  /** What one item is called, as in "Add item". */
  itemLabel?: string;
  /** `false` makes blank JSON text an error. */
  nullable?: boolean;
}

type Item = Record<string, InformeFieldValue>;

/**
 * The field for a value whose type is known only from the value: a checkbox
 * for a boolean, a date for "2026-01-31", and so on. Use it for data without
 * a schema.
 */
export function inputFor(value: unknown, options: InputForOptions = {}): InputDescriptor {
  if (typeof value === 'boolean') {
    return checkbox(options);
  }

  if (typeof value === 'number') {
    return input({ ...options, type: 'number', nullable: true });
  }

  if (typeof value === 'string') {
    if (isHexColor(value)) {
      return color(options);
    }

    return isDate(value)
      ? date(options)
      : input({ ...options, type: 'string', multiline: value.includes('\n') });
  }

  if (Array.isArray(value) && value.every(isItem)) {
    return items({ ...options, nullable: false });
  }

  return value === null || value === undefined
    ? input({ ...options, type: 'any' })
    : input({
        ...options,
        type: 'json',
        nullable: false,
        shape: Array.isArray(value) ? 'array' : 'object',
      });
}

/** Whether `key: value` lines can hold the object without losing anything. */
function isItem(value: unknown): value is Item {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.keys(value).every((key) => key !== '' && key === key.trim() && !/[:\n]/.test(key))
  );
}

/** The same keys, with a blank value of each one's type. */
function blankItem(like: Item | undefined): Item {
  return Object.fromEntries(
    Object.entries(like ?? {}).map(([key, value]) => {
      const blank =
        typeof value === 'string'
          ? ''
          : typeof value === 'boolean'
            ? false
            : Array.isArray(value)
              ? []
              : null;

      return [key, blank];
    }),
  );
}

/** The item that the lines spell out. A key without a colon is still being typed. */
function readItem(editor: Informe): Item {
  const unfinished = new Set(
    editor
      .rawEntries()
      .filter(({ value, hasSeparator }) => value === '' && !hasSeparator)
      .map(({ key }) => key),
  );

  return Object.fromEntries(
    [...editor].filter(([key, value]) => value !== undefined && !unfinished.has(key)),
  ) as Item;
}

interface ItemRow {
  /** What the editor last gave or was given. */
  item: Item;
  element: HTMLElement;
  editor: Informe;
}

const itemsWidget: InputWidget = (ctx) => {
  const itemLabel = String(ctx.descriptor.itemLabel ?? 'item');
  const wrapper = document.createElement('div');
  wrapper.className = 'informe-items';
  wrapper.setAttribute('role', 'group');
  wrapper.setAttribute('aria-label', ctx.label);
  const list = document.createElement('div');
  list.className = 'informe-items-list';
  const add = document.createElement('button');
  add.type = 'button';
  add.className = 'informe-items-add';
  add.textContent = `+ Add ${itemLabel}`;
  const source = document.createElement('textarea');
  source.className = 'informe-items-source';
  source.spellcheck = false;
  source.setAttribute('aria-label', `${ctx.label}, as JSON`);
  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'informe-items-toggle';
  const actions = document.createElement('div');
  actions.className = 'informe-items-actions';
  actions.append(add, toggle);
  wrapper.append(list, source, actions);

  let rows: ItemRow[] = [];
  let current: Item[] = [];
  let currentText = '';
  let showSource = false;
  let canList = true;
  let isReadOnly = false;

  const reportErrors = () => {
    const index = rows.findIndex(({ editor }) => editor.errors().length > 0);
    ctx.setError(
      index === -1 || !list.isConnected || list.hidden
        ? null
        : `Fix ${itemLabel} ${index + 1}`,
    );
  };

  const writeRows = () => {
    // An item with an error keeps its last good value until the error is fixed.
    for (const row of rows) {
      if (row.editor.errors().length === 0) {
        row.item = readItem(row.editor);
      }
    }

    current = rows.map(({ item }) => item);
    ctx.setValue(current, { group: true });
    reportErrors();
  };

  const createRow = (item: Item, index: number): ItemRow => {
    const element = document.createElement('div');
    element.className = 'informe-item';
    const container = document.createElement('div');
    container.className = 'informe-item-editor';
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'informe-item-remove';
    remove.textContent = '×';
    element.append(container, remove);

    const fields: InformeFieldMap = Object.fromEntries(
      Object.entries(item).map(([key, value]) => [key, inputFor(value)]),
    );
    const editor = new Informe(fields, {
      unknown: { type: 'any' },
      describeUnknown: (_key, pasted) => inputFor(pasted),
      history: false,
      readOnly: isReadOnly,
      ariaLabel: `${ctx.label}, ${itemLabel} ${index + 1}`,
    });
    editor.setValues(item);
    editor.mount(container);
    editor.addEventListener('input', writeRows);

    const row = { element, editor, item };
    remove.setAttribute('aria-label', `Remove ${itemLabel} ${index + 1}`);
    remove.addEventListener('click', () => {
      const at = rows.indexOf(row);
      ctx.setValue(current.filter((_item, other) => other !== at));
      add.focus();
    });
    remove.hidden = isReadOnly;
    return row;
  };

  const destroyRows = () => {
    for (const { editor } of rows) {
      editor.destroy();
    }

    rows = [];
    list.replaceChildren();
  };

  const drawRows = () => {
    if (rows.length === current.length) {
      for (const [index, row] of rows.entries()) {
        // What this row just wrote comes back here. Only a change from outside, such as undo, is loaded.
        if (!valuesEqual(row.item, current[index])) {
          row.item = current[index];
          row.editor.setValues(row.item, { reset: true });
        }
      }

      reportErrors();
    } else {
      destroyRows();
      rows = current.map(createRow);
      list.append(...rows.map(({ element }) => element));
    }
  };

  const draw = () => {
    const isSource = showSource || !canList;
    list.hidden = isSource;
    add.hidden = isSource || isReadOnly;
    source.hidden = !isSource;
    toggle.textContent = isSource ? 'Edit as list' : 'Edit as JSON';
    toggle.hidden = isReadOnly || !canList;

    if (isSource) {
      destroyRows();

      if (source.value !== currentText) {
        source.value = currentText;
      }

      source.rows = Math.min(12, currentText.split('\n').length + 1);
      source.readOnly = isReadOnly;
    } else {
      drawRows();
    }
  };

  add.addEventListener('click', () => {
    ctx.setValue([...current, blankItem(current.at(-1))]);
    rows.at(-1)?.editor.focus();
  });
  toggle.addEventListener('click', () => {
    showSource = !showSource;
    draw();
    reportErrors();
    (showSource ? source : add).focus();
  });
  source.addEventListener('input', () => ctx.setText(source.value));

  ctx.onUpdate((text, { value, readOnly, error }) => {
    const isList = Array.isArray(value) && value.every(isItem);

    if (readOnly !== isReadOnly) {
      isReadOnly = readOnly;
      destroyRows();
    }

    currentText = text;
    canList = !error && (isList || value === undefined);
    current = isList ? (value as Item[]) : [];

    // Text that can't be a list right now stays open until the person closes it.
    if (!canList) {
      showSource = true;
    }

    draw();
    source.setAttribute('aria-invalid', String(Boolean(error)));
  });
  ctx.onDestroy(destroyRows);

  return wrapper;
};

/** A list of objects. Each item is its own small editor, where people can also add keys. */
export function items(options: ItemsInputOptions = {}): InputDescriptor<Item[]> {
  return widgetInput<Item[]>({
    ...options,
    type: 'json',
    shape: 'array',
    widget: itemsWidget,
  });
}
