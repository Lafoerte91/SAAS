import { describe, expect, it } from 'vitest';
import { healthResponseSchema } from '../src/index.ts';

describe('healthResponseSchema', () => {
  it('принимает ответ { status: "ok" }', () => {
    expect(healthResponseSchema.parse({ status: 'ok' })).toEqual({ status: 'ok' });
  });

  it('отклоняет другой статус', () => {
    expect(healthResponseSchema.safeParse({ status: 'down' }).success).toBe(false);
  });

  it('отклоняет ответ без поля status', () => {
    expect(healthResponseSchema.safeParse({}).success).toBe(false);
  });
});
