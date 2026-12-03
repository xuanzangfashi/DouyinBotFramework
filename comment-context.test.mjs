import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright-core';
import { buildCommentContext, readVisibleThread } from './comment-context.mjs';

test('由页面顺序补齐同楼参考，昵称相同的留言不被当作确定的直接上文', async () => {
  const browser = await chromium.launch({ channel: process.env.BOT_TEST_BROWSER || 'chrome' });
  try {
    const page = await browser.newPage();
    const reply = (id, name, text, marked = '') => `
      <article data-e2e="comment-item" ${marked}>
        <div class="comment-item-info-wrap">
          <div>${name}</div>
          <div data-e2e="video-comment-more"><span id="tooltip_${id}">${text}</span></div>
        </div>
      </article>`;
    await page.setContent(`<main data-e2e="comment-list">
      <article data-e2e="comment-item">
        <div class="comment-item-info-wrap"><div>楼主</div><div data-e2e="video-comment-more" id="tooltip_100">什么时候可以输出？</div></div>
        ${reply('101', '小王', '第一阶段可以。')}
        ${reply('102', '小王', '第二阶段要等地刺停。')}
        ${reply('103', '<a>提问者</a> 回复 <a>小王</a>', '@Bot 第三阶段呢？', 'data-target="reply"')}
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
      ['100', '主评论'], ['101', '同楼参考'], ['102', '同楼参考'],
    ]);
  } finally {
    await browser.close();
  }
});
