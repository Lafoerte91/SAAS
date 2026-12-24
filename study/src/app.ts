import Fastify, { type FastifyInstance } from 'fastify';
import { loginSchema, registerSchema } from './schemas.ts';
import { checkPassword, hashPassword } from './password.ts';
import { createSession, findSessionUser, readSessionCookie } from './sessions.ts';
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

  return app;
}
