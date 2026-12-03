import { createHash } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { launchBotBrowser } from './browser.mjs';
import { DEFAULT_REOPEN_MS, INBOX_URL, watchMentions } from './douyin.mjs';

const { values } = parseArgs({ options: {
  browser: { type: 'string', default: 'chrome' },
  reply: { type: 'string', default: '收到你的 @，这是一条测试回复。' },
  'only-from': { type: 'string' },
  'hover-interval': { type: 'string', default: String(DEFAULT_REOPEN_MS / 1_000) },
  'bot-id': { type: 'string' },
  headless: { type: 'boolean' },
  send: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
} });

async function main() {
  if (values.help) {
    console.log('用法: node bot.mjs [--browser chrome|msedge] [--headless] [--bot-id "提及名称"] [--hover-interval 秒] [--reply "文本"] [--only-from "昵称"] [--send]');
    return;
  }
  if (!['chrome', 'msedge'].includes(values.browser)) throw new Error('--browser 仅支持 chrome 或 msedge');
  const hoverSeconds = Number(values['hover-interval']);
  const reopenMs = hoverSeconds * 1_000;
  if (!Number.isSafeInteger(hoverSeconds) || hoverSeconds < 1 || !Number.isSafeInteger(reopenMs)) {
    throw new Error('--hover-interval 要填正整数秒数');
  }
  const reply = values.reply.trim();
  if (!reply) throw new Error('回复文本不能为空');

  const state = fileURLToPath(new URL(`.bot-state/${values.browser}/`, import.meta.url));
  await mkdir(state, { recursive: true });
  const context = await launchBotBrowser(join(state, 'profile'), {
    channel: values.browser,
    headless: Boolean(values.headless),
  });

  const stop = new AbortController();
  const shutdown = () => stop.abort();
  process.once('SIGINT', shutdown);
  try {
    const ledger = join(state, 'attempted-replies.txt');
    const saved = await readFile(ledger, 'utf8').catch(error => {
      if (error.code === 'ENOENT') return '';
      throw error;
    });
    const attempted = new Set(saved.split('\n').filter(Boolean));
    const inbox = context.pages()[0] ?? await context.newPage();
    inbox.once('crash', () => console.error('通知页崩溃，监听无法继续。'));
    await inbox.goto(INBOX_URL, { waitUntil: 'domcontentloaded' });
    console.log(values.send ? '发送模式：会实际提交评论回复。' : '预览模式：定位原评论后显示拟回复文本。');
    console.log(`通知重新悬停间隔：${hoverSeconds} 秒。`);
    if (values.headless) console.log('无窗口模式：使用此浏览器上次保存的登录会话。');
    else console.log('首次运行请在打开的浏览器中登录 Bot 账号。出现「开始监听」后再发测试 @。');
    await watchMentions(inbox, {
      log: message => {
        console.log(message);
        try {
          appendFileSync(join(state, 'activity.log'), `${new Date().toISOString()} ${message}\n`);
        } catch (error) {
          console.error(`写入监听日志失败：${error.message}`);
        }
      },
      reply,
      onlyFrom: values['only-from']?.trim(),
      botId: values['bot-id'],
      send: values.send,
      reopenMs,
      signal: stop.signal,
      startupTimeoutMs: values.headless ? 45_000 : undefined,
      claim: async target => {
        const key = createHash('sha256').update(target).digest('hex');
        if (attempted.has(key)) return false;
        await appendFile(ledger, `${key}\n`, { flush: true });
        attempted.add(key);
        return true;
      },
    });
    if (!stop.signal.aborted) throw new Error('通知页已关闭，监听已停止。');
    console.log('已停止监听。');
  } finally {
    process.removeListener('SIGINT', shutdown);
    await context.close();
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
