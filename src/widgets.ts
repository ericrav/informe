import {
  input,
  type InformeFieldValue,
  type InputDescriptor,
  type InputOption,
  type InputOptionList,
  type InputOptions,
  type InputWidget,
  type SchemaDescriptor,
} from './input';

export interface WidgetInputOptions {
  label?: string;
  description?: string;
  required?: boolean;
}

export interface CheckboxInputOptions extends WidgetInputOptions {
  default?: boolean;
  /** Text next to the checkbox. */
  text?: string;
}

export interface ChoiceInputOptions extends WidgetInputOptions {
  default?: string;
  placeholder?: string;
  options: InputOptionList;
}

export interface ChoicesInputOptions extends WidgetInputOptions {
  default?: string[];
  /** Text of the control that adds an option. */
  addLabel?: string;
  options: InputOptionList;
}

/** A field with a widget of your own. The widget takes the text's place unless `widgetDisplay` is `before`. */
export function widgetInput<TValue extends InformeFieldValue>(
  options: SchemaDescriptor & { widget: InputWidget },
): InputDescriptor<TValue> {
  return input({
    widgetDisplay: 'replace',
    ...options,
  } as InputOptions) as unknown as InputDescriptor<TValue>;
}

const checkboxWidget: InputWidget = (ctx) => {
  const wrapper = document.createElement('label');
  wrapper.className = 'informe-checkbox';
  const box = document.createElement('input');
  box.type = 'checkbox';
  wrapper.append(box);

  if (typeof ctx.descriptor.text === 'string') {
    wrapper.append(ctx.descriptor.text);
    box.setAttribute('aria-label', `${ctx.label}: ${ctx.descriptor.text}`);
  } else {
    box.setAttribute('aria-label', ctx.label);
  }

  box.addEventListener('change', () => ctx.setValue(box.checked));
  ctx.onUpdate((_, { value, readOnly }) => {
    box.checked = value === true;
    // Blank is not false. A dash shows that nobody has chosen.
    box.indeterminate = value === undefined && ctx.descriptor.nullable !== true;
    box.disabled = readOnly;
  });

  return wrapper;
};

/** A checkbox for true and false. */
export function checkbox(options: CheckboxInputOptions = {}): InputDescriptor<boolean> {
  return widgetInput<boolean>({ ...options, type: 'boolean', widget: checkboxWidget });
}

function toOption(option: string | InputOption): InputOption {
  return typeof option === 'string' ? { label: option, value: option } : option;
}

function optionElement({ label, value }: InputOption): HTMLOptionElement {
  const element = document.createElement('option');
  element.value = value;
  element.textContent = label;
  return element;
}

const choiceWidget: InputWidget = (ctx) => {
  const select = document.createElement('select');
  select.className = 'informe-select';
  select.setAttribute('aria-label', ctx.label);
  const options = (ctx.descriptor.options ?? []).map(toOption);

  select.addEventListener('change', () => ctx.setValue(select.value));
  ctx.onUpdate((text, { readOnly }) => {
    const shown = options.some(({ value }) => value === text)
      ? options
      // Keep a value that is no longer offered, so opening the list can't lose it.
      : [{ label: text || (ctx.descriptor.placeholder ?? 'Not set'), value: text }, ...options];
    select.replaceChildren(...shown.map(optionElement));
    select.value = text;
    select.disabled = readOnly;
  });

  return select;
};

/** One value from a fixed list. For suggestions that people can type over, use `input({options})`. */
export function choice(options: ChoiceInputOptions): InputDescriptor<string> {
  return widgetInput<string>({ ...options, type: 'string', widget: choiceWidget });
}

const choicesWidget: InputWidget = (ctx) => {
  const wrapper = document.createElement('span');
  wrapper.className = 'informe-choices';
  wrapper.setAttribute('role', 'group');
  wrapper.setAttribute('aria-label', ctx.label);
  const options = (ctx.descriptor.options ?? []).map(toOption);
  const addLabel = String(ctx.descriptor.addLabel ?? 'Add');
  const add = document.createElement('select');
  add.className = 'informe-choices-add';
  add.setAttribute('aria-label', `${addLabel}: ${ctx.label}`);
  let chosen: unknown[] = [];

  add.addEventListener('change', () => {
    if (add.value) {
      ctx.setValue([...chosen, add.value] as string[]);
    }
  });

  ctx.onUpdate((_, { value, readOnly }) => {
    chosen = Array.isArray(value) ? value : [];
    const chips = chosen.map((item, index) => {
      const label = options.find((option) => option.value === item)?.label ?? String(item);
      const chip = document.createElement('span');
      chip.className = 'informe-chip';
      chip.append(label);

      if (!readOnly) {
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'informe-chip-remove';
        remove.textContent = '×';
        remove.setAttribute('aria-label', `Remove ${label}`);
        remove.addEventListener('click', () => {
          ctx.setValue(chosen.filter((_other, other) => other !== index) as string[]);
          // The button is gone, so focus goes to the one in its place, else to the list.
          (wrapper.querySelectorAll<HTMLElement>('.informe-chip-remove')[index] ?? add).focus();
        });
        chip.append(remove);
      }

      return chip;
    });
    const unused = options.filter((option) => !chosen.includes(option.value));
    add.replaceChildren(
      optionElement({ label: `+ ${addLabel}`, value: '' }),
      ...unused.map(optionElement),
    );
    add.value = '';
    add.hidden = readOnly || unused.length === 0;

    // Moving `add` would close its list and drop its focus.
    for (const old of wrapper.querySelectorAll('.informe-chip')) {
      old.remove();
    }
    if (add.parentNode !== wrapper) {
      wrapper.append(add);
    }
    add.before(...chips);
  });

  return wrapper;
};

/** Several values from a fixed list, as an array of strings. */
export function choices(options: ChoicesInputOptions): InputDescriptor<string[]> {
  return widgetInput<string[]>({
    ...options,
    type: 'json',
    shape: 'array',
    widget: choicesWidget,
  });
}
