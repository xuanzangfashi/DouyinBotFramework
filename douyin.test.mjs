import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { chromium } from 'playwright-core';
import { launchBotBrowser } from './browser.mjs';
import { extractCommentText, HOME, INBOX_URL, watchMentions } from './douyin.mjs';

const reply = '测试回复';
const sender = '测试账号';
const original = '@Bot 这是什么游戏？';
const inboxHtml = `
  <header style="width:max-content" onmouseleave="this.querySelector('aside').hidden = true">
    <button data-e2e="something-button" onmouseenter="this.parentElement.querySelector('aside').hidden = false; document.dispatchEvent(new Event('notifications-opened'))"><span>通知</span></button>
    <aside hidden data-e2e="listDlgTest-container">
      <div>全部消息</div><div id="items">
        <div data-notice-id="old"><div>测试账号</div><div>@Bot 旧通知</div><div>在评论中提到了你1分钟前</div></div>
      </div>
    </aside>
  </header>
`;

function videoHtml(duplicate, recipient, opening) {
  const nested = opening === 'auto-nested';
  const body = `<div data-e2e="comment-content"><span class="douyin_mention_word">@Bot</span>${original.slice(4)}</div>`;
  const comment = (id, child = '') => `<article data-e2e="comment-item">
    <div>${sender}</div>${body}<span id="tooltip_${id}"></span><button>回复</button>${child}
  </article>`;
  const child = `<section id="nested-comment" hidden>
    <div>${sender}</div>${body}<span id="tooltip_102"></span><button>回复</button>
  </section>`;
  return `
    <div data-e2e="feed-active-video">
      <button id="comments" data-e2e="feed-comment-icon" aria-expanded="false">评论</button>
      <p data-e2e="video-desc">这是一个游戏片段。</p>
    </div>
    <main class="comment-mainContent" ${opening ? 'hidden' : ''}>
      ${comment(101, nested ? child : '')}${duplicate ? comment(102) : ''}
    </main>
    <div id="form" class="comment-input-container" hidden>
      ${nested ? `<div class="PPsJmqBy">回复@${recipient}：${original}</div>`
        : `<div id="placeholder-reply">回复@${recipient}</div>`}
      <div id="editor" contenteditable="true"></div>
      <div class="commentInput-right-ct"><span role="button" tabindex="0">发送</span></div>
    </div>
    <script>
      let target;
      const opening = ${JSON.stringify(opening ?? '')};
      const icon = document.querySelector('#comments');
      const list = document.querySelector('main');
      let clicks = 0;
      const showComments = () => {
        list.hidden = false;
        icon.setAttribute('aria-expanded', 'true');
      };
      icon.onclick = () => {
        clicks++;
        fetch('/comments-open');
        if (opening === 'retry' && clicks === 2) showComments();
      };
      if (opening === 'auto-nested') {
        setTimeout(() => {
          if (clicks === 0) showComments();
        }, 850);
        setTimeout(() => {
          if (clicks !== 0) return;
          const url = new URL(location.href);
          url.searchParams.set('commentId', '102');
          history.replaceState(null, '', url);
          document.querySelector('#nested-comment').hidden = false;
        }, 1_950);
      }
      const form = document.querySelector('#form');
      const editor = document.querySelector('#editor');
      document.querySelectorAll('article button').forEach(button => button.onclick = () => {
        target = button.closest('#nested-comment, article');
        form.classList.add('comment-input-container-focus');
        form.hidden = false;
      });
      form.querySelector('span').onclick = () => {
        const line = document.createElement('p');
        line.textContent = editor.innerText;
        target.append(line);
        editor.innerText = '';
        fetch('/posted?id=' + target.querySelector('[id^=tooltip_]').id);
      };
    </script>
  `;
}

async function until(predicate, messages, timeout = 10_000) {
  const end = Date.now() + timeout;
  while (!predicate()) {
    if (Date.now() >= end) assert.fail(`等待预期结果超时：${messages.join('\n')}`);
    await sleep(30);
  }
}

async function runScenario({
  send, duplicate = false, commentId, destination, expected,
  recipient = sender, claimable = true, updateOnReopen = false, opening, headlessProfile, timeLabel = '刚刚',
  repeatedNotice = false, lazyComposer = false, generateReply,
}) {
  const channel = process.env.BOT_TEST_BROWSER || 'chrome';
  const tempRoot = resolve(tmpdir());
  const profile = headlessProfile && await mkdtemp(join(tempRoot, 'douyin-bot-fixture-'));
  let browser;
  let context;
  const stop = new AbortController();
  let watching;
  const logs = [];
  const posted = [];
  let claims = 0;
  let inboxLoads = 0;
  let commentClicks = 0;
  try {
    if (profile) {
      context = await launchBotBrowser(profile, { channel, headless: true });
    } else {
      browser = await chromium.launch({ channel });
      context = await browser.newContext();
    }
    await context.route(`${HOME}**`, async route => {
      const url = new URL(route.request().url());
      if (url.pathname === '/posted') posted.push(url.searchParams.get('id'));
      if (url.pathname === '/comments-open') commentClicks++;
      if (url.href === INBOX_URL) inboxLoads++;
      const body = ['/posted', '/comments-open'].includes(url.pathname) ? ''
        : /^\/(?:video|note)\//.test(url.pathname) || url.searchParams.has('modal_id')
          ? videoHtml(duplicate, recipient, url.searchParams.get('from') === 'video' ? undefined : opening)
        : repeatedNotice ? inboxHtml.replace(' data-notice-id="old"', '').replace('@Bot 旧通知', original) : inboxHtml;
      // Model the note layout: the recipient is outside the input, and the
      // editable control is mounted only after clicking its placeholder.
      const lazyMarkup = lazyComposer && url.pathname.startsWith('/note/') ? `
        <div class="comment-input-container"><textarea placeholder="留下你的评论吧"></textarea></div>
        <script>
          const wrapper = document.createElement('div');
          wrapper.id = 'comment-input-container';
          form.replaceWith(wrapper);
          wrapper.append(form.firstElementChild, form);
          wrapper.firstElementChild.removeAttribute('id');
          wrapper.firstElementChild.textContent += ': 引用的原评论';
          form.className = 'comment-input-inner-container';
          const placeholder = document.createElement('div');
          placeholder.innerHTML = '<span>留下你的精彩评论吧</span>';
          editor.replaceWith(placeholder);
          placeholder.onclick = () => placeholder.replaceWith(editor);
        </script>` : '';
      await route.fulfill({ contentType: 'text/html; charset=utf-8', body: body + lazyMarkup });
    });
    const page = context.pages()[0] ?? await context.newPage();
    await page.goto(INBOX_URL);
    watching = watchMentions(page, {
      signal: stop.signal,
      reply,
      generateReply,
      send,
      onlyFrom: sender,
      reopenMs: updateOnReopen ? 400 : undefined,
      log: message => logs.push(message),
      claim: async () => { claims++; return claimable; },
    }).catch(error => logs.push(error.message));
    await until(() => logs.includes('开始监听新 @ 通知'), logs);

    await page.evaluate(({ sender, original, commentId, destination, updateOnReopen, opening, timeLabel, repeatedNotice }) => {
      const row = document.createElement('div');
      if (!repeatedNotice) row.dataset.noticeId = 'new';
      if (commentId) row.dataset.commentId = commentId;
      const author = document.createElement('div');
      author.textContent = sender;
      const body = document.createElement('div');
      body.className = 'w6dMe2gp';
      body.onclick = () => {
        if (destination === 'note') location.assign('/note/555');
        else if (destination === 'popup') window.open('/video/555', '_blank');
        else location.assign('/?modal_id=555' + (opening === 'auto-nested' ? '&from=video' : ''));
      };
      if (opening === 'auto-nested') {
        const excerpt = document.createElement('div');
        excerpt.textContent = original;
        excerpt.onclick = event => {
          event.stopPropagation();
          location.assign('/?modal_id=555&from=comment');
        };
        const label = document.createElement('div');
        label.textContent = '在评论中提到了你' + timeLabel;
        body.append(excerpt, label);
      } else {
        body.textContent = original + ' 在评论中提到了你' + timeLabel;
      }
      row.append(author, body);
      const publish = () => document.querySelector('#items').prepend(row);
      if (updateOnReopen) document.addEventListener('notifications-opened', publish, { once: true });
      else publish();
    }, { sender, original, commentId, destination, updateOnReopen, opening, timeLabel, repeatedNotice });

    await until(() => logs.some(message => message.includes(expected)), logs);
    assert.equal(logs.filter(message => message.startsWith('收到 ')).length, 1);
    if (expected === '已在原评论下看到回复') await until(() => posted.length === 1, logs);
    else assert.deepEqual(posted, []);
    if (updateOnReopen) assert.equal(inboxLoads, 1);
    if (opening === 'auto-nested') assert.equal(commentClicks, 0);
    if (opening === 'retry') assert.equal(commentClicks, 2);
    if (headlessProfile) {
      assert.ok(logs.includes(`原始评论：${JSON.stringify(original)}`));
      assert.ok(logs.includes('提取正文："这是什么游戏？"'));
    }
    return { claims, posted };
  } finally {
    stop.abort();
    await watching;
    if (browser) await browser.close();
    else await context?.close();
    if (profile && dirname(profile) === tempRoot) {
      await rm(profile, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}

test('悬停打开通知，新 @ 触发同标签跳转，按评论 ID 回复指定评论', async () => {
  const result = await runScenario({
    send: true, duplicate: true, commentId: '102', expected: '已在原评论下看到回复',
  });
  assert.deepEqual(result, { claims: 1, posted: ['tooltip_102'] });
});

test('AI 接收当前作品文案与去掉 Bot 提及的正文，并回复指定评论', async () => {
  const received = [];
  const result = await runScenario({
    send: true, duplicate: true, commentId: '102', expected: '已在原评论下看到回复',
    generateReply: async (text, video) => {
      received.push([text, video.description]);
      return '这是一条 AI 生成的回复。';
    },
  });
  assert.deepEqual(received, [['这是什么游戏？', '这是一个游戏片段。']]);
  assert.deepEqual(result, { claims: 1, posted: ['tooltip_102'] });
});

test('AI 请求失败时不认领或发送评论', async () => {
  const result = await runScenario({
    send: true, commentId: '101', expected: 'AI 服务返回 HTTP 429',
    generateReply: async () => { throw new Error('AI 服务返回 HTTP 429'); },
  });
  assert.deepEqual(result, { claims: 0, posted: [] });
});

test('通知打开新标签，按作者和正文匹配原评论，预览模式不提交', async () => {
  const result = await runScenario({ send: false, destination: 'popup', expected: `预览：${reply}` });
  assert.deepEqual(result, { claims: 0, posted: [] });
});

test('评论无 ID 且作者和正文匹配多条时跳过', async () => {
  const result = await runScenario({ send: true, duplicate: true, expected: '原评论匹配到多条' });
  assert.deepEqual(result, { claims: 0, posted: [] });
});

test('回复框显示不同的收件人时停止', async () => {
  const result = await runScenario({
    send: true, recipient: '另一个账号', expected: '回复框显示的接收人和通知作者不一致',
  });
  assert.deepEqual(result, { claims: 0, posted: [] });
});

test('图文页的收件人提示在输入区上方时，展开编辑器并回复指定评论', async () => {
  const result = await runScenario({
    send: true, destination: 'note', commentId: '102', duplicate: true, lazyComposer: true,
    expected: '已在原评论下看到回复',
  });
  assert.deepEqual(result, { claims: 1, posted: ['tooltip_102'] });
});

test('已有发送记录时不点击提交', async () => {
  const result = await runScenario({
    send: true, claimable: false, expected: '这条评论已有发送记录',
  });
  assert.deepEqual(result, { claims: 1, posted: [] });
});

test('通知挂起时，重新悬停能读取新 @，无需等到网页刷新', async () => {
  const result = await runScenario({
    send: false, destination: 'popup', updateOnReopen: true, expected: `预览：${reply}`,
  });
  assert.deepEqual(result, { claims: 0, posted: [] });
});

test('点击通知正文并等待自动展开，回复带 commentId 的楼中楼', async () => {
  const result = await runScenario({
    send: true, opening: 'auto-nested', expected: '已在原评论下看到回复',
  });
  assert.deepEqual(result, { claims: 1, posted: ['tooltip_102'] });
});

test('自动打开未生效且首次点击无效时，确认评论区关闭后重试一次', async () => {
  const result = await runScenario({
    send: false, commentId: '101', opening: 'retry', expected: `预览：${reply}`,
  });
  assert.deepEqual(result, { claims: 0, posted: [] });
});

test('无窗口运行能输出原始评论和提取正文，并回复到原评论', async () => {
  const result = await runScenario({
    headlessProfile: true, send: true, opening: 'auto-nested', timeLabel: '04:24',
    expected: '已在原评论下看到回复',
  });
  assert.deepEqual(result, { claims: 1, posted: ['tooltip_102'] });
});

test('相同作者和正文的新通知与旧条目并存时，打开新的通知', async () => {
  const result = await runScenario({
    send: false, repeatedNotice: true, destination: 'popup', expected: `预览：${reply}`,
  });
  assert.deepEqual(result, { claims: 0, posted: [] });
});

test('指定 Bot 名称时保留其他提及、相似名称和邮箱', () => {
  assert.deepEqual(
    extractCommentText('@BOT_ID 问一下，@BOT_ID2 也看看。联系 hello@BOT_ID.net', 'BOT_ID', []),
    { text: '问一下，@BOT_ID2 也看看。联系 hello@BOT_ID.net', removed: true },
  );
  assert.deepEqual(
    extractCommentText('＠机器人 请看这个，@朋友 你好', undefined, [{ text: '＠机器人' }]),
    { text: '请看这个，@朋友 你好', removed: true },
  );
  assert.deepEqual(
    extractCommentText('@BOT_ID @朋友', undefined, [{ text: '@BOT_ID' }, { text: '@朋友' }]),
    { text: '@BOT_ID @朋友', removed: false },
  );
  assert.deepEqual(
    extractCommentText('快来@机器人看看', undefined, [{ text: '@机器人', start: 2, end: 6 }]),
    { text: '快来看看', removed: true },
  );
});
