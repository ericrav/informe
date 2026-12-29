import {
  Informe,
  checkbox,
  choice,
  choices,
  color,
  date,
  input,
  inputFor,
  items,
  widgetInput,
  type InformeFieldValue,
  type InputWidgetContext,
} from 'informe';
import { createRoot } from 'react-dom/client';

/** A React component as a widget. Informe itself doesn't know about React. */
function reactWidget(
  render: (props: { value: number; readOnly: boolean; ctx: InputWidgetContext }) => React.ReactNode,
) {
  return (ctx: InputWidgetContext) => {
    const element = document.createElement('span');
    const root = createRoot(element);
    ctx.onUpdate((_, { value, readOnly }) => {
      root.render(render({ value: typeof value === 'number' ? value : 0, readOnly, ctx }));
    });
    // React can't unmount a root while it renders, and an editor may be destroyed then.
    ctx.onDestroy(() => queueMicrotask(() => root.unmount()));
    return element;
  };
}

const saved: Record<string, unknown> = {
  title: 'Weekend forecast',
  summary: 'Rain on Saturday.\nSun on Sunday.',
  published: '2026-03-14',
  accent: '#3366cc',
  section: 'weather',
  tags: ['local'],
  featured: true,
  zoom: 4,
  limit: null,
  points: [{ type: 'label', label: 'High tide', value: 12.5 }],
  settings: { unit: 'metric', layers: { rain: true } },
};

const form = new Informe(
  {
    title: input({ label: 'Title', description: 'Up to 60 characters', maxLength: 60 }),
    summary: input({ label: 'Summary', multiline: true, placeholder: 'A sentence or two' }),
    published: date({ label: 'Published' }),
    accent: color({ label: 'Accent color' }),
    section: choice({ label: 'Section', options: ['weather', 'sports', 'food'] }),
    tags: choices({ label: 'Tags', options: ['local', 'breaking', 'analysis'] }),
    featured: checkbox({ label: 'Featured', text: 'Show on the front page' }),
    zoom: widgetInput<number>({
      label: 'Zoom',
      type: 'number',
      widget: reactWidget(({ value, readOnly, ctx }) => (
        <label className="zoom">
          <input
            type="range"
            min={1}
            max={12}
            value={value}
            disabled={readOnly}
            aria-label={ctx.label}
            onChange={(event) => ctx.setValue(Number(event.target.value), { group: true })}
          />
          {value}
        </label>
      )),
    }),
    limit: inputFor(null, { label: 'Limit', placeholder: 'Not set' }),
    points: items({ label: 'Points', itemLabel: 'point' }),
    settings: inputFor(saved.settings, { label: 'Settings' }),
  },
  {
    ariaLabel: 'Story',
    className: 'demo-form',
    addLabel: '+ Add field',
    unknown: { type: 'any' },
    describeUnknown: (_key, value) => inputFor(value),
  },
);

const output = document.querySelector<HTMLPreElement>('#form-output')!;

function render(): void {
  const values = Object.fromEntries(form);
  const edited = Object.keys(saved).filter(
    (key) => JSON.stringify(values[key]) !== JSON.stringify(saved[key]),
  );
  form.setMarkers(
    Object.fromEntries(edited.map((key) => [key, [{ name: 'edited', label: 'Edited' }]])),
  );
  output.textContent = JSON.stringify({ values, lines: form.lines() }, null, 2);
}

const start = [
  { key: 'title', value: 'An earlier title' },
  ...Object.entries(saved).map(([key, value]) => ({ key, value: value as InformeFieldValue })),
  { key: 'zoom', value: 9, disabled: true },
];

form.setLines(start);
form.mount(document.querySelector<HTMLElement>('#form')!);
form.addEventListener('input', render);
render();
Object.assign(window, { form });

document.querySelector('#form-discard')?.addEventListener('click', () => {
  form.setLines(start);
  render();
});
document.querySelector<HTMLInputElement>('#form-read-only')?.addEventListener('change', (event) => {
  form.setOptions({ readOnly: (event.target as HTMLInputElement).checked });
});
