import { createElement } from 'react';
import { WorkflowSymbol } from '../../components/icons/WorkflowSymbol.ts';

const icons = {
  agents: 'agents',
  models: ['M2.5 4.5h11v3h-11zM2.5 9.5h11v3h-11z', 'M5 6h.1M5 11h.1'],
  dispatch: 'route',
  add: 'plus',
  link: 'connect',
  terminal: ['M3.5 3h9a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2h-9a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z', 'm4 6 2 2-2 2m4.5 0h3'],
  memory: ['M3 4.5a5 2.5 0 1 0 10 0a5 2.5 0 1 0-10 0', 'M3 4.5v7c0 1.4 2.2 2.5 5 2.5s5-1.1 5-2.5v-7M3 8c0 1.4 2.2 2.5 5 2.5s5-1.1 5-2.5'],
  shared: ['M3.2 5.5a2.3 2.3 0 1 0 4.6 0a2.3 2.3 0 1 0-4.6 0', 'M1.5 13c0-2.4 1.5-4 4-4s4 1.6 4 4M10 3.6a2.2 2.2 0 0 1 0 4.2m1 1.5c2 .2 3.1 1.6 3.1 3.7'],
  chevron: ['m6.5 4.5 3.5 3.5-3.5 3.5'],
} as const;

export function WorkbenchIcon({ name }: { name: keyof typeof icons }): JSX.Element {
  const glyph = icons[name];
  if (typeof glyph === 'string') return createElement(WorkflowSymbol, { name: glyph, className: 'workbench-icon' });
  return createElement('svg', {
    className: 'workbench-icon', 'aria-hidden': true, viewBox: '0 0 16 16', fill: 'none',
    stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round',
  }, glyph.map((d) => createElement('path', { key: d, d })));
}

export function ConnectionIllustration(): JSX.Element {
  return createElement('div', { className: 'workbench-illustration', 'aria-hidden': true },
    createElement('span', null, createElement(WorkbenchIcon, { name: 'terminal' })),
    createElement('i'),
    createElement('img', { src: './assets/brand/daxe.svg', alt: '', width: 42, height: 42 }),
    createElement('i'),
    createElement('span', null, createElement(WorkbenchIcon, { name: 'dispatch' })),
  );
}
