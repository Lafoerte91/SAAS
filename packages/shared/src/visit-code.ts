import { z } from 'zod';

export const visitCodeSchema = z.string().regex(/^[A-Za-z0-9]{16}$/);

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

export function generateVisitCode(): string {
  let code = '';
  while (code.length < 16) {
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    for (const byte of bytes) {
      if (byte >= 248) continue;
      code += ALPHABET.charAt(byte % 62);
      if (code.length === 16) break;
    }
  }
  return code;
}
