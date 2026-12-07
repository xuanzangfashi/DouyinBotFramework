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
const mockThread = [
  { cid: '101', user: { nickname: '首评作者' }, text: '这个 Boss 怎么打？', create_time: 10 },
  { cid: '103', reply_id: '101', user: { nickname: '另一个 AI' }, text: '先区分两个阶段。', create_time: 20 },
  { cid: '104', reply_id: '101', reply_to_reply_id: '103', user: { nickname: 'Bot' }, text: '第二阶段要等地刺停下。', create_time: 30 },
  { cid: '106', reply_id: '101', user: { nickname: '路人' }, text: '地刺持续好几秒。', create_time: 40 },
  { cid: '102', reply_id: '101', reply_to_reply_id: '104', user: { nickname: sender }, text: original, create_time: 50 },
  { cid: '107', reply_id: '101', user: { nickname: '后来的用户' }, text: '这条发在目标评论之后。', create_time: 60 },
  { cid: '999', user: { nickname: '别的楼' }, text: '聊的是另一场游戏。', create_time: 25 },
].map(entry => ({ ...entry, aweme_id: '555' }));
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

function videoHtml(duplicate, recipient, opening, withThread, thirdLayer, searchMode, incoming, parentAnchor) {
  const nested = opening === 'auto-nested';
  const body = `<div data-e2e="comment-content">${incoming === original
    ? `<span class="douyin_mention_word">@Bot</span>${original.slice(4)}` : incoming}</div>`;
  const noLink = ['author-title', 'loaded-author', 'loaded-duplicate'].includes(searchMode);
  const comment = (id, child = '') => `<article data-e2e="comment-item">
    <div>${parentAnchor && id === 101 ? 'Bot' : noLink && id !== 102 ? '主评论作者' : sender}</div>${(parentAnchor || noLink) && id === 101 ? '<p>这是主评论。</p>' : body}<span id="tooltip_${id}"></span><button>回复</button>${child}
  </article>`;
  const author = noLink
    ? `<div><span data-e2e="comment-author" ${searchMode === 'author-title' ? `title="${sender}"` : ''}>测试…</span> 回复 主评论作者</div>`
    : thirdLayer
    ? `<div><span data-e2e="comment-author">${sender}</span> 回复 上一位作者</div>` : `<div>${sender}</div>`;
  const child = `<section id="nested-comment" ${thirdLayer ? 'data-parent-comment-id="199"' : ''} hidden>
    ${author}${body}<span id="tooltip_102"></span><button>回复</button>
  </section>`;
  const expand = '<div style="height:600px"></div><button class="comment-reply-expand-btn"><span>展开更多回复</span></button>';
  const replies = thirdLayer ? `<section>
    <div>上一位作者</div><p data-e2e="comment-content">这是第二层评论。</p><span id="tooltip_104"></span><button>回复</button>
    ${child}
    ${expand}
  </section>` : child + (searchMode === 'known' ? expand : '');
  return `
    <div data-e2e="feed-active-video">
      <button id="comments" data-e2e="feed-comment-icon" aria-expanded="false">评论</button>
      <p data-e2e="video-desc">这是一个游戏片段。</p>
    </div>
    <main class="comment-mainContent" ${opening ? 'hidden' : ''} ${thirdLayer || searchMode ? 'style="height:250px; overflow:auto"' : ''}>
      ${comment(101, nested ? replies : '')}${duplicate ? comment(102) : ''}
      ${searchMode ? comment(888, expand) : ''}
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
        setTimeout(async () => {
          if (clicks !== 0) return;
          if (${JSON.stringify(Boolean(withThread))}) {
            await Promise.all([
              fetch('/aweme/v1/web/comment/list/?aweme_id=555').then(response => response.json()),
              fetch('/aweme/v1/web/comment/list/reply/?item_id=555&comment_id=101').then(response => response.json()),
            ]);
          }
          const url = new URL(location.href);
          if (!${JSON.stringify(noLink || parentAnchor)}) url.searchParams.set('commentId', '102');
          history.replaceState(null, '', url);
          if (${JSON.stringify(searchMode ?? '')} !== 'known') {
            document.querySelector('#nested-comment').hidden = false;
          }
        }, 1_950);
      }
      const form = document.querySelector('#form');
      const editor = document.querySelector('#editor');
      const selectReply = button => {
        target = button.closest('#nested-comment, article');
        form.classList.add('comment-input-container-focus');
        form.hidden = false;
      };
      list.addEventListener('click', event => {
        if (event.target.matches('article button') && event.target.innerText === '回复') selectReply(event.target);
      });
      if (${JSON.stringify(Boolean(thirdLayer))}) {
        window.hideTargetOnScroll = () => {
          const shown = document.querySelector('#nested-comment');
          if (!shown) return;
          const placeholder = document.createElement('div');
          placeholder.style.height = shown.offsetHeight + 'px';
          const replacement = shown.cloneNode(true);
          replacement.removeAttribute('data-douyin-bot-target');
          replacement.removeAttribute('data-douyin-bot-comment-id');
          shown.replaceWith(placeholder);
          list.scrollTop = list.scrollHeight;
          const remount = () => {
            if (list.scrollTop > 180) return;
            placeholder.replaceWith(replacement);
            list.removeEventListener('scroll', remount);
          };
          list.addEventListener('scroll', remount);
        };
        list.querySelector('.comment-reply-expand-btn').onclick = () => {
          window.hideTargetOnScroll();
          fetch('/context-expanded');
        };
      }
      if (${JSON.stringify(Boolean(searchMode))}) {
        list.addEventListener('scroll', () => {
          if (list.scrollTop > 0) fetch('/comment-scrolled');
        });
        for (const button of list.querySelectorAll('.comment-reply-expand-btn')) {
          button.onclick = () => {
            const article = button.closest('article');
            const target = article.querySelector('#nested-comment');
            if (target) target.hidden = false;
            fetch('/thread-expanded?id=' + article.querySelector('[id^=tooltip_]').id);
          };
        }
      }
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
  repeatedNotice = false, lazyComposer = false, generateReply, withThread, includeCommentContext, thirdLayer, searchMode,
  incoming = original, noticeKind = 'mention', headingFirst = false, parentAnchor = false, combined = false,
  keywordRules,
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
  let contextExpansions = 0;
  let commentScrolls = 0;
  const expandedThreads = [];
  try {
    if (profile) {
      context = await launchBotBrowser(profile, { channel, headless: true });
    } else {
      browser = await chromium.launch({ channel });
      context = await browser.newContext();
    }
    await context.route(`${HOME}**`, async route => {
      const url = new URL(route.request().url());
      if (withThread && url.pathname === '/aweme/v1/web/comment/list/') {
        return route.fulfill({ json: { status_code: 0, comments: mockThread.filter(item => !item.reply_id) } });
      }
      if (withThread && url.pathname === '/aweme/v1/web/comment/list/reply/') {
        const comments = mockThread.filter(item => item.reply_id === '101')
          .map(item => item.cid === '102' ? { ...item, text: incoming } : item);
        if (searchMode === 'loaded-duplicate') comments.push({ ...comments.find(item => item.cid === '102'), cid: '109' });
        return route.fulfill({ json: { status_code: 0, comments } });
      }
      if (url.pathname === '/posted') posted.push(url.searchParams.get('id'));
      if (url.pathname === '/comments-open') commentClicks++;
      if (url.pathname === '/context-expanded') contextExpansions++;
      if (url.pathname === '/comment-scrolled') commentScrolls++;
      if (url.pathname === '/thread-expanded') expandedThreads.push(url.searchParams.get('id'));
      if (url.href === INBOX_URL) inboxLoads++;
      const body = ['/posted', '/comments-open', '/context-expanded', '/comment-scrolled', '/thread-expanded'].includes(url.pathname) ? ''
        : /^\/(?:video|note)\//.test(url.pathname) || url.searchParams.has('modal_id')
          ? videoHtml(duplicate, recipient, url.searchParams.get('from') === 'video' ? undefined : opening, withThread, thirdLayer, searchMode, incoming, parentAnchor)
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
      generateReply: thirdLayer ? async (...args) => {
        const answer = await generateReply(...args);
        await page.evaluate(() => window.hideTargetOnScroll());
        return answer;
      } : generateReply,
      includeCommentContext,
      keywordRules,
      send,
      onlyFrom: sender,
      reopenMs: updateOnReopen ? 400 : undefined,
      log: message => logs.push(message),
      claim: async () => { claims++; return claimable; },
    }).catch(error => logs.push(error.message));
    await until(() => logs.includes('开始监听新 @ 和回复通知'), logs);

    await page.evaluate(({ sender, incoming, commentId, destination, updateOnReopen, opening, timeLabel, repeatedNotice,
      noticeKind, headingFirst, parentAnchor, combined }) => {
      const makeNotice = (kind, id) => {
        const row = document.createElement('div');
        if (!repeatedNotice) row.dataset.noticeId = id;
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
        const labelText = kind === 'reply' ? '回复了你的评论' : '在评论中提到了你';
        if (opening === 'auto-nested' || headingFirst) {
          const excerpt = document.createElement('div');
          excerpt.textContent = incoming;
          excerpt.onclick = event => {
            if (opening !== 'auto-nested') return;
            event.stopPropagation();
            location.assign('/?modal_id=555&from=comment' + (parentAnchor ? '&commentId=101' : ''));
          };
          const label = document.createElement('div');
          label.textContent = labelText + timeLabel;
          if (headingFirst) body.append(label, excerpt);
          else body.append(excerpt, label);
        } else {
          body.textContent = incoming + ' ' + labelText + timeLabel;
        }
        row.append(author, body);
        return row;
      };
      const rows = [makeNotice(noticeKind, 'new')];
      if (combined) rows.unshift(makeNotice('reply', 'new-reply'));
      const publish = () => document.querySelector('#items').prepend(...rows);
      if (updateOnReopen) document.addEventListener('notifications-opened', publish, { once: true });
      else publish();
    }, { sender, incoming, commentId, destination, updateOnReopen, opening, timeLabel, repeatedNotice,
      noticeKind, headingFirst, parentAnchor, combined });

    await until(() => logs.some(message => message.includes(expected)), logs);
    if (combined) await until(() => logs.some(message => message.startsWith('同一条评论已处理')), logs, 14_000);
    assert.equal(logs.filter(message => message.startsWith('收到 ')).length, combined ? 2 : 1);
    if (noticeKind === 'reply' || combined) assert.ok(logs.includes(`收到 ${sender} 的回复通知`));
    if (expected === '已在原评论下看到回复') await until(() => posted.length === 1, logs);
    else assert.deepEqual(posted, []);
    if (updateOnReopen) assert.equal(inboxLoads, 1);
    if (opening === 'auto-nested') assert.equal(commentClicks, 0);
    if (thirdLayer) {
      assert.equal(contextExpansions, 0);
      assert.ok(logs.includes('已重新定位原评论'));
    }
    if (searchMode) {
      assert.equal(commentScrolls, 0);
      if (searchMode === 'known') await until(() => expandedThreads.length > 0, logs);
      assert.deepEqual(expandedThreads, searchMode === 'known' ? ['tooltip_101'] : []);
    }
    if (searchMode === 'author-title') assert.ok(logs.includes('通知未带评论 ID，已按作者和正文定位原评论'));
    if (searchMode === 'loaded-author') assert.ok(logs.includes('已从抖音加载的评论数据确认原评论 ID 102'));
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
    keywordRules: [{ keywords: ['Bot', '跳过'], action: 'skip' }],
  });
  assert.deepEqual(result, { claims: 1, posted: ['tooltip_102'] });
});

test('直接回复 Bot 可触发 AI，跳转指向旧评论时仍回复到新的楼中楼', async () => {
  const incoming = '还有手机版吗？ @朋友';
  const result = await runScenario({
    noticeKind: 'reply', incoming, opening: 'auto-nested', parentAnchor: true, withThread: true,
    send: true, expected: '已在原评论下看到回复',
    generateReply: async (text, work) => {
      assert.equal(text, incoming);
      assert.equal(work.thread.current.id, '102');
      assert.equal(work.thread.current.parentId, '104');
      assert.ok(work.thread.history.some(item => item.id === '104' && item.author === 'Bot'));
      return reply;
    },
  });
  assert.deepEqual(result, { claims: 1, posted: ['tooltip_102'] });
});

test('直接回复中命中同一规则的任意关键词时跳过 AI 和发送', async () => {
  const result = await runScenario({
    noticeKind: 'reply', incoming: '这是一条ＳＫＩＰ测试', commentId: '102',
    send: true, expected: '命中关键词 "skip"，按规则不回复',
    keywordRules: [{ keywords: ['跳过', 'skip'], action: 'skip' }],
    generateReply: async () => assert.fail('命中规则后不应调用 AI'),
  });
  assert.deepEqual(result, { claims: 0, posted: [] });
});

test('直接回复通知的动作在正文前时可预览', async () => {
  const incoming = '那第二阶段怎么办？';
  await runScenario({
    noticeKind: 'reply', headingFirst: true, incoming, opening: 'auto-nested',
    send: false, expected: `预览：${reply}`,
    generateReply: async text => {
      assert.equal(text, incoming);
      return reply;
    },
  });
});

test('同一条评论同时有 @ 和回复通知时，只处理一次', async () => {
  const result = await runScenario({
    combined: true, destination: 'popup', duplicate: true, commentId: '102',
    send: true, expected: '已在原评论下看到回复',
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

test('楼中楼上下文按 ID 向上追溯，保留主评论和上文作者', async () => {
  let thread;
  await runScenario({
    opening: 'auto-nested', withThread: true, send: false, expected: `预览：${reply}`,
    generateReply: async (text, work) => {
      assert.equal(text, '这是什么游戏？');
      thread = work.thread;
      return reply;
    },
  });
  assert.deepEqual(thread.current, { id: '102', author: sender, parentId: '104', replyTo: 'Bot' });
  assert.deepEqual(thread.history.map(({ id, relation, author }) => [id, relation, author]), [
    ['101', '主评论', '首评作者'], ['103', '更早上文', '另一个 AI'], ['104', '直接回复的评论', 'Bot'],
  ]);
});

test('关闭同楼评论后，待回复的评论照常走 AI 预览', async () => {
  await runScenario({
    opening: 'auto-nested', withThread: true, includeCommentContext: false, send: false, expected: `预览：${reply}`,
    generateReply: async (text, work) => {
      assert.equal(text, '这是什么游戏？');
      assert.equal(work.thread, undefined);
      return reply;
    },
  });
});

test('三层回复缺少直接上文时不下拉展开，原评论节点更新后按 ID 回到原位', async () => {
  const result = await runScenario({
    opening: 'auto-nested', thirdLayer: true, send: true, expected: '已在原评论下看到回复',
    generateReply: async (text, work) => {
      assert.equal(text, '这是什么游戏？');
      assert.deepEqual(work.thread.history.map(item => item.id), ['101']);
      return '回复到第三层';
    },
  });
  assert.deepEqual(result, { claims: 1, posted: ['tooltip_102'] });
});

test('通知指定的原评论缺失时，保持位置且不展开其它楼', async () => {
  const result = await runScenario({
    searchMode: 'missing', commentId: '777', send: true, expected: '没有唯一匹配的原评论（ID 777 尚未显示）',
  });
  assert.deepEqual(result, { claims: 0, posted: [] });
});

test('能确认目标所属楼时，只在原地展开这一楼', async () => {
  await runScenario({
    opening: 'auto-nested', withThread: true, searchMode: 'known', send: false, expected: `预览：${reply}`,
  });
});

test('通知没有评论 ID 时按完整作者属性定位带回复对象的楼中楼', async () => {
  const result = await runScenario({
    opening: 'auto-nested', searchMode: 'author-title', send: true, expected: '已在原评论下看到回复',
  });
  assert.deepEqual(result, { claims: 1, posted: ['tooltip_102'] });
});

test('楼中楼昵称缩写且通知无评论 ID 时，用已加载的数据确认目标', async () => {
  const result = await runScenario({
    opening: 'auto-nested', searchMode: 'loaded-author', withThread: true, send: true, expected: '已在原评论下看到回复',
  });
  assert.deepEqual(result, { claims: 1, posted: ['tooltip_102'] });
});

test('加载数据中有两条同昵称同正文的回复时跳过', async () => {
  const result = await runScenario({
    opening: 'auto-nested', searchMode: 'loaded-duplicate', withThread: true, send: true,
    expected: '原评论匹配到多条（已加载评论中有同作者同正文）',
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
