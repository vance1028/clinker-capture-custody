import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync } from 'node:fs';
import { dirname } from 'node:path';

// 进程内原子持久化。每次写入先写临时文件再改名，进程被杀也不会留下半个 JSON。
// 不依赖 SQLite 或第三方库：台架要求 Node.js 22 原生运行。
export function openStore(file) {
  if (file) mkdirSync(dirname(file), { recursive: true });
  const load = () => {
    if (!file || !existsSync(file)) return null;
    try {
      return JSON.parse(readFileSync(file, 'utf8'));
    } catch (error) {
      throw new Error(`状态文件不可解析: ${file}: ${error.message}`);
    }
  };
  let data = load();
  let revision = data?.revision ?? 0;
  let dirty = false;
  return {
    get() { return data; },
    init(factory) {
      if (!data) {
        data = factory();
        revision = data.revision ?? 1;
        if (file) writeFileSync(file, JSON.stringify(data), 'utf8');
      }
      return data;
    },
    mutate(fn) {
      const next = structuredClone(data);
      const result = fn(next);
      revision += 1;
      next.revision = revision;
      if (file) {
        const temporary = `${file}.${process.pid}.tmp`;
        writeFileSync(temporary, JSON.stringify(next), 'utf8');
        renameSync(temporary, file);
      }
      data = next;
      dirty = false;
      return result;
    },
    replace(next) {
      revision += 1;
      next.revision = revision;
      data = next;
      if (file) {
        const temporary = `${file}.${process.pid}.tmp`;
        writeFileSync(temporary, JSON.stringify(next), 'utf8');
        renameSync(temporary, file);
      }
      dirty = false;
    },
    get revision() { return revision; },
    get dirty() { return dirty; },
  };
}
