import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConfigError, loadConfig } from '../src/config.ts';
import { closeOnSignals, ShutdownTimeoutError } from '../src/shutdown.ts';
import { productionEnv } from './helpers/production-env.ts';

// tester, TASK-034: выкладка на общий сервер за nginx, сверх deploy-files.test.ts.
// Docker, Caddy и nginx на машине разработки нет: compose проверяется подстановкой переменных
// по правилам Docker Compose (${VAR}, ${VAR:-по умолчанию}, ${VAR:?ошибка}, $$) и разбором
// по строкам, nginx-site — командой sed из инструкции (настоящей, если sed есть, и её
// повторением в коде), скрипты — проверкой синтаксиса sh -n (если sh есть) и чтением.

function repoPath(path: string): string {
  return fileURLToPath(new URL(`../../../${path}`, import.meta.url));
}

function readRepoFile(path: string): string {
  return readFileSync(repoPath(path), 'utf8').replace(/\r\n/g, '\n');
}

const compose = readRepoFile('docker-compose.prod.yml');
const caddyfile = readRepoFile('deploy/Caddyfile');
const nginxSite = readRepoFile('deploy/nginx-site.conf');
const guide = readRepoFile('docs/deploy.md');
const envExample = readRepoFile('.env.production.example');
const backup = readRepoFile('deploy/backup.sh');
const rotate = readRepoFile('deploy/rotate-logs.sh');

function code(text: string, comment = '#'): string {
  return text
    .split('\n')
    .filter((line) => !line.trimStart().startsWith(comment))
    .join('\n');
}

// ---------- подстановка переменных Docker Compose ----------

class InterpolationError extends Error {}

// ${VAR:-x} и ${VAR:?x}: «пусто или не задано»; ${VAR-x} и ${VAR?x}: только «не задано».
function interpolate(text: string, env: Record<string, string>): string {
  return text.replace(
    /\$\$|\$\{([A-Za-z_][A-Za-z0-9_]*)(?:(:?[-?])([^}]*))?\}/g,
    (whole, name: string | undefined, op: string | undefined, arg: string | undefined) => {
      if (whole === '$$') {
        return '$';
      }
      const value = env[name ?? ''];
      const missing = op?.startsWith(':')
        ? value === undefined || value === ''
        : value === undefined;
      if (op === undefined) {
        return value ?? '';
      }
      if (op.endsWith('-')) {
        return missing ? (arg ?? '') : (value ?? '');
      }
      if (missing) {
        throw new InterpolationError(`${name}: ${arg}`);
      }
      return value ?? '';
    },
  );
}

// Минимальный .env по образцу: все переменные образца, обязательные заполнены, прочие пустые.
function minimalEnv(change: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of envExample.split('\n')) {
    const match = /^([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line.trim());
    if (match?.[1] !== undefined) {
      env[match[1]] = match[2] ?? '';
    }
  }
  return {
    ...env,
    DOMAIN: 'svc.example.ru',
    POSTGRES_USER: 'postgres',
    POSTGRES_PASSWORD: 'a'.repeat(48),
    POSTGRES_DB: 'saas',
    SAAS_OWNER_PASSWORD: 'b'.repeat(48),
    SAAS_APP_PASSWORD: 'c'.repeat(48),
    BOT_TOKEN_ENCRYPTION_KEY: 'd'.repeat(64),
    ...change,
  };
}

// Раздел службы: от «  имя:» до следующей службы или ключа верхнего уровня.
function service(text: string, name: string): string {
  const lines = text.split('\n');
  const start = lines.indexOf(`  ${name}:`);
  if (start < 0) {
    throw new Error(`нет службы ${name}`);
  }
  let end = start + 1;
  while (end < lines.length && !/^( {2})?[^\s#]/.test(lines[end] ?? '')) {
    end += 1;
  }
  return code(lines.slice(start, end).join('\n'));
}

function valueOf(section: string, key: string): string | undefined {
  const match = new RegExp(`^\\s*-?\\s*${key}:\\s*(.+)$`, 'm').exec(section);
  return match?.[1]?.trim().replace(/^'(.*)'$/, '$1');
}

const ipToNumber = (ip: string) =>
  ip.split('.').reduce((total, part) => total * 256 + Number(part), 0);

function inCidr(ip: string, cidr: string): boolean {
  const [base = '', bits = '32'] = cidr.split('/');
  const size = 2 ** (32 - Number(bits));
  const start = ipToNumber(base);
  return ipToNumber(ip) >= start && ipToNumber(ip) < start + size && start % size === 0;
}

describe('tester-task-034: compose с минимальным .env из образца', () => {
  it('подстановка проходит без ошибок, ${...} остаётся только из $${...} в healthcheck', () => {
    const result = interpolate(compose, minimalEnv());
    const left = result.split('\n').filter((line) => line.includes('${'));

    expect(left).toHaveLength(1);
    expect(left[0]).toContain('pg_isready -U "${POSTGRES_USER}" -d "${POSTGRES_DB}"');
  });

  it('каждая переменная compose есть в .env.production.example', () => {
    const names = new Set(
      [...compose.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)/g)].map((match) => match[1]),
    );
    const documented = new Set(Object.keys(minimalEnv()));

    expect([...names].filter((name) => !documented.has(name ?? ''))).toEqual([]);
  });

  it('у proxy нет обязательных DOMAIN и ACME_EMAIL; без DOMAIN ошибку даёт только app', () => {
    const proxy = service(compose, 'proxy');
    expect(proxy).not.toMatch(/DOMAIN|ACME_EMAIL/);
    expect(compose).not.toMatch(/ACME_EMAIL/);

    const env = minimalEnv();
    delete env['DOMAIN'];
    expect(() => interpolate(compose, env)).toThrow(/DOMAIN/);
    expect(() => interpolate(service(compose, 'proxy'), env)).not.toThrow();
    expect(() => interpolate(service(compose, 'db'), env)).not.toThrow();
    expect(() => interpolate(service(compose, 'migrate'), env)).not.toThrow();
    expect(() => interpolate(service(compose, 'app'), env)).toThrow(/DOMAIN/);
  });

  it.each([
    'POSTGRES_PASSWORD',
    'SAAS_OWNER_PASSWORD',
    'SAAS_APP_PASSWORD',
    'BOT_TOKEN_ENCRYPTION_KEY',
  ])('пустой %s: compose не запускается (сообщение без значения)', (name) => {
    expect(() => interpolate(compose, minimalEnv({ [name]: '' }))).toThrow(new RegExp(name));
  });

  it('пароли из .env попадают только в адреса базы migrate и app и в окружение db', () => {
    const result = interpolate(compose, minimalEnv());

    expect(service(result, 'proxy')).not.toContain('b'.repeat(48));
    expect(service(result, 'proxy')).not.toContain('c'.repeat(48));
    expect(service(result, 'proxy')).not.toContain('d'.repeat(64));
    expect(service(result, 'migrate')).toContain(`saas_owner:${'b'.repeat(48)}@db:5432/saas`);
    expect(service(result, 'app')).toContain(`saas_app:${'c'.repeat(48)}@db:5432/saas`);
  });
});

// В-1 security TASK-034: app и migrate не под номером образа (1000) и не под root.
describe('tester-task-034: номер пользователя app и migrate', () => {
  function userOf(rendered: string, name: string): string {
    return valueOf(service(rendered, name), 'user') ?? '';
  }

  it.each(['app', 'migrate'])('%s: пустой SERVICE_UID даёт 61000:61000', (name) => {
    expect(userOf(interpolate(compose, minimalEnv()), name)).toBe('61000:61000');
  });

  it.each(['app', 'migrate'])('%s: SERVICE_UID=62345 даёт 62345:62345', (name) => {
    const rendered = interpolate(compose, minimalEnv({ SERVICE_UID: '62345' }));
    expect(userOf(rendered, name)).toBe('62345:62345');
  });

  it.each(['app', 'migrate'])('%s: ни номер, ни группа не 0 и не 1000', (name) => {
    const [uid, gid] = userOf(interpolate(compose, minimalEnv()), name).split(':');
    for (const value of [uid, gid]) {
      expect(value).toMatch(/^\d+$/);
      expect(['0', '1000']).not.toContain(value);
    }
  });

  it('в инструкции до запуска проверяется занятость номеров', () => {
    expect(guide).toMatch(/getent passwd 61000/);
    expect(guide).toMatch(/getent passwd 70/);
  });
});

describe('tester-task-034: порты служб', () => {
  const rendered = interpolate(compose, minimalEnv());

  it.each(['db', 'migrate', 'app'])('у %s нет ports и expose на хост', (name) => {
    const section = service(rendered, name);

    expect(section).not.toMatch(/^\s*ports:/m);
    expect(section).not.toMatch(/network_mode:\s*host/);
  });

  it('у proxy ровно одна публикация 127.0.0.1:8380:80, без 80/443/udp на внешнем адресе', () => {
    const section = service(rendered, 'proxy');
    const lines = section.split('\n');
    const start = lines.findIndex((line) => /^\s*ports:\s*$/.test(line));
    const ports: string[] = [];
    for (let index = start + 1; index < lines.length; index += 1) {
      const match = /^\s*-\s*['"]?([^'"]+)['"]?\s*$/.exec(lines[index] ?? '');
      if (match === null) {
        break;
      }
      ports.push(match[1] ?? '');
    }

    expect(ports).toEqual(['127.0.0.1:8380:80']);
    expect(section).not.toMatch(/['"\s:]443|\/udp|['"\s]80:80|0\.0\.0\.0/);
    expect(section).not.toMatch(/network_mode:\s*host/);
  });

  it('во всём файле нет публикаций кроме proxy и нет host-сети', () => {
    const portsBlocks = code(compose).match(/^\s*ports:\s*$/gm) ?? [];

    expect(portsBlocks).toHaveLength(1);
    expect(code(compose)).not.toMatch(/network_mode|privileged:\s*true/);
  });
});

describe('tester-task-034: подсеть через NETWORK_PREFIX', () => {
  it.each([
    ['не задан (пусто в .env)', '', '172.31.240'],
    ['172.31.240', '172.31.240', '172.31.240'],
    ['10.99.7', '10.99.7', '10.99.7'],
    ['192.168.201', '192.168.201', '192.168.201'],
    ['172.20.0', '172.20.0', '172.20.0'],
  ])(
    '%s: подсеть, диапазон, шлюз, адрес proxy, TRUST_PROXY и DOCKER_GATEWAY согласованы',
    (_l, prefix, expected) => {
      const rendered = interpolate(compose, minimalEnv({ NETWORK_PREFIX: prefix }));
      const networks = rendered.slice(rendered.indexOf('\nnetworks:'));
      const subnet = valueOf(networks, 'subnet') ?? '';
      const ipRange = valueOf(networks, 'ip_range') ?? '';
      const gateway = valueOf(networks, 'gateway') ?? '';
      const proxy = service(rendered, 'proxy');
      const proxyAddress = valueOf(proxy, 'ipv4_address') ?? '';
      const dockerGateway = valueOf(proxy, 'DOCKER_GATEWAY') ?? '';
      const trustProxy = valueOf(service(rendered, 'app'), 'TRUST_PROXY') ?? '';

      expect(subnet).toBe(`${expected}.0/24`);
      expect(ipRange).toBe(`${expected}.128/25`);
      expect(gateway).toBe(`${expected}.1`);
      expect(proxyAddress).toBe(`${expected}.10`);
      expect(trustProxy).toBe(proxyAddress);
      expect(dockerGateway).toBe(gateway);
      // Диапазон внутри подсети; шлюз и адрес proxy в подсети, но вне диапазона выдачи.
      expect(inCidr(ipRange.split('/')[0] ?? '', subnet)).toBe(true);
      expect(inCidr(gateway, subnet)).toBe(true);
      expect(inCidr(proxyAddress, subnet)).toBe(true);
      expect(inCidr(gateway, ipRange)).toBe(false);
      expect(inCidr(proxyAddress, ipRange)).toBe(false);
      expect(proxyAddress).not.toBe(gateway);
      if (expected !== '172.31.240') {
        expect(code(rendered)).not.toContain('172.31.240');
      }
    },
  );

  it('смена префикса меняет все шесть мест разом, жёстко прописанных адресов нет', () => {
    const occurrences = compose.match(/\$\{NETWORK_PREFIX:-172\.31\.240\}/g) ?? [];
    const hardcoded = code(compose).replace(/\$\{NETWORK_PREFIX:-172\.31\.240\}/g, '');

    expect(occurrences.length).toBeGreaterThanOrEqual(6);
    const addresses = hardcoded.match(/\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/g) ?? [];
    expect(addresses.filter((ip) => ip !== '127.0.0.1' && ip !== '0.0.0.0')).toEqual([]);
  });
});

describe('tester-task-034: deploy/Caddyfile', () => {
  const caddy = code(caddyfile);

  it('auto_https off, сайт только :80, без tls и доменов', () => {
    expect(caddy).toMatch(/^\s*auto_https off\s*$/m);
    const siteAddresses = caddy
      .split('\n')
      .filter((line) => /^\S.*\{\s*$/.test(line) && !/^\{/.test(line));
    expect(siteAddresses.map((line) => line.trim())).toEqual([':80 {']);
    expect(caddy).not.toMatch(/^\s*tls\b/m);
    expect(caddy).not.toMatch(/\{\$DOMAIN\}|\{\$ACME_EMAIL\}|acme/i);
  });

  it('trusted_proxies только шлюз /32, строгий разбор, без private_ranges', () => {
    const lines = caddy.match(/^\s*trusted_proxies\b.*$/gm) ?? [];

    expect(lines.map((line) => line.trim())).toEqual([
      'trusted_proxies static {$DOCKER_GATEWAY}/32',
    ]);
    expect(caddy).toMatch(/^\s*trusted_proxies_strict\s*$/m);
    expect(caddy).not.toMatch(/private_ranges|0\.0\.0\.0\/0|client_ip_headers/);
  });

  it('все ключи пределов {client_ip}, {remote_host} и {remote} не используются', () => {
    const keys = (caddy.match(/^\s*key\s+.*$/gm) ?? []).map((line) => line.trim());

    expect(keys.length).toBeGreaterThanOrEqual(2);
    expect(new Set(keys)).toEqual(new Set(['key {client_ip}']));
    expect(caddy).not.toMatch(/\{remote_host\}|\{remote\}|\{http\.request\.remote/);
  });

  it('header_up X-Forwarded-For {client_ip} внутри reverse_proxy app:3000', () => {
    const block = /reverse_proxy app:3000 \{\n([\s\S]*?)\n\t\t\}/.exec(caddy)?.[1] ?? '';

    expect(block.trim()).toBe('header_up X-Forwarded-For {client_ip}');
  });

  it('фильтр журнала удаляет X-Telegram-Bot-Api-Secret-Token в журнале default', () => {
    const block = /log default \{[\s\S]*?format filter \{([\s\S]*?)\}/.exec(caddy)?.[1] ?? '';

    expect(block).toMatch(/^\s*request>headers>X-Telegram-Bot-Api-Secret-Token delete\s*$/m);
  });

  it('прежние пределы: тело 1MB, 300 и 1200 в минуту, вебхуки исключены в обеих зонах', () => {
    expect(caddy).toMatch(/max_size 1MB/);
    const zones = [...caddy.matchAll(/zone (\w+) \{([\s\S]*?)\n\t\t\t\}/g)];
    expect(zones.map((zone) => zone[1]).sort()).toEqual(['all_per_ip', 'api_per_ip']);
    for (const zone of zones) {
      expect(zone[2]).toMatch(/not path \/api\/webhooks\/\*/);
      expect(zone[2]).toMatch(/window 1m/);
    }
    expect(caddy).toMatch(/events 300/);
    expect(caddy).toMatch(/events 1200/);
  });

  it('фигурные скобки сбалансированы', () => {
    const withoutPlaceholders = caddy.replace(/\{[$a-z_.]*[A-Za-z_]+\}/g, '');
    const open = (withoutPlaceholders.match(/\{/g) ?? []).length;
    const close = (withoutPlaceholders.match(/\}/g) ?? []).length;

    expect(open).toBe(close);
  });
});

describe('tester-task-034: deploy/nginx-site.conf и подстановка домена', () => {
  const sedLine =
    /^sed '(s\/[^']+)' \/opt\/saas\/deploy\/nginx-site\.conf > \/etc\/nginx\/sites-available\/saas$/m.exec(
      guide,
    );

  it('в инструкции одна команда sed, заменяет только ${DOMAIN}', () => {
    expect(sedLine?.[1]).toBe('s/${DOMAIN}/ДОМЕН/g');
  });

  function render(domain: string): string {
    return nginxSite.split('${DOMAIN}').join(domain);
  }

  it('после подстановки нет ${...}, ДОМЕН и плейсхолдеров; переменные nginx на месте', () => {
    const site = render('svc.example.ru');

    expect(site).not.toMatch(/\$\{|ДОМЕН|<домен>|example\.com/);
    expect(site).toContain('server_name svc.example.ru;');
    expect(site).toContain('/etc/letsencrypt/live/svc.example.ru/fullchain.pem');
    expect(site).toContain('return 301 https://$host$request_uri;');
    expect(site).toContain('proxy_set_header X-Forwarded-For $remote_addr;');
  });

  it('настоящий sed (если есть на машине) даёт тот же файл', () => {
    const probe = spawnSync('sed', ['--version'], { encoding: 'utf8' });
    if (probe.error !== undefined) {
      return;
    }
    // Программа sed передаётся через переменную окружения: на Windows среда
    // MSYS разворачивает фигурные скобки в аргументах команды, а в
    // переменных окружения нет. На Linux поведение то же, что у команды
    // из docs/deploy.md, раздел 11.
    const result = spawnSync('sh', ['-c', 'sed "$SED_PROGRAM" "$SITE_FILE"'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        SED_PROGRAM: 's/${DOMAIN}/svc.example.ru/g',
        SITE_FILE: repoPath('deploy/nginx-site.conf'),
      },
    });

    expect(result.status).toBe(0);
    expect(result.stdout.replace(/\r\n/g, '\n')).toBe(render('svc.example.ru'));
  });

  it('каждая строка настроек заканчивается на ; { или }, скобки сбалансированы', () => {
    const lines = code(render('svc.example.ru'))
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '');

    for (const line of lines) {
      expect(line).toMatch(/[;{}]$/);
    }
    const text = lines.join('\n');
    expect((text.match(/\{/g) ?? []).length).toBe((text.match(/\}/g) ?? []).length);
  });

  const site = code(nginxSite);

  it('X-Forwarded-For только $remote_addr, без $proxy_add_x_forwarded_for и $http_x_forwarded_for', () => {
    expect(site).not.toMatch(
      /\$proxy_add_x_forwarded_for|\$http_x_forwarded_for|real_ip_header|set_real_ip_from/,
    );
    expect(site.match(/proxy_set_header X-Forwarded-For .*/g)).toEqual([
      'proxy_set_header X-Forwarded-For $remote_addr;',
    ]);
  });

  it('client_max_body_size 1000000, server_tokens off в обоих server, нет default_server', () => {
    expect(site.match(/client_max_body_size\s+\S+;/g)).toEqual(['client_max_body_size 1000000;']);
    expect(site.match(/server_tokens off;/g)).toHaveLength(2);
    expect(site).not.toMatch(/default_server|server_name\s+_;/);
  });

  it('listen только 80 и 443 ssl; proxy_pass только на 127.0.0.1:8380, как в compose', () => {
    expect(site.match(/listen\s+[^;]+;/g)).toEqual(['listen 80;', 'listen 443 ssl;']);
    expect(site.match(/proxy_pass\s+[^;]+;/g)).toEqual(['proxy_pass http://127.0.0.1:8380;']);
    expect(compose).toContain("'127.0.0.1:8380:80'");
  });

  it('не правит общие настройки nginx: ни http-уровня, ни include чужих файлов кроме certbot', () => {
    expect(site).not.toMatch(/^\s*(http|upstream|limit_req_zone|map)\b/m);
    const includes = site.match(/include\s+[^;]+;/g) ?? [];
    expect(includes).toEqual(['include /etc/letsencrypt/options-ssl-nginx.conf;']);
  });
});

describe('tester-task-034: скрипты backup.sh и rotate-logs.sh', () => {
  const sh = spawnSync('sh', ['-c', 'exit 0']);
  const hasSh = sh.error === undefined && sh.status === 0;

  it.each(['deploy/backup.sh', 'deploy/rotate-logs.sh'])(
    '%s: синтаксис sh -n (если sh есть)',
    (path) => {
      if (!hasSh) {
        return;
      }
      const result = spawnSync('sh', ['-n', repoPath(path)], { encoding: 'utf8' });

      expect(result.status, result.stderr).toBe(0);
    },
  );

  it.each([
    ['backup.sh', backup],
    ['rotate-logs.sh', rotate],
  ])('%s: #!/bin/sh, set -eu, конвейеров нет (pipefail не нужен)', (_l, script) => {
    const lines = code(script)
      .split('\n')
      .filter((line) => line.trim() !== '');

    expect(script.startsWith('#!/bin/sh\n')).toBe(true);
    expect(lines).toContain('set -eu');
    // Без конвейеров set -e ловит сбой любой команды; «|» только внутри кавычек нет вовсе.
    expect(code(script).replace(/'[^']*'/g, '')).not.toMatch(/[^|]\|[^|]/);
  });

  it.each([
    ['backup.sh', backup],
    ['rotate-logs.sh', rotate],
  ])('%s: нет rm -rf, prune, down, -v, restart чужих служб', (_l, script) => {
    const body = code(script);

    expect(body).not.toMatch(/rm\s+-[a-z]*r/);
    expect(body).not.toMatch(/\bprune\b|\bdown\b|\s-v\b|systemctl|service\s|kill/);
  });

  it('backup.sh: 14 дней, umask 077, chmod 700, удаление только своих файлов', () => {
    const body = code(backup);

    expect(body).toMatch(/KEEP_DAYS=\$\{KEEP_DAYS:-14\}/);
    expect(body).toMatch(/^umask 077$/m);
    expect(body).toMatch(/^chmod 700 "\$BACKUP_DIR"$/m);
    expect(body.match(/\brm\s+[^\n]*/g)).toEqual(['rm -f "$FILE.part"\' EXIT']);
    expect(body).toMatch(
      /find "\$BACKUP_DIR" -name 'saas-\*\.dump' -mtime \+"\$KEEP_DAYS" -delete/,
    );
  });

  it('rotate-logs.sh: только app и proxy, без зависимостей и пересборки', () => {
    const body = code(rotate);

    expect(body).toMatch(
      /^docker compose -f docker-compose\.prod\.yml up -d --no-deps --force-recreate app proxy$/m,
    );
    expect(body).not.toMatch(/--build|\bdb\b|\bmigrate\b/);
  });

  it('расписание 1-го и 15-го: журналу не больше 17 дней (меньше 30)', () => {
    const cron = /^#?\s*40 4 1,15 \* \* sh \/opt\/saas\/deploy\/rotate-logs\.sh/m;
    expect(rotate).toMatch(cron);
    expect(guide).toMatch(/40 4 1,15 \* \* sh \/opt\/saas\/deploy\/rotate-logs\.sh/);

    let longest = 0;
    let last = Date.UTC(2026, 0, 1);
    for (let month = 0; month < 24; month += 1) {
      for (const day of [1, 15]) {
        const at = Date.UTC(2026, month, day);
        longest = Math.max(longest, (at - last) / 86_400_000);
        last = at;
      }
    }
    expect(longest).toBe(17);
    expect(longest).toBeLessThan(30);
  });
});

describe('tester-task-034: NODE_ENV', () => {
  it.each(['development', 'test'])('%j: принимается', (value) => {
    expect(loadConfig({ NODE_ENV: value }).production).toBe(false);
  });

  it('production с полным набором: боевой режим', () => {
    expect(loadConfig(productionEnv).production).toBe(true);
  });

  it('пустая строка: как не задано, режим разработки', () => {
    expect(loadConfig({ NODE_ENV: '' }).production).toBe(false);
  });

  it.each([
    'Production',
    'PRODUCTION',
    ' production',
    'production ',
    'prod',
    'staging-secret-t034',
    'Development',
    'TEST',
    '   ',
  ])('%j: отказ запуска с именем NODE_ENV, значения в тексте нет', (value) => {
    let text = '';
    try {
      loadConfig({ ...productionEnv, NODE_ENV: value });
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      text = error instanceof Error ? error.message : '';
    }

    expect(text).toContain('NODE_ENV');
    expect(text).not.toContain('staging-secret-t034');
  });
});

describe('tester-task-034: shutdown, сочетания сигналов и сбоев', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function setup(close: () => Promise<unknown>, timeoutMs = 1_000) {
    const signals = new EventEmitter();
    const exits: number[] = [];
    const errors: unknown[] = [];
    let closes = 0;
    closeOnSignals(
      {
        close: () => {
          closes += 1;
          return close();
        },
      },
      {
        signals,
        exit: (codeValue) => exits.push(codeValue),
        onError: (error) => errors.push(error),
        timeoutMs,
      },
    );
    return { signals, exits, errors, closes: () => closes };
  }

  it('SIGINT после SIGTERM: второе закрытие не начинается, выход один', async () => {
    let resolve: () => void = () => undefined;
    const s = setup(() => new Promise<void>((done) => (resolve = done)));

    s.signals.emit('SIGTERM');
    s.signals.emit('SIGINT');
    resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(s.closes()).toBe(1);
    expect(s.exits).toEqual([0]);
  });

  it('предел сработал, потом закрытие отклонилось: onError и выход ровно по одному разу', async () => {
    vi.useFakeTimers();
    let reject: (error: unknown) => void = () => undefined;
    const s = setup(() => new Promise<void>((_ok, fail) => (reject = fail)), 500);

    s.signals.emit('SIGTERM');
    await vi.advanceTimersByTimeAsync(500);
    reject(new Error('поздний сбой'));
    await vi.advanceTimersByTimeAsync(10);

    expect(s.exits).toEqual([1]);
    expect(s.errors).toHaveLength(1);
    expect(s.errors[0]).toBeInstanceOf(ShutdownTimeoutError);
  });

  it('предел сработал, потом закрытие успело: второго выхода нет', async () => {
    vi.useFakeTimers();
    let resolve: () => void = () => undefined;
    const s = setup(() => new Promise<void>((done) => (resolve = done)), 500);

    s.signals.emit('SIGINT');
    await vi.advanceTimersByTimeAsync(499);
    expect(s.exits).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    resolve();
    await vi.advanceTimersByTimeAsync(10);

    expect(s.exits).toEqual([1]);
  });

  it('закрытие отклонилось с undefined: это сбой, выход 1, onError(undefined)', async () => {
    const s = setup(() => Promise.reject(undefined));

    s.signals.emit('SIGTERM');
    await new Promise((done) => setTimeout(done, 0));

    expect(s.exits).toEqual([1]);
    expect(s.errors).toEqual([undefined]);
  });

  it('успешное закрытие снимает таймер: после предела ничего не происходит', async () => {
    vi.useFakeTimers();
    const s = setup(() => Promise.resolve(), 500);

    s.signals.emit('SIGTERM');
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1_000);

    expect(s.exits).toEqual([0]);
    expect(s.errors).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('повторный SIGTERM не перехвачен (once): обработчиков SIGTERM не осталось', () => {
    const s = setup(() => new Promise<void>(() => undefined));

    s.signals.emit('SIGTERM');

    expect(s.signals.listenerCount('SIGTERM')).toBe(0);
    expect(s.closes()).toBe(1);
  });
});

describe('tester-task-034: docs/deploy.md', () => {
  const headings = [...guide.matchAll(/^## (\d+)\. /gm)].map((match) => Number(match[1]));

  it('разделы 1..16 по порядку', () => {
    expect(headings).toEqual(Array.from({ length: 16 }, (_v, index) => index + 1));
  });

  it.each([4, 7, 10, 11, 13, 15, 16])(
    'раздел %i существует, ссылки на разделы ведут в существующие',
    (number) => {
      expect(headings).toContain(number);
      const referenced = [...guide.matchAll(/раздел[а-я]*\s+(\d+)/g)].map((match) =>
        Number(match[1]),
      );
      for (const ref of referenced) {
        expect(headings).toContain(ref);
      }
    },
  );

  it('в каждом списке шаги нумерованы подряд с 1', () => {
    let previous = 0;
    for (const line of guide.split('\n')) {
      if (/^#{2,}\s/.test(line)) {
        previous = 0;
        continue;
      }
      const match = /^(\d+)\. /.exec(line);
      if (match !== null) {
        const number = Number(match[1]);
        expect([1, previous + 1], line).toContain(number);
        previous = number;
      }
    }
  });

  it('нет restart/stop/kill служб, перезагрузки, обновления системы и правок брандмауэра', () => {
    const commands = guide
      .split('\n')
      .filter((line) => !/не используются|не меняются|не обновляется/.test(line));
    const text = commands.join('\n');

    expect(text).not.toMatch(/systemctl\s+(restart|stop|disable|kill)\b/);
    expect(text).not.toMatch(/\bservice\s+\S+\s+(restart|stop)\b/);
    expect(text).not.toMatch(
      /\breboot\b|shutdown -r|apt(-get)?\s+(-y\s+)?(upgrade|full-upgrade|dist-upgrade)\b/,
    );
    expect(text).not.toMatch(/\bufw\s+(allow|deny|enable|disable|delete)|iptables\s+-[AIDF]/);
    expect(text).not.toMatch(/docker\s+system\s+prune|docker\s+volume\s+prune/);
  });

  it('nginx перечитывается только после nginx -t', () => {
    const reloads = guide.split('\n').filter((line) => /systemctl reload nginx/.test(line));
    for (const line of reloads) {
      expect(line, line).toMatch(
        /nginx -t && systemctl reload nginx|--deploy-hook 'systemctl reload nginx'|`systemctl reload nginx`/,
      );
    }
  });
});

describe('tester-task-034: открытый репозиторий', () => {
  const files = [
    'docker-compose.prod.yml',
    '.env.production.example',
    'deploy/Caddyfile',
    'deploy/nginx-site.conf',
    'deploy/backup.sh',
    'deploy/rotate-logs.sh',
    'docs/deploy.md',
    'docs/board/TASK-034.md',
  ].filter((path) => existsSync(repoPath(path)));

  // Служебные диапазоны: локальные, частные, документационные, маски.
  const allowed = [
    '127.0.0.0/8',
    '10.0.0.0/8',
    '172.16.0.0/12',
    '192.168.0.0/16',
    '203.0.113.0/24',
    '198.51.100.0/24',
    '192.0.2.0/24',
    '0.0.0.0/32',
  ];

  it.each(files)('%s: IP-адреса только служебные', (path) => {
    const found = readRepoFile(path).match(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g) ?? [];

    const foreign = found.filter((ip) => !allowed.some((cidr) => inCidr(ip, cidr)));
    expect(foreign).toEqual([]);
  });

  it.each(files)('%s: домены только примеры и известные службы', (path) => {
    const domains =
      readRepoFile(path).match(
        /\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:ru|com|org|net|io|рф|online|site|pro|app|dev)\b/g,
      ) ?? [];
    const known =
      /(^|\.)example\.(ru|com|org)$|(^|\.)docker\.com$|^containerd\.io$|(^|\.)unisender\.ru$|^nginx\.org$|(^|\.)letsencrypt\.org$|(^|\.)telegram\.org$|^github\.com$|(^|\.)ubuntu\.com$|(^|\.)certbot\.eff\.org$|(^|\.)caddyserver\.com$/;

    expect(domains.filter((domain) => !known.test(domain))).toEqual([]);
  });
});
