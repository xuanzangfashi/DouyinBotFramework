import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { buildCommentContext, logReadComments, observeCommentContext, readVisibleThread } from './comment-context.mjs';
import { matchKeywordRule } from './keyword-rules.mjs';
import { openNoticeHistory } from './notice-history.mjs';
import { collectWorkContext, videoTimestamp } from './work-context.mjs';

export const HOME = 'https://www.douyin.com/';
export const INBOX_URL = new URL('jingxuan', HOME).href;
export const DEFAULT_REOPEN_MS = 15_000;
const entry = 'header [data-e2e="something-button"]';
const panel = '[data-e2e="listDlgTest-container"]';
const rows = `${panel} > div:nth-child(2) > div`;
const mentionAction = '在评论中提(?:到|及)了你';
const replyAction = '(?:在评论中)?回复了你(?:的(?:评论|回复))?';
const action = new RegExp(`${mentionAction}|${replyAction}`);
const clockTime = '(?:[01]?\\d|2[0-3]):[0-5]\\d';
const dayTime = '(?:昨天|前天|(?:\\d{4}年)?\\d{1,2}月\\d{1,2}日|(?:\\d{4}[-/.])?\\d{1,2}[-/.]\\d{1,2})';
const noticeTime = `(?:刚刚|刚才|\\d+\\s*(?:秒|分钟?|小时|天|周|个月|年)前|${clockTime}|${dayTime}(?:\\s+${clockTime})?)`;
const actionWithTime = new RegExp(`(${mentionAction}|${replyAction})\\s*${noticeTime}\\s*(?:查看|去回复)?$`);
const replyHeading = new RegExp(`^${replyAction}(?:\\s*${noticeTime})?$`);
const replyWithExcerpt = new RegExp(`^${replyAction}\\s*[：:]\\s*(.+)$`);
const timeLine = new RegExp(`^${noticeTime}\\s*(?:查看|去回复)?$`);
const relation = /^(?:朋友|粉丝|AI分身|作者|互关|关注)$/;
const commentRows = '[data-e2e="comment-item"], div.comment-item, [data-e2e="comment-reply-item"], [data-e2e="reply-comment-item"]';
const commentList = '.comment-mainContent, [data-e2e="comment-list"]';
const commentIcon = '[data-e2e="feed-comment-icon"], [data-e2e="video-player-comment"]';
const challengeSelector = '[id*="captcha"], [class*="captcha"], #uc-second-verify, .second-verify-mask';
const targetMarker = 'data-douyin-bot-target';
const replyMarker = 'data-douyin-bot-reply';
const replyVerified = '已在原评论下看到回复';
const clean = text => text.replace(/\s+/g, ' ').trim();
const mentionName = text => text.trim().replace(/^[@＠]/, '').trim();
const commentTextKey = text => clean(text.normalize('NFC').replaceAll('＠', '@'));

function workFrom(href) {
  const url = new URL(href, HOME);
  if (url.origin !== new URL(HOME).origin) return {};
  const video = url.pathname.match(/^\/(?:video|note)\/(\d+)\/?$/)?.[1] ?? url.searchParams.get('modal_id');
  const comment = url.searchParams.get('comment_id') ?? url.searchParams.get('commentId') ?? url.searchParams.get('cid');
  return {
    video: /^\d+$/.test(video) ? video : null,
    comment: /^\d+$/.test(comment) ? comment : null,
  };
}

function parseMention({ index, raw, id, videoId, commentId, href }) {
  const lines = raw.split('\n').map(clean).filter(Boolean);
  const author = lines.shift();
  if (!author) return null;
  if (relation.test(lines[0])) lines.shift();
  const body = lines.join(' ');
  const label = actionWithTime.exec(body);
  let kind;
  let text;
  if (label) {
    kind = label[1].includes('回复') ? 'reply' : 'mention';
    text = clean(body.slice(0, label.index));
  } else if (lines.length && (replyHeading.test(lines[0]) || replyWithExcerpt.test(lines[0]))) {
    kind = 'reply';
    const first = replyWithExcerpt.exec(lines[0])?.[1] ?? '';
    const end = timeLine.test(lines.at(-1)) ? -1 : lines.length;
    text = clean([first, ...lines.slice(1, end)].join(' '));
  } else {
    return null;
  }
  const linked = href ? workFrom(href) : {};
  const video = /^\d+$/.test(videoId) ? videoId : linked.video;
  const comment = /^\d+$/.test(commentId) ? commentId : linked.comment;
  if (!text && !comment) return null;
  const key = JSON.stringify(id ? ['id', id] : [kind, video, comment, author, text]);
  return { index, raw, key, kind, author, text, video, comment, href, hasIdentity: Boolean(id || (video && comment)) };
}

function groupMentions(mentions) {
  const groups = new Map();
  for (const mention of mentions) {
    if (!groups.has(mention.key)) groups.set(mention.key, []);
    groups.get(mention.key).push(mention);
  }
  return groups;
}

async function openNotifications(page) {
  const dialog = page.locator(panel).filter({ visible: true });
  if (await dialog.count() === 1) return true;
  const trigger = page.locator(entry)
    .filter({ has: page.getByText(/^(通知|互动消息)$/), visible: true })
    .or(page.locator('header').getByText(/^(通知|互动消息)$/).filter({ visible: true }))
    .first();
  if (!await trigger.count()) return false;

  await trigger.hover({ timeout: 2_000 }).catch(() => {});
  return dialog.waitFor({ timeout: 2_000 }).then(() => true, () => false);
}

async function leaveNotifications(page) {
  const bottom = await page.evaluate(() => Math.max(1, window.innerHeight - 2));
  await page.mouse.move(2, bottom);
  const dialog = page.locator(panel).filter({ visible: true });
  await dialog.waitFor({ state: 'hidden', timeout: 1_500 }).catch(error => {
    if (error.name !== 'TimeoutError') throw error;
  });
}

async function inboxSnapshot(page) {
  const snapshot = await page.evaluate(({ entry, panel, rows }) => {
    if (!window.douyinBotInbox) {
      const state = { revision: 0 };
      window.douyinBotInbox = state;
      const relevant = `${entry}, ${panel}`;
      const inScope = node => node instanceof Element &&
        (node.closest(relevant) || node.querySelector(relevant));
      new MutationObserver(records => {
        if (records.some(record => {
          const element = record.target instanceof Element ? record.target : record.target.parentElement;
          return element?.closest(relevant) ||
            [...record.addedNodes, ...record.removedNodes].some(inScope);
        })) state.revision++;
      }).observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true });
    }
    const dialog = document.querySelector(panel);
    const visible = Boolean(dialog?.getClientRects().length);
    const items = visible ? [...document.querySelectorAll(rows)].map((row, index) => ({
      index,
      raw: row.innerText,
      id: row.getAttribute('data-notice-id'),
      videoId: row.getAttribute('data-video-id') ?? row.getAttribute('data-aweme-id'),
      commentId: row.getAttribute('data-comment-id'),
      href: row.querySelector('a[href*="/video/"], a[href*="/note/"], a[href*="modal_id="]')?.href,
    })) : [];
    const loading = visible && (
      /^加载中[.…]*$/.test(dialog.innerText.trim()) ||
      items.some(item => /^加载中[.…]*$/.test(item.raw.trim())) ||
      Boolean(dialog.querySelector('[aria-busy="true"], [role="progressbar"]'))
    );
    const ready = visible && !loading && (
      items.some(item => item.raw.trim() && !/^加载中[.…]*$/.test(item.raw.trim())) ||
      /暂无|没有消息|没有通知|没有新的|无互动/.test(dialog.innerText)
    );
    const empty = visible && !loading && Boolean(dialog.querySelector(':scope > div:nth-child(2)')) && !items.length;
    return { ...window.douyinBotInbox, ready, empty, items };
  }, { entry, panel, rows });

  return { ...snapshot, mentions: snapshot.items.map(parseMention).filter(Boolean) };
}

async function waitForInboxChange(page, revision, delay) {
  let result;
  try {
    result = await page.waitForFunction(
      previous => window.douyinBotInbox?.revision !== previous,
      revision,
      { polling: 200, timeout: delay },
    );
  } catch (error) {
    if (error.name !== 'TimeoutError' && !page.isClosed()) throw error;
  } finally {
    await result?.dispose();
  }
}

async function openMention(inbox, mention, getPopup, signal) {
  if (mention.savedUrl) {
    const response = await inbox.goto(mention.savedUrl, { waitUntil: 'domcontentloaded', timeout: 15_000 });
    const work = workFrom(inbox.url());
    if (response?.status() >= 400 || work.video !== mention.video) throw new Error('记录中的作品链接已无法打开');
    return { page: inbox, ...work };
  }
  const snapshot = await inboxSnapshot(inbox);
  const matches = snapshot.mentions.filter(item => item.key === mention.key);
  const selectedRow = matches[mention.rank];
  if (!selectedRow || matches.length !== mention.groupSize || (mention.hasIdentity && matches.length > 1)) {
    throw new Error('通知发生变化或存在无法区分的重复条目');
  }

  const token = randomUUID();
  const selected = await inbox.locator(rows).evaluateAll((items, { index, raw, token }) => {
    const item = items[index];
    if (!item || item.innerText !== raw) return false;
    item.dataset.douyinBotNotice = token;
    return true;
  }, { index: selectedRow.index, raw: selectedRow.raw, token });
  if (!selected) throw new Error('通知条目在点击前发生变化');
  const row = inbox.locator(`[data-douyin-bot-notice="${token}"]`);
  const excerpt = mention.text && row.getByText(mention.text, { exact: true }).filter({ visible: true });
  const body = row.locator('.w6dMe2gp').filter({ hasText: action, visible: true });
  const text = row.getByText(action).filter({ visible: true });
  const clickTarget = excerpt && await excerpt.count() === 1 ? excerpt
    : await body.count() === 1 ? body : await text.count() === 1 ? text : row;
  await clickTarget.click({ timeout: 3_000 });

  const deadline = Date.now() + 8_000;
  while (!signal.aborted && Date.now() < deadline) {
    for (const page of [getPopup(), inbox]) {
      if (!page || page.isClosed()) continue;
      const work = workFrom(page.url());
      if (!work.video) continue;
      if (mention.video && work.video !== mention.video) throw new Error('通知打开了不同的视频');
      if (mention.kind === 'mention' && mention.comment && work.comment && work.comment !== mention.comment) {
        throw new Error('通知打开了不同的评论');
      }
      return { page, ...work };
    }
    await sleep(150);
  }
  throw new Error('通知点击后未定位到抖音视频');
}

function savedCommentUrl({ href, video, comment }) {
  if (!/^\d+$/.test(video) || !/^\d+$/.test(comment) || typeof href !== 'string' || !URL.canParse(href, HOME)) return undefined;
  const url = new URL(href, HOME);
  const target = url.pathname.match(/^\/(video|note)\/(\d+)\/?$/);
  if (url.origin !== new URL(HOME).origin || target?.[2] !== video) return undefined;
  return new URL(`${target[1]}/${video}?comment_id=${comment}`, HOME).href;
}

async function waitVisible(locator, timeout) {
  try {
    await locator.first().waitFor({ state: 'visible', timeout });
    return true;
  } catch (error) {
    if (error.name !== 'TimeoutError') throw error;
    return false;
  }
}

async function openComments(page, signal, log) {
  const icon = page.locator(commentIcon).filter({ visible: true });
  const activeIcon = page.locator('[data-e2e="feed-active-video"]').locator(commentIcon).filter({ visible: true });
  const panel = page.locator(`${commentList}, ${commentRows}`)
    .filter({ visible: true })
    .or(icon.and(page.locator('[aria-expanded="true"]')));
  const challenge = page.locator(challengeSelector).filter({ visible: true });

  if (await waitVisible(panel.or(challenge), 3_000)) {
    if (await challenge.count()) throw new Error('页面出现验证界面');
    log('评论区已自动打开');
    return;
  }

  for (let attempt = 0; attempt < 2 && !signal.aborted; attempt++) {
    if (await challenge.count()) throw new Error('页面出现验证界面');
    if (await panel.count()) return;
    if (!await waitVisible(activeIcon.or(icon), 2_500)) break;
    const control = await activeIcon.count() === 1 ? activeIcon : icon;
    if (await control.count() !== 1) throw new Error('视频页没有唯一的评论按钮');
    try {
      await control.click({ trial: true, timeout: 2_000 });
      if (signal.aborted) break;
      if (await challenge.count()) throw new Error('页面出现验证界面');
      if (await panel.count()) return;
      log(attempt === 0 ? '评论区尚未展开，点击评论按钮' : '评论区仍未展开，重试评论按钮');
      await control.click({ timeout: 2_000 });
    } catch (error) {
      if (error.name !== 'TimeoutError') throw error;
    }
    if (await waitVisible(panel.or(challenge), 2_500)) {
      if (await challenge.count()) throw new Error('页面出现验证界面');
      return;
    }
  }
  if (signal.aborted) throw new Error('已停止');
  throw new Error('视频已打开，但评论区未能展开');
}

async function markComment(page, mention, comment, token, verifyReply = false) {
  return page.evaluate(options => {
    const { selector, list, marker, mention, comment, token, verifyReply } = options;
    const normalize = text => text.replace(/\s+/g, ' ').trim();
    const textKey = text => normalize(text.normalize('NFC').replaceAll('＠', '@'));
    const visible = node => node.getClientRects().length && getComputedStyle(node).visibility === 'visible';
    const linesOf = node => (node.innerText ?? '').split('\n').map(normalize).filter(Boolean);
    const authorMatches = (node, owns = () => true) => {
      const name = [...node.querySelectorAll(
        '.comment-item-info-wrap > :first-child a, [data-e2e="comment-author"], [data-e2e="comment-user-name"]',
      )].find(owns);
      const names = name ? [name.innerText, name.textContent, name.getAttribute('title'), name.getAttribute('aria-label')]
        : [linesOf(node)[0]?.split(/\s+回复\s+/)[0]];
      return names.some(value => value && textKey(value) === textKey(mention.author));
    };
    const anchorSelector = '[id^="tooltip_"], [data-comment-id]';
    const anchorId = node => node.dataset.commentId ?? node.id.match(/^tooltip_(\d+)$/)?.[1];
    const entries = new Set(document.querySelectorAll(selector));
    const idsByRow = new Map();
    for (const anchor of document.querySelectorAll(anchorSelector)) {
      const id = anchorId(anchor);
      if (!id || (comment && id !== comment) || !visible(anchor)) continue;
      const explicit = anchor.closest(selector);
      const boundary = explicit ?? anchor.closest(list);
      if (!boundary || !visible(boundary)) continue;

      // A nested reply can have its own ID and reply control inside the outer
      // comment item without sharing the outer item's CSS selector.
      let row = explicit;
      const needsNestedRow = !explicit || [...explicit.querySelectorAll(anchorSelector)]
        .some(node => anchorId(node) && anchorId(node) !== id && node.closest(selector) === explicit);
      if (needsNestedRow && anchor !== explicit) {
        for (row = anchor.parentElement; row && row !== boundary; row = row.parentElement) {
          if (!visible(row) || (!comment && !authorMatches(row))) continue;
          const hasReply = [...row.querySelectorAll('button, [role="button"], span, div')]
            .some(node => visible(node) && normalize(node.innerText ?? '') === '回复');
          const otherId = [...row.querySelectorAll(anchorSelector)]
            .some(node => anchorId(node) && anchorId(node) !== id);
          if (hasReply && !otherId) break;
        }
        if (row === boundary && explicit) {
          const info = anchor.closest('.comment-item-info-wrap');
          const firstInfo = explicit.querySelector('.comment-item-info-wrap');
          if (anchor.parentElement !== explicit && (!info || info !== firstInfo)) row = null;
        }
      }
      if (!row || (row === boundary && !explicit)) continue;
      entries.add(row);
      if (!idsByRow.has(row)) idsByRow.set(row, new Set());
      idsByRow.get(row).add(id);
    }

    const ownRow = element => {
      for (let node = element; node; node = node.parentElement) {
        if (entries.has(node)) return node;
      }
      return null;
    };
    const matches = [...entries].filter(row => {
      if (!visible(row)) return false;
      if (comment && !idsByRow.get(row)?.has(comment)) return false;
      if (comment && !verifyReply) return true;
      const lines = linesOf(row);
      if (!authorMatches(row, node => ownRow(node) === row)) return false;
      if (!mention.text) return Boolean(comment);
      const prefix = mention.text.replace(/(?:…|\.{3})$/, '').trimEnd();
      const truncated = prefix !== mention.text;
      if (!prefix || (truncated && !comment)) return false;
      const wanted = textKey(prefix);
      const matchesBody = text => truncated ? textKey(text).startsWith(wanted) : textKey(text) === wanted;
      const content = [...row.querySelectorAll('p, span, div')];
      return content.some(element => ownRow(element) === row &&
        visible(element) &&
        matchesBody(element.innerText ?? '')) ||
        (lines[1] && matchesBody(lines[1]));
    });
    for (const previous of document.querySelectorAll(`[${marker}="${token}"]`)) {
      previous.removeAttribute(marker);
      delete previous.dataset.douyinBotCommentId;
    }
    if (matches.length === 1) {
      const row = matches[0];
      row.setAttribute(marker, token);
      const ids = idsByRow.get(row);
      if (ids?.size === 1) row.dataset.douyinBotCommentId = [...ids][0];
    }
    return matches.length;
  }, { selector: commentRows, list: commentList, marker: targetMarker, mention, comment, token, verifyReply });
}

async function expandKnownThread(page, rootId) {
  return page.evaluate(({ rootId, rows }) => {
    const visible = node => node.getClientRects().length && getComputedStyle(node).visibility === 'visible';
    const anchors = [...document.querySelectorAll(`[data-comment-id="${rootId}"], [id="tooltip_${rootId}"]`)];
    const roots = [...new Set(anchors.filter(visible).map(anchor => anchor.closest(rows)).filter(Boolean))];
    if (roots.length !== 1) return false;
    const [root] = roots;
    const expandable = node => /展开|查看更多|更多回复/.test(node.innerText ?? '') && !/收起/.test(node.innerText ?? '');
    const controls = [...root.querySelectorAll('button.comment-reply-expand-btn')]
      .filter(button => button.closest(rows) === root && !button.disabled && visible(button) && expandable(button));
    if (controls.length !== 1) return false;
    const [control] = controls;
    // Clicking the control in place avoids Playwright scrolling the list to it.
    const label = [...control.children].find(child => child instanceof HTMLElement && expandable(child) && visible(child));
    (label ?? control).click();
    return true;
  }, { rootId, rows: commentRows });
}

async function locateComment(page, mention, work, observer, { signal, log }) {
  const token = randomUUID();
  const items = page.locator(`${commentRows}, :is(${commentList}) :is([id^="tooltip_"], [data-comment-id])`)
    .filter({ visible: true });
  const challenge = page.locator(challengeSelector).filter({ visible: true });
  await openComments(page, signal, log);
  if (!await waitVisible(items.or(challenge), 8_000)) throw new Error('评论区已打开，但评论列表未加载');

  const started = Date.now();
  let deadline = started + 5_500;
  let expanded = false;
  let comment;
  let loaded = [];
  let replyHint;
  const directReply = mention.kind === 'reply';
  const row = page.locator(`[${targetMarker}="${token}"]`);
  while (!signal.aborted && Date.now() < deadline) {
    if (await challenge.count()) throw new Error('页面出现验证界面');
    const current = workFrom(page.url());
    if (current.video !== work.video) throw new Error('定位时页面已切换到其他视频');
    const notified = mention.comment ?? work.comment;
    if (!directReply && current.comment && notified && current.comment !== notified) {
      throw new Error('页面定位到了另一条评论');
    }
    comment = current.comment ?? notified;
    // Give the site's own anchor and nested-reply expansion time to finish before searching.
    if (!comment && Date.now() - started < 1_350) {
      await sleep(200);
      continue;
    }
    if (directReply && comment) {
      // A reply notification can open the comment being replied to.
      replyHint = comment;
      const hints = new Set([comment, notified].filter(Boolean));
      for (const hint of hints) {
        const verified = await markComment(page, mention, hint, token, true);
        if (verified > 1) throw new Error('目标回复匹配到多条');
        if (verified === 1) return { row, comment: hint, token };
      }
      comment = null;
    }
    const count = await markComment(page, mention, comment, token);
    if (count > 1) throw new Error('原评论匹配到多条');
    if (comment && count === 1) return { row, comment, token };

    loaded = await observer.entries(work.video);
    if (!comment) {
      const author = commentTextKey(mention.author);
      const text = commentTextKey(mention.text);
      const matches = text && !/(?:…|\.{3})$/.test(text)
        ? loaded.filter(item => item.author && item.text && commentTextKey(item.author) === author && commentTextKey(item.text) === text)
        : [];
      if (matches.length > 1) throw new Error('原评论匹配到多条（已加载评论中有同作者同正文）');
      const guessedId = matches[0]?.id;
      if (count === 1) {
        const domId = await row.getAttribute('data-douyin-bot-comment-id', { timeout: 600 }).catch(() => null);
        if (domId && guessedId && domId !== guessedId) throw new Error('页面与已加载评论匹配到了不同的原评论');
        if ((domId || !guessedId) && await row.count() === 1) {
          log(replyHint ? '已按作者和正文定位新回复' : '通知未带评论 ID，已按作者和正文定位原评论');
          return { row, comment: domId, token };
        }
      }
      comment = guessedId;
      if (comment) {
        const found = await markComment(page, mention, comment, token);
        if (found > 1) throw new Error('原评论匹配到多条');
        if (found === 1) {
          log(`已从抖音加载的评论数据确认原评论 ID ${comment}`);
          return { row, comment, token };
        }
      }
    }

    if (comment && !expanded && Date.now() - started >= 1_800) {
      const target = loaded.find(entry => entry.id === comment);
      if (target?.root && !signal.aborted && workFrom(page.url()).video === work.video) {
        expanded = await expandKnownThread(page, target.root);
        if (expanded) {
          log(`原评论尚未显示，已尝试展开所属评论（ID ${target.root}）`);
          deadline = Math.max(deadline, Date.now() + 2_000);
        }
      }
    }
    await sleep(200);
  }
  if (signal.aborted) throw new Error('已停止');
  if (!comment) {
    const author = commentTextKey(mention.author);
    const sameAuthor = loaded.filter(item => item.author && commentTextKey(item.author) === author).length;
    log(`原评论定位复核（已读取评论数据 ${loaded.length} 条，同名作者 ${sameAuthor} 条${/(?:…|\.{3})$/.test(mention.text) ? '，通知正文已截断' : ''}）`);
  }
  const details = comment ? `ID ${comment} 尚未显示`
    : replyHint ? '跳转位置未匹配到通知里的新回复' : '通知未提供评论 ID';
  throw new Error(`没有唯一匹配的原评论（${details}）`);
}

async function rememberCommentScroll(row) {
  return row.evaluateHandle(element => {
    const positions = [];
    for (let node = element.parentElement; node; node = node.parentElement) {
      const style = getComputedStyle(node);
      if ((node.scrollHeight > node.clientHeight && /auto|scroll|overlay/.test(style.overflowY)) ||
          node === document.scrollingElement) {
        positions.push({ node, top: node.scrollTop, left: node.scrollLeft });
      }
    }
    return positions.reverse();
  }, undefined, { timeout: 1_500 });
}

async function restoreCommentScroll(position) {
  return position?.evaluate(positions => {
    let moved = false;
    for (const { node, top, left } of positions) {
      if (node.isConnected && (node.scrollTop !== top || node.scrollLeft !== left)) {
        node.scrollTo({ top, left, behavior: 'instant' });
        moved = true;
      }
    }
    return moved;
  }).catch(() => false);
}

async function returnToComment(work, located, mention, id, position, signal, log) {
  const { page } = work;
  const { token } = located;
  const deadline = Date.now() + 2_600;
  const moved = await restoreCommentScroll(position);
  let waiting = false;
  while (!signal.aborted && Date.now() < deadline) {
    if (workFrom(page.url()).video !== work.video) throw new Error('返回原评论时页面已切换到其他作品');
    const count = await markComment(page, mention, id, token);
    if (count > 1) throw new Error('返回原评论时匹配到多条');
    if (count === 1) {
      if (waiting || moved) log('已重新定位原评论');
      return;
    }
    if (!waiting) {
      log('页面已更新，正在返回原评论');
      waiting = true;
    }
    await sleep(120);
  }
  throw new Error(signal.aborted ? '已停止' : `无法重新定位原评论${id ? `（ID ${id}）` : ''}`);
}

async function readCommentBody(row, preview) {
  return row.evaluate((element, { rows, marker, preview }) => {
    const normalize = text => text.replace(/\s+/g, ' ').trim();
    const scope = `${rows}, [${marker}]`;
    const textOf = node => (node.innerText ?? '').trim();
    const belongsToRow = node => node.closest(scope) === element && node.getClientRects().length;
    const mentionSelector = '.douyin_mention_word, [data-e2e="comment-mention"], a[href^="/user/"]';
    const bodies = [...element.querySelectorAll(
      '[data-comment-content], [data-e2e="comment-content"], [data-e2e="comment-text"], [data-e2e="comment-reply-content"], .comment-item-info-wrap + div',
    )].filter(node => belongsToRow(node) && !node.querySelector(scope) && textOf(node));
    const prefix = preview.replace(/(?:…|\.{3})$/, '').trimEnd();
    const truncated = prefix !== preview;
    const matchingPreview = [...element.querySelectorAll('p, span, div')].filter(node => {
      if (!prefix || !belongsToRow(node) || node.querySelector(scope)) return false;
      const text = normalize(textOf(node));
      return truncated ? text.startsWith(prefix) : text === preview;
    });

    // Prefer the actual comment body, with DOM mention links intact.
    const matching = bodies.length ? bodies : matchingPreview;
    const body = matching.find(node => node.querySelector(mentionSelector)) ?? matching[0];
    if (!body) return { original: preview, fromPreview: true, mentions: [] };

    const original = textOf(body);
    const positions = [];
    for (let index = 0; index < original.length; index++) {
      if (/\S/.test(original[index])) positions.push(index);
    }
    const compact = original.replace(/\s/g, '');
    const mentions = [...body.querySelectorAll(mentionSelector)]
      .filter(node => /^[@＠]/.test(textOf(node)))
      .map(node => {
        const text = textOf(node);
        const before = document.createRange();
        before.selectNodeContents(body);
        before.setEndBefore(node);
        const prefix = before.toString().replace(/\s/g, '');
        const chip = text.replace(/\s/g, '');
        if (!compact.startsWith(prefix + chip)) return { text };
        return { text, start: positions[prefix.length], end: positions[prefix.length + chip.length - 1] + 1 };
      });
    return { original, fromPreview: false, mentions };
  }, { rows: commentRows, marker: targetMarker, preview });
}

export function extractCommentText(original, botId, mentions) {
  const links = [...new Set(mentions.map(mention => mentionName(mention.text)).filter(Boolean))];
  const plain = [...new Set([...original.matchAll(/(?<![\p{L}\p{N}\p{M}_.@＠])[@＠]([\p{L}\p{N}\p{M}_]+)(?=$|[\s\p{P}])/gu)]
    .map(match => match[1]))];
  const choices = links.length ? links : plain;
  const name = mentionName(botId ?? '') || (choices.length === 1 ? choices[0] : null);
  if (!name) return { text: original, removed: false };

  const tagged = mentions.filter(({ text, start, end }) =>
    mentionName(text) === name && Number.isInteger(start) && original.slice(start, end) === text,
  );
  if (tagged.length) {
    let text = original;
    let previous = original.length;
    for (const { start, end } of tagged.sort((a, b) => b.start - a.start || b.end - a.end)) {
      if (end > previous) continue;
      text = text.slice(0, start) + text.slice(end);
      previous = start;
    }
    return { text: text.trim(), removed: true };
  }

  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`(?<![\\p{L}\\p{N}\\p{M}_.@＠])[@＠]${escaped}(?![\\p{L}\\p{N}\\p{M}_])`, 'gu');
  const text = original.replace(pattern, '').trim();
  return { text, removed: text !== original };
}

const editorSelector = 'textarea, [contenteditable="true"], [contenteditable="plaintext-only"]';

async function locateReplyComposer(page, author, signal) {
  const token = randomUUID();
  const deadline = Date.now() + 7_000;
  let reason = '没有出现评论输入区';
  while (!signal.aborted && Date.now() < deadline) {
    const result = await page.evaluate(({ author, token, editorSelector }) => {
      const visible = node => node.getClientRects().length && getComputedStyle(node).visibility === 'visible';
      const inner = '.comment-input-inner-container';
      const outer = '#comment-input-container, .comment-input-container, .comment-input-container-focus';
      const forms = [...document.querySelectorAll(`${inner}, ${outer}`)].filter(node =>
        visible(node) && !node.querySelector(`${inner}, ${outer}`));
      const matches = [];
      let sawRecipient = false;
      for (const form of forms) {
        const hints = [];
        // The quoted reply banner can be a sibling of the input, even when
        // the editor displays the generic top-level comment placeholder.
        const banner = form.matches(inner) && form.previousElementSibling;
        if (banner && visible(banner)) hints.push(banner.innerText);
        for (const node of form.querySelectorAll('.PPsJmqBy, [id^="placeholder-"], .public-DraftEditorPlaceholder-inner, :scope > div:first-child > span')) {
          if (visible(node)) hints.push(node.innerText);
        }
        for (const editor of form.querySelectorAll(editorSelector)) {
          if (visible(editor)) hints.push(...['placeholder', 'aria-label', 'data-placeholder'].map(key => editor.getAttribute(key)));
        }
        const recipients = hints.filter(Boolean).map(text => text.replace(/\s+/g, ' ').trim())
          .filter(text => /^回复\s*[@＠]?\s*\S/.test(text))
          .map(text => text.replace(/^回复\s*[@＠]?\s*/, ''));
        if (recipients.length) sawRecipient = true;
        if (recipients.length && recipients.every(text => text === author ||
          (text.startsWith(author) && /^[:：]/.test(text.slice(author.length).trimStart())))) {
          matches.push(form);
        }
      }
      if (matches.length === 1) {
        matches[0].dataset.douyinBotComposer = token;
        return { found: true };
      }
      return { reason: matches.length ? '有多个匹配的回复框' : sawRecipient
        ? '回复框显示的接收人和通知作者不一致' : forms.length ? '输入区已出现，但未看到回复对象提示' : '没有出现评论输入区' };
    }, { author, token, editorSelector });
    if (result.found) return page.locator(`[data-douyin-bot-composer="${token}"]`);
    reason = result.reason;
    await sleep(150);
  }
  throw new Error(signal.aborted ? '已停止' : `等待回复给 ${author} 的输入区超时：${reason}`);
}

async function submitReply(page, { row, token }, mention, comment, reply, targetKey, claim, signal, log, prepare) {
  const candidates = await row.getByText('回复', { exact: true }).filter({ visible: true }).all();
  const scoped = [];
  for (const candidate of candidates) {
    if (await candidate.evaluate((node, { selector, marker, token }) => node.closest(selector)?.getAttribute(marker) === token,
      { selector: `${commentRows}, [${targetMarker}]`, marker: targetMarker, token })) {
      scoped.push(candidate);
    }
  }
  if (scoped.length !== 1) throw new Error('没有唯一的回复按钮');
  const marked = await scoped[0].evaluate((node, { selector, marker, replyMarker, token }) => {
    if (node.closest(selector)?.getAttribute(marker) !== token || node.innerText.trim() !== '回复') return false;
    node.setAttribute(replyMarker, token);
    return true;
  }, { selector: `${commentRows}, [${targetMarker}]`, marker: targetMarker, replyMarker, token });
  if (!marked) throw new Error('原评论的回复按钮已变化');
  const target = comment ? page.locator(
    `[${targetMarker}="${token}"]:is([data-comment-id="${comment}"], :has([data-comment-id="${comment}"], [id="tooltip_${comment}"]))`,
  ) : row;
  await target.locator(`[${replyMarker}="${token}"]`).click({ timeout: 3_000 });

  log(`已点击原评论的回复按钮，等待收件人 ${mention.author}`);
  const composer = await locateReplyComposer(page, mention.author, signal);
  const editor = composer.locator(editorSelector).filter({ visible: true });
  if (!await editor.count()) {
    const inputArea = composer.locator(':scope > div:first-child').filter({ visible: true });
    if (await inputArea.count() === 1) {
      log('已确认收件人，点击输入区以展开编辑器');
      await inputArea.click({ timeout: 3_000 });
    }
  }
  if (!await waitVisible(editor, 7_000) || await editor.count() !== 1) {
    throw new Error(`已确认收件人 ${mention.author}，但未找到唯一可见的回复编辑器`);
  }
  log(`回复编辑器已就绪，正在给 ${mention.author} 填写草稿`);

  const replyInThread = row.getByText(reply, { exact: true }).filter({ visible: true });
  const prior = await replyInThread.count();
  await editor.fill(reply, { timeout: 4_000 });
  const draft = await editor.evaluate(node => node.value ?? node.innerText);
  if (clean(draft) !== clean(reply)) throw new Error('草稿回读不一致');

  const send = composer.locator('.commentInput-right-ct > div:last-child > span:last-child, .commentInput-right-ct > span:last-child, .f5hSYimo.siaMKBB_')
    .filter({ visible: true });
  if (!await waitVisible(send, 4_000) || await send.count() !== 1) throw new Error('已填写草稿，但未找到唯一的发送按钮');
  log('草稿回读一致，正在检查发送按钮');
  await send.click({ timeout: 3_000, trial: true });
  if (signal.aborted) return '已停止';
  const claimed = await claim(targetKey, prepare, signal);
  if (signal.aborted) return '已停止';
  if (!claimed) return '已跳过：这条评论已有发送记录';

  await send.click({ timeout: 3_000 });
  const deadline = Date.now() + 5_000;
  while (!signal.aborted && Date.now() < deadline) {
    if (!await row.count()) await markComment(page, mention, comment, token);
    if (await replyInThread.count() > prior) return replyVerified;
    await sleep(250);
  }
  return '已点击发送，暂未在原评论下读回回复';
}

async function readOwnAccount(inbox, signal) {
  signal.throwIfAborted();
  const profile = await inbox.context().newPage();
  try {
    const loaded = profile.waitForResponse(response => {
      const url = new URL(response.url());
      return url.origin === new URL(HOME).origin && url.pathname === '/aweme/v1/web/user/profile/self/' && response.ok();
    }, { timeout: 5_000 }).then(response => response.json()).catch(() => null);
    await profile.goto(new URL('/user/self', HOME).href, { waitUntil: 'domcontentloaded', timeout: 6_000 }).catch(() => {});
    const data = await loaded;
    if (data?.status_code === 0 && typeof data.user?.uid === 'string' && /^\d+$/.test(data.user.uid)) return data.user.uid;
  } finally {
    await profile.close().catch(() => {});
  }
}

async function inspectReply(page, observer, { id, video, key, signal, ownUserId, ledger }) {
  if (!id) return { status: 'unknown', detail: '未能确认原评论 ID' };
  if (ledger?.confirmed(key)) return { status: 'replied', detail: '奶包已有已确认的发送记录' };
  let entries = await observer.entries(video);
  for (let expansion = 0; !signal.aborted; expansion++) {
    const target = entries.find(entry => entry.id === id);
    const rootId = target?.root ?? (target?.isRoot ? id : undefined);
    const root = entries.find(entry => entry.id === rootId);
    const replies = rootId ? entries.filter(entry => entry.root === rootId) : [];
    if (ownUserId && entries.some(entry => entry.parent === id && entry.userId === ownUserId)) {
      await ledger?.confirm(key);
      return { status: 'replied', detail: '在原评论下找到了奶包账号的回复' };
    }
    if (root?.replyTotal !== undefined && replies.length >= root.replyTotal) {
      if (ledger?.attempted(key)) break;
      const possibleReply = replies.some(entry => (!entry.parent || entry.parent === id) &&
        (!ownUserId || !entry.userId || entry.userId === ownUserId));
      if (!possibleReply) return { status: 'unreplied', detail: '已核对原评论的回复列表' };
      break;
    }
    if (expansion >= 3 || !rootId || !await expandKnownThread(page, rootId)) break;
    await sleep(300);
    entries = await observer.entries(video);
  }
  signal.throwIfAborted();
  return ledger?.attempted(key)
    ? { status: 'unknown', detail: '已有发送尝试，暂未确认是否成功' }
    : { status: 'unknown', detail: '回复列表未加载完整，或无法确认回复账号' };
}

async function handleMention(inbox, mention, handledComments, options) {
  let popup;
  const onPopup = page => { popup = page; };
  inbox.on('popup', onPopup);
  const observer = observeCommentContext(inbox, () => popup);
  let position;
  let work;
  let visible;
  let logged = false;
  try {
    work = await openMention(inbox, mention, () => popup, options.signal);
    options.log(`已打开视频 ${work.video}，等待评论区`);
    const located = await locateComment(work.page, mention, work, observer, options);
    const { row, comment, token } = located;
    const id = comment ?? await row.getAttribute('data-douyin-bot-comment-id');
    if (mention.savedUrl && (id !== mention.comment || await markComment(work.page, mention, id, token, true) !== 1)) {
      throw new Error('无法用记录核对原评论的 ID、作者和正文');
    }
    const key = JSON.stringify([work.video, id ?? [mention.author, mention.text]]);
    options.onComment?.({ video: work.video, comment: id ?? mention.comment, commentKey: id ? key : undefined });
    if (options.review) {
      if (options.review.expectedKey && options.review.expectedKey !== key) throw new Error('原评论已变化，请重新检查');
      const status = await inspectReply(work.page, observer, {
        id, video: work.video, key, signal: options.signal, ownUserId: options.review.ownUserId, ledger: options.reviewLedger,
      });
      if (!options.review.expectedKey || status.status !== 'unreplied') return { ...status, key };
      // Checking can expand a thread and replace the original comment node.
      await returnToComment(work, located, mention, id, null, options.signal, options.log);
    }
    if (!options.review && id && handledComments.has(key)) {
      options.log(`同一条评论已处理（ID ${id}）`);
      return true;
    }
    options.log(`已定位视频 ${work.video} 中 ${mention.author} 的原评论${id ? `（ID ${id}）` : ''}`);
    const selectors = { rows: commentRows, list: commentList, marker: targetMarker };
    visible = await readVisibleThread(row, selectors).catch(() => null);
    const body = await readCommentBody(row, mention.text);
    options.onComment?.({ body: body.original });
    const isReply = mention.kind === 'reply';
    const extracted = isReply && !options.botId?.trim()
      ? { text: body.original, removed: false }
      : extractCommentText(body.original, options.botId, body.mentions);
    options.log(`${body.fromPreview ? '评论通知摘要' : '原始评论'}：${JSON.stringify(body.original)}`);
    options.log(`提取正文：${JSON.stringify(extracted.text)}${extracted.removed || isReply ? '' : '（未识别到可移除的 Bot 提及，可指定 --bot-id）'}`);
    if (options.signal.aborted) return;
    const rule = matchKeywordRule(extracted.text, options.keywordRules);
    if (rule?.action === 'skip') {
      if (id) handledComments.add(key);
      options.log(`命中关键词 ${JSON.stringify(rule.keyword)}，按规则不回复`);
      return true;
    }
    let reply = options.reply;
    let workContext;
    let aiRequest;
    const sameWork = () => workFrom(work.page.url()).video === work.video;
    if (options.generateReply) {
      if (!isReply && !extracted.removed) throw new Error('未能确认 Bot 提及，请在运行设置中填写 Bot 昵称');
      if (!extracted.text) throw new Error('原评论没有可回复的正文');
      if (options.signal.aborted) return;
      if (!sameWork()) throw new Error('采集评论上下文期间页面已切换到其他作品');
      position = await rememberCommentScroll(row).catch(() => null);
      const context = await collectWorkContext(work.page, extracted.text, {
        includeVisuals: options.includeWorkVisuals, videoFrameCount: options.videoFrameCount,
        signal: options.signal, sameWork,
      }).catch(() => null).finally(() => restoreCommentScroll(position));
      if (options.signal.aborted) return;
      if (!sameWork()) throw new Error('采集作品内容期间页面已切换到其他作品');
      if (context) {
        const sources = [
          context.title && '标题', context.description && '文案', context.author && '作者昵称',
          context.tags?.length && '标签', context.publishedAt && '发布时间', context.authorRegion && '作者 IP 属地',
          context.subtitles.length && '字幕',
        ].filter(Boolean);
        if (sources.length) options.log(`读取作品资料 ${sources.join('、')}`);
        if (context.frames.length) options.log(`已采样 ${context.frames.length} 帧（${context.frames.map(frame => videoTimestamp(frame.time)).join('、')}）`);
        else if (context.photos.length) {
          const items = context.photos.map(photo => Number.isFinite(photo.time)
            ? `第 ${photo.index} 项视频 ${videoTimestamp(photo.time)}`
            : photo.animated ? `第 ${photo.index} 项动图` : `第 ${photo.index} 张`);
          options.log(`已采集图文画面（${items.join('、')}）`);
        } else if (options.includeWorkVisuals) options.log(`画面采集跳过（${context.visualStatus}）`);
      } else {
        options.log('未能读取作品资料');
      }
      const observed = await observer.entries(work.video);
      const thread = options.includeCommentContext !== false
        ? buildCommentContext(observed, visible, { id, author: mention.author })
        : undefined;
      logReadComments(observed, visible, thread, options.log);
      logged = true;
      if (thread) {
        const relations = [...new Set(thread.history.map(entry => entry.relation))];
        options.log(`读取同楼上文 ${thread.history.length} 条${relations.length ? `（${relations.join('、')}）` : ''}`);
        if (thread.current.replyTo) {
          options.log(`当前评论回复对象 ${thread.current.replyTo}`);
        }
        if (thread.parentMissing) {
          options.log(`未读取到直接被回复的正文${thread.current.parentId ? `（ID ${thread.current.parentId}）` : ''}`);
        }
      }
      options.log('正在请求 AI 回复');
      workContext = { ...context, thread };
      reply = await options.generateReply(extracted.text, workContext, request => { aiRequest = request; });
      if (options.signal.aborted) return;
      options.log(`AI 生成回复：${JSON.stringify(reply)}`);
      if (!sameWork()) throw new Error('等待 AI 回复期间页面已切换到其他作品');
    } else if (options.replyHistory) {
      const [context, observed] = await Promise.all([
        collectWorkContext(work.page, extracted.text, { includeVisuals: false, signal: options.signal, sameWork }).catch(() => null),
        observer.entries(work.video),
      ]);
      if (options.signal.aborted) return;
      if (!sameWork()) throw new Error('采集评论上下文期间页面已切换到其他作品');
      workContext = { ...context, thread: buildCommentContext(observed, visible, { id, author: mention.author }) };
    }
    const archive = status => options.replyHistory?.add({
      status, reply, author: mention.author, browser: options.browser, workId: work.video, commentId: id ?? undefined,
      title: workContext?.title || undefined, source: options.generateReply ? 'ai' : 'fixed', manual: Boolean(options.review),
    }, {
      comment: { kind: mention.kind, original: body.original, text: extracted.text, fromNotification: body.fromPreview },
      ...(aiRequest ? { ai: aiRequest } : { work: workContext }),
    });
    if (!options.send) {
      if (options.generateReply) await restoreCommentScroll(position);
      await archive('preview');
      options.log(`预览：${reply}`);
      if (id) handledComments.add(key);
      return true;
    }
    if (options.generateReply) await returnToComment(work, located, mention, id, position, options.signal, options.log);
    let replyId;
    const result = await submitReply(work.page, located, mention, id, reply, key, options.claim, options.signal, options.log, async () => {
      replyId = await archive('pending');
    });
    if (result === replyVerified) await options.reviewLedger?.confirm(key);
    if (replyId && (result === replyVerified || result === '已停止')) {
      await options.replyHistory.finish(replyId, result === replyVerified ? 'sent' : 'cancelled');
    }
    if (id && !options.signal.aborted) handledComments.add(key);
    options.log(result);
    if (options.review) return { status: result === replyVerified ? 'replied' : 'unknown', detail: result, key };
    return result !== '已停止';
  } finally {
    if (work && !logged) logReadComments(await observer.entries(work.video), visible, undefined, options.log);
    await position?.dispose().catch(() => {});
    observer.close();
    inbox.off('popup', onPopup);
    await popup?.close().catch(() => {});
    if (!inbox.isClosed() && !(options.restoreSignal ?? options.signal).aborted && (
      workFrom(inbox.url()).video || new URL(inbox.url()).origin !== new URL(HOME).origin
    )) {
      await inbox.goto(INBOX_URL, { waitUntil: 'domcontentloaded', timeout: 15_000 });
    }
  }
}

function createReview(inbox, history, options) {
  const reviewed = new Map();
  let job;
  options.signal.addEventListener('abort', () => job?.reject(new Error('奶包的浏览器已关闭')), { once: true });

  function enqueue(task, signal) {
    if (job) throw new Error('正在检查或回复，请稍后重试');
    options.signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      job = { task, signal, resolve, reject };
    });
  }

  async function run(snapshot, groups) {
    if (!job) return false;
    const { task, signal: requestSignal, resolve, reject } = job;
    const signal = AbortSignal.any([options.signal, requestSignal]);
    try {
      signal.throwIfAborted();
      const ownUserId = await readOwnAccount(inbox, signal);
      async function inspect(mention, expectedKey) {
        if (!mention.savedUrl) {
          const deadline = Date.now() + 4_000;
          let available = false;
          while (!signal.aborted && Date.now() < deadline) {
            if (await openNotifications(inbox)) {
              const snapshot = await inboxSnapshot(inbox);
              if (snapshot.ready || snapshot.empty) {
                available = true;
                break;
              }
            }
            await sleep(150);
          }
          signal.throwIfAborted();
          if (!available) throw new Error('抖音通知面板未加载');
        }
        return handleMention(inbox, mention, history.handledComments, {
          ...options, signal, restoreSignal: options.signal, review: { ownUserId, expectedKey },
          ...(expectedKey && { send: true, keywordRules: [] }),
        });
      }
      if (task.id) {
        const item = reviewed.get(task.id);
        if (!item || item.row.status !== 'unreplied') throw new Error('该条目已失效，请重新检查');
        if (item.ownUserId && ownUserId !== item.ownUserId) throw new Error('当前抖音账号已变化，请重新检查');
        const matches = groups.get(item.mention.key);
        const mention = matches?.length === item.mention.groupSize ? item.mention
          : { ...item.mention, savedUrl: savedCommentUrl(item.mention) };
        if (matches?.length !== item.mention.groupSize && !mention.savedUrl) throw new Error('通知位置已变化，请重新检查');
        const { status, detail } = await inspect(mention, item.key) ?? { status: 'unknown', detail: '回复已中止，请重新检查' };
        if (status === 'replied') {
          const record = history.recordFor(item.mention);
          if (record) await history.update(record, { status: 'done', commentKey: item.key });
        }
        item.row = { ...item.row, status, detail };
        resolve({ row: item.row });
      } else {
        reviewed.clear();
        for (const notice of snapshot.mentions.slice(0, task.count)) {
          signal.throwIfAborted();
          const matches = groups.get(notice.key);
          const mention = { ...notice, rank: matches.indexOf(notice), groupSize: matches.length };
          const { status, detail, key } = await inspect(mention).catch(error => ({
            status: 'unknown', detail: error.message.split('\n')[0],
          }));
          signal.throwIfAborted();
          const id = randomUUID();
          const row = { id, kind: notice.kind, author: notice.author, text: notice.text, status, detail };
          reviewed.set(id, { row, mention, key, ownUserId });
        }
        resolve({ rows: [...reviewed.values()].map(item => item.row) });
      }
    } catch (error) {
      reject(error);
    } finally {
      job = undefined;
    }
    return true;
  }

  return { enqueue, run };
}

export async function watchMentions(inbox, options) {
  const {
    signal, onlyFrom, onListening, log = console.log, reopenMs = DEFAULT_REOPEN_MS, refreshMs = 60_000,
    startupTimeoutMs,
  } = options;
  const history = options.history ?? await openNoticeHistory();
  const deferred = new Set();
  const review = createReview(inbox, history, options);
  const startupDeadline = startupTimeoutMs ? Date.now() + startupTimeoutMs : Infinity;
  let listening = false;
  let baseline;
  let reopenAt;
  let refreshAt;
  while (!signal.aborted && !inbox.isClosed()) {
    if (!listening && Date.now() >= startupDeadline) {
      throw new Error('通知面板未就绪。请用可见窗口启动，确认登录后再试。');
    }
    if (listening && Date.now() >= refreshAt) {
      const response = await inbox.reload({ waitUntil: 'domcontentloaded', timeout: 15_000 });
      if (response?.status() >= 400) throw new Error(`通知页刷新返回 HTTP ${response.status()}。`);
      const now = Date.now();
      refreshAt = now + refreshMs;
      reopenAt = now + reopenMs;
    }
    if (!await openNotifications(inbox)) {
      await sleep(500);
      continue;
    }
    const current = await inboxSnapshot(inbox);
    const groups = groupMentions(current.mentions);
    if (!listening) {
      const signature = JSON.stringify(current.mentions.map(mention => mention.key));
      const now = Date.now();
      const settledFor = current.empty ? 2_000 : 500;
      if (baseline?.signature === signature && now - baseline.since >= settledFor &&
        (current.ready || current.empty)) {
        await history.capture(groups);
        listening = true;
        refreshAt = now + refreshMs;
        reopenAt = now + reopenMs;
        log('开始监听新 @ 和回复通知');
        onListening?.(review.enqueue);
      } else {
        if (!current.ready && !current.empty) baseline = undefined;
        else if (baseline?.signature !== signature) baseline = { signature, since: now };
        await sleep(600);
        continue;
      }
    } else if (current.ready || current.empty) {
      await history.capture(groups);
    }
    if ((current.ready || current.empty) && await review.run(current, groups)) continue;

    let next;
    let record;
    for (const pending of history.pending) {
      if (deferred.has(pending) || (onlyFrom && pending.author !== onlyFrom)) continue;
      const items = groups.get(pending.key);
      next = history.match(pending, items);
      if (!next && !items && (current.ready || current.empty)) {
        const savedUrl = savedCommentUrl(pending);
        if (savedUrl) next = { ...pending, savedUrl };
      }
      if (!next) continue;
      record = pending;
      break;
    }
    if (next) {
      if (signal.aborted || inbox.isClosed()) break;
      deferred.add(record);
      log(next.kind === 'reply' ? `收到 ${next.author} 的回复通知` : `收到 ${next.author} 的 @ 通知`);
      let done;
      const details = {};
      try {
        done = await handleMention(inbox, next, history.handledComments, {
          ...options, log, onComment: found => Object.assign(details, found),
        });
      } catch (error) {
        log(`跳过该通知：${error.message.split('\n')[0]}（已保留待处理记录）`);
      }
      if (done) details.status = 'done';
      if (Object.keys(details).length) await history.update(record, details);
      continue;
    }
    const now = Date.now();
    if (now >= refreshAt) continue;
    if (now >= reopenAt) {
      await leaveNotifications(inbox);
      reopenAt = Date.now() + reopenMs;
      continue;
    }
    await waitForInboxChange(inbox, current.revision, Math.min(1_000, reopenAt - now, refreshAt - now));
  }
}
