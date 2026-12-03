import { randomUUID } from 'node:crypto';

const photoMarker = 'data-douyin-bot-photo';

export async function readPhotoGallery(page) {
  return page.evaluate(() => {
    const note = /^\/note\/\d+\/?$/.test(location.pathname);
    const visible = node => node.getClientRects().length && getComputedStyle(node).visibility === 'visible';
    const slideSelector = '.dySwiperSlide, [data-e2e="note-slide"]';
    const roots = selector => [...document.querySelectorAll(selector)].filter(node => visible(node) && node.querySelector(slideSelector));
    const active = roots('[data-e2e="feed-active-video"]');
    const player = roots('[data-e2e="note-detail"] [data-e2e="player-container"], [data-e2e="player-container"].note-detail-container');
    const candidates = active.length ? active : player;
    if (candidates.length !== 1) return note || candidates.length ? [] : null;
    const slides = [...candidates[0].querySelectorAll(slideSelector)]
      .filter(slide => !slide.matches('.swiper-slide-duplicate') && !slide.parentElement.closest(slideSelector));
    const images = new Map();
    for (const [position, slide] of slides.entries()) {
      const sourceIndex = slide.getAttribute('data-swiper-slide-index');
      const index = sourceIndex !== null && /^\d+$/.test(sourceIndex) ? Number(sourceIndex) + 1 : position + 1;
      const photos = [...slide.querySelectorAll('img')].filter(img =>
        (img.currentSrc || img.getAttribute('src')?.trim()) && /^(?:https?:|blob:|data:image\/)/i.test(img.currentSrc || img.src));
      const photo = photos.find(img => img.naturalWidth > 0) ?? photos[0];
      if (photo && !images.has(index)) images.set(index, {
        index, source: photo.currentSrc || photo.src, referrerPolicy: photo.referrerPolicy, crossOrigin: photo.crossOrigin,
      });
    }
    return [...images.values()].sort((a, b) => a.index - b.index);
  });
}

export function selectPhotos(gallery, comment) {
  if (gallery.length <= 4) return gallery;
  const digits = '一二三四五六七八九';
  const digit = part => part === '两' ? 2 : digits.indexOf(part) + 1;
  const number = value => {
    if (/^\d+$/.test(value)) return Number(value);
    if (!value.includes('十')) return digit(value);
    const [tens, ones] = value.split('十');
    return (tens ? digit(tens) : 1) * 10 + (ones ? digit(ones) : 0);
  };
  const requested = new Set([...comment.matchAll(/第\s*(\d{1,2}|[一二两三四五六七八九]?十[一二三四五六七八九]?|[一二两三四五六七八九])\s*[张幅图]/g)]
    .map(match => number(match[1])));
  const relevant = gallery.filter(photo => requested.has(photo.index)).slice(0, 4);
  for (const slot of [0, 3, 1, 2]) {
    if (relevant.length >= 4) break;
    const candidate = gallery[Math.round(slot * (gallery.length - 1) / 3)];
    if (!relevant.includes(candidate)) relevant.push(candidate);
  }
  return relevant.sort((a, b) => a.index - b.index);
}

async function capturePhoto(page, photo, deadline, sameWork, signal) {
  const token = randomUUID();
  const selector = `img[${photoMarker}="${token}"]`;
  const locator = page.locator(selector);
  try {
    const result = await page.evaluate(async ({ photo, token, photoMarker, timeout }) => {
      const image = new Image();
      if (photo.referrerPolicy) image.referrerPolicy = photo.referrerPolicy;
      if (photo.crossOrigin !== null) image.crossOrigin = photo.crossOrigin;
      image.src = photo.source;
      let timer;
      try {
        await Promise.race([image.decode(), new Promise((_, reject) => { timer = setTimeout(reject, timeout); })]);
      } catch {
        return null;
      } finally {
        clearTimeout(timer);
      }
      const size = Math.min(1, 1024 / Math.max(image.naturalWidth, image.naturalHeight));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(image.naturalWidth * size));
      canvas.height = Math.max(1, Math.round(image.naturalHeight * size));
      try {
        canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
        return { image: canvas.toDataURL('image/jpeg', 0.78) };
      } catch {
        // Render the single CDN image when cross-origin canvas export is unavailable.
        const screen = Math.min(size, (innerWidth - 4) / image.naturalWidth, (innerHeight - 4) / image.naturalHeight);
        const width = Math.max(1, Math.floor(image.naturalWidth * screen));
        const height = Math.max(1, Math.floor(image.naturalHeight * screen));
        image.setAttribute(photoMarker, token);
        image.style.cssText = `position:fixed;top:0;left:0;z-index:2147483647;width:${width}px;height:${height}px;opacity:0;pointer-events:none`;
        document.body.append(image);
        return { screenshot: true };
      }
    }, { photo, token, photoMarker, timeout: Math.min(1_500, deadline - Date.now()) });
    if (!result || signal.aborted || !sameWork()) return null;
    if (result.image) return { index: photo.index, image: result.image };
    const timeout = Math.min(1_500, deadline - Date.now());
    if (timeout < 200) return null;
    const jpeg = await locator.screenshot({
      type: 'jpeg', quality: 72, scale: 'css', timeout,
      style: `body * { visibility: hidden !important; } ${selector} { visibility: visible !important; opacity: 1 !important; }`,
    });
    if (!sameWork() || signal.aborted || jpeg.length > 750_000) return null;
    return { index: photo.index, image: `data:image/jpeg;base64,${jpeg.toString('base64')}` };
  } finally {
    await locator.evaluateAll(nodes => nodes.forEach(node => node.remove())).catch(() => {});
  }
}

export async function collectPhotos(page, gallery, text, { signal, sameWork }) {
  const deadline = Date.now() + 8_000;
  const pictures = [];
  for (const photo of selectPhotos(gallery, text)) {
    if (signal.aborted || !sameWork() || deadline - Date.now() < 200) break;
    const picture = await capturePhoto(page, photo, deadline, sameWork, signal).catch(() => null);
    if (picture) pictures.push(picture);
  }
  return pictures;
}
