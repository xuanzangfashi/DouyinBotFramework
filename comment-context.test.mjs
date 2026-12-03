import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright-core';
import { buildCommentContext, logReadComments, readVisibleThread } from './comment-context.mjs';
import { generateAiReply } from './ai-reply.mjs';

test('没有直接回复 ID 时只保留确定的主评论，同名留言不进入回复链', async () => {
  const browser = await chromium.launch({ channel: process.env.BOT_TEST_BROWSER || 'chrome' });
  try {
    const page = await browser.newPage();
    const reply = (id, name, text, marked = '') => `
      <article data-e2e="comment-item" ${marked}>
        <div class="comment-item-info-wrap">
          <div>${name}</div>
          <div data-e2e="video-comment-more"><span id="tooltip_${id}">...</span></div>
        </div>
        <div>${text}</div>
      </article>`;
    await page.setContent(`<main data-e2e="comment-list">
      <article data-e2e="comment-item">
        <div class="comment-item-info-wrap"><div>楼主</div><div data-e2e="video-comment-more" id="tooltip_100">...</div></div>
        <div>什么时候可以输出？</div>
        ${reply('101', '小王', '第一阶段可以。')}
        ${reply('102', '小王', '第二阶段要等地刺停。')}
        ${reply('103', '<a>提问者</a><svg aria-hidden="true"></svg><a>小王</a>', '@Bot 第三阶段呢？', 'data-target="reply"')}
        ${reply('104', '后来的用户', '显示在目标下面。')}
      </article>
      ${reply('200', '另一楼', '这条属于另一楼。')}
    </main>`);
    const visible = await readVisibleThread(page.locator('[data-target]'), {
      list: '[data-e2e="comment-list"]', rows: '[data-e2e="comment-item"]', marker: 'data-target',
    });
    const context = buildCommentContext([], visible, { id: '103', author: '提问者' });
    assert.deepEqual(context.current, { id: '103', author: '提问者', parentId: undefined, replyTo: '小王' });
    assert.deepEqual(context.history.map(({ id, relation }) => [id, relation]), [
      ['100', '主评论'],
    ]);
    assert.equal(context.parentMissing, true);
    const lines = [];
    logReadComments([], visible, context, message => lines.push(message));
    assert.ok(lines.some(line => line.includes('第二阶段要等地刺停。') && line.includes('未选入上文')));
    assert.ok(lines.some(line => line.includes('什么时候可以输出？') && line.includes('主评论')));
    assert.ok(!lines.some(line => line.includes('"正文":"..."') || line.includes('这条属于另一楼')));
  } finally {
    await browser.close();
  }
});

test('箭头指向豆包但正文缺失时，旧回复只用于诊断，AI 获知缺失状态', async t => {
  const target = { id: '103', author: 'programmer' };
  const observed = [
    { id: '100', author: '楼主', text: '这里是题目。' },
    { id: '101', root: '100', author: 'sean的bot', text: '这是 Bot 之前的回答。' },
    { id: '103', root: '100', parent: '100', parentFromRoot: true, author: 'programmer', text: '@sean的bot 豆包说的对吗' },
  ];
  const visible = { nested: true, rootId: '100', current: 1, entries: [
    { ...observed[0], position: 0 },
    { id: '103', author: 'programmer', text: '@sean的bot 豆包说的对吗', replyTo: '豆包', position: 1 },
  ] };
  const thread = buildCommentContext(observed, visible, target);
  assert.equal(thread.current.replyTo, '豆包');
  assert.equal(thread.current.parentId, undefined);
  assert.equal(thread.parentMissing, true);
  assert.deepEqual(thread.history.map(item => item.id), ['100']);
  const lines = [];
  logReadComments(observed, visible, thread, message => lines.push(message));
  assert.ok(lines.some(line => line.includes('这是 Bot 之前的回答。') && line.includes('未选入上文')));
  let request;
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    request = JSON.parse(options.body);
    return new Response(JSON.stringify({ choices: [{ message: { content: '我还没看到豆包的回答，可以贴一下吗？' } }] }));
  });
  await generateAiReply({ baseUrl: 'http://127.0.0.1:1/v1', model: 'fixture' }, '豆包说的对吗', { work: { thread } });
  assert.match(request.messages[0].content, /直接被回复内容缺失/);
  const input = JSON.parse(request.messages[1].content);
  assert.equal(input.当前评论信息.回复对象, '豆包');
  assert.equal(input.当前评论信息.直接被回复内容, '未读取到正文');
  assert.ok(!JSON.stringify(input).includes('这是 Bot 之前的回答。'));
});

test('豆包回复即使未渲染也可按准确 ID 从已加载的数据关联', () => {
  const thread = buildCommentContext([
    { id: '100', text: '题目', author: '楼主' },
    { id: '101', text: '豆包的原回答', author: '豆包' },
    { id: '102', root: '100', parent: '101', author: 'programmer', text: '@sean的bot 豆包说的对吗' },
  ], null, { id: '102', author: 'programmer' });
  assert.equal(thread.parentMissing, false);
  assert.equal(thread.current.replyTo, '豆包');
  assert.equal(thread.history.find(item => item.id === '101').text, '豆包的原回答');
});
