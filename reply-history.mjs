import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const pageSize = 25;
const validId = value => typeof value === 'string' && /^\d{13}-[a-f0-9-]{36}$/.test(value);
const readJson = async path => JSON.parse(await readFile(path, 'utf8'));

function missing(error) {
  if (error.code !== 'ENOENT') throw error;
}

export function openReplyHistory(directory) {
  const parent = resolve(directory);
  const root = join(parent, 'reply-history');
  const recordFile = id => join(root, id, 'reply.json');
  const contextFile = id => join(root, id, 'context.json');

  async function entryIds(before) {
    const names = await readdir(root).catch(error => { missing(error); return []; });
    return names.filter(id => validId(id) && (!before || id < before)).sort().reverse();
  }

  return {
    async add(reply, context) {
      const now = new Date();
      const id = `${now.getTime()}-${randomUUID()}`;
      const temporary = join(parent, `.reply-history-entry-${id}`);
      const record = { id, time: now.toISOString(), ...reply };
      await mkdir(root, { recursive: true, mode: 0o700 });
      await mkdir(temporary, { mode: 0o700 });
      try {
        await writeFile(join(temporary, 'reply.json'), JSON.stringify(record), { flush: true, mode: 0o600 });
        await writeFile(join(temporary, 'context.json'), JSON.stringify(context, null, 2), { flush: true, mode: 0o600 });
        const output = join(root, id);
        await rename(temporary, output).catch(async error => {
          missing(error);
          await mkdir(root, { recursive: true, mode: 0o700 });
          await rename(temporary, output);
        });
      } finally {
        await rm(temporary, { force: true, recursive: true });
      }
      return id;
    },

    async finish(id, status) {
      const output = recordFile(id);
      const temporary = `${output}.${randomUUID()}.tmp`;
      try {
        const record = await readJson(output);
        await writeFile(temporary, JSON.stringify({ ...record, status }), { flush: true, mode: 0o600 });
        await rename(temporary, output);
      } catch (error) {
        // Clearing removes the directory, so a finishing send cannot recreate it.
        missing(error);
      } finally {
        await rm(temporary, { force: true }).catch(missing);
      }
    },

    async list(before) {
      const ids = await entryIds(before);
      const batch = ids.slice(0, pageSize);
      const items = await Promise.all(batch.map(id => readJson(recordFile(id)).catch(missing)));
      return { rows: items.filter(Boolean), next: ids.length > pageSize ? batch.at(-1) : null };
    },

    async get(id) {
      if (!validId(id)) return undefined;
      return readJson(contextFile(id)).catch(missing);
    },

    async *entries() {
      for (const id of await entryIds()) {
        const [reply, context] = await Promise.all([
          readJson(recordFile(id)).catch(missing),
          readJson(contextFile(id)).catch(missing),
        ]);
        if (reply && context) yield { ...reply, context };
      }
    },

    async clear() {
      const removed = join(parent, `.reply-history-${randomUUID()}.cleared`);
      try {
        await rename(root, removed);
      } catch (error) {
        missing(error);
        return;
      }
      await rm(removed, { force: true, recursive: true });
    },
  };
}
