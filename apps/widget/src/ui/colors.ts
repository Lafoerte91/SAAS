// Цвет кнопки из настроек и цвет текста на нём.
// Цвет вставляется в стили, поэтому проверяется ещё раз здесь, хотя схема настроек
// его уже проверила (security TASK-022): в стили попадает только #RRGGBB.

import { colorPattern } from '../validate.ts';

const WHITE = '#FFFFFF';
const DARK = '#0F172A';

export function accentColors(value: string): { accent: string; ink: string } | null {
  if (!colorPattern.test(value)) {
    return null;
  }
  // Белый или тёмный текст: какой контрастнее на этом цвете (формула WCAG, как в макете
  // docs/design/widget-mockups.html).
  const own = luminance(value);
  const onWhite = contrast(own, luminance(WHITE));
  const onDark = contrast(own, luminance(DARK));
  return { accent: value, ink: onWhite >= onDark ? WHITE : DARK };
}

function luminance(hex: string): number {
  const [red = 0, green = 0, blue = 0] = [1, 3, 5].map((start) => {
    const channel = parseInt(hex.slice(start, start + 2), 16) / 255;
    return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

function contrast(first: number, second: number): number {
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
}
