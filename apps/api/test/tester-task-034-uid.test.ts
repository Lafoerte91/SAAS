import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// tester, TASK-034 повторно: В-1 security (номер пользователя контейнеров на общем сервере).
// Docker на машине разработки нет: compose проверяется подстановкой переменных по правилам
// Docker Compose и чтением по строкам; команды из инструкции — sh -n и запуском с
// заглушками getent и ps (настоящие команды сервера не вызываются).

function repoPath(path: string): string {
  return fileURLToPath(new URL(`../../../${path}`, import.meta.url));
}

function readRepoFile(path: string): string {
  return readFileSync(repoPath(path), 'utf8').replace(/\r\n/g, '\n');
}

const compose = readRepoFile('docker-compose.prod.yml');
const guide = readRepoFile('docs/deploy.md');
const envExample = readRepoFile('.env.production.example');
const board = readRepoFile('docs/board/TASK-034.md');

function withoutComments(text: string): string {
  return text
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('#'))
    .join('\n');
}

// Подстановка Docker Compose: ${VAR}, ${VAR:-x}, ${VAR-x}, ${VAR:?x}, ${VAR?x}, $$.
function interpolate(text: string, env: Record<string, string>): string {
  return text.replace(
    /\$\$|\$\{([A-Za-z_][A-Za-z0-9_]*)(?:(:?[-?])([^}]*))?\}/g,
    (whole, name: string | undefined, op: string | undefined, arg: string | undefined) => {
      if (whole === '$$') {
        return '$';
      }
      const value = env[name ?? ''];
      if (op === undefined) {
        return value ?? '';
      }
      const missing = op.startsWith(':')
        ? value === undefined || value === ''
        : value === undefined;
      if (op.endsWith('-')) {
        return missing ? (arg ?? '') : (value ?? '');
      }
      if (missing) {
        throw new Error(`${name}: ${arg}`);
      }
      return value ?? '';
    },
  );
}

const secrets = {
  POSTGRES_PASSWORD: 'p'.repeat(40),
  SAAS_OWNER_PASSWORD: 'o'.repeat(40),
  SAAS_APP_PASSWORD: 'q'.repeat(40),
  BOT_TOKEN_ENCRYPTION_KEY: 'k'.repeat(64),
  SMTP_PASSWORD: 'm'.repeat(30),
};

function envFromExample(change: Record<string, string | undefined> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of envExample.split('\n')) {
    const match = /^([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line.trim());
    if (match?.[1] !== undefined) {
      env[match[1]] = match[2] ?? '';
    }
  }
  Object.assign(env, {
    DOMAIN: 'svc.example.ru',
    POSTGRES_USER: 'postgres',
    POSTGRES_DB: 'saas',
    SMTP_HOST: 'smtp.example.ru',
    ...secrets,
  });
  for (const [key, value] of Object.entries(change)) {
    if (value === undefined) {
      delete env[key];
    } else {
      env[key] = value;
    }
  }
  return env;
}

// Раздел службы: от «  имя:» до следующей службы или ключа верхнего уровня, без комментариев.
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
  return withoutComments(lines.slice(start, end).join('\n'));
}

function userOf(rendered: string, name: string): string | undefined {
  const match = /^ {4}user:\s*(.+)$/m.exec(service(rendered, name));
  return match?.[1]?.trim().replace(/^'(.*)'$/, '$1');
}

// Раздел инструкции «## N. ...» до следующего «## ».
function guideSection(number: number): string {
  const start = guide.search(new RegExp(`^## ${number}\\. `, 'm'));
  if (start < 0) {
    throw new Error(`нет раздела ${number}`);
  }
  const rest = guide.slice(start + 3);
  const next = rest.search(/^## /m);
  return next < 0 ? rest : rest.slice(0, next);
}

// Пункт «N. ...» (или «7а. ...») внутри раздела: до следующего пункта верхнего уровня.
function guideStep(section: number, step: string): string {
  const text = guideSection(section);
  const lines = text.split('\n');
  const start = lines.findIndex(
    // Шаги оформлены по-разному: «7а. », «### Шаг 3. » (раздел 8), «### 5. » (раздел 15).
    (line) =>
      line.startsWith(`${step}. `) ||
      line.startsWith(`### Шаг ${step}. `) ||
      line.startsWith(`### ${step}. `),
  );
  if (start < 0) {
    throw new Error(`нет шага ${step} в разделе ${section}`);
  }
  let end = start + 1;
  while (end < lines.length && !/^(\d+а?\. |### )/.test(lines[end] ?? '')) {
    end += 1;
  }
  return lines.slice(start, end).join('\n');
}

function codeBlocks(text: string): string[] {
  return [...text.matchAll(/^ *```[a-z]*\n([\s\S]*?)^ *```/gm)].map((match) =>
    (match[1] ?? '')
      .split('\n')
      .map((line) => line.replace(/^ {3}/, ''))
      .join('\n'),
  );
}

const shProbe = spawnSync('sh', ['-c', 'exit 0']);
const hasSh = shProbe.error === undefined && shProbe.status === 0;

// Скрипт передаётся через stdin: на Windows среда MSYS меняет фигурные скобки в аргументах.
function runSh(script: string, check = false) {
  return spawnSync('sh', check ? ['-n'] : [], { input: script, encoding: 'utf8' });
}

describe('tester-task-034 повторно: SERVICE_UID в compose', () => {
  it.each([
    ['не задан', undefined, '61000:61000'],
    ['пустой', '', '61000:61000'],
    ['61000', '61000', '61000:61000'],
    ['62345', '62345', '62345:62345'],
  ])('SERVICE_UID %s: app и migrate работают под %s', (_title, value, expected) => {
    const rendered = interpolate(compose, envFromExample({ SERVICE_UID: value }));

    expect(userOf(rendered, 'app')).toBe(expected);
    expect(userOf(rendered, 'migrate')).toBe(expected);
  });

  it('номер задан у каждой службы явно, номер и группа из одной переменной', () => {
    for (const name of ['app', 'migrate']) {
      expect(userOf(compose, name)).toBe('${SERVICE_UID:-61000}:${SERVICE_UID:-61000}');
    }
  });

  it('у app и migrate HOME: /tmp (номера нет в /etc/passwd образа)', () => {
    const rendered = interpolate(compose, envFromExample());
    for (const name of ['app', 'migrate']) {
      expect(service(rendered, name)).toMatch(/^ {6}HOME: \/tmp$/m);
    }
  });

  it('ни одна служба не использует env_file: весь .env в контейнер не попадает', () => {
    expect(withoutComments(compose)).not.toMatch(/env_file/);
  });

  // Compose сам значение не проверяет: подставит что угодно. Поэтому 0, 1000, нечисловое и
  // отрицательное должны запрещать образец .env и инструкция (раздел 4, шаг 7а).
  describe('недопустимые номера запрещены словами в образце и инструкции', () => {
    const step = guideStep(4, '7а');
    const range = /от (\d+) до (\d+)/.exec(step);
    const low = Number(range?.[1]);
    const high = Number(range?.[2]);
    const allowed = (value: string) =>
      /^\d+$/.test(value) && Number(value) >= low && Number(value) <= high;

    it('в шаге 7а указан диапазон номеров, он выше системных и обычных номеров людей', () => {
      expect(range).not.toBeNull();
      expect(low).toBeGreaterThan(1000);
      expect(low).toBeLessThanOrEqual(high);
      // 65534 — nobody, 65535 — служебный «нет номера».
      expect(high).toBeLessThan(65534);
    });

    it.each(['0', '1000', 'abc', '-5', '61000.5', ' 61000', '6e4', '99999'])(
      'значение %j вне разрешённого диапазона',
      (value) => {
        expect(allowed(value)).toBe(false);
      },
    );

    it.each(['61000', '62345'])('значение %s в разрешённом диапазоне', (value) => {
      expect(allowed(value)).toBe(true);
    });

    it('образец .env: пусто — 61000, номер свободен на сервере, не 0 и не 1000', () => {
      const block = envExample.slice(0, envExample.indexOf('SERVICE_UID='));
      const comment = block.split('\n').slice(-4).join('\n');

      expect(envExample).toMatch(/^SERVICE_UID=$/m);
      expect(comment).toMatch(/61000/);
      expect(comment).toMatch(/свобод/);
      expect(comment).toMatch(/Не 0 и не 1000/);
      expect(comment).toMatch(/раздел 4/);
    });

    it('шаг 7а: при занятом 61000 — другой номер в SERVICE_UID, при занятом 70 — стоп', () => {
      expect(step).toMatch(/Занят `61000`[^\n]*SERVICE_UID=/);
      expect(step).toMatch(/Занят `70`[^\n]*стоп/);
    });

    it('раздел 7: строка SERVICE_UID ссылается на шаг 7а', () => {
      expect(guideSection(7)).toMatch(/`SERVICE_UID`[^\n]*раздел[а-я]* 4 \(шаг 7а\)/);
    });

    it('раздел 10, шаг 6: под root и 1000 — стоп и остановка app', () => {
      const check = guideStep(10, '6');
      expect(check).toMatch(/не `1000` и не `root`/);
      expect(check).toMatch(/docker compose -f docker-compose\.prod\.yml stop app/);
    });
  });
});

describe('tester-task-034 повторно: db и proxy', () => {
  it('db: номер образа postgres alpine (70), своего user: нет', () => {
    const db = service(compose, 'db');

    expect(db).toMatch(/^ {4}image: postgres:[\d.]+-alpine$/m);
    expect(db).not.toMatch(/^ {4}user:/m);
    expect(compose).toMatch(/номером 70/);
  });

  it('db: SERVICE_UID на базу не влияет', () => {
    const rendered = interpolate(compose, envFromExample({ SERVICE_UID: '62345' }));
    expect(service(rendered, 'db')).not.toContain('62345');
  });

  it('инструкция проверяет 70 и до запуска (getent), и после (ps)', () => {
    expect(guideStep(4, '7а')).toMatch(/getent passwd 70/);
    expect(guideStep(4, '7а')).toMatch(/getent group 70/);
    expect(guideStep(10, '6')).toMatch(/у процессов `postgres` — `70`/);
  });

  it('proxy: в окружении только DOCKER_GATEWAY, ни одного секрета приложения', () => {
    const rendered = interpolate(compose, envFromExample());
    const proxy = service(rendered, 'proxy');
    const environment = /^ {4}environment:\n((?: {6}.+\n)+)/m.exec(`${proxy}\n`)?.[1] ?? '';
    const keys = [...environment.matchAll(/^ {6}([A-Z_]+):/gm)].map((match) => match[1]);

    expect(keys).toEqual(['DOCKER_GATEWAY']);
    for (const value of Object.values(secrets)) {
      expect(proxy).not.toContain(value);
    }
    expect(proxy).not.toMatch(/PASSWORD|SECRET|TOKEN|KEY|DATABASE_URL|SMTP/);
  });

  it('секреты приложения есть только у app и migrate (и пароли базы у db)', () => {
    const rendered = interpolate(compose, envFromExample());
    expect(service(rendered, 'app')).toContain(secrets.BOT_TOKEN_ENCRYPTION_KEY);
    expect(service(rendered, 'app')).toContain(secrets.SMTP_PASSWORD);
    expect(service(rendered, 'migrate')).not.toContain(secrets.BOT_TOKEN_ENCRYPTION_KEY);
    expect(service(rendered, 'migrate')).not.toContain(secrets.SMTP_PASSWORD);
    expect(service(rendered, 'db')).not.toContain(secrets.BOT_TOKEN_ENCRYPTION_KEY);
    expect(service(rendered, 'db')).not.toContain(secrets.SMTP_PASSWORD);
  });
});

describe('tester-task-034 повторно: команды getent и ps из инструкции', () => {
  const getentBlocks = codeBlocks(guideStep(4, '7а'));
  const psBlocks = codeBlocks(guideStep(10, '6'));

  it('в шаге 7а один блок с четырьмя проверками getent, в шаге 6 раздела 10 — ps', () => {
    expect(getentBlocks).toHaveLength(1);
    expect(getentBlocks[0]?.trim().split('\n')).toEqual([
      "getent passwd 61000 || echo 'пользователя 61000 нет'",
      "getent group 61000 || echo 'группы 61000 нет'",
      "getent passwd 70 || echo 'пользователя 70 нет'",
      "getent group 70 || echo 'группы 70 нет'",
    ]);
    expect(psBlocks).toHaveLength(1);
    expect(psBlocks[0]).toMatch(/^ps -o user:20,pid,cmd -C node$/m);
    expect(psBlocks[0]).toMatch(/^ps -o user:20,pid,cmd -C postgres \| head -3$/m);
  });

  it.each([
    ['раздел 4, шаг 7а', () => getentBlocks],
    ['раздел 10, шаг 6', () => psBlocks],
  ])('%s: sh -n без ошибок', (_title, blocks) => {
    if (!hasSh) {
      return;
    }
    for (const block of blocks()) {
      const result = runSh(block, true);
      expect(result.status, result.stderr).toBe(0);
    }
  });

  it('getent ничего не нашёл: печатаются все четыре строки «нет»', () => {
    if (!hasSh) {
      return;
    }
    const result = runSh(`getent() { return 2; }\n${getentBlocks[0] ?? ''}`);

    expect(result.status).toBe(0);
    expect(result.stdout.trim().split('\n')).toEqual([
      'пользователя 61000 нет',
      'группы 61000 нет',
      'пользователя 70 нет',
      'группы 70 нет',
    ]);
  });

  it('номер 61000 занят: вместо «нет» видна запись владельца', () => {
    if (!hasSh) {
      return;
    }
    const stub = [
      'getent() {',
      '  if [ "$2" = 61000 ]; then echo "$1-entry:x:61000:"; return 0; fi',
      '  return 2',
      '}',
    ].join('\n');
    const result = runSh(`${stub}\n${getentBlocks[0] ?? ''}`);

    expect(result.stdout.trim().split('\n')).toEqual([
      'passwd-entry:x:61000:',
      'group-entry:x:61000:',
      'пользователя 70 нет',
      'группы 70 нет',
    ]);
  });

  it('ps: заголовок и номер процесса видны, у postgres не больше трёх строк', () => {
    if (!hasSh) {
      return;
    }
    const stub = [
      'ps() {',
      '  case "$*" in',
      '    *"-C node"*) printf "USER PID CMD\\n61000 10 node apps/api/src/server.ts\\n" ;;',
      '    *"-C postgres"*) printf "USER PID CMD\\n70 1 postgres\\n70 2 postgres\\n70 3 postgres\\n" ;;',
      '  esac',
      '}',
    ].join('\n');
    const result = runSh(`${stub}\n${psBlocks[0] ?? ''}`);

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim().split('\n')).toEqual([
      'USER PID CMD',
      '61000 10 node apps/api/src/server.ts',
      'USER PID CMD',
      '70 1 postgres',
      '70 2 postgres',
    ]);
  });
});

describe('tester-task-034 повторно: ссылки на разделы и шаги', () => {
  const headings = [...guide.matchAll(/^## (\d+)\. /gm)].map((match) => Number(match[1]));

  it.each([4, 7, 9, 10, 14])('раздел %i существует', (number) => {
    expect(headings).toContain(number);
  });

  it('разделы по теме: 4 — getent, 7 — SERVICE_UID, 9 — запуск без npm, 10 — ps, 14 — git log', () => {
    expect(guideSection(4)).toMatch(/getent passwd 61000/);
    expect(guideSection(7)).toMatch(/SERVICE_UID/);
    expect(guideSection(9)).toMatch(/src\/create-user\.ts/);
    expect(guideSection(10)).toMatch(/ps -o user/);
    expect(guideSection(14)).toMatch(/git log --stat HEAD\.\.origin\/master/);
  });

  it.each([
    ['docs/deploy.md', guide],
    ['docker-compose.prod.yml', compose],
    ['.env.production.example', envExample],
    ['docs/board/TASK-034.md', board],
  ])('%s: каждая ссылка «раздел N, шаг M» ведёт в существующий шаг', (_path, text) => {
    const refs = [...text.matchAll(/[Рр]аздел[а-я]*\s+(\d+)(?:,\s*шаг\s+(\d+а?))?/g)];
    expect(refs.length).toBeGreaterThan(0);
    for (const ref of refs) {
      const section = Number(ref[1]);
      expect(headings, ref[0]).toContain(section);
      if (ref[2] !== undefined) {
        expect(() => guideStep(section, ref[2] ?? ''), ref[0]).not.toThrow();
      }
    }
  });

  it('раздел 4, шаг 7а стоит между шагами 7 и 8', () => {
    const section = guideSection(4);
    const seven = section.search(/^7\. /m);
    const sevenA = section.search(/^7а\. /m);
    const eight = section.search(/^8\. /m);

    expect(seven).toBeGreaterThan(-1);
    expect(sevenA).toBeGreaterThan(seven);
    expect(eight).toBeGreaterThan(sevenA);
  });

  it('правило: никого не добавлять в группу docker', () => {
    expect(guide).toMatch(/Никого не добавлять в группу `docker`/);
  });
});

describe('tester-task-034 повторно: счётчик меток [уточнить] в docs/kb', () => {
  // Метки в обратных кавычках — это упоминание метки в тексте, а не сама метка.
  const labels = (text: string) =>
    (text.replace(/`[^`\n]*`/g, '').match(/\[уточнить[\]:]/g) ?? []).length;
  const articles = readdirSync(repoPath('docs/kb')).filter(
    (name) => name.endsWith('.md') && name !== 'README.md',
  );
  const readme = readRepoFile('docs/kb/README.md');
  const counter = /Всего меток: (\d+) в статьях и (\d+) в этом файле/.exec(readme);

  it('в README.md есть счётчик', () => {
    expect(counter).not.toBeNull();
  });

  it('число меток в статьях совпадает со счётчиком', () => {
    const total = articles.reduce((sum, name) => sum + labels(readRepoFile(`docs/kb/${name}`)), 0);
    expect(total).toBe(Number(counter?.[1]));
  });

  it('число меток в самом README.md совпадает со счётчиком', () => {
    expect(labels(readme)).toBe(Number(counter?.[2]));
  });

  it('журнал ошибок веб-сервера упомянут в kb и политике под меткой срока', () => {
    const label = '[уточнить: срок хранения журнала ошибок веб-сервера]';
    expect(readRepoFile('docs/kb/13-data.md')).toContain(label);
    expect(readRepoFile('docs/legal/privacy-policy.md')).toContain(label);
  });
});

describe('tester-task-034 повторно: изменённые файлы без данных сервера', () => {
  const files = [
    'docker-compose.prod.yml',
    '.env.production.example',
    'docs/deploy.md',
    'docs/kb/13-data.md',
    'docs/kb/README.md',
    'docs/legal/privacy-policy.md',
    'docs/board/TASK-034.md',
  ];

  const ipToNumber = (ip: string) =>
    ip.split('.').reduce((total, part) => total * 256 + Number(part), 0);
  const inCidr = (ip: string, cidr: string) => {
    const [base = '', bits = '32'] = cidr.split('/');
    const size = 2 ** (32 - Number(bits));
    const start = ipToNumber(base);
    return ipToNumber(ip) >= start && ipToNumber(ip) < start + size;
  };
  // Локальные, частные и документационные диапазоны.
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
    expect(found.filter((ip) => !allowed.some((cidr) => inCidr(ip, cidr)))).toEqual([]);
  });

  it.each(files)('%s: нет имён пользователей сервера в путях и командах', (path) => {
    const text = readRepoFile(path);
    // Домашние папки — только заглушка ПОЛЬЗОВАТЕЛЬ.
    const homes = [...text.matchAll(/\/home\/([^/\s`'"]+)/g)].map((match) => match[1]);
    expect(homes.filter((name) => name !== 'ПОЛЬЗОВАТЕЛЬ')).toEqual([]);
    // getent и ps проверяют номера, не имена.
    expect(text).not.toMatch(/getent (passwd|group) [A-Za-z_]/);
    // Владелец файлов в командах — root или заглушка.
    const owners = [...text.matchAll(/(?:chown|install\b[^\n]*?-o)\s+([^\s:]+)/g)].map(
      (match) => match[1],
    );
    expect(owners.filter((name) => !['root', 'ПОЛЬЗОВАТЕЛЬ'].includes(name ?? ''))).toEqual([]);
    // Вывод id или ps с именем: uid=1000(имя).
    expect(text).not.toMatch(/uid=\d+\([a-z]/);
  });
});
