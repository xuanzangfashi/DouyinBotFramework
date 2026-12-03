import { setTimeout as sleep } from 'node:timers/promises';

const commentPaths = new Set(['/aweme/v1/web/comment/list/', '/aweme/v1/web/comment/list/reply/']);
const commentId = value => typeof value === 'string' && /^[1-9]\d*$/.test(value) ? value : undefined;
const limit = 8;

export function observeCommentContext(inbox, getPopup) {
  const context = inbox.context();
  const results = new Map();
  const pending = new Set();
  function onResponse(response) {
    const url = new URL(response.url());
    if (url.origin !== 'https://www.douyin.com' || !commentPaths.has(url.pathname) || !response.ok()) return;
    let page;
    try {
      page = response.request().frame().page();
    } catch {
      return;
    }
    if (page !== inbox && page !== getPopup()) return;
    const workId = commentId(url.searchParams.get('aweme_id') ?? url.searchParams.get('item_id'));
    const rootId = commentId(url.searchParams.get('comment_id'));
    const read = response.json().then(data => {
      if (data?.status_code !== 0 || !Array.isArray(data.comments)) return;
      const add = (item, inheritedWork, inheritedRoot) => {
        if (!item || typeof item !== 'object') return;
        const id = commentId(item.cid);
        const work = commentId(item.aweme_id) ?? inheritedWork;
        if (!id || !work || results.size >= 500 && !results.has(id)) return;
        const root = commentId(item.reply_id) ?? inheritedRoot;
        const parent = commentId(item.reply_to_reply_id) ??
          (item.reply_to_reply_id === '0' || item.reply_to_reply_id === 0 ? root : undefined);
        const entry = results.get(id) ?? { id, work };
        if (entry.work !== work) return;
        if (root && root !== id) entry.root = root;
        if (parent && parent !== id) entry.parent = parent;
        if (typeof item.user?.nickname === 'string') entry.author = item.user.nickname.trim().slice(0, 100);
        if (typeof item.text === 'string') entry.text = item.text.trim().slice(0, 500);
        if (Number.isFinite(item.create_time) && item.create_time > 0) entry.time = item.create_time;
        results.set(id, entry);
        if (Array.isArray(item.reply_comment)) {
          for (const reply of item.reply_comment) add(reply, work, root ?? id);
        }
      };
      for (const item of data.comments) add(item, workId, rootId);
    }).catch(() => {}).finally(() => pending.delete(read));
    pending.add(read);
  }
  context.on('response', onResponse);
  return {
    async entries(work) {
      if (pending.size) await Promise.race([Promise.allSettled([...pending]), sleep(350)]);
      return [...results.values()].filter(entry => entry.work === work);
    },
    close() { context.off('response', onResponse); },
  };
}

export async function readVisibleThread(row, { rows, list, marker }) {
  return row.evaluate((target, { rows, list, marker }) => {
    const anchor = '[data-comment-id], [id^="tooltip_"]';
    const part = '.comment-item-info-wrap, [data-e2e="comment-content"], [data-e2e="comment-text"], [data-e2e="comment-reply-content"]';
    const boundary = target.closest(list);
    let root = target;
    for (let parent = target.parentElement; parent && parent !== boundary; parent = parent.parentElement) {
      if (parent.matches('[data-e2e="comment-item"], .comment-item')) root = parent;
      if (!boundary && parent === document.body) break;
    }
    const visible = node => node.getClientRects().length && getComputedStyle(node).visibility === 'visible';
    const text = node => (node?.innerText ?? '').trim();
    const parts = [...root.querySelectorAll(part)].filter(node => visible(node) &&
      !node.parentElement.closest(part));
    const entries = [];
    let current;
    for (const [position, block] of parts.entries()) {
      const scope = block.closest(`${rows}, [${marker}]`) ?? root;
      const wrapper = block.matches('.comment-item-info-wrap') ? block : block.parentElement;
      const content = block.matches('.comment-item-info-wrap')
        ? block.querySelector('[data-e2e="comment-content"], [data-e2e="comment-text"], [data-e2e="comment-reply-content"], [data-e2e="video-comment-more"]')
        : block;
      const idNode = wrapper?.querySelector(anchor) ?? (scope.matches(anchor) ? scope : null);
      const id = idNode?.dataset.commentId ?? idNode?.id.match(/^tooltip_(\d+)$/)?.[1] ?? scope.dataset.commentId;
      const isCurrent = target.contains(block);
      if (isCurrent && current === undefined) current = position;
      if (!text(content)) continue;
      const authorBox = block.matches('.comment-item-info-wrap') ? block.firstElementChild : block.previousElementSibling;
      const nameLink = authorBox?.querySelector('a');
      const author = text(nameLink ?? authorBox).split('\n')[0];
      const links = authorBox?.querySelectorAll('a');
      const replyTo = links?.length === 2 && text(authorBox).includes('回复') ? text(links[1]) : '';
      entries.push({
        id, author: author.slice(0, 100), text: text(content).slice(0, 500), position,
        parent: wrapper?.dataset.replyToReplyId || wrapper?.dataset.parentCommentId ||
          (scope === wrapper || scope === target ? scope.dataset.replyToReplyId || scope.dataset.parentCommentId : undefined),
        replyTo: replyTo.slice(0, 100) || undefined,
      });
    }
    const expanders = root !== target ? [...root.querySelectorAll('button.comment-reply-expand-btn')]
      .filter(button => visible(button) && /展开|更多回复/.test(text(button)) && !/收起/.test(text(button))) : [];
    const expandToken = expanders.length === 1 ? target.getAttribute(marker) : null;
    if (expandToken) expanders[0].setAttribute('data-douyin-bot-thread-expand', expandToken);
    return { entries, current, nested: root !== target, rootId: entries[0]?.id, expandToken };
  }, { rows, list, marker }, { timeout: 2_000 });
}

export function buildCommentContext(entries, visible, target) {
  const api = new Map(entries.map(entry => [entry.id, entry]));
  const shown = visible?.entries ?? [];
  const shownTarget = shown.find(entry => entry.position === visible?.current);
  const currentId = commentId(target.id) ?? commentId(shownTarget?.id);
  const observed = api.get(currentId);
  const visibleTargetId = commentId(shownTarget?.id);
  const matchesTarget = !visibleTargetId || visibleTargetId === currentId;
  const visibleRoot = visible?.nested && matchesTarget ? commentId(visible.rootId) : undefined;
  const rootId = observed?.root ?? visibleRoot;
  const sameVisibleThread = matchesTarget && (!observed?.root || !visibleRoot || observed.root === visibleRoot);
  const candidates = new Map();
  for (const entry of entries) {
    if (rootId && (entry.id === rootId || entry.root === rootId)) candidates.set(entry.id, entry);
  }
  if (sameVisibleThread && visible?.nested) {
    for (const entry of shown) {
      const id = commentId(entry.id);
      const key = id ?? `position-${entry.position}`;
      candidates.set(key, { ...entry, ...candidates.get(key), position: entry.position });
    }
  }
  const listed = [];
  const selected = new Set();
  const add = (key, item, relation) => {
    if (!item?.text || key === currentId || selected.has(key) || listed.length >= limit) return;
    selected.add(key);
    listed.push({
      id: item.id, author: item.author || undefined, text: item.text, relation, parentId: commentId(item.parent),
    });
  };
  const parentId = observed?.parent ?? (sameVisibleThread ? commentId(shownTarget?.parent) : undefined);
  const root = candidates.get(rootId) ?? (sameVisibleThread && visible?.nested ? shown[0] : undefined);
  if (root) add(rootId ?? `position-${root.position}`, root, rootId && rootId === parentId ? '直接回复的主评论' : '主评论');
  const ancestors = [];
  const visited = new Set([currentId, rootId]);
  for (let parent = parentId; parent && !visited.has(parent) && ancestors.length < limit - 1;) {
    visited.add(parent);
    const entry = candidates.get(parent);
    if (!entry) break;
    ancestors.push(entry);
    parent = commentId(entry.parent);
  }
  for (const ancestor of ancestors.reverse()) {
    add(ancestor.id, ancestor, ancestor.id === parentId ? '直接回复的评论' : '更早上文');
  }
  const before = ([key, entry]) => {
    if (key === currentId || selected.has(key) || entry.position === visible?.current && entry.position !== undefined) return false;
    if (entry.time && observed?.time) return entry.time < observed.time;
    return entry.position !== undefined && visible?.current !== undefined && entry.position < visible.current;
  };
  const nearby = [...candidates].filter(before)
    .sort(([, a], [, b]) => a.time && b.time ? a.time - b.time : (a.position ?? -1) - (b.position ?? -1));
  const remaining = Math.max(0, limit - listed.length);
  for (const [key, entry] of nearby.slice(Math.max(0, nearby.length - remaining))) add(key, entry, '同楼参考');
  return {
    current: {
      id: currentId, author: target.author,
      parentId, replyTo: candidates.get(parentId)?.author ?? (sameVisibleThread ? shownTarget?.replyTo : undefined),
    },
    history: listed,
  };
}
