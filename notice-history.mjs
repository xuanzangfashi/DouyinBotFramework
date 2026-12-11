import { randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';

function noticeCount(items) {
  return items[0]?.hasIdentity ? 1 : items.length;
}

export async function openNoticeHistory(file) {
  let initialized = false;
  let records = [];
  if (file) {
    const saved = await readFile(file, 'utf8').catch(error => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (saved !== undefined) {
      const data = JSON.parse(saved);
      if (data?.version !== 1 || !Array.isArray(data.records) || data.records.some(record =>
        !record || typeof record.key !== 'string' || !['mention', 'reply'].includes(record.kind) ||
        typeof record.author !== 'string' || typeof record.text !== 'string' ||
        !['baseline', 'pending', 'done'].includes(record.status))) {
        throw new Error('通知记录格式无效，请检查 notice-history.json');
      }
      records = data.records;
      initialized = true;
    }
  }

  const known = new Map();
  const pending = new Set();
  const handledComments = new Set();
  function remember(record) {
    const group = known.get(record.key);
    if (group) group.push(record);
    else known.set(record.key, [record]);
    if (record.status === 'pending') pending.add(record);
    if (record.status === 'done' && record.commentKey) handledComments.add(record.commentKey);
  }
  for (const record of records) remember(record);

  async function save() {
    if (!file) return;
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, JSON.stringify({ version: 1, records }) + '\n', { encoding: 'utf8', flush: true });
      await rename(temporary, file);
    } finally {
      await rm(temporary, { force: true });
    }
  }

  return {
    handledComments,
    async capture(groups) {
      const additions = [];
      const receivedAt = new Date().toISOString();
      for (const [key, items] of groups) {
        const count = noticeCount(items);
        for (let seen = known.get(key)?.length ?? 0; seen < count; seen++) {
          const { index, raw, kind, author, text, video, comment, href } = items[count - seen - 1];
          additions.push({ index, record: {
            key, kind, author, text, raw, video, comment, href, receivedAt, status: initialized ? 'pending' : 'baseline',
          } });
        }
      }
      if (initialized && !additions.length) return;
      for (const { record } of additions.sort((a, b) => b.index - a.index)) {
        records.push(record);
        remember(record);
      }
      await save();
      initialized = true;
    },
    pending,
    recordFor(mention) {
      const count = mention.hasIdentity ? 1 : mention.groupSize;
      return known.get(mention.key)?.[count - mention.rank - 1];
    },
    match(record, items) {
      if (!items?.length) return undefined;
      const group = known.get(record.key);
      const count = noticeCount(items);
      // Without an ID, a shrinking list cannot tell which identical row disappeared.
      if (count !== group.length || (items[0].hasIdentity && items.length > 1)) return undefined;
      const rank = count - group.indexOf(record) - 1;
      return { ...items[rank], rank, groupSize: items.length };
    },
    async update(record, details) {
      Object.assign(record, details);
      if (record.status === 'done') {
        pending.delete(record);
        if (record.commentKey) handledComments.add(record.commentKey);
      }
      await save();
    },
  };
}
