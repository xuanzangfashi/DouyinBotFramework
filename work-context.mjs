import { randomUUID } from 'node:crypto';
import { collectPhotos, readPhotoGallery } from './photo-context.mjs';

const activePlayer = '[data-e2e="feed-active-video"]';
const frameMarker = 'data-douyin-bot-frame';

export function videoSampleTimes(duration, comment) {
  if (!Number.isFinite(duration) || duration <= 0) return [];
  const text = comment.replaceAll('：', ':');
  const clocks = [...text.matchAll(/(?<![\d:])(\d{1,3}):([0-5]\d)(?::([0-5]\d))?(?![\d:])/g)]
    .map(([, first, second, third]) => third ? Number(first) * 3600 + Number(second) * 60 + Number(third)
      : Number(first) * 60 + Number(second));
  const spoken = [...text.matchAll(/(\d{1,3})\s*分(?:钟)?\s*(\d{1,2})\s*秒|(\d{1,4})\s*秒/g)]
    .map(([, minutes, seconds, onlySeconds]) => onlySeconds ? Number(onlySeconds) : Number(minutes) * 60 + Number(seconds));
  const requested = [...clocks, ...spoken].find(time => time >= 0 && time <= duration);
  const spread = duration < 3 ? [0.2, 0.8] : [0.1, 0.35, 0.65, 0.9];
  const raw = requested === undefined ? spread.map(fraction => duration * fraction)
    : [requested - 3, requested, requested + 3, requested < duration / 2 ? duration * 0.8 : duration * 0.2];
  const end = Math.max(0, duration - Math.min(0.08, duration * 0.02));
  return [...new Set(raw.map(time => Number(Math.min(end, Math.max(0, time)).toFixed(3))))].sort((a, b) => a - b);
}

export function videoTimestamp(seconds) {
  const tenths = Math.round(seconds * 10);
  const minutes = Math.floor(tenths / 600);
  const remainder = ((tenths % 600) / 10).toFixed(1).padStart(4, '0');
  return `${minutes}:${remainder}`;
}

async function readWorkText(page) {
  return page.evaluate(activePlayer => {
    const visible = node => node.getClientRects().length && getComputedStyle(node).visibility === 'visible';
    const text = node => (node?.innerText ?? '').replace(/\s+/g, ' ').trim();
    const candidates = [...document.querySelectorAll(activePlayer)].filter(visible);
    const roots = candidates.filter(node => !candidates.some(other => other !== node && other.contains(node)));
    const active = roots.length === 1 ? roots[0] : null;
    const standalone = /^\/(?:video|note)\/\d+\/?$/.test(location.pathname) &&
      !new URLSearchParams(location.search).has('modal_id');
    const meta = key => document.querySelector('meta[property="' + key + '"], meta[name="' + key + '"]')?.content?.trim();
    const titleNode = (active ?? (standalone ? document : null))?.querySelector('[data-e2e="video-title"]');
    const title = text(titleNode) || (standalone ? (meta('og:title') ?? document.title).replace(/\s*[-–|｜]\s*抖音\s*$/, '').trim() : '');
    const descriptions = [...(active ?? (standalone ? document : null))?.querySelectorAll(
      '[data-e2e="video-desc"], [data-e2e="video-description"], [data-e2e="video-detail-desc"]',
    ) ?? []].filter(visible).map(text).filter(Boolean);
    if (!descriptions.length && standalone) descriptions.push(meta('og:description') ?? meta('description') ?? '');
    return {
      title: /^(?:抖音|抖音精选)$/.test(title) ? '' : title.slice(0, 350),
      description: [...new Set(descriptions)].join('\n').trim().slice(0, 1_500),
    };
  }, activePlayer);
}

async function describePlayer(player) {
  return player.evaluate(video => {
    const subtitles = [];
    let length = 0;
    for (const track of video.textTracks) {
      if (!['captions', 'subtitles'].includes(track.kind)) continue;
      for (const cue of track.cues ?? []) {
        const text = cue.text?.trim().slice(0, 250);
        if (!text || length + text.length > 2_000 || subtitles.length >= 36) continue;
        subtitles.push({ time: cue.startTime, text });
        length += text.length;
      }
      if (subtitles.length) break;
    }
    return { duration: Number.isFinite(video.duration) ? video.duration : null, subtitles };
  }, undefined, { timeout: 1_500 });
}

async function seekFrame(player, time, source, timeout) {
  return player.evaluate(async (video, { time, source, timeout }) => {
    const sameVideo = () => video.isConnected && (video.currentSrc || video.src) === source;
    if (!sameVideo()) return null;
    if (Math.abs(video.currentTime - time) > 0.025 || video.seeking || video.readyState < 2) {
      const ready = await new Promise(resolve => {
        const finish = result => {
          clearTimeout(timer);
          video.removeEventListener('seeked', onSeek);
          video.removeEventListener('loadeddata', onSeek);
          video.removeEventListener('error', onError);
          resolve(result);
        };
        const onSeek = () => {
          if (!video.seeking && video.readyState >= 2) finish(true);
        };
        const onError = () => finish(false);
        const timer = setTimeout(onError, timeout);
        video.addEventListener('seeked', onSeek);
        video.addEventListener('loadeddata', onSeek);
        video.addEventListener('error', onError);
        try {
          video.currentTime = time;
          onSeek();
        } catch {
          finish(false);
        }
      });
      if (!ready) return null;
    }
    if (!sameVideo() || video.readyState < 2 || !video.videoWidth) return null;
    const canvas = document.createElement('canvas');
    const scale = Math.min(1, 640 / Math.max(video.videoWidth, video.videoHeight));
    canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
    canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
    try {
      canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
      return { time: video.currentTime, image: canvas.toDataURL('image/jpeg', 0.72) };
    } catch {
      // Cross-origin video can be rendered normally and still block canvas export.
      return { time: video.currentTime, image: null };
    }
  }, { time, source, timeout }, { timeout });
}

async function samplePlayer(page, selected, selector, times, { signal, sameWork }) {
  const initial = await selected.evaluate(video => {
    const state = { time: video.currentTime, paused: video.paused, source: video.currentSrc || video.src };
    video.pause();
    return state;
  }, undefined, { timeout: 1_500 });
  const frames = [];
  const deadline = Date.now() + 8_000;
  try {
    for (const time of times) {
      const budget = deadline - Date.now();
      if (signal.aborted || !sameWork() || budget < 250) break;
      const frame = await seekFrame(selected, time, initial.source, Math.min(1_350, budget)).catch(() => null);
      if (!frame || !sameWork() || signal.aborted) continue;
      if (!frame.image) {
        const remaining = deadline - Date.now();
        if (remaining < 250) break;
        const clip = await selected.evaluate(video => {
          const bounds = video.getBoundingClientRect();
          const x = Math.ceil(Math.max(0, bounds.left));
          const y = Math.ceil(Math.max(0, bounds.top));
          const width = Math.floor(Math.min(innerWidth, bounds.right)) - x;
          const height = Math.floor(Math.min(innerHeight, bounds.bottom)) - y;
          return width > 1 && height > 1 ? { x, y, width, height } : null;
        }, undefined, { timeout: 400 }).catch(() => null);
        if (!clip) continue;
        // A viewport crop leaves the scroll position unchanged.
        const jpeg = await page.screenshot({
          clip, type: 'jpeg', quality: 62, scale: 'css', timeout: Math.min(1_350, remaining),
          style: `body * { visibility: hidden !important; } ${selector} { visibility: visible !important; }`,
        }).catch(() => null);
        if (!jpeg || jpeg.length > 750_000 || !sameWork()) continue;
        const unchanged = await selected.evaluate((video, { source, at }) =>
          (video.currentSrc || video.src) === source && Math.abs(video.currentTime - at) < 0.1,
        { source: initial.source, at: frame.time }, { timeout: 400 }).catch(() => false);
        if (!unchanged) continue;
        frame.image = `data:image/jpeg;base64,${jpeg.toString('base64')}`;
      }
      frames.push(frame);
    }
    return frames;
  } finally {
    await selected.evaluate((video, initial) => {
      if ((video.currentSrc || video.src) !== initial.source) return;
      video.currentTime = initial.time;
      if (!initial.paused) video.play().catch(() => {});
    }, initial, { timeout: 600 }).catch(() => {});
  }
}

async function selectPlayer(page, token) {
  return page.evaluate(({ token, activePlayer, frameMarker }) => {
    const videos = [...document.querySelectorAll('video')].filter(node =>
      node.getClientRects().length && getComputedStyle(node).visibility === 'visible' && !node.closest('header, #douyin-header'));
    const active = videos.filter(node => node.closest(activePlayer));
    const players = videos.filter(node => node.closest('xg-video-container, [data-e2e="video-player"]'));
    const standalone = /^\/video\/\d+\/?$/.test(location.pathname);
    const matches = active.length ? active : players.length ? players : standalone ? videos : [];
    if (matches.length !== 1) return false;
    matches[0].setAttribute(frameMarker, token);
    return true;
  }, { token, activePlayer, frameMarker });
}

export async function collectWorkContext(page, text, { includeVisuals, signal, sameWork }) {
  const work = await readWorkText(page);
  const context = {
    ...work, duration: null, subtitles: [], frames: [], photos: [], visualStatus: '未开启',
  };
  if (!sameWork() || signal.aborted) return context;
  let gallery = await readPhotoGallery(page);
  if (gallery !== null) {
    context.kind = 'photo';
    if (!includeVisuals) return context;
    if (!gallery.length) {
      const slides = page.locator('[data-e2e="player-container"] :is(.dySwiperSlide, [data-e2e="note-slide"]) img');
      await slides.first().waitFor({ state: 'attached', timeout: 1_500 }).catch(() => {});
      if (sameWork() && !signal.aborted) gallery = await readPhotoGallery(page) ?? [];
    }
    context.photos = await collectPhotos(page, gallery, text, { signal, sameWork });
    context.visualStatus = context.photos.length ? '已采集' : '未取得可用的图文配图';
    return context;
  }
  const token = randomUUID();
  if (!await selectPlayer(page, token)) {
    if (includeVisuals) context.visualStatus = '未找到唯一的可见作品播放器';
    return context;
  }
  context.kind = 'video';
  const selector = `video[${frameMarker}="${token}"]`;
  const player = page.locator(selector);
  try {
    if (includeVisuals) {
      const ready = await player.evaluate(async video => {
        if (video.readyState >= 1) return true;
        return new Promise(resolve => {
          const finish = () => {
            clearTimeout(timer);
            video.removeEventListener('loadedmetadata', finish);
            resolve(video.readyState >= 1);
          };
          const timer = setTimeout(finish, 1_800);
          video.addEventListener('loadedmetadata', finish);
        });
      }, undefined, { timeout: 1_500 }).catch(() => false);
      if (!ready || !sameWork() || signal.aborted) {
        context.visualStatus = '视频尚未加载';
        return context;
      }
    }
    Object.assign(context, await describePlayer(player).catch(() => ({})));
    if (!includeVisuals) return context;
    const times = videoSampleTimes(context.duration, text);
    if (!times.length) {
      context.visualStatus = '视频没有可用的时长';
      return context;
    }
    context.frames = await samplePlayer(page, player, selector, times, { signal, sameWork }).catch(() => []);
    context.visualStatus = context.frames.length ? '已采样' : '未取得可用画面';
    return context;
  } finally {
    await player.evaluate((video, marker) => video.removeAttribute(marker), frameMarker, { timeout: 600 }).catch(() => {});
  }
}
