import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { chromium } from 'playwright-core';
import { visionTestImage } from './ai-reply.mjs';
import { readPhotoGallery } from './photo-context.mjs';
import { collectWorkContext } from './work-context.mjs';

test('混排轮播保留所有位置，并截取离屏视频和动图', async () => {
  const clip = await readFile(new URL('./test/fixtures/video-colors.webm', import.meta.url));
  const gif = 'data:image/gif;base64,R0lGODlhDAAMAIEAAP8AAAAAAAAAAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQAMgAAACwAAAAADAAMAAAIFgABCBxIsKDBgwgTKlzIsKHDhxARBgQAIfkEATIAAQAsAAAAAAwADACBAAD/AAAAAAAAAAAACBYAAQgcSLCgwYMIEypcyLChw4cQEQYEADs=';
  const browser = await chromium.launch({ channel: process.env.BOT_TEST_BROWSER || 'chrome' });
  try {
    const page = await browser.newPage({ viewport: { width: 900, height: 700 } });
    const url = 'https://watch.example.test/note/123';
    await page.route('https://media.example.test/colors.webm', route => {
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
    await page.route(url, route => route.fulfill({
      contentType: 'text/html; charset=utf-8',
      body: `<main data-e2e="note-detail"><div data-e2e="player-container">
        <div class="dySwiperSlide"><img id="lazy" width="64" height="64"><video style="display:none"></video></div>
        <div class="dySwiperSlide"><video preload="auto" width="160" height="90" style="position:absolute;left:2000px"
          src="https://media.example.test/colors.webm"></video></div>
        <div class="dySwiperSlide"><img width="64" height="64" src="${visionTestImage}"></div>
        <div class="dySwiperSlide"><img width="12" height="12" src="${gif}"></div>
        <div class="dySwiperSlide"><img width="64" height="64" src="${visionTestImage}"></div>
        <video style="display:none"></video>
      </div></main>
      <script>setTimeout(() => { document.querySelector('#lazy').src = '${visionTestImage}'; }, 650);</script>`,
    }));
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    const result = await collectWorkContext(page, '第 2 段视频 0:04 是什么颜色？', {
      includeVisuals: true, signal: new AbortController().signal, sameWork: () => page.url() === url,
    });
    assert.equal(result.kind, 'mixed');
    assert.deepEqual(result.photos.map(({ index, time, animated }) => [index, time, animated]), [
      [1, undefined, undefined], [2, 4, undefined], [3, undefined, undefined], [4, undefined, true], [5, undefined, undefined],
    ]);
    assert.ok(result.photos.every(photo => photo.image.startsWith('data:image/jpeg;base64,')));
    const values = await page.evaluate(async source => {
      const image = new Image();
      image.src = source;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 1;
      const context = canvas.getContext('2d');
      context.drawImage(image, -image.width / 2, -image.height / 2);
      return [...context.getImageData(0, 0, 1, 1).data].slice(0, 3);
    }, result.photos[1].image);
    assert.ok(values[2] > 180 && values[0] < 40 && values[1] < 40, JSON.stringify(values));
    assert.equal(await page.locator('video[data-douyin-bot-frame]').count(), 0);
    assert.equal(await page.evaluate(() => window.scrollX), 0);
  } finally {
    await browser.close();
  }
});

test('弹层图文采集当前作品轮播里的全部九张配图，保留原有编号', async () => {
  const browser = await chromium.launch({ channel: process.env.BOT_TEST_BROWSER || 'chrome' });
  try {
    const page = await browser.newPage();
    const modal = 'https://watch.example.test/jingxuan?modal_id=123';
    const png = Buffer.from(visionTestImage.split(',')[1], 'base64');
    await page.route('https://images.example.test/**', route => route.fulfill({ contentType: 'image/png', body: png }));
    const slide = (index, extraClass = '', other = '') => `<div class="dySwiperSlide ${extraClass}" data-swiper-slide-index="${index}">
      <img width="64" height="64" src="https://images.example.test/photo-${index}.png">${other}
    </div>`;
    await page.route(modal, route => route.fulfill({
      contentType: 'text/html; charset=utf-8',
      body: `<div data-e2e="note-detail"><div data-e2e="player-container">${slide(12)}</div></div>
        <main data-e2e="feed-active-video">
          <p data-e2e="video-desc">图文作品里的九张配图。</p>
          <div class="focusPanel">
            ${slide(2, 'swiper-slide-duplicate')}
            ${slide(0, '', '<img src="https://images.example.test/zoom.png" width="10" height="10">')}
            ${Array.from({ length: 8 }, (_, index) => slide(index + 1)).join('')}
          </div>
          <img src="https://images.example.test/avatar.png" width="32" height="32">
        </main>`,
    }));
    await page.goto(modal);
    const options = { signal: new AbortController().signal, sameWork: () => page.url() === modal };
    const gallery = await readPhotoGallery(page);
    assert.deepEqual(gallery.map(photo => new URL(photo.source).pathname), Array.from({ length: 9 }, (_, index) => `/photo-${index}.png`));
    const textOnly = await collectWorkContext(page, '这是什么？', options);
    assert.equal(textOnly.kind, 'photo');
    assert.equal(textOnly.description, '图文作品里的九张配图。');
    assert.deepEqual(textOnly.photos, []);
    const result = await collectWorkContext(page, '第三张是什么？', { ...options, includeVisuals: true });
    assert.equal(result.visualStatus, '已采集');
    assert.deepEqual(result.photos.map(photo => photo.index), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
    assert.ok(result.photos.every(photo => photo.image.startsWith('data:image/jpeg;base64,')));
    const color = await page.evaluate(async source => {
      const image = new Image();
      image.src = source;
      await image.decode();
      const canvas = document.createElement('canvas');
      const context = canvas.getContext('2d');
      context.drawImage(image, 0, 0);
      return [...context.getImageData(20, 20, 1, 1).data].slice(0, 3);
    }, result.photos[0].image);
    assert.ok(color[2] > 190 && color[2] - color[0] > 100 && color[2] - color[1] > 70);
    assert.equal(await page.locator('[data-douyin-bot-photo]').count(), 0);
  } finally {
    await browser.close();
  }
});
