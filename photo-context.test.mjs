import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright-core';
import { visionTestImage } from './ai-reply.mjs';
import { readPhotoGallery, selectPhotos } from './photo-context.mjs';
import { collectWorkContext } from './work-context.mjs';

test('配图超过四张时优先保留评论点名的编号', () => {
  const gallery = Array.from({ length: 9 }, (_, index) => ({ index: index + 1 }));
  const indices = comment => selectPhotos(gallery, comment).map(({ index }) => index);
  assert.deepEqual(indices('这个作品拍得好'), [1, 4, 6, 9]);
  assert.deepEqual(indices('第三张和第 8 张是什么'), [1, 3, 8, 9]);
});

test('弹层图文只采集当前作品轮播里的配图，保留原有编号', async () => {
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
      body: `<div data-e2e="note-detail"><div data-e2e="player-container">${slide(6)}</div></div>
        <main data-e2e="feed-active-video">
          <p data-e2e="video-desc">图文作品里的三张配图。</p>
          <div class="focusPanel">
            ${slide(2, 'swiper-slide-duplicate')}
            ${slide(0, '', '<img src="https://images.example.test/zoom.png" width="10" height="10">')}
            ${slide(1)}${slide(2)}
          </div>
          <img src="https://images.example.test/avatar.png" width="32" height="32">
        </main>`,
    }));
    await page.goto(modal);
    const options = { signal: new AbortController().signal, sameWork: () => page.url() === modal };
    const gallery = await readPhotoGallery(page);
    assert.deepEqual(gallery.map(photo => new URL(photo.source).pathname), ['/photo-0.png', '/photo-1.png', '/photo-2.png']);
    const textOnly = await collectWorkContext(page, '这是什么？', options);
    assert.equal(textOnly.kind, 'photo');
    assert.equal(textOnly.description, '图文作品里的三张配图。');
    assert.deepEqual(textOnly.photos, []);
    const result = await collectWorkContext(page, '第三张是什么？', { ...options, includeVisuals: true });
    assert.equal(result.visualStatus, '已采集');
    assert.deepEqual(result.photos.map(photo => photo.index), [1, 2, 3]);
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
