import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { chromium } from 'playwright-core';
import { collectWorkContext, videoSampleTimes } from './work-context.mjs';

test('按时长分布采样，优先使用有效的评论时间点', () => {
  assert.deepEqual(videoSampleTimes(60, '这个动作怎么做'), [6, 21, 39, 54]);
  assert.deepEqual(videoSampleTimes(60, '0：42 是什么'), [12, 39, 42, 45]);
  assert.deepEqual(videoSampleTimes(120, '1分23秒开始是什么'), [24, 80, 83, 86]);
  assert.deepEqual(videoSampleTimes(6, '9:59 是什么'), [0.6, 2.1, 3.9, 5.4]);
  assert.deepEqual(videoSampleTimes(Infinity, '直播'), []);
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
    await page.locator('xg-video-container').evaluate(player => { player.style.marginTop = '1800px'; });
    const offscreen = await collectWorkContext(page, '有什么颜色？', options);
    assert.deepEqual(offscreen.frames, []);
    assert.equal(await page.evaluate(() => window.scrollY), 0);
  } finally {
    await browser.close();
  }
});
