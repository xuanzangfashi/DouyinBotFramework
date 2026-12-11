import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

const photoMarker = 'data-douyin-bot-photo';

export async function readPhotoGallery(page, videoTarget) {
  return page.evaluate(target => {
    const note = /^\/note\/\d+\/?$/.test(location.pathname);
    const visible = node => node.getClientRects().length && getComputedStyle(node).visibility === 'visible';
    const slideSelector = '.dySwiperSlide, [data-e2e="note-slide"]';
    const roots = selector => [...document.querySelectorAll(selector)].filter(node => visible(node) && node.querySelector(slideSelector));
    const active = roots('[data-e2e="feed-active-video"]');
    const player = roots('[data-e2e="note-detail"] [data-e2e="player-container"], [data-e2e="player-container"].note-detail-container');
    const candidates = active.length ? active : player;
    if (candidates.length !== 1) {
      const notePlayer = [...document.querySelectorAll('[data-e2e="note-detail"], .note-detail-container')]
        .some(visible);
      return note || notePlayer || candidates.length ? [] : null;
    }
    const slides = [...candidates[0].querySelectorAll(slideSelector)]
      .filter(slide => !slide.matches('.swiper-slide-duplicate') && !slide.parentElement.closest(slideSelector));
    const media = new Map();
    for (const [position, slide] of slides.entries()) {
      const sourceIndex = slide.getAttribute('data-swiper-slide-index');
      const index = sourceIndex !== null && /^\d+$/.test(sourceIndex) ? Number(sourceIndex) + 1 : position + 1;
      if (media.has(index)) continue;
      const video = [...slide.querySelectorAll('video')].find(node => visible(node) && (node.readyState < 1 || node.videoWidth));
      if (video) {
        if (target?.index === index) video.setAttribute(target.marker, target.token);
        media.set(index, { index, video: true, ready: Boolean(video.currentSrc || video.src || video.querySelector('source[src]')) });
        continue;
      }
      const photos = [...slide.querySelectorAll('img')].map(img => {
        const sources = [img.currentSrc, img.src];
        const source = sources.find(url => /^(?:https?:|blob:)/i.test(url)) ??
          sources.find(url => /^data:image\/(?!svg)/i.test(url));
        const ready = Boolean(source && img.complete && img.naturalWidth && img.currentSrc === source);
        return { source, ready, referrerPolicy: img.referrerPolicy, crossOrigin: img.crossOrigin };
      });
      const photo = photos.find(img => img.ready && /^(?:https?:|blob:)/i.test(img.source)) ??
        photos.find(img => /^(?:https?:|blob:)/i.test(img.source)) ??
        photos.find(img => img.ready) ?? photos.find(img => img.source);
      const url = photo?.source && new URL(photo.source);
      const animated = url && (/^data:image\/(?:gif|apng)[;,]/i.test(photo.source) ||
        /\.(?:gif|apng)(?:$|[~:/])/i.test(url.pathname) ||
        ['format', 'image_format'].some(key => /^(?:gif|apng)$/i.test(url.searchParams.get(key))));
      media.set(index, { index, ...photo, ...(animated && { animated: true }) });
    }
    return [...media.values()].sort((a, b) => a.index - b.index);
  }, videoTarget);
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
        image.style.cssText = `position:fixed;top:0;left:0;z-index:2147483647;width:${width}px;height:${height}px;opacity:1;visibility:visible!important;pointer-events:none`;
        document.body.append(image);
        return { screenshot: true };
      }
    }, { photo, token, photoMarker, timeout: Math.min(2_500, deadline - Date.now()) });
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

export async function collectPhotos(page, gallery, { signal, sameWork, captureVideo }) {
  const readyDeadline = Date.now() + 4_000;
  let signature;
  while (!signal.aborted && sameWork()) {
    const ready = gallery.length && gallery.every(photo => photo.ready);
    const current = ready && JSON.stringify(gallery);
    if ((ready && current === signature) || Date.now() >= readyDeadline) break;
    signature = current;
    await sleep(200);
    gallery = await readPhotoGallery(page) ?? [];
  }
  const pictures = [];
  for (const photo of gallery) {
    if (signal.aborted || !sameWork()) break;
    const deadline = Date.now() + (photo.video ? 10_000 : 4_000);
    const picture = photo.video
      ? await captureVideo?.(photo.index, deadline).catch(() => null)
      : photo.source && await capturePhoto(page, photo, deadline, sameWork, signal).catch(() => null);
    if (picture) pictures.push(photo.animated ? { ...picture, animated: true } : picture);
  }
  return pictures;
}
