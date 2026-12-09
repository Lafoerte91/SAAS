import { describe, expect, it, vi } from 'vitest';
import { createScriptReader, type ScriptFileSystem } from '../src/modules/widget/script-route.ts';

// TASK-026 (из security TASK-023, «на заметку» п. 5): скрипт виджета грузят все посетители
// всех сайтов клиентов. Файл читается с диска один раз и держится в памяти, пока у него
// не сменилось время изменения (новая сборка). На каждый запрос только stat.

function fakeFileSystem(initial: { content: string; mtimeMs: number } | undefined) {
  let file = initial;
  const missing = Object.assign(new Error('нет файла'), { code: 'ENOENT' });
  const fs: ScriptFileSystem = {
    stat: vi.fn(async () => {
      if (file === undefined) throw missing;
      return { mtimeMs: file.mtimeMs };
    }),
    readFile: vi.fn(async () => {
      if (file === undefined) throw missing;
      return Buffer.from(file.content);
    }),
  };
  return {
    fs,
    replace: (next: { content: string; mtimeMs: number } | undefined) => {
      file = next;
    },
  };
}

describe('createScriptReader', () => {
  it('файл не менялся: читается с диска один раз', async () => {
    const { fs } = fakeFileSystem({ content: 'v1', mtimeMs: 1 });
    const read = createScriptReader('/dist/widget.js', fs);

    expect((await read())?.toString()).toBe('v1');
    expect((await read())?.toString()).toBe('v1');
    expect((await read())?.toString()).toBe('v1');

    expect(fs.readFile).toHaveBeenCalledOnce();
  });

  it('новая сборка (другое время изменения): отдаётся новый файл без перезапуска', async () => {
    const { fs, replace } = fakeFileSystem({ content: 'v1', mtimeMs: 1 });
    const read = createScriptReader('/dist/widget.js', fs);
    await read();

    replace({ content: 'v2', mtimeMs: 2 });

    expect((await read())?.toString()).toBe('v2');
    expect(fs.readFile).toHaveBeenCalledTimes(2);
  });

  it('файла нет: undefined; появился: отдаётся', async () => {
    const { fs, replace } = fakeFileSystem(undefined);
    const read = createScriptReader('/dist/widget.js', fs);

    expect(await read()).toBeUndefined();

    replace({ content: 'v1', mtimeMs: 5 });
    expect((await read())?.toString()).toBe('v1');
  });

  it('файл удалили после чтения: undefined, а не старая копия', async () => {
    const { fs, replace } = fakeFileSystem({ content: 'v1', mtimeMs: 1 });
    const read = createScriptReader('/dist/widget.js', fs);
    await read();

    replace(undefined);

    expect(await read()).toBeUndefined();
  });

  it('другая ошибка диска уходит дальше (ответ 500), а не превращается в 404', async () => {
    const fs: ScriptFileSystem = {
      stat: vi.fn(async () => {
        throw Object.assign(new Error('нет прав'), { code: 'EACCES' });
      }),
      readFile: vi.fn(),
    };
    const read = createScriptReader('/dist/widget.js', fs);

    await expect(read()).rejects.toThrow('нет прав');
  });
});
