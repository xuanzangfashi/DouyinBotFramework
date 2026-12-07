import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { chromium } from 'playwright-core';
import { generateAiReply } from './ai-reply.mjs';
import { collectWorkContext, videoSampleTimes } from './work-context.mjs';

test('按时长分布采样，优先使用有效的评论时间点', () => {
  assert.deepEqual(videoSampleTimes(60, '这个动作怎么做'), [6, 21, 39, 54]);
  assert.deepEqual(videoSampleTimes(60, '0：42 是什么'), [12, 39, 42, 45]);
  assert.deepEqual(videoSampleTimes(120, '1分23秒开始是什么'), [24, 80, 83, 86]);
  assert.deepEqual(videoSampleTimes(6, '9:59 是什么'), [0.6, 2.1, 3.9, 5.4]);
  assert.deepEqual(videoSampleTimes(60, '这个动作怎么做', 1), [30]);
  assert.deepEqual(videoSampleTimes(60, '0:42 是什么', 1), [42]);
  assert.deepEqual(videoSampleTimes(60, '这个动作怎么做', 6), [6, 15.6, 25.2, 34.8, 44.4, 54]);
  assert.equal(videoSampleTimes(60, '0:00 是什么', 12).length, 12);
  assert.deepEqual(videoSampleTimes(Infinity, '直播'), []);
});

test('读取作品作者与发布资料，并忽略推荐和评论中的属地', async t => {
  const browser = await chromium.launch({ channel: process.env.BOT_TEST_BROWSER || 'chrome' });
  try {
    const page = await browser.newPage();
    const url = 'https://watch.example.test/video/123';
    await page.route(url, route => route.fulfill({
      contentType: 'text/html; charset=utf-8',
      body: `<title>山谷旅行 - 抖音</title>
        <main data-e2e="video-detail">
          <div data-e2e="detail-video-info">
            <h1>山谷旅行 <a href="/search/雨后">#雨后</a></h1>
            <p data-e2e="video-desc">跟着溪流走 #徒步</p>
            <span data-e2e="detail-video-publish-time">发布时间：2026-11-16 18:58</span>
          </div>
          <aside data-e2e="related-video">
            <div data-e2e="user-info">
              <a href="/user/123"></a><a href="/user/123">走山的人</a>
              <span>IP属地：云南</span>
            </div>
            <p data-e2e="video-author">推荐作品作者</p>
            <a href="/hashtag/999">#推荐标签</a>
          </aside>
          <section data-e2e="comment-list"><span data-e2e="author-ip-location">广东</span></section>
        </main>`,
    }));
    await page.goto(url);
    const options = { includeVisuals: false, signal: new AbortController().signal, sameWork: () => page.url() === url };
    const result = await collectWorkContext(page, '这是哪里？', options);
    assert.equal(result.title, '山谷旅行 #雨后');
    assert.equal(result.description, '跟着溪流走 #徒步');
    assert.equal(result.author, '走山的人');
    assert.deepEqual(result.tags, ['雨后', '徒步']);
    assert.equal(result.publishedAt, '2026-11-16 18:58');
    assert.equal(result.authorRegion, '云南');

    let input;
    t.mock.method(globalThis, 'fetch', async (_url, options) => {
      input = JSON.parse(JSON.parse(options.body).messages.at(-1).content);
      return new Response(JSON.stringify({ choices: [{ message: { content: '这是山谷旅行的片段。' } }] }));
    });
    await generateAiReply({ baseUrl: 'http://127.0.0.1:1/v1', model: 'fixture' }, '这是哪里？', { work: result });
    assert.equal(input.作者昵称, '走山的人');
    assert.deepEqual(input.作品标签, ['雨后', '徒步']);
    assert.equal(input.发布时间, '2026-11-16 18:58');
    assert.equal(input.作者公开IP属地, '云南');
  } finally {
    await browser.close();
  }
});

test('弹层只读取当前作品的资料，缺失字段和原始 IP 地址会被省略', async () => {
  const browser = await chromium.launch({ channel: process.env.BOT_TEST_BROWSER || 'chrome' });
  try {
    const page = await browser.newPage();
    const url = 'https://watch.example.test/jingxuan?modal_id=456';
    await page.route(url, route => route.fulfill({
      contentType: 'text/html; charset=utf-8',
      body: `<title>背景作品</title>
        <meta name="author" content="背景作者">
        <meta property="article:published_time" content="2025-01-01">
        <main data-e2e="video-detail">
          <span data-e2e="video-author">推荐作者</span>
          <p data-e2e="video-desc">背景文案 #背景标签</p>
        </main>
        <div data-e2e="feed-active-video">
          <p data-e2e="video-desc">当前图文</p>
          <div data-e2e="note-slide"></div>
          <span data-e2e="author-ip-location">203.0.113.18</span>
          <div data-e2e="comment-item"><span data-e2e="author-ip-location">上海</span></div>
        </div>`,
    }));
    await page.goto(url);
    const options = {
      includeVisuals: false, signal: new AbortController().signal, sameWork: () => page.url() === url,
    };
    const result = await collectWorkContext(page, '这是哪里？', options);
    assert.equal(result.description, '当前图文');
    for (const field of ['author', 'tags', 'publishedAt', 'authorRegion']) assert.equal(Object.hasOwn(result, field), false);
    await page.locator('[data-e2e="feed-active-video"]').evaluate(active => {
      const detail = document.createElement('main');
      detail.dataset.e2e = 'note-detail';
      active.before(detail);
      detail.append(active);
      const author = document.createElement('span');
      author.dataset.e2e = 'video-author';
      author.textContent = '当前图文作者';
      const time = document.createElement('span');
      time.dataset.e2e = 'note-publish-time';
      time.textContent = '发布于昨天 18:30';
      detail.append(author, time);
    });
    const complete = await collectWorkContext(page, '这是哪里？', options);
    assert.equal(complete.author, '当前图文作者');
    assert.equal(complete.publishedAt, '昨天 18:30');
  } finally {
    await browser.close();
  }
});

test('浏览器采样读到不同颜色的真实视频帧，跨域时画面不会包含覆盖层', async () => {
  const clip = await readFile(new URL('./test/fixtures/video-colors.webm', import.meta.url));
  const browser = await chromium.launch({ channel: process.env.BOT_TEST_BROWSER || 'chrome' });
  try {
    const page = await browser.newPage();
    await page.route('**/colors.webm', route => {
      const [, start, end] = (route.request().headers().range ?? '').match(/^bytes=(\d+)-(\d*)$/) ?? [];
      const from = start ? Number(start) : 0;
      const to = end ? Math.min(clip.length - 1, Number(end)) : clip.length - 1;
      return route.fulfill({
        status: start ? 206 : 200,
        headers: {
          'Content-Type': 'video/webm',
          'Accept-Ranges': 'bytes',
          ...(start && { 'Content-Range': `bytes ${from}-${to}/${clip.length}` }),
        },
        body: clip.subarray(from, to + 1),
      });
    });
    await page.route('https://watch.example.test/video/123', route => route.fulfill({
      contentType: 'text/html; charset=utf-8',
      body: `<title>颜色演示 - 抖音</title>
        <header><video style="width:50px;height:25px"></video></header>
        <xg-video-container style="position:relative;display:inline-block">
          <video preload="auto" width="160" height="90" src="https://media.example.test/colors.webm"></video>
          <div style="position:absolute;inset:0;background:magenta"></div>
        </xg-video-container>
        <p data-e2e="video-desc">依次显示红、绿、蓝、黄。</p>`,
    }));
    const workUrl = 'https://watch.example.test/video/123';
    await page.goto(workUrl);
    const options = { includeVisuals: true, signal: new AbortController().signal, sameWork: () => page.url() === workUrl };
    const result = await collectWorkContext(page, '有什么颜色？', options);
    assert.equal(result.title, '颜色演示');
    assert.equal(result.description, '依次显示红、绿、蓝、黄。');
    assert.equal(result.visualStatus, '已采样');
    assert.deepEqual(result.frames.map(frame => frame.time), [0.6, 2.1, 3.9, 5.4]);
    const colors = await page.evaluate(async frames => {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 1;
      const context = canvas.getContext('2d');
      const colors = [];
      for (const frame of frames) {
        const image = new Image();
        image.src = frame.image;
        await image.decode();
        context.drawImage(image, 0, 0, 1, 1);
        colors.push([...context.getImageData(0, 0, 1, 1).data].slice(0, 3).map(channel => channel > 120));
      }
      return colors;
    }, result.frames);
    assert.deepEqual(colors, [[true, false, false], [false, true, false], [false, false, true], [true, true, false]]);
    assert.equal(await page.locator('xg-video-container video').evaluate(video => video.currentTime), 0);
    assert.equal(await page.locator('video[data-douyin-bot-frame]').count(), 0);
    const limited = await collectWorkContext(page, '有什么颜色？', { ...options, videoFrameCount: 2 });
    assert.deepEqual(limited.frames.map(frame => frame.time), [0.6, 5.4]);
    await page.locator('xg-video-container').evaluate(player => { player.style.marginTop = '1800px'; });
    const offscreen = await collectWorkContext(page, '有什么颜色？', options);
    assert.deepEqual(offscreen.frames, []);
    assert.equal(await page.evaluate(() => window.scrollY), 0);
  } finally {
    await browser.close();
  }
});
