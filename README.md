# informe

Formless input for evolving apps. Informe gives users an editor for key/value
entries where they can add valid or invalid properties, disable lines, and keep
working without being constrained to a fixed form layout.

Inspired by ArchieML and editing CSS in Chrome DevTools.

```ts
import { Informe, input } from 'informe';
import 'informe/style.css';

const informe = new Informe({
  name: 'Bob',
  age: 50,
  food: input({ description: 'What is your favorite food?' }),
});

informe.addEventListener('input', (event) => {
  console.log(event.detail.changes);
});

informe.addEventListener('change', (event) => {
  console.log(Object.fromEntries(event.detail.informe));
  console.log(event.detail.informe.rawEntries());
});

informe.mount(document.querySelector('#editor')!);
```

Plain values become known keys and defaults. Use `input()` when you want to add
metadata without introducing a separate schema object:

```ts
const informe = new Informe({
  name: input({ label: 'Full name', default: 'Bob', required: true }),
  age: input({ type: 'number', default: 50, min: 1, max: 99 }),
  food: input({ description: 'What is your favorite food?' }),
});
```

When editing, Informe suggests known schema keys while the cursor is in the key
position before `:`. Empty lines show all keys, typed text filters the list, and
descriptions from `input({description})` appear in the typeahead. Press `Tab` or
`Enter` to insert the selected key as `key: ` and start typing its value.

`Informe` exposes a `Map`/`FormData`-shaped API over the entries:

```ts
informe.get('age'); // 50
Object.fromEntries(informe); // {name: 'Bob', age: 50}

informe.append('name', 'Alice'); // adds a duplicate; later entries win
informe.set('name', 'Ada'); // overwrites the last enabled `name`
informe.getAll('name'); // insertion order: ['Bob', 'Ada']

informe.clear(); // removes all entries
informe.reset(); // restores the starting defaults and required entries
```

Disabled entries are ignored by `get`, `has`, `keys`, `values`, `entries`, and
iteration. Duplicate keys resolve to the last enabled entry, while `getAll`
returns enabled duplicates in insertion order, so `getAll(key).at(-1)` matches
`get(key)`. Unknown keys are included in collection methods and returned as raw
strings, unless the `unknown` option describes them.

Use `rawEntries()` when you need the full internal data, including disabled and
duplicate entries. Raw entries always include an `id` and a library-owned
fractional `order` value, so you can persist them and hydrate them later with
stable identity and ordering:

```ts
console.log(informe.rawEntries());
// [
//   { id: '1', order: 'a0', key: 'name', value: 'Bob' },
//   { id: '2', order: 'a1', key: 'age', value: '50' },
// ]
```

By default, Informe uses a per-instance counter for ids. Pass `idGenerator`
when you need a different id space, such as replica-safe ids for a CRDT-backed
application:

```ts
import { Informe, randomIds } from 'informe';

const informe = new Informe(fields, {
  idGenerator: randomIds(),
});
```

`input` events fire synchronously after each raw entry mutation, including both
editor edits and programmatic calls such as `set`, `append`, and `delete`.
`event.detail.changes` is an array of entry records:

```ts
type ChangeRecord =
  | { type: 'add'; newEntry: RawEntry }
  | { type: 'remove'; oldEntry: RawEntry }
  | { type: 'update'; oldEntry: RawEntry; newEntry: RawEntry };
```

`change` events fire after `input` only when the resolved
`Object.fromEntries(informe)` value changes. The `change` detail stays
`{ informe }`, so existing listeners can keep reading from the current instance.
If you need to debounce persistence or network writes, debounce in your
application-level listener.

## Value types

An entry holds text, and its field's `type` says how to read it.

| `type`             | Value                                                                   |
| ------------------ | ----------------------------------------------------------------------- |
| `string`           | The text as typed, with its spaces and line breaks                      |
| `number`           | A finite number. `min` and `max` are checked                            |
| `boolean`          | `true` or `false`                                                       |
| `date`, `datetime` | An ISO string that names a real day, from `date()` and `datetime()`     |
| `color`            | A CSS color string, from `color()`                                      |
| `json`             | Arrays and objects of any depth. `shape: 'array'` or `'object'` is checked |
| `any`              | Whatever the text looks like: blank is null, then a number, then JSON, else text. Quotes keep `"42"` as text |

Blank text is `undefined` for a number, boolean, or JSON field. With
`nullable: true`, blank text is `null` for any type. With `nullable: false`, blank
text in a JSON field is an error.

Text that can't be read, or that breaks a rule such as `max`, stays in the
editor with a message under it. `informe.errors()` lists each one as
`{id, key, text, message}`, and the editor has `aria-invalid="true"`. A value
that can't be read is `undefined`, never a guess.

`inputFor(value)` picks a field by the value, for data without a schema.

## Lines and plain text

The whole form is one editable area. Select, copy, cut, and paste lines or all
of it, within an editor, between editors, or through any text field.

- A line can be turned off with `Cmd+/` (`Ctrl+/`), as a comment. With several
  lines selected, it toggles all of them. Typing `//` in front of a line also
  turns it off.
- When two lines have the same key, the last one that is on wins. The earlier
  one is struck through and marked `overridden`.

Copied text has one line per entry:

```
title: Weekend forecast
// title: An earlier title
published: 2026-03-14
code: "0123.50"
summary: "First line\nSecond line"
tags: ["local"]
limit:
"odd: key": 1
```

- `// ` in front of a line means that it is off. Only the start of a line
  counts, so `title: // draft` is text.
- The value starts after the first colon and one space. More colons are part of
  the value.
- A value in double quotes is a JSON string. Copies use quotes for text that
  would otherwise change: text with line breaks, blank text, text with spaces
  at its ends, and text that looks like a number, `true`, `null`, or JSON.
- Nothing after the colon is a blank value, which is `null` for an `any` field.
- Lists and objects are JSON. A copy puts them on one line, and a paste also
  reads them over several.
- A key is in quotes when it has a colon or starts with `//` or a quote.

A paste makes lines when every line looks like `key: value`. Other text goes
into the value at the caret.

`informe.lines()` returns every line with its `key`, `value`, `text`, and
`state`: `active`, `overridden`, `disabled`, or `unfinished` for a key with no
colon yet. `informe.setLines(lines)` loads them.

## Editing stored values

```ts
const form = new Informe(
  {
    title: input({ label: 'Title', description: 'Shown on the front page' }),
    published: date({ label: 'Published' }),
  },
  {
    ariaLabel: 'Story',
    addLabel: '+ Add field',
    checkKey: (key) => (key in known ? undefined : `There is no field named ${key}`),
  },
);

form.setValues(record);
form.mount(element);
form.addEventListener('input', () => {
  save(Object.fromEntries(form), form.errors());
});
```

- `setValues(values)` and `setLines(lines)` load from outside. They fire no
  events and are not undo steps. A value that nobody edits comes back exactly
  as given, whatever its type. `setValues` leaves text alone when it already
  means the same value, so you can pass back each change without reformatting
  what someone is typing.
- `unknown` describes keys that have no field, and `describeUnknown(key, value)`
  picks a field for a key that is loaded or pasted, by its value. `inputFor`
  does that for any value.
- `checkKey(key)` returns why a key can't be used. It shows as an error.
- `addLabel` adds a button that starts a line and lists the fields not in use.
- `note` on a field is a short text after its value.
- `setMarkers({title: [{name: 'edited', label: 'Edited'}]})` puts a named dot
  next to a line. Style it by `.informe-marker[data-marker='edited']`.
- `setOptions({readOnly: true})` stops all edits, including those from widgets.

## Widgets

A widget is a control next to a value, or in its place.

| Field        | Control                                                      |
| ------------ | ------------------------------------------------------------ |
| `color()`    | A color picker next to the text                              |
| `date()`, `datetime()` | A calendar next to the text                        |
| `checkbox()` | A checkbox, for a boolean                                    |
| `choice()`   | A list to pick one string from                               |
| `choices()`  | Chips and a list, for an array of strings                    |
| `items()`    | A small editor per object, for an array of objects, with a JSON view |

Make your own with `widgetInput()`. A widget is a function that returns an
element. It works inside `Tab` order, undo, and read-only without extra code.

```ts
const zoom = widgetInput<number>({
  label: 'Zoom',
  type: 'number',
  widget(ctx) {
    const slider = document.createElement('input');
    slider.type = 'range';
    slider.setAttribute('aria-label', ctx.label);
    slider.oninput = () => ctx.setValue(Number(slider.value), { group: true });
    ctx.onUpdate((text, { value, error, readOnly }) => {
      slider.value = text;
      slider.disabled = readOnly;
    });
    return slider;
  },
});
```

- `ctx.setValue(value)` writes a typed value as its own undo step. `{group: true}`
  joins quick changes, for a drag or for typing.
- `ctx.setText(text)` writes raw text, which may have an error.
- `ctx.setError(message)` reports a problem that the text doesn't show.
- `ctx.onDestroy(callback)` cleans up.
- Set `widgetDisplay: 'before'` to keep the text and put the widget next to it.

Informe doesn't depend on React. To use a component, render it from `onUpdate`:

```tsx
widget(ctx) {
  const element = document.createElement('span');
  const root = createRoot(element);
  ctx.onUpdate((_, { value, readOnly }) => {
    root.render(<Zoom value={value} disabled={readOnly} onChange={ctx.setValue} />);
  });
  ctx.onDestroy(() => queueMicrotask(() => root.unmount()));
  return element;
}
```

Keep field objects stable. A new object for a field makes its widget again.

## Theme

Set these on the container, or on a class passed as `className`:
`--informe-font-family`, `--informe-font-mono`, `--informe-font-size`,
`--informe-line-height`, `--informe-bg-primary`, `--informe-bg-secondary`,
`--informe-border-color`, `--informe-divider-color`, `--informe-radius`,
`--informe-text-primary`, `--informe-text-secondary`,
`--informe-placeholder-color`, `--informe-key-color`, `--informe-value-color`,
`--informe-focus-ring`, `--informe-focus-color`, `--informe-active-bg`,
`--informe-error-color`, `--informe-marker-color`, and `--informe-row-padding`.

## Lower-level editor

The lower-level editor API is still available if you want to manage entries and
schema descriptors directly:

```ts
import { EntryEditor } from 'informe';

const editor = new EntryEditor(document.querySelector('#editor')!, {
  entries: [{ key: 'caption', value: 'Hello world' }],
  schema: { caption: { type: 'string', description: 'Human-readable label' } },
  onChange(entries) {
    console.log(entries);
  },
});
```

Run the demo with:

```sh
pnpm demo
```
