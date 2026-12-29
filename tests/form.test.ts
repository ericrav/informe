import {AllSelection, TextSelection} from 'prosemirror-state'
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

function mountForm(fields: InformeFieldMap, options: InformeOptions = {lockKeys: true}): MountedForm {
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

test('blank text is null only for a nullable field', () => {
  expect(parseValue('', {type: 'json', required: true}).error).toEqual(expect.any(String))
  expect(parseValue('', {type: 'number', nullable: true})).toEqual({value: null})
  expect(parseValue('', {type: 'number'})).toEqual({value: undefined})
})

test('locked keys show each field once, in order, with its label', () => {
  const {container, informe} = mountForm({
    title: input({label: 'Title', placeholder: 'Untitled'}),
    'odd: key': input({type: 'number'}),
  })
  informe.setValues({'odd: key': 3})
  expect([...container.querySelectorAll('.informe-entry-label-text')].map((label) => label.textContent)).toEqual(['Title', 'odd: key'])
  expect(informe.get('odd: key')).toBe(3)
  expect(container.querySelector<HTMLElement>('.informe-entry--blank .informe-entry-content')?.dataset.placeholder).toBe('Untitled')
})

test('loading values fires no events, and untouched values come back exactly', () => {
  const {informe, view, values} = mountForm({
    count: input({type: 'number'}), title: input({}), extra: input({type: 'any'}),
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
  const {informe, view} = mountForm({count: input({type: 'number'})})
  placeCaret(view, 0)
  type(view, '1.')
  informe.setValues({count: 1})
  expect(informe.rawEntries()[0].value).toBe('1.')
})

test('text with an error is reported, stays, and goes on reset', () => {
  const {informe, container, view, values} = mountForm({count: input({type: 'number'}), title: input({})})
  informe.setValues({count: 5, title: 'a'})
  placeCaret(view, 0)
  type(view, 'x')
  expect(values().count).toBeUndefined()
  expect(informe.errors()).toEqual([{id: '1', key: 'count', text: '5x', message: 'Enter a number'}])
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

test('locked entries can not be split, joined, removed, or turned off', () => {
  const {view, values} = mountForm({a: 'one', b: 'two'})
  placeCaret(view, 0)
  press(view, 'Enter')
  placeCaret(view, 1, 0)
  expect(press(view, 'Backspace').defaultPrevented).toBe(true)
  placeCaret(view, 0)
  expect(press(view, 'Delete').defaultPrevented).toBe(true)
  press(view, '/', {ctrlKey: true})
  paste(view, 'x\ny\n')
  view.dispatch(view.state.tr.delete(0, view.state.doc.child(0).nodeSize))
  expect(values()).toEqual({a: 'onex y', b: 'two'})
})

test('deleting a selection over locked entries clears their text and keeps the entries', () => {
  const {view, values} = mountForm({a: 'one', b: 'two', c: checkbox({default: true})})
  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 3, 8)))
  press(view, 'Backspace')
  expect(values()).toEqual({a: 'on', b: 'o', c: true})
  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 1, 6)))
  type(view, 'x')
  expect(values()).toEqual({a: 'on', b: 'o', c: true})
})

test('Enter adds a line in a multi-line value, with the indent of JSON, and moves on from others', () => {
  const {view, values} = mountForm({
    note: input({multiline: true, default: 'a'}), data: input({type: 'json', default: {}}), last: 'z',
  })
  placeCaret(view, 0)
  press(view, 'Enter')
  type(view, 'b')
  expect(values().note).toBe('a\nb')
  placeCaret(view, 1, 1)
  press(view, 'Enter')
  type(view, '"k": 1')
  expect(values().data).toEqual({k: 1})
  expect(view.state.doc.child(1).textContent).toBe('{  "k": 1}')
})

test('Tab goes through text and controls, then leaves', async () => {
  const {container, view} = mountForm({a: 'one', on: checkbox({label: 'On'}), b: 'two'})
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
    {on: checkbox({default: false}), title: 'a'}, {lockKeys: true, readOnly: true, ariaLabel: 'Details'},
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
  expect(markers.map((marker) => [marker.closest('.informe-entry')?.querySelector('.informe-entry-label-text')?.textContent, marker.dataset.marker, marker.getAttribute('aria-label')])).toEqual([['b', 'edited', 'Edited']])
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

test('pasted lines become entries with their own ids, and drop the space after the colon', () => {
  const view = mountFree([{key: 'a', value: 'one'}, {key: '', value: ''}])
  placeCaret(view, 1)
  paste(view, 'b: two\nc: three')
  expect(view.entries()).toEqual(['a|one', 'b|two', 'c|three'])
  placeCaret(view, 2)
  press(view, 'Enter')
  paste(view, 'x', `<div data-pm-slice="1 1 []" class="informe-entry" data-entry-id="1">a:one</div>`)
  const ids = view.state.doc.content.content.map((node) => node.attrs.id)
  expect(new Set(ids).size).toBe(ids.length)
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
  const {container} = mountForm({tint: color({label: 'Tint', default: '#aabbcc'}), day: date({label: 'Day'})})
  expect(container.querySelector<HTMLInputElement>('input[type=color]')!.tabIndex).toBe(0)
  expect(container.querySelector('button[aria-label="Choose date: Day"]')).not.toBeNull()
})

test('the space people type after a new separator is not part of the value', () => {
  const view = mountFree([{key: '', value: ''}])
  placeCaret(view, 0)
  for (const character of 'name: Bob') type(view, character)
  expect(view.entries()).toEqual(['name|Bob'])
})

test('select all stays in a locked entry, and typing over all entries does nothing', () => {
  const {view, values} = mountForm({a: 'one', b: ''})
  placeCaret(view, 1)
  expect(press(view, 'a', {ctrlKey: true}).defaultPrevented).toBe(true)
  type(view, 'x')
  expect(values()).toEqual({a: 'one', b: 'x'})
  view.dispatch(view.state.tr.setSelection(new AllSelection(view.state.doc)))
  type(view, 'y')
  expect(values()).toEqual({a: 'one', b: 'x'})
})
