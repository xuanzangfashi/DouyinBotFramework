import { createHash } from 'node:crypto';
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { defaultAiSettings, generateAiReply, validateAiSettings } from './ai-reply.mjs';
import { launchBotBrowser } from './browser.mjs';
import { DEFAULT_REOPEN_MS, INBOX_URL, watchMentions } from './douyin.mjs';
import { validateKeywordRules } from './keyword-rules.mjs';
import { openNoticeHistory } from './notice-history.mjs';
import { openReplyHistory } from './reply-history.mjs';

export const stateDirectory = fileURLToPath(new URL('.bot-state/', import.meta.url));
export const defaultSettings = Object.freeze({
  browser: 'chrome',
  hoverInterval: DEFAULT_REOPEN_MS / 1_000,
  reconnectAttempts: 3,
  reply: '收到你的 @，这是一条测试回复。',
  botId: '',
  onlyFrom: '',
  headless: false,
  send: false,
  replySource: 'fixed',
  keywordRules: Object.freeze([]),
  ai: defaultAiSettings,
});

export function validateSettings(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('配置格式无效');
  const { browser, hoverInterval, reply, botId, onlyFrom, headless, send } = input;
  const { replySource = 'fixed', keywordRules = [], ai = defaultAiSettings, reconnectAttempts = defaultSettings.reconnectAttempts } = input;
  if (!['chrome', 'msedge'].includes(browser)) throw new Error('请选择 Chrome 或 Edge');
  if (!Number.isInteger(hoverInterval) || hoverInterval < 1 ||
    !Number.isSafeInteger(hoverInterval * 1_000)) throw new Error('悬停间隔要填正整数秒数');
  if (!Number.isSafeInteger(reconnectAttempts) || reconnectAttempts < 0) throw new Error('异常重连次数要填非负整数');
  if (!['fixed', 'ai'].includes(replySource)) throw new Error('请选择回复来源');
  if (typeof reply !== 'string' || (replySource === 'fixed' && !reply.trim())) throw new Error('回复文本不能为空');
  if (typeof botId !== 'string' || typeof onlyFrom !== 'string' ||
    typeof headless !== 'boolean' || typeof send !== 'boolean') throw new Error('配置格式无效');
  return {
    browser, hoverInterval, reconnectAttempts, reply: reply.trim(), botId: botId.trim(), onlyFrom: onlyFrom.trim(), headless, send,
    replySource, keywordRules: validateKeywordRules(keywordRules), ai: validateAiSettings(ai, replySource === 'ai'),
  };
}

export async function runBot(settings, {
  signal, log = console.log, onListening, onRetry, aiKey, directory = stateDirectory, launchBrowser = launchBotBrowser,
}) {
  const { browser, hoverInterval, reconnectAttempts = defaultSettings.reconnectAttempts, headless, send } = settings;
  const state = join(directory, browser);
  const activity = join(state, 'activity.log');
  await mkdir(state, { recursive: true });
  if (signal.aborted) return;
  const ledger = join(state, 'attempted-replies.txt');
  const saved = await readFile(ledger, 'utf8').catch(error => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
  const attempted = new Set(saved.split('\n').filter(Boolean));
  const replyHash = target => createHash('sha256').update(target).digest('hex');
  const reviewLedger = {
    attempted: target => attempted.has(replyHash(target)),
    confirmed: target => attempted.has(`confirmed ${replyHash(target)}`),
    async confirm(target) {
      const key = `confirmed ${replyHash(target)}`;
      if (attempted.has(key)) return;
      await appendFile(ledger, `${key}\n`, { flush: true });
      attempted.add(key);
    },
  };
  const historyFile = join(state, 'notice-history.json');
  const replyHistory = openReplyHistory(directory);

  let writes = Promise.resolve();
  const record = (message, level = 'info') => {
    log(message, level);
    const line = `${new Date().toISOString()} ${message}\n`;
    writes = writes.then(() => appendFile(activity, line)).catch(error => {
      log(`写入监听日志失败：${error.message}`, 'error');
    });
  };

  async function claim(target, prepare, attemptSignal) {
    const key = replyHash(target);
    if (attempted.has(key) || attempted.has(`confirmed ${key}`)) return false;
    await prepare?.();
    if (attemptSignal?.aborted) return false;
    await appendFile(ledger, `${key}\n`, { flush: true });
    attempted.add(key);
    return true;
  }

  try {
    record(send ? '发送模式：会实际提交评论回复。' : '预览模式：定位原评论后显示拟回复文本。');
    if (settings.replySource === 'ai') record(`回复来源：AI 模型 ${settings.ai.model}。`);
    record(`通知重新悬停间隔：${hoverInterval} 秒。`);
    if (headless) record('无窗口模式：使用此浏览器上次保存的登录会话。');
    else record('首次运行请在打开的浏览器中登录 Bot 账号。出现「开始监听」后即可 @Bot 或直接回复 Bot 的评论。');
    for (let retries = 0; !signal.aborted; retries++) {
      try {
        await listenOnce(settings, {
          profile: join(state, 'profile'), launchBrowser, stop: signal, record, onListening, aiKey, historyFile, claim, reviewLedger, replyHistory,
          reconnecting: retries > 0,
        });
        break;
      } catch (error) {
        if (signal.aborted) break;
        if (retries >= reconnectAttempts) {
          throw new Error(`已用完异常重连额度（${retries}/${reconnectAttempts}）。${error.message}`, { cause: error });
        }
        const attempt = retries + 1;
        record(`监听异常断开：${error.message.split('\n')[0]} 3 秒后进行第 ${attempt}/${reconnectAttempts} 次重连。`, 'error');
        onRetry?.(attempt);
        await sleep(3_000, undefined, { signal }).catch(error => {
          if (!signal.aborted) throw error;
        });
      }
    }
    record('已停止监听。');
  } finally {
    await writes;
  }
}

async function listenOnce(settings, { profile, launchBrowser, stop, record, onListening, aiKey, historyFile, claim, reviewLedger, replyHistory, reconnecting }) {
  const { browser, hoverInterval, reply, botId, onlyFrom, headless, send } = settings;
  const disconnected = new AbortController();
  const signal = AbortSignal.any([stop, disconnected.signal]);
  let context;
  try {
    context = await launchBrowser(profile, { channel: browser, headless });
    signal.throwIfAborted();
    context.once('close', () => disconnected.abort(new Error('浏览器连接已断开。')));
    const inbox = context.pages()[0] ?? await context.newPage();
    inbox.once('close', () => disconnected.abort(new Error('通知页已关闭。')));
    inbox.once('crash', () => disconnected.abort(new Error('通知页崩溃。')));
    const response = await inbox.goto(INBOX_URL, { waitUntil: 'domcontentloaded' });
    if (response?.status() >= 400) throw new Error(`通知页返回 HTTP ${response.status()}。`);
    signal.throwIfAborted();
    const history = await openNoticeHistory(historyFile);
    await watchMentions(inbox, {
      log: record, onListening, reply, onlyFrom, botId, send, signal, history, claim, reviewLedger,
      replyHistory, browser,
      includeWorkVisuals: settings.ai?.videoFrames,
      videoFrameCount: settings.ai?.videoFrameCount,
      includeCommentContext: settings.ai?.commentContext,
      keywordRules: settings.keywordRules,
      generateReply: settings.replySource === 'ai'
        ? (text, work, onRequest) => generateAiReply(settings.ai, text, { key: aiKey, signal, work, onRequest })
        : undefined,
      reopenMs: hoverInterval * 1_000,
      startupTimeoutMs: headless || reconnecting ? 45_000 : undefined,
    });
    signal.throwIfAborted();
    throw new Error('通知页已关闭。');
  } catch (error) {
    if (!stop.aborted) throw disconnected.signal.reason ?? error;
  } finally {
    await context?.close().catch(error => record(`关闭浏览器时出现错误：${error.message}`, 'error'));
  }
}
