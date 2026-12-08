import { describe, expect, it } from 'vitest';
import { accentColors } from '../src/ui/colors.ts';

// Цвет кнопки попадает в стили, поэтому перед вставкой проверяется ещё раз (security TASK-022).

describe('accentColors', () => {
  it('только #RRGGBB: другое значение в стили не попадает', () => {
    for (const value of ['red', '#FFF', '#12345G', '#2563EB;}', 'url(x)', '#2563EB ', '']) {
      expect(accentColors(value)).toBeNull();
    }
  });

  it('цвет текста на кнопке подбирается под цвет кнопки', () => {
    expect(accentColors('#2563EB')).toEqual({ accent: '#2563EB', ink: '#FFFFFF' });
    expect(accentColors('#FFEE00')).toEqual({ accent: '#FFEE00', ink: '#0F172A' });
  });
});
