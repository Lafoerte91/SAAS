import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { buildApp } from '../src/app.ts';

// app.inject приходит как будто с адреса 127.0.0.1.
const PROXY_ADDRESS = '127.0.0.1';
const SPOOFED_CLIENT = '203.0.113.7';

const ipResponseSchema = z.object({ ip: z.string() });

describe('trustProxy', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
  });

  async function clientIp(instance: FastifyInstance): Promise<string> {
    instance.get('/ip', async (request) => ({ ip: request.ip }));
    const response = await instance.inject({
      method: 'GET',
      url: '/ip',
      headers: { 'x-forwarded-for': SPOOFED_CLIENT },
    });
    return ipResponseSchema.parse(response.json()).ip;
  }

  it('по умолчанию выключен: X-Forwarded-For не принимается', async () => {
    app = buildApp();

    expect(await clientIp(app)).toBe(PROXY_ADDRESS);
  });

  it('пустой список прокси: выключен', async () => {
    app = buildApp({ trustProxy: [] });

    expect(await clientIp(app)).toBe(PROXY_ADDRESS);
  });

  it('запрос от прокси из списка: адрес клиента берётся из X-Forwarded-For', async () => {
    app = buildApp({ trustProxy: [PROXY_ADDRESS] });

    expect(await clientIp(app)).toBe(SPOOFED_CLIENT);
  });

  it('запрос не от прокси из списка: X-Forwarded-For не принимается', async () => {
    app = buildApp({ trustProxy: ['10.0.0.1'] });

    expect(await clientIp(app)).toBe(PROXY_ADDRESS);
  });
});

describe('tester: trustProxy с подсетями, IPv6 и цепочкой прокси', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
  });

  // remoteAddress: с какого адреса пришёл запрос (адрес прокси или клиента).
  async function clientIpFrom(
    instance: FastifyInstance,
    remoteAddress: string,
    forwardedFor: string,
  ): Promise<string> {
    instance.get('/ip', async (request) => ({ ip: request.ip }));
    const response = await instance.inject({
      method: 'GET',
      url: '/ip',
      remoteAddress,
      headers: { 'x-forwarded-for': forwardedFor },
    });
    return ipResponseSchema.parse(response.json()).ip;
  }

  it('подсеть IPv4: запрос от адреса внутри подсети доверяется', async () => {
    app = buildApp({ trustProxy: ['10.0.0.0/8'] });

    expect(await clientIpFrom(app, '10.1.2.3', SPOOFED_CLIENT)).toBe(SPOOFED_CLIENT);
  });

  it('подсеть IPv4: запрос от адреса вне подсети не доверяется', async () => {
    app = buildApp({ trustProxy: ['10.0.0.0/8'] });

    expect(await clientIpFrom(app, '11.0.0.1', SPOOFED_CLIENT)).toBe('11.0.0.1');
  });

  it('адрес IPv6: запрос от прокси ::1 доверяется', async () => {
    app = buildApp({ trustProxy: ['::1'] });

    expect(await clientIpFrom(app, '::1', SPOOFED_CLIENT)).toBe(SPOOFED_CLIENT);
  });

  it('подсеть IPv6: адрес внутри доверяется, снаружи нет', async () => {
    // Было fd00::/8; по правилу Н-2 подсеть IPv6 не шире /32.
    app = buildApp({ trustProxy: ['fd00::/32'] });
    expect(await clientIpFrom(app, 'fd00:0:12::5', SPOOFED_CLIENT)).toBe(SPOOFED_CLIENT);
    await app.close();

    app = buildApp({ trustProxy: ['fd00::/32'] });
    expect(await clientIpFrom(app, '2001:db8::5', SPOOFED_CLIENT)).toBe('2001:db8::5');
  });

  it('tester: подсеть fd00::/32: адрес fd12::5 за границей префикса не доверяется', async () => {
    // fd12::5 = fd12:0000::5, первые 32 бита fd12:0000, а у подсети fd00:0000.
    app = buildApp({ trustProxy: ['fd00::/32'] });

    expect(await clientIpFrom(app, 'fd12::5', SPOOFED_CLIENT)).toBe('fd12::5');
  });

  it('tester: подсеть fd00::/32: последний адрес подсети ещё доверяется', async () => {
    app = buildApp({ trustProxy: ['fd00::/32'] });

    expect(await clientIpFrom(app, 'fd00:0:ffff:ffff:ffff:ffff:ffff:ffff', SPOOFED_CLIENT)).toBe(
      SPOOFED_CLIENT,
    );
  });

  it('tester: подсеть fd00::/32: первый адрес за подсетью fd00:1:: не доверяется', async () => {
    app = buildApp({ trustProxy: ['fd00::/32'] });

    expect(await clientIpFrom(app, 'fd00:1::', SPOOFED_CLIENT)).toBe('fd00:1::');
  });

  it('клиент подделал X-Forwarded-For, прокси дописал настоящий адрес: берётся настоящий', async () => {
    app = buildApp({ trustProxy: ['10.0.0.1'] });

    // Клиент прислал «1.2.3.4», прокси 10.0.0.1 дописал его реальный адрес 198.51.100.9.
    expect(await clientIpFrom(app, '10.0.0.1', '1.2.3.4, 198.51.100.9')).toBe('198.51.100.9');
  });

  it('запрос напрямую от недоверенного адреса: X-Forwarded-For не принимается', async () => {
    app = buildApp({ trustProxy: ['10.0.0.1'] });

    expect(await clientIpFrom(app, '198.51.100.9', SPOOFED_CLIENT)).toBe('198.51.100.9');
  });
});
