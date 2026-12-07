import { createHash } from 'node:crypto';
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultAiSettings, generateAiReply, validateAiSettings } from './ai-reply.mjs';
import { launchBotBrowser } from './browser.mjs';
import { DEFAULT_REOPEN_MS, INBOX_URL, watchMentions } from './douyin.mjs';
import { validateKeywordRules } from './keyword-rules.mjs';

export const stateDirectory = fileURLToPath(new URL('.bot-state/', import.meta.url));
export const defaultSettings = Object.freeze({
  browser: 'chrome',
  hoverInterval: DEFAULT_REOPEN_MS / 1_000,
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
  const { replySource = 'fixed', keywordRules = [], ai = defaultAiSettings } = input;
  if (!['chrome', 'msedge'].includes(browser)) throw new Error('请选择 Chrome 或 Edge');
  if (!Number.isInteger(hoverInterval) || hoverInterval < 1 ||
    !Number.isSafeInteger(hoverInterval * 1_000)) throw new Error('悬停间隔要填正整数秒数');
  if (!['fixed', 'ai'].includes(replySource)) throw new Error('请选择回复来源');
  if (typeof reply !== 'string' || (replySource === 'fixed' && !reply.trim())) throw new Error('回复文本不能为空');
  if (typeof botId !== 'string' || typeof onlyFrom !== 'string' ||
    typeof headless !== 'boolean' || typeof send !== 'boolean') throw new Error('配置格式无效');
  return {
    browser, hoverInterval, reply: reply.trim(), botId: botId.trim(), onlyFrom: onlyFrom.trim(), headless, send,
    replySource, keywordRules: validateKeywordRules(keywordRules), ai: validateAiSettings(ai, replySource === 'ai'),
  };
}

export async function runBot(settings, { signal, log = console.log, onListening, aiKey }) {
  const { browser, hoverInterval, reply, botId, onlyFrom, headless, send } = settings;
  const state = join(stateDirectory, browser);
  const activity = join(state, 'activity.log');
  await mkdir(state, { recursive: true });
  if (signal.aborted) return;

  let writes = Promise.resolve();
  const record = (message, level = 'info') => {
    log(message, level);
    const line = `${new Date().toISOString()} ${message}\n`;
    writes = writes.then(() => appendFile(activity, line)).catch(error => {
      log(`写入监听日志失败：${error.message}`, 'error');
    });
  };

  let context;
  try {
    context = await launchBotBrowser(join(state, 'profile'), { channel: browser, headless });
    if (signal.aborted) return;
    const ledger = join(state, 'attempted-replies.txt');
    const saved = await readFile(ledger, 'utf8').catch(error => {
      if (error.code === 'ENOENT') return '';
      throw error;
    });
    const attempted = new Set(saved.split('\n').filter(Boolean));
    const inbox = context.pages()[0] ?? await context.newPage();
    inbox.once('crash', () => record('通知页崩溃，监听无法继续。', 'error'));
    await inbox.goto(INBOX_URL, { waitUntil: 'domcontentloaded' });
    if (signal.aborted) return;
    record(send ? '发送模式：会实际提交评论回复。' : '预览模式：定位原评论后显示拟回复文本。');
    if (settings.replySource === 'ai') record(`回复来源：AI 模型 ${settings.ai.model}。`);
    record(`通知重新悬停间隔：${hoverInterval} 秒。`);
    if (headless) record('无窗口模式：使用此浏览器上次保存的登录会话。');
    else record('首次运行请在打开的浏览器中登录 Bot 账号。出现「开始监听」后即可 @Bot 或直接回复 Bot 的评论。');
    await watchMentions(inbox, {
      log: record, onListening, reply, onlyFrom, botId, send, signal,
      includeWorkVisuals: settings.ai?.videoFrames,
      videoFrameCount: settings.ai?.videoFrameCount,
      includeCommentContext: settings.ai?.commentContext,
      keywordRules: settings.keywordRules,
      generateReply: settings.replySource === 'ai'
        ? (text, work) => generateAiReply(settings.ai, text, { key: aiKey, signal, work })
        : undefined,
      reopenMs: hoverInterval * 1_000,
      startupTimeoutMs: headless ? 45_000 : undefined,
      claim: async target => {
        const key = createHash('sha256').update(target).digest('hex');
        if (attempted.has(key)) return false;
        await appendFile(ledger, `${key}\n`, { flush: true });
        attempted.add(key);
        return true;
      },
    });
    if (!signal.aborted) throw new Error('通知页已关闭，监听已停止。');
    record('已停止监听。');
  } finally {
    await Promise.all([context?.close(), writes]);
  }
}
