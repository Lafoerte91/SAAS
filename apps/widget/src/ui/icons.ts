// Значки виджета из макета «Строгий» (docs/design/widget-mockups.html): свои рисунки,
// не логотипы мессенджеров. Собираются через createElementNS из постоянных строк,
// без разметки строкой.

const SVG = 'http://www.w3.org/2000/svg';

type Shape = { tag: 'path' | 'circle'; attributes: Record<string, string> };

const stroke = { fill: 'none', stroke: 'currentColor', 'stroke-width': '2.2' };

const icons = {
  chat: {
    viewBox: '0 0 24 24',
    shapes: [
      {
        tag: 'path',
        attributes: {
          d: 'M12 4C7.03 4 3 7.36 3 11.5c0 1.97.92 3.76 2.42 5.1-.2 1.3-.85 2.5-1.82 3.4 2 .1 3.88-.55 5.2-1.62.99.27 2.06.42 3.2.42 4.97 0 9-3.36 9-7.5S16.97 4 12 4Z',
          fill: 'currentColor',
        },
      },
      ...['8.2', '12', '15.8'].map((cx): Shape => ({
        tag: 'circle',
        attributes: { cx, cy: '11.5', r: '1.25', class: 'dot' },
      })),
    ],
  },
  close: {
    viewBox: '0 0 24 24',
    shapes: [
      {
        tag: 'path',
        attributes: { d: 'M6 6l12 12M18 6L6 18', 'stroke-linecap': 'round', ...stroke },
      },
    ],
  },
  arrow: {
    viewBox: '0 0 24 24',
    shapes: [
      {
        tag: 'path',
        attributes: {
          d: 'M9 5l7 7-7 7',
          'stroke-linecap': 'round',
          'stroke-linejoin': 'round',
          ...stroke,
        },
      },
    ],
  },
  telegram: {
    viewBox: '0 0 32 32',
    shapes: [
      { tag: 'circle', attributes: { cx: '16', cy: '16', r: '16', fill: 'currentColor' } },
      {
        tag: 'path',
        attributes: {
          d: 'M7.2 15.6L23.6 9.1c.7-.27 1.35.3 1.16 1.02l-2.8 12.2c-.17.75-1 1.07-1.6.62l-4.3-3.2-2.2 2.1c-.34.33-.9.17-1-.3l-.62-3.6-4.9-1.55c-.62-.2-.66-1.06-.06-1.3Z',
          class: 'glyph',
        },
      },
    ],
  },
} satisfies Record<string, { viewBox: string; shapes: Shape[] }>;

export type IconName = keyof typeof icons;

export function createIcon(document: Document, name: IconName, className?: string): SVGElement {
  const icon = icons[name];
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', icon.viewBox);
  // Значок только украшает: подпись у кнопки, программы чтения с экрана его пропускают.
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  if (className !== undefined) {
    svg.setAttribute('class', className);
  }
  for (const shape of icon.shapes) {
    const element = document.createElementNS(SVG, shape.tag);
    for (const [attribute, value] of Object.entries(shape.attributes)) {
      element.setAttribute(attribute, value);
    }
    svg.append(element);
  }
  return svg;
}
