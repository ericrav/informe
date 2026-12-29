import {TextSelection} from 'prosemirror-state'
import type {EditorView} from 'prosemirror-view'
import {afterEach, beforeAll, expect, test, vi} from 'vitest'
import {
  EntryEditor,
  Informe,
  checkbox,
  choice,
  choices,
  color,
  date,
  formatValue,
  input,
  inputFor,
  items,
  parseValue,
  widgetInput,
  type InformeFieldMap,
  type InformeOptions,
  type InputWidgetContext,
} from '../src'

const cleanups: Array<() => void> = []

beforeAll(() => {
  const rect = {bottom: 0, height: 0, left: 0, right: 0, top: 0, width: 0, x: 0, y: 0, toJSON: () => ({})}
  const rects = Object.assign([rect], {item: () => rect})

  for (const prototype of [HTMLElement.prototype, Range.prototype, Text.prototype] as object[]) {
    Object.assign(prototype, {getBoundingClientRect: () => rect, getClientRects: () => rects})
  }
})

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

interface MountedForm {
  informe: Informe
  container: HTMLElement
  view: EditorView
  values: () => Record<string, unknown>
}

function mountForm(fields: InformeFieldMap, options: InformeOptions = {}): MountedForm {
  const container = document.createElement('div')
  document.body.append(container)
  const informe = new Informe(fields, options).mount(container)
  cleanups.push(() => {
    informe.destroy()
    container.remove()
  })
  const {editor} = informe as unknown as {editor: {view: EditorView}}

  return {informe, container, view: editor.view, values: () => Object.fromEntries(informe)}
}

/** Put the caret in an entry. `offset` counts from the start of its text; -1 is the end. */
function placeCaret(view: EditorView, index: number, offset = -1): void {
  let start = 1
  for (let child = 0; child < index; child++) start += view.state.doc.child(child).nodeSize
  const position = start + (offset === -1 ? view.state.doc.child(index).content.size : offset)
  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, position)))
}

function press(view: EditorView, key: string, init: KeyboardEventInit = {}, target: Element = view.dom): KeyboardEvent {
  const event = new KeyboardEvent('keydown', {key, bubbles: true, cancelable: true, ...init})
  target.dispatchEvent(event)
  return event
}

function type(view: EditorView, text: string): void {
  const {from, to} = view.state.selection
  if (!view.someProp('handleTextInput', (handle) => handle(view, from, to, text, () => view.state.tr))) {
    view.dispatch(view.state.tr.insertText(text, from, to))
  }
}

function paste(view: EditorView, text: string, html = ''): void {
  const event = new Event('paste', {bubbles: true, cancelable: true})
  Object.assign(event, {clipboardData: {getData: (format: string) => (format === 'text/html' ? html : text), files: []}})
  view.dom.dispatchEvent(event)
}

function undoIn(target: Element): void {
  target.dispatchEvent(new KeyboardEvent('keydown', {key: 'z', ctrlKey: true, bubbles: true, cancelable: true}))
}

test.each([
  ['string', '', ''],
  ['string', '42', '42'],
  ['string', 'true', 'true'],
  ['string', 'null', 'null'],
  ['string', ' padded ', ' padded '],
  ['string', 'one\ntwo', 'one\ntwo'],
  ['string', 'a: b', 'a: b'],
  ['number', 0, '0'],
  ['number', -1.5, '-1.5'],
  ['number', 1e21, '1e+21'],
  ['boolean', true, 'true'],
  ['boolean', false, 'false'],
  ['date', '2026-02-28', '2026-02-28'],
  ['json', null, 'null'],
  ['json', [], '[]'],
  ['json', [1, 'two', null], '[1,"two",null]'],
  ['json', {a: {b: [{c: 'd'}]}}, undefined],
  ['json', '5', '"5"'],
  ['any', null, ''],
  ['any', '', '""'],
  ['any', 7, '7'],
  ['any', '7', '"7"'],
  ['any', 'true', '"true"'],
  ['any', true, 'true'],
  ['any', '[sic] text', '"[sic] text"'],
  ['any', '"quoted"', '"\\"quoted\\""'],
  ['any', '007', '007'],
  ['any', ' ', '" "'],
  ['any', {a: 1}, '{"a":1}'],
] as const)('%s value %j reads back as itself', (type, value, text) => {
  const formatted = formatValue(value, {type})
  if (text !== undefined) expect(formatted).toBe(text)
  expect(parseValue(formatted, {type})).toEqual({value})
})

test.each([
  ['number', 'abc'],
  ['boolean', 'yes'],
  ['date', '2026-02-30'],
  ['date', '2026-1'],
  ['datetime', '2026-01-01T25:00'],
  ['color', '#12'],
  ['json', '{"a":'],
  ['any', '[1,'],
])('%s text %j has an error', (type, text) => {
  expect(parseValue(text, {type}).error).toEqual(expect.any(String))
})

test('a value past its limits keeps its value and has an error', () => {
  expect(parseValue('120', {type: 'number', max: 99})).toEqual({value: 120, error: 'Must be 99 or less'})
})

test('inputFor lets no list or object go blank, and requires none', () => {
  for (const value of [[], [{a: 1}], [1], {a: 1}]) {
    const field = inputFor(value)
    expect(field.required).toBeUndefined()
    expect(parseValue('', field).error).toEqual(expect.any(String))
  }
})

test('blank text is null only for a nullable field', () => {
  expect(parseValue('', {type: 'json', required: true}).error).toEqual(expect.any(String))
  expect(parseValue('', {type: 'number', nullable: true})).toEqual({value: null})
  expect(parseValue('', {type: 'number'})).toEqual({value: undefined})
})

test('loading values fires no events, and untouched values come back exactly', () => {
  const {informe, view, values} = mountForm({
    count: input({type: 'number'}), title: input({nullable: true}), extra: input({type: 'any'}),
  })
  const onInput = vi.fn()
  informe.addEventListener('input', onInput)
  // The count is text in the stored data. Editing the title must not turn it into a number.
  informe.setValues({count: '600', title: null, extra: 'true'})
  expect(onInput).not.toHaveBeenCalled()
  expect(values()).toEqual({count: '600', title: null, extra: 'true'})
  placeCaret(view, 1)
  type(view, 'x')
  expect(values()).toEqual({count: '600', title: 'x', extra: 'true'})
  expect(onInput).toHaveBeenCalledTimes(1)
})

test('values that come back from a change leave the text as it was typed', () => {
  const {informe, view} = mountForm({count: 1})
  placeCaret(view, 0)
  type(view, '.')
  informe.setValues({count: 1})
  expect(informe.rawEntries()[0].value).toBe('1.')
})

test('text with an error is reported, stays, and goes on reset', () => {
  const {informe, container, view, values} = mountForm({count: input({type: 'number'}), title: input({})})
  informe.setValues({count: 5, title: 'a'})
  placeCaret(view, 0)
  type(view, 'x')
  expect(values().count).toBeUndefined()
  expect(informe.errors()).toMatchObject([{key: 'count', text: '5x', message: 'Enter a number'}])
  expect(view.dom.getAttribute('aria-invalid')).toBe('true')
  expect(container.querySelector('.informe-entry-error')?.textContent).toBe('Enter a number')
  informe.setValues({count: 5, title: 'a'})
  expect(informe.rawEntries()[0].value).toBe('5x')
  informe.setValues({count: 5, title: 'a'}, {reset: true})
  expect(values()).toEqual({count: 5, title: 'a'})
  expect(view.dom.hasAttribute('aria-invalid')).toBe(false)
  expect(container.querySelector('.informe-entry-error')).toBeNull()
})

test('an outside change keeps undo, the caret, and a selection in another entry', () => {
  const {informe, view, values} = mountForm({a: 'one', b: 'two'})
  placeCaret(view, 0)
  type(view, '!')
  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 2, 4)))
  informe.setValues({a: 'one!', b: 'changed'})
  expect([view.state.selection.from, view.state.selection.to]).toEqual([2, 4])
  press(view, 'z', {ctrlKey: true})
  expect(values()).toEqual({a: 'one', b: 'changed'})
})

test('Tab goes through text and controls, then leaves', async () => {
  const {container, view} = mountForm({a: 'one', on: checkbox({label: 'On', default: false}), b: 'two'})
  view.focus()
  placeCaret(view, 0)
  expect(press(view, 'Tab').defaultPrevented).toBe(true)
  const box = container.querySelector<HTMLInputElement>('input[aria-label=On]')!
  expect(document.activeElement).toBe(box)
  press(view, 'Tab', {}, box)
  expect(document.activeElement).toBe(view.dom)
  expect(view.state.selection.$from.index(0)).toBe(2)
  expect(view.state.doc.textBetween(view.state.selection.from, view.state.selection.to)).toBe('two')
  expect(press(view, 'Tab').defaultPrevented).toBe(false)
  // The browser's own Tab runs now. The controls are out of its way until the next task.
  expect(box.tabIndex).toBe(-1)
  await new Promise((resolve) => setTimeout(resolve))
  press(view, 'Tab', {shiftKey: true})
  expect(document.activeElement).toBe(box)
})

test('widgets write typed values that undo can take back, without taking focus', () => {
  const {container, informe, values} = mountForm({
    on: checkbox({default: false}),
    size: choice({options: ['s', 'm'], default: 's'}),
    tags: choices({label: 'Tags', options: [{label: 'New', value: 'new'}, 'hot'], default: ['new']}),
  })
  const box = container.querySelector<HTMLInputElement>('input[type=checkbox][aria-label=on]')!
  box.focus()
  box.click()
  expect(values().on).toBe(true)
  expect(document.activeElement).toBe(box)
  undoIn(box)
  expect(values().on).toBe(false)
  expect(box.checked).toBe(false)

  const add = container.querySelector<HTMLSelectElement>('.informe-choices-add')!
  add.value = 'hot'
  add.dispatchEvent(new Event('change'))
  expect(values().tags).toEqual(['new', 'hot'])
  container.querySelector<HTMLElement>('[aria-label="Remove New"]')!.click()
  expect(values().tags).toEqual(['hot'])

  informe.setValues({on: false, size: 'gone', tags: []})
  const size = container.querySelector<HTMLSelectElement>('.informe-select')!
  expect([size.value, size.options.length]).toEqual(['gone', 3])
})

test('read-only stops widgets and keys, and says so', () => {
  const {container, informe, view, values} = mountForm(
    {on: checkbox({default: false}), title: 'a'}, {readOnly: true, ariaLabel: 'Details'},
  )
  const box = container.querySelector<HTMLInputElement>('input[type=checkbox][aria-label=on]')!
  expect(box.disabled).toBe(true)
  expect(view.editable).toBe(false)
  expect([view.dom.getAttribute('aria-readonly'), view.dom.getAttribute('aria-label')]).toEqual(['true', 'Details'])
  box.dispatchEvent(new Event('change'))
  expect(values()).toEqual({on: false, title: 'a'})
  informe.setOptions({readOnly: false})
  expect([box.disabled, view.editable]).toEqual([false, true])
})

test('markers name themselves', () => {
  const {container, informe} = mountForm({a: 'one', b: 'two'})
  informe.setMarkers({b: [{name: 'edited', label: 'Edited'}]})
  const markers = [...container.querySelectorAll<HTMLElement>('.informe-marker')]
  expect(markers.map((marker) => [marker.closest('.informe-entry')?.querySelector('.informe-entry-key')?.textContent, marker.dataset.marker, marker.getAttribute('aria-label')])).toEqual([['b', 'edited', 'Edited']])
})

test('a custom widget gets the label, typed values, and can report an error', () => {
  let context!: InputWidgetContext
  const updates: unknown[] = []
  const destroyed = vi.fn()
  const {informe, values} = mountForm({
    range: widgetInput<number[]>({
      label: 'Range',
      type: 'json',
      default: [1, 2],
      widget: (ctx) => {
        context = ctx
        ctx.onUpdate((_, {value, readOnly}) => void updates.push([value, readOnly]))
        ctx.onDestroy(destroyed)
        return document.createElement('div')
      },
    }),
  })
  expect(context.label).toBe('Range')
  context.setValue([1, 9])
  expect(values().range).toEqual([1, 9])
  expect(updates).toEqual([[[1, 2], false], [[1, 9], false]])
  context.setError('Too wide')
  expect(informe.errors()).toMatchObject([{key: 'range', message: 'Too wide'}])
  context.setError(null)
  expect(informe.errors()).toEqual([])
  informe.destroy()
  expect(destroyed).toHaveBeenCalledOnce()
})

test('inputFor picks a field that keeps each value', () => {
  const stored = {
    text: '12', lines: 'a\nb', day: '2026-01-31', tint: '#aabbcc', count: 4, on: false, unset: null,
    list: [{type: 'price', value: 10, label: 'High'}], empty: [], names: ['a', 'b'], deep: {a: {b: 1}},
  }
  const {informe, values} = mountForm(
    Object.fromEntries(Object.entries(stored).map(([key, value]) => [key, inputFor(value)])),
  )
  informe.setValues(stored)
  expect(values()).toEqual(stored)
  expect(informe.errors()).toEqual([])
})

test('items edit each object, add one like the last, and undo as one history', () => {
  const {container, informe, values} = mountForm({notes: items({label: 'Notes', itemLabel: 'note'})})
  informe.setValues({notes: [{label: 'High', value: 10}]})
  const nested = () => [...container.querySelectorAll<HTMLElement>('.informe-item-editor .ProseMirror')]
  const editor = (index: number) => views.get(nested()[index])!
  placeCaret(editor(0), 1)
  type(editor(0), '5')
  expect(values().notes).toEqual([{label: 'High', value: 105}])
  type(editor(0), 'x')
  expect(informe.errors()).toMatchObject([{message: 'Fix note 1'}])
  expect(values().notes).toEqual([{label: 'High', value: 105}])
  // The browser deletes single characters itself, which jsdom doesn't.
  editor(0).dispatch(editor(0).state.tr.delete(editor(0).state.selection.from - 1, editor(0).state.selection.from))
  expect(informe.errors()).toEqual([])

  container.querySelector<HTMLElement>('.informe-items-add')!.click()
  expect(values().notes).toEqual([{label: 'High', value: 105}, {label: '', value: null}])
  container.querySelector<HTMLElement>('[aria-label="Remove note 1"]')!.click()
  expect(values().notes).toEqual([{label: '', value: null}])
  undoIn(container.querySelector('.informe-items-add')!)
  expect(values().notes).toEqual([{label: 'High', value: 105}, {label: '', value: null}])
})

// Nested editors are the widget's own, so their views are caught as they mount.
const views = new WeakMap<Element, EditorView>()
const mount = Informe.prototype.mount
Informe.prototype.mount = function (container) {
  const informe = mount.call(this, container)
  const {view} = (informe as unknown as {editor: {view: EditorView}}).editor
  views.set(view.dom, view)
  return informe
}

test('items show text that is not a list of objects as JSON', () => {
  const {container, informe, values} = mountForm({notes: items({label: 'Notes'})})
  informe.setValues({notes: ['plain']})
  const source = container.querySelector<HTMLTextAreaElement>('.informe-items-source')!
  expect(source.hidden).toBe(false)
  source.value = '[{"a": 1}'
  source.dispatchEvent(new Event('input'))
  expect(informe.errors()).toMatchObject([{message: 'Not valid JSON'}])
  source.value = '[{"a": 1}]'
  source.dispatchEvent(new Event('input'))
  expect(values().notes).toEqual([{a: 1}])
})

// Free editing ----------------------------------------------------------------

function mountFree(entries: Array<{key: string; value: string}>): EditorView & {entries: () => string[]} {
  const container = document.createElement('div')
  document.body.append(container)
  const editor = new EntryEditor(container, {entries})
  cleanups.push(() => {
    editor.destroy()
    container.remove()
  })
  const {view} = editor as unknown as {view: EditorView}

  return Object.assign(view, {
    entries: () => editor.getEntries().map(({key, value}) => `${key}|${value}`),
  })
}

test('Delete at the end of an entry brings up the next one', () => {
  const view = mountFree([{key: 'a', value: '1'}, {key: 'b', value: '2'}])
  placeCaret(view, 0)
  press(view, 'Delete')
  expect(view.entries()).toEqual(['a|1b:2'])
})

test('deleting to the start of the line stops at the value', () => {
  const view = mountFree([{key: 'a', value: 'one two'}])
  placeCaret(view, 0)
  press(view, 'Backspace', {metaKey: true})
  expect(view.entries()).toEqual(['a|'])
})

test('a triple click selects the value or the key, not the next entry', () => {
  const view = mountFree([{key: 'a', value: 'one'}, {key: 'b', value: 'two'}])
  view.someProp('handleTripleClick', (handle) => handle(view, 4, new MouseEvent('click')))
  type(view, 'X')
  expect(view.entries()).toEqual(['a|X', 'b|two'])
})

test('Tab goes from the key to the value, then to the next value', () => {
  const view = mountFree([{key: 'a', value: 'one'}, {key: 'b', value: 'two'}])
  view.focus()
  placeCaret(view, 0, 0)
  const selected = () => view.state.doc.textBetween(view.state.selection.from, view.state.selection.to)
  press(view, 'Tab')
  expect(selected()).toBe('one')
  press(view, 'Tab')
  expect(selected()).toBe('two')
})

test('a color or date widget has a control that Tab reaches', () => {
  const {container} = mountForm({tint: color({label: 'Tint', default: '#aabbcc'}), day: date({label: 'Day', default: '2026-01-31'})})
  expect(container.querySelector<HTMLInputElement>('input[type=color]')!.tabIndex).toBe(0)
  expect(container.querySelector('button[aria-label="Choose date: Day"]')).not.toBeNull()
})

test('the space people type after a new separator is not part of the value', () => {
  const view = mountFree([{key: '', value: ''}])
  placeCaret(view, 0)
  for (const character of 'name: Bob') type(view, character)
  expect(view.entries()).toEqual(['name|Bob'])
})

// One editable area -------------------------------------------------------------

/** What a copy or cut puts on the clipboard. */
function copy(view: EditorView, kind: 'copy' | 'cut' = 'copy'): string {
  let copied = ''
  const event = new Event(kind, {bubbles: true, cancelable: true})
  Object.assign(event, {clipboardData: {clearData() {}, setData: (_: string, text: string) => { copied = text }}})
  view.dom.dispatchEvent(event)
  return copied
}

function selectAll(view: EditorView): void {
  press(view, 'a', {ctrlKey: true})
}

function select(view: EditorView, from: [number, number], to: [number, number]): void {
  const position = ([index, offset]: [number, number]) => {
    let start = 1
    for (let child = 0; child < index; child++) start += view.state.doc.child(child).nodeSize
    return start + offset
  }
  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, position(from), position(to))))
}

/** Every line as `state key=value`. */
function shown(informe: Informe): string[] {
  return informe.lines().map(({state, key, value}) => `${state} ${key}=${JSON.stringify(value)}`)
}

const story = {
  title: input({}), code: input({}), summary: input({multiline: true}), day: date(), on: checkbox(),
  tags: choices({options: ['a', 'b']}), count: input({type: 'number'}), limit: input({type: 'any'}),
  points: items(), data: input({type: 'json'}),
}

const lines = [
  {key: 'title', value: 'Note: see https://example.com'},
  {key: 'code', value: '0123'},
  {key: 'code', value: '2026', disabled: true},
  {key: 'title', value: '// not a comment', disabled: true},
  {key: 'summary', value: 'one\n// two: 2\n three '},
  {key: 'title', value: '"quoted"'},
  {key: 'day', value: '2026-01-31'},
  {key: 'on', value: false},
  {key: 'tags', value: ['a']},
  {key: 'count', value: 4.5},
  {key: 'limit', value: null},
  {key: 'limit', value: 'true'},
  {key: 'points', value: [{label: 'x: y', value: null}]},
  {key: 'data', value: {a: {b: ['long enough to be written over several lines', 1]}}},
  {key: 'a:b', value: 'odd key'},
  {key: '//c', value: 1},
  {key: 'blank', value: ''},
  {key: 'typing'},
]

test('a whole form copies as plain text and pastes back the same, in this editor and another', () => {
  const options = {unknown: {type: 'any'}}
  const {informe, view} = mountForm(story, options)
  informe.setLines(lines)
  const before = shown(informe)
  selectAll(view)
  const text = copy(view)
  expect(text.split('\n')).toEqual([
    'title: Note: see https://example.com',
    'code: 0123',
    '// code: "2026"',
    '// title: // not a comment',
    'summary: "one\\n// two: 2\\n three "',
    'title: "\\"quoted\\""',
    'day: 2026-01-31',
    'on: false',
    'tags: ["a"]',
    'count: 4.5',
    'limit:',
    'limit: "true"',
    'points: [{"label":"x: y","value":null}]',
    'data: {"a":{"b":["long enough to be written over several lines",1]}}',
    '"a:b": odd key',
    '"//c": 1',
    'blank: ""',
    'typing',
  ])
  paste(view, text)
  expect(shown(informe)).toEqual(before)

  const other = mountForm(story, options)
  selectAll(other.view)
  paste(other.view, text)
  expect(shown(other.informe)).toEqual(before)
  expect(other.container.querySelectorAll('.informe-checkbox, .informe-choices, .informe-items')).toHaveLength(3)
  selectAll(other.view)
  expect(copy(other.view)).toBe(text)
})

test('cut, typing over, and deleting take the whole selection, and undo brings it back', () => {
  const {informe, view} = mountForm({a: 'one', on: checkbox({default: true}), b: 'two'})
  const before = shown(informe)
  selectAll(view)
  expect(copy(view, 'cut')).toBe('a: one\non: true\nb: two')
  expect(shown(informe)).toEqual([])
  press(view, 'z', {ctrlKey: true})
  expect(shown(informe)).toEqual(before)
  selectAll(view)
  type(view, 'x')
  expect(shown(informe)).toEqual(['unfinished x=undefined'])
  press(view, 'z', {ctrlKey: true})
  selectAll(view)
  press(view, 'Backspace')
  expect(shown(informe)).toEqual([])
  press(view, 'z', {ctrlKey: true})
  expect(shown(informe)).toEqual(before)
})

test('deleting whole lines leaves the next line with its own id and state', () => {
  const {informe, view} = mountForm({})
  informe.setLines([{id: 'x', key: 'a', value: '1', disabled: true}, {id: 'y', key: 'b', value: '2'}, {id: 'z', key: 'c', value: '3'}])
  select(view, [0, 0], [2, 0])
  press(view, 'Backspace')
  expect(informe.lines()).toMatchObject([{id: 'z', key: 'c', state: 'active'}])
})

test('lines paste after the caret, over a selection, or as text in a value', () => {
  const {informe, view} = mountForm({}, {unknown: {type: 'any'}})
  informe.setLines([{key: 'a', value: 'one'}, {key: 'b', value: 'two'}])
  placeCaret(view, 0)
  paste(view, '// a: 3\nc: 4\n')
  expect(shown(informe)).toEqual(['active a="one"', 'disabled a=3', 'active c=4', 'active b="two"'])
  placeCaret(view, 3)
  paste(view, ' and more: text')
  expect(informe.get('b')).toBe('two and more: text')
  const ids = informe.lines().map(({id}) => id)
  expect(new Set(ids).size).toBe(ids.length)
})

test('a list written over several lines is one entry', () => {
  const {informe, view} = mountForm({points: items()})
  paste(view, 'points: [\n  {"a": 1}\n]\nb: 2')
  expect(shown(informe)).toEqual(['active points=[{"a":1}]', 'active b="2"'])
})

test('a pasted key without a field gets one from its value', () => {
  const {container, informe, view} = mountForm({}, {unknown: {type: 'any'}, describeUnknown: (_key, value) => inputFor(value)})
  paste(view, 'on: true\nday: 2026-01-31')
  expect(informe.get('on')).toBe(true)
  expect(container.querySelector('.informe-checkbox')).not.toBeNull()
  expect(container.querySelector('.informe-entry-widget-date')).not.toBeNull()
})

test('the last enabled line wins, and an earlier one says that it is overridden', () => {
  const {container, informe, view} = mountForm({a: input({type: 'number'})})
  informe.setLines([{key: 'a', text: 'bad'}, {key: 'a', value: 2}, {key: 'a', value: 3, disabled: true}])
  expect(informe.get('a')).toBe(2)
  expect(shown(informe)).toEqual(['overridden a=undefined', 'active a=2', 'disabled a=3'])
  expect(informe.errors()).toEqual([])
  expect(container.querySelector('.informe-entry--overridden')?.textContent).toContain('overridden')
  placeCaret(view, 1)
  press(view, '/', {ctrlKey: true})
  expect(informe.errors()).toMatchObject([{key: 'a', text: 'bad'}])
})

test('the toggle key turns every selected line off, then on, as one undo step', () => {
  const {informe, view} = mountForm({a: '1', b: '2', c: '3'})
  select(view, [0, 1], [2, 0])
  press(view, '/', {ctrlKey: true})
  expect(shown(informe)).toEqual(['disabled a="1"', 'disabled b="2"', 'active c="3"'])
  press(view, '/', {ctrlKey: true})
  expect(shown(informe).every((line) => line.startsWith('active'))).toBe(true)
  press(view, 'z', {ctrlKey: true})
  expect(shown(informe)[1]).toBe('disabled b="2"')
})

test('typing slashes in front of a line turns it off', () => {
  const {informe, view} = mountForm({a: '1'})
  placeCaret(view, 0, 0)
  for (const character of '// ') type(view, character)
  expect(shown(informe)).toEqual(['disabled a="1"'])
})

test('a widget line can be cleared, removed, and left by keyboard', () => {
  const {informe, view} = mountForm({on: checkbox({default: true}), b: '2'})
  placeCaret(view, 0, 3)
  press(view, 'Enter')
  type(view, 'c')
  expect(shown(informe)).toEqual(['active on=true', 'unfinished c=undefined', 'active b="2"'])
  placeCaret(view, 0, 3)
  press(view, 'Backspace')
  expect(shown(informe)[0]).toBe('active on=undefined')
  press(view, 'Backspace')
  expect(shown(informe)[0]).toBe('unfinished on=undefined')
})

test('joining a line to a widget line changes neither', () => {
  const {informe, view} = mountForm({on: checkbox({default: true}), b: '2'})
  placeCaret(view, 1, 0)
  press(view, 'Backspace')
  expect(shown(informe)).toEqual(['active on=true', 'active b="2"'])
  expect(view.state.selection.$from.index(0)).toBe(0)
})

test('a key the host rejects is an error until it is off or gone', () => {
  const {informe, view} = mountForm({a: '1'}, {checkKey: (key) => (key === 'a' ? undefined : `No field named ${key}`)})
  placeCaret(view, 0)
  press(view, 'Enter')
  for (const character of 'x: 2') type(view, character)
  expect(informe.errors()).toMatchObject([{key: 'x', message: 'No field named x'}])
  press(view, '/', {ctrlKey: true})
  expect(informe.errors()).toEqual([])
})

test('the add button starts a line with the fields that are left', () => {
  const {container, informe, view} = mountForm({a: '1', b: input({description: 'The other one'})}, {addLabel: 'Add field'})
  container.querySelector<HTMLElement>('.informe-add')!.click()
  expect([...document.querySelectorAll('.informe-schema-typeahead--visible .informe-schema-typeahead-key')].map((key) => key.textContent)).toEqual(['b'])
  press(view, 'Enter')
  expect(shown(informe)).toEqual(['active a="1"', 'active b=""'])
  informe.setOptions({readOnly: true})
  expect(container.querySelector<HTMLElement>('.informe-add')!.hidden).toBe(true)
})

test('a value typed for a widget is text until the caret leaves', () => {
  const {container, informe, view} = mountForm({on: checkbox(), b: '2'})
  view.focus()
  placeCaret(view, 0, 0)
  press(view, 'Enter')
  placeCaret(view, 0)
  for (const character of 'on: false') type(view, character)
  expect(container.querySelector('.informe-checkbox')).toBeNull()
  expect(informe.get('on')).toBe(false)
  placeCaret(view, 1)
  expect(container.querySelector('.informe-checkbox')).not.toBeNull()
  expect(shown(informe)).toEqual(['active on=false', 'active b="2"'])
})
