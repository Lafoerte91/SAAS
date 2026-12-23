import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// TASK-034: выкладка на общий сервер, где уже работает nginx. Файлы выкладки проверяются
// чтением: Docker, Caddy и nginx на машине разработки не запускаются (живая проверка —
// по шагам docs/deploy.md на сервере).
//
// Путь адреса посетителя: nginx (первый узел, ставит X-Forwarded-For = адрес соединения)
// → Caddy (верит заголовку только от шлюза сети Docker, через него приходит nginx)
// → app (верит заголовку только от адреса Caddy, TRUST_PROXY).

function repoPath(path: string): string {
  return fileURLToPath(new URL(`../../../${path}`, import.meta.url));
}

// На Windows git может выдать файлы с CRLF: переводы строк приводятся к LF.
function readRepoFile(path: string): string {
  return readFileSync(repoPath(path), 'utf8').replace(/\r\n/g, '\n');
}

const compose = readRepoFile('docker-compose.prod.yml');
const caddyfile = readRepoFile('deploy/Caddyfile');
const nginxSitePath = 'deploy/nginx-site.conf';
const nginxSite = existsSync(repoPath(nginxSitePath)) ? readRepoFile(nginxSitePath) : '';
const deployGuide = readRepoFile('docs/deploy.md');
const backupScript = readRepoFile('deploy/backup.sh');
const envExample = readRepoFile('.env.production.example');

// Строки без комментариев: проверяем настройки, а не пояснения к ним.
function withoutComments(text: string): string {
  return text
    .split('\n')
    .filter((line) => !/^\s*#/.test(line))
    .join('\n');
}

// Раздел службы в compose: от строки «  имя:» до следующего ключа того же или верхнего уровня.
function serviceSection(name: string): string {
  const lines = compose.split('\n');
  const start = lines.indexOf(`  ${name}:`);
  if (start < 0) {
    throw new Error(`служба ${name} не найдена в docker-compose.prod.yml`);
  }
  let end = start + 1;
  while (end < lines.length && !/^( {2})?[^\s#]/.test(lines[end] ?? '')) {
    end += 1;
  }
  return withoutComments(lines.slice(start, end).join('\n'));
}

// Все записи публикации портов в compose: строки «- '...'» под ключом ports.
function publishedPorts(): string[] {
  const lines = withoutComments(compose).split('\n');
  const result: string[] = [];
  lines.forEach((line, index) => {
    const match = /^(\s*)ports:\s*$/.exec(line);
    if (match === null) {
      return;
    }
    const indent = (match[1] ?? '').length;
    for (const next of lines.slice(index + 1)) {
      const item = /^(\s*)-\s*['"]?([^'"]+)['"]?\s*$/.exec(next);
      if (item === null || (item[1] ?? '').length <= indent) {
        break;
      }
      result.push(item[2] ?? '');
    }
  });
  return result;
}

// Размер в записи nginx (число байт, k или m) → байты.
function nginxSizeBytes(value: string): number {
  const match = /^(\d+)([kKmM]?)$/.exec(value);
  if (match === null) {
    throw new Error(`непонятный размер nginx: ${value}`);
  }
  const units: Record<string, number> = { '': 1, k: 1024, m: 1024 * 1024 };
  return Number(match[1]) * (units[(match[2] ?? '').toLowerCase()] ?? Number.NaN);
}

describe('docker-compose.prod.yml на общем сервере', () => {
  it('порт публикует только proxy и только на 127.0.0.1 (Docker обходит правила ufw)', () => {
    const ports = publishedPorts();

    expect(ports).toEqual(['127.0.0.1:8380:80']);
    expect(serviceSection('proxy')).toContain("'127.0.0.1:8380:80'");
    for (const name of ['db', 'migrate', 'app']) {
      expect(serviceSection(name)).not.toMatch(/^\s*ports:/m);
    }
  });

  it('proxy больше не слушает 80 и 443 и не получает сертификат', () => {
    const proxy = serviceSection('proxy');

    expect(proxy).not.toMatch(/'80:80'|443/);
    expect(proxy).not.toContain('DOMAIN');
    expect(compose).not.toContain('ACME_EMAIL');
  });

  it('подсеть сети задаётся одной настройкой NETWORK_PREFIX', () => {
    const settings = withoutComments(compose);
    const prefix = '${NETWORK_PREFIX:-172.31.240}';

    expect(settings).toContain(`subnet: ${prefix}.0/24`);
    // Н-3 TASK-026: обычные контейнеры берут адреса из верхней половины, .10 остаётся за proxy.
    expect(settings).toContain(`ip_range: ${prefix}.128/25`);
    // Шлюз сети закреплён: с этого адреса Caddy видит запросы nginx.
    expect(settings).toContain(`gateway: ${prefix}.1`);
    expect(serviceSection('proxy')).toContain(`ipv4_address: ${prefix}.10`);
    expect(serviceSection('proxy')).toContain(`DOCKER_GATEWAY: ${prefix}.1`);
    expect(serviceSection('app')).toContain(`TRUST_PROXY: ${prefix}.10`);
    // Нигде нет адреса подсети в обход настройки.
    expect(settings.split('172.31.240').length - 1).toBe(settings.split(prefix).length - 1);
  });

  it('app по-прежнему верит заголовку только от proxy и строит адреса из DOMAIN', () => {
    const app = serviceSection('app');

    expect(app).toMatch(/TRUST_PROXY: \S+\.10$/m);
    expect(app).toContain('PUBLIC_URL: https://${DOMAIN:?');
    expect(app).toContain('NODE_ENV: production');
  });

  // В-1 security TASK-034: номер процесса в контейнере совпадает с номером на сервере.
  it.each(['app', 'migrate'])(
    '%s работает под своим номером SERVICE_UID (по умолчанию 61000), не 0 и не 1000',
    (name) => {
      const section = serviceSection(name);
      const user = /^\s*user: '(.+)'$/m.exec(section)?.[1] ?? '';

      expect(user).toBe('${SERVICE_UID:-61000}:${SERVICE_UID:-61000}');
      const defaults = [...user.matchAll(/:-(\d+)\}/g)].map((match) => Number(match[1]));
      expect(defaults).toEqual([61000, 61000]);
      expect(defaults).not.toContain(0);
      expect(defaults).not.toContain(1000);
      // Без записи в /etc/passwd образа домашней папки нет: npm получает /tmp.
      expect(section).toMatch(/^\s*HOME: \/tmp$/m);
    },
  );

  it('журналы контейнеров по-прежнему ограничены объёмом', () => {
    expect(compose.split('max-size: 10m').length - 1).toBe(2);
  });
});

describe('deploy/Caddyfile за nginx', () => {
  const settings = withoutComments(caddyfile);

  it('без HTTPS и сертификата: обычный HTTP на порту 80 контейнера', () => {
    expect(settings).toMatch(/^\s*auto_https off\s*$/m);
    expect(settings).toMatch(/^:80 \{$/m);
    expect(settings).not.toContain('{$DOMAIN}');
    expect(settings).not.toContain('ACME_EMAIL');
    expect(settings).not.toMatch(/^\s*email\s/m);
  });

  it('заголовку X-Forwarded-For верит только от шлюза сети Docker', () => {
    expect(settings).toMatch(/^\s*trusted_proxies static \{\$DOCKER_GATEWAY\}\/32\s*$/m);
    expect(settings).toMatch(/^\s*trusted_proxies_strict\s*$/m);
    expect(settings).not.toContain('private_ranges');
    expect(serviceSection('proxy')).toContain('DOCKER_GATEWAY:');
  });

  it('пределы частоты считаются по адресу посетителя, а не по адресу nginx', () => {
    const keys = [...settings.matchAll(/^\s*key (\S+)\s*$/gm)].map((match) => match[1]);

    expect(keys).toEqual(['{client_ip}', '{client_ip}']);
    expect(settings).not.toContain('{remote_host}');
  });

  it('app получает ровно один адрес посетителя в X-Forwarded-For', () => {
    expect(settings).toMatch(/^\s*header_up X-Forwarded-For \{client_ip\}\s*$/m);
  });

  it('прежние пределы размера и частоты сохранены, вебхуки не ограничиваются', () => {
    expect(settings).toMatch(/^\s*max_size 1MB\s*$/m);
    expect(settings).toMatch(/^\s*events 300\s*$/m);
    expect(settings).toMatch(/^\s*events 1200\s*$/m);
    expect(settings.split('not path /api/webhooks/*').length - 1).toBe(2);
    expect(settings).toContain('reverse_proxy app:3000');
  });

  it('Н-1 TASK-026: секрет вебхука Telegram не попадает в журнал Caddy', () => {
    const logBlock = /log default \{[\s\S]*?\n\t\}/.exec(settings)?.[0] ?? '';

    expect(logBlock).toContain('format filter {');
    expect(logBlock).toMatch(/request>headers>X-Telegram-Bot-Api-Secret-Token delete/);
  });
});

describe('deploy/nginx-site.conf', () => {
  const settings = withoutComments(nginxSite);

  it('файл есть, единственная подстановка — ${DOMAIN}', () => {
    expect(nginxSite).not.toBe('');
    const placeholders = new Set([...settings.matchAll(/\$\{(\w+)\}/g)].map((match) => match[1]));
    expect([...placeholders]).toEqual(['DOMAIN']);
  });

  it('два сайта для домена: 80 переводит на https, 443 с сертификатом certbot', () => {
    expect(settings.match(/server_name \$\{DOMAIN\};/g)).toHaveLength(2);
    expect(settings).toMatch(/listen 80;/);
    expect(settings).toMatch(/listen 443 ssl;/);
    expect(settings).toContain('return 301 https://$host$request_uri;');
    expect(settings).toContain('ssl_certificate /etc/letsencrypt/live/${DOMAIN}/fullchain.pem;');
    expect(settings).toContain('ssl_certificate_key /etc/letsencrypt/live/${DOMAIN}/privkey.pem;');
    expect(settings).not.toMatch(/default_server/);
  });

  it('проксирует на порт proxy, опубликованный в compose', () => {
    const hostPort = /^127\.0\.0\.1:(\d+):/.exec(publishedPorts()[0] ?? '')?.[1];

    expect(hostPort).toBeDefined();
    expect(settings).toContain(`proxy_pass http://127.0.0.1:${hostPort};`);
  });

  it('адрес посетителя перезаписывается адресом соединения, присланный не дописывается', () => {
    expect(settings).toContain('proxy_set_header X-Forwarded-For $remote_addr;');
    expect(settings).toContain('proxy_set_header X-Real-IP $remote_addr;');
    expect(settings).not.toContain('$proxy_add_x_forwarded_for');
  });

  it('передаёт Host, протокол и узел; присланные клиентом значения перезаписаны', () => {
    expect(settings).toContain('proxy_set_header Host $host;');
    expect(settings).toContain('proxy_set_header X-Forwarded-Proto $scheme;');
    expect(settings).toContain('proxy_set_header X-Forwarded-Host $host;');
    expect(settings).toContain('proxy_http_version 1.1;');
  });

  it('размер тела не больше, чем принимает Caddy (1MB = 1 000 000 байт)', () => {
    const value = /client_max_body_size (\S+);/.exec(settings)?.[1] ?? '';

    expect(nginxSizeBytes(value)).toBeGreaterThan(0);
    expect(nginxSizeBytes(value)).toBeLessThanOrEqual(1_000_000);
  });

  it('таймауты заданы, версия nginx не раскрывается, журнал запросов выключен', () => {
    for (const name of ['proxy_connect_timeout', 'proxy_send_timeout', 'proxy_read_timeout']) {
      expect(settings).toMatch(new RegExp(`${name} \\d+s;`));
    }
    expect(settings.match(/server_tokens off;/g)).toHaveLength(2);
    expect(settings.match(/access_log off;/g)).toHaveLength(2);
  });
});

describe('резервные копии и срок журналов', () => {
  it('backup.sh: копии 14 дней, папка и файлы только для root', () => {
    expect(backupScript).toContain('KEEP_DAYS=${KEEP_DAYS:-14}');
    expect(backupScript).toMatch(/^umask 077$/m);
    expect(backupScript).toMatch(/^chmod 700 "\$BACKUP_DIR"$/m);
  });

  it('rotate-logs.sh пересоздаёт app и proxy: журнал контейнера удаляется вместе с ним', () => {
    const script = readRepoFile('deploy/rotate-logs.sh');
    const settings = withoutComments(script);

    expect(settings).toMatch(/^set -eu$/m);
    expect(settings).toContain(
      'docker compose -f docker-compose.prod.yml up -d --no-deps --force-recreate app proxy',
    );
  });
});

describe('docs/deploy.md для общего сервера', () => {
  it('nginx только проверяется и перечитывается, не перезапускается', () => {
    expect(deployGuide).toContain('nginx -t');
    expect(deployGuide).toContain('systemctl reload nginx');
    expect(deployGuide).not.toMatch(/systemctl restart nginx|service nginx (re)?start/);
  });

  it('не трогает брандмауэр и не обновляет систему целиком', () => {
    expect(deployGuide).not.toMatch(/ufw (allow|enable|--force)/);
    expect(deployGuide).not.toMatch(/apt (full-)?upgrade/);
    expect(deployGuide).toContain('NEEDRESTART_MODE=l');
  });

  it('сертификат выпускает certbot, после продления nginx перечитывает настройки', () => {
    expect(deployGuide).toContain('certbot certonly --nginx');
    expect(deployGuide).toContain('--deploy-hook');
  });

  it('расписания: копии и пересоздание контейнеров ради срока журналов', () => {
    expect(deployGuide).toContain('sh /opt/saas/deploy/backup.sh');
    expect(deployGuide).toContain('sh /opt/saas/deploy/rotate-logs.sh');
  });

  it('сроки: журналы 30 дней, скачанные копии 14 дней', () => {
    expect(deployGuide).toMatch(/30 дней/);
    expect(deployGuide).toMatch(/скачанн[^\n]*14 дней|14 дней[^\n]*скачанн/);
  });

  it('до запуска проверяется, что номера 61000 и 70 свободны на сервере', () => {
    for (const command of [
      'getent passwd 61000',
      'getent group 61000',
      'getent passwd 70',
      'getent group 70',
    ]) {
      expect(deployGuide).toContain(command);
    }
    expect(deployGuide).toContain('SERVICE_UID=');
  });

  it('после запуска проверяется, под каким номером работают процессы', () => {
    expect(deployGuide).toContain('ps -o user:20,pid,cmd -C node');
    expect(deployGuide).toContain('ps -o user:20,pid,cmd -C postgres');
  });

  it('группа docker никому не выдаётся, обновление репозитория только root и после git log', () => {
    expect(deployGuide).toMatch(/Никого не добавлять в группу `docker`/);
    expect(deployGuide).not.toMatch(/usermod -aG docker/);
    expect(deployGuide).toContain('git log --stat HEAD..origin/master');
  });

  it('прежних шагов пустого сервера нет', () => {
    expect(deployGuide).not.toContain('ACME_EMAIL');
    expect(deployGuide).not.toContain('swapfile');
  });
});

describe('открытый репозиторий: адресов сервера в файлах выкладки нет', () => {
  // Разрешены только служебные адреса: локальный, подсеть Docker и адрес из документации.
  const allowed = /^(127\.0\.0\.1|0\.0\.0\.0|172\.31\.240\.\d+|203\.0\.113\.\d+)$/;

  it.each([
    'docker-compose.prod.yml',
    'deploy/Caddyfile',
    'deploy/nginx-site.conf',
    'deploy/backup.sh',
    'deploy/rotate-logs.sh',
    'docs/deploy.md',
    '.env.production.example',
  ])('%s', (path) => {
    const text = existsSync(repoPath(path)) ? readRepoFile(path) : '';
    const addresses = [...text.matchAll(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g)].map((match) => match[0]);

    expect(addresses.filter((address) => !allowed.test(address))).toEqual([]);
  });
});

describe('.env.production.example', () => {
  it('без ACME_EMAIL, с необязательной настройкой подсети', () => {
    expect(envExample).not.toContain('ACME_EMAIL');
    expect(envExample).toMatch(/^NETWORK_PREFIX=$/m);
    expect(envExample).toMatch(/^SERVICE_UID=$/m);
    expect(envExample).toMatch(/^DOMAIN=$/m);
  });
});

describe('сроки хранения в текстах (решения владельца 2026-12-09)', () => {
  const files = [
    'docs/kb/13-data.md',
    ...readdirSync(repoPath('docs/legal'))
      .filter((name) => name.endsWith('.md'))
      .map((name) => `docs/legal/${name}`),
  ];

  it.each(files)('%s: меток сроков журнала и скачанных копий не осталось', (path) => {
    const text = readRepoFile(path);

    expect(text).not.toContain('[уточнить: срок хранения скачанных копий]');
    expect(text).not.toContain('[уточнить: срок хранения технического журнала]');
  });
});
