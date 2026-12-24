import Fastify, { type FastifyInstance } from 'fastify';
import { createSiteSchema, createVisitSchema, loginSchema, registerSchema } from './schemas.ts';
import { checkPassword, hashPassword } from './password.ts';
import { createSession, findSessionUser, readSessionCookie } from './sessions.ts';
import { originAllowedForDomain } from './origin.ts';
import { createVisit } from './visits.ts';
import { createSite, findSite, findSiteByKey, listSites } from './sites.ts';
import { addUserIfEmailFree, findUserByEmail, findUserById } from './users.ts';

export function buildApp(): FastifyInstance {
  const app = Fastify();
  app.get('/health', async() =>  { 
    return {status: 'ok'}
  })

  app.post('/auth/register', async (request, reply) => {
    const result = registerSchema.safeParse(request.body)
    if(!result.success) {
      return reply.status(400).send({error: 'validation_error'});
    }
    const passwordHash = await hashPassword(result.data.password);
    await addUserIfEmailFree(result.data.email, passwordHash);
    return { status: 'email_sent' };
  });

  app.post('/auth/login', async (request, reply) => {
    const result = loginSchema.safeParse(request.body)
    if(!result.success) {
      return reply.status(400).send({error: 'validation_error'});
    }
    const user = await findUserByEmail(result.data.email)
    const password = await checkPassword(user?.passwordHash, result.data.password)
    if(!user || !password) {
      return reply.status(401).send({error: 'invalid_credentials'});
    }
    const token = createSession(user.id)
    reply.header('Set-Cookie', `session=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=2592000`)
    return reply.status(200).send({ status: 'ok' });
  });

  // Кто сейчас вошёл (шаг 6): по cookie находим сессию, по сессии пользователя.
  app.get('/me', async (request, reply) => {
    const token = readSessionCookie(request.headers.cookie);
    const userId = findSessionUser(token);
    const user = userId === undefined ? undefined : await findUserById(userId);
    if (user === undefined) {
      return reply.status(401).send({ error: 'not_authenticated' });
    }
    return { email: user.email };
  });

  // Кто вошёл (шаг 8): номер пользователя из сессии или undefined. Хозяин сайта
  // берётся только отсюда, никогда из тела или адреса запроса.
  function currentUserId(cookieHeader: string | undefined): number | undefined {
    return findSessionUser(readSessionCookie(cookieHeader));
  }

  app.post('/sites', async (request, reply) => {
    const userId = currentUserId(request.headers.cookie);
    if (userId === undefined) {
      return reply.status(401).send({ error: 'not_authenticated' });
    }
    const result = createSiteSchema.safeParse(request.body);
    if (!result.success) {
      return reply.status(400).send({ error: 'validation_error' });
    }
    const site = await createSite(userId, result.data.domain);
    if (site === undefined) {
      return reply.status(409).send({ error: 'domain_taken' });
    }
    return reply.status(201).send(site);
  });

  app.get('/sites', async (request, reply) => {
    const userId = currentUserId(request.headers.cookie);
    if (userId === undefined) {
      return reply.status(401).send({ error: 'not_authenticated' });
    }
    return { sites: await listSites(userId) };
  });

  app.get('/sites/:siteId', async (request, reply) => {
    const userId = currentUserId(request.headers.cookie);
    if (userId === undefined) {
      return reply.status(401).send({ error: 'not_authenticated' });
    }
    const { siteId } = request.params as { siteId: string };
    // В адресе только цифры, иначе это точно не наш сайт.
    const site = /^[0-9]{1,9}$/.test(siteId) ? await findSite(userId, Number(siteId)) : undefined;
    if (site === undefined) {
      return reply.status(404).send({ error: 'not_found' });
    }
    return site;
  });

  // Публичный адрес виджета (шаг 9): визит при нажатии кнопки мессенджера. Сессии нет,
  // человек на чужом сайте не входил в кабинет. Порядок проверок: вид ключа и сайт по ключу
  // (одинаковый 404 для неверного вида и неизвестного ключа) -> Origin -> тело -> запись.
  app.post('/widget/:siteKey/visits', async (request, reply) => {
    const { siteKey } = request.params as { siteKey: string };
    const site = /^[A-Za-z0-9]{24}$/.test(siteKey) ? await findSiteByKey(siteKey) : undefined;
    if (site === undefined) {
      return reply.status(404).send({ error: 'not_found' });
    }
    const origin = request.headers.origin;
    if (!originAllowedForDomain(origin, site.domain)) {
      return reply.status(403).send({ error: 'forbidden_origin' });
    }
    const result = createVisitSchema.safeParse(request.body);
    if (!result.success) {
      return reply.status(400).send({ error: 'validation_error' });
    }
    const code = await createVisit(site.id, result.data);
    // Браузер отдаст ответ странице, только если Origin разрешён заголовком ниже.
    // Не «*», а ровно присланный Origin; Vary говорит кешам, что ответ зависит от него.
    reply.header('Access-Control-Allow-Origin', origin);
    reply.header('Vary', 'Origin');
    return reply.status(201).send({ code });
  });

  return app;
}
