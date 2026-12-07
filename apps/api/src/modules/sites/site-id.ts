import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { HttpError } from '../../http-error.ts';

// Номер сайта из адреса запроса (/api/sites/:siteId...). Не UUID: 404, как у чужого сайта:
// по ответу не отличить «такого сайта нет» от «адрес неверный».
const paramsSchema = z.object({ siteId: z.uuid() });

export function siteIdFromParams(request: FastifyRequest): string {
  const parsed = paramsSchema.safeParse(request.params);
  if (!parsed.success) {
    throw new HttpError(404, 'not_found');
  }
  return parsed.data.siteId.toLowerCase();
}
