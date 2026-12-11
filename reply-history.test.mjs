import assert from 'node:assert/strict';
import { mkdtemp, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openReplyHistory } from './reply-history.mjs';
import { formatReplyExport } from './reply-export.mjs';

test('回复历史分页读取，上下文单独加载，清空后发送回读不会恢复条目', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'douyin-replies-'));
  const history = openReplyHistory(directory);
  try {
    const context = {
      comment: { original: '@奶包 这是什么？', text: '这是什么？' },
      ai: { model: 'test', messages: [{ role: 'user', content: [
        { type: 'text', text: '作品和评论上文' },
        { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,AAAA' } },
      ] }] },
    };
    const ids = new Set();
    for (let index = 0; index < 26; index++) {
      ids.add(await history.add({ status: 'pending', reply: `回复 ${index}`, author: '测试账号' }, context));
    }
    const first = await history.list();
    assert.equal(first.rows.length, 25);
    assert.equal(first.rows[0].ai, undefined);
    const second = await history.list(first.next);
    assert.equal(second.rows.length, 1);
    assert.equal(second.next, null);
    assert.deepEqual(new Set([...first.rows, ...second.rows].map(row => row.id)), ids);
    const json = JSON.parse((await Array.fromAsync(formatReplyExport(history.entries(), 'json'))).join(''));
    assert.deepEqual(new Set(json.records.map(row => row.id)), ids);
    assert.deepEqual(json.records[0].context, context);
    const markdown = (await Array.fromAsync(formatReplyExport(history.entries(), 'md'))).join('');
    assert.match(markdown, /^# 奶包回复记录/);
    assert.match(markdown, /## 26\. 发送待确认/);
    assert.match(markdown, /@奶包 这是什么？/);
    assert.match(markdown, /作品和评论上文/);
    assert.match(markdown, /画面 1，画面数据见 JSON 导出/);
    assert.doesNotMatch(markdown, /data:image/);

    const id = first.rows[0].id;
    await history.finish(id, 'sent');
    const reopened = openReplyHistory(directory);
    assert.equal((await reopened.list()).rows[0].status, 'sent');
    assert.deepEqual(await reopened.get(id), context);
    await reopened.clear();
    await history.finish(id, 'sent');
    assert.deepEqual(await history.list(), { rows: [], next: null });
    assert.equal(await reopened.get(id), undefined);
    const fresh = await history.add({ status: 'preview', reply: '新的回复' }, context);
    assert.equal((await reopened.list()).rows[0].id, fresh);
  } finally {
    await history.clear();
    await rmdir(directory);
  }
});

test('Markdown 导出将评论内的 Markdown 和 HTML 保留为普通文本', async () => {
  const original = '```\n<img src=x onerror=alert(1)>\n```';
  const row = {
    status: 'sent', reply: '固定回复', author: '测试账号',
    context: { comment: { original, text: original }, work: {
      title: '作品标题', photos: [{ index: 2, image: 'data:image/jpeg;base64,AAAA' }],
    } },
  };
  const markdown = (await Array.fromAsync(formatReplyExport([row], 'md'))).join('');
  assert.ok(markdown.includes('````text\n' + original + '\n````'));
  assert.match(markdown, /作品和同楼评论/);
  assert.match(markdown, /"index": 2/);
  assert.doesNotMatch(markdown, /data:image/);
  const empty = JSON.parse((await Array.fromAsync(formatReplyExport([], 'json'))).join(''));
  assert.deepEqual(empty.records, []);
  row.context.ai = { model: 'test', reasoning: { effort: 'high' }, tools: [{ type: 'web_search' }], input: [
    { role: 'user', content: [
      { type: 'input_text', text: '联网和附图' },
      { type: 'input_image', image_url: 'data:image/jpeg;base64,AAAA' },
    ] },
  ] };
  const responses = (await Array.fromAsync(formatReplyExport([row], 'md'))).join('');
  assert.match(responses, /深度思考等级：high/);
  assert.match(responses, /联网搜索：已启用/);
  assert.match(responses, /联网和附图/);
  assert.match(responses, /画面数据见 JSON 导出/);
  assert.doesNotMatch(responses, /data:image/);
});
