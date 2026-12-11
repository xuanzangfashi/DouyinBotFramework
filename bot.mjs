import { parseArgs } from 'node:util';
import { defaultSettings, runBot, validateSettings } from './bot-runner.mjs';

const { values } = parseArgs({ options: {
  browser: { type: 'string', default: defaultSettings.browser },
  reply: { type: 'string', default: defaultSettings.reply },
  'only-from': { type: 'string', default: defaultSettings.onlyFrom },
  'hover-interval': { type: 'string', default: String(defaultSettings.hoverInterval) },
  'reconnect-attempts': { type: 'string', default: String(defaultSettings.reconnectAttempts) },
  'bot-id': { type: 'string', default: defaultSettings.botId },
  headless: { type: 'boolean', default: defaultSettings.headless },
  send: { type: 'boolean', default: defaultSettings.send },
  help: { type: 'boolean', short: 'h' },
} });

async function main() {
  if (values.help) {
    console.log('用法: node bot.mjs [--browser chrome|msedge] [--headless] [--bot-id "提及名称"] [--hover-interval 秒] [--reconnect-attempts 次数] [--reply "文本"] [--only-from "昵称"] [--send]');
    return;
  }
  const settings = validateSettings({
    browser: values.browser,
    hoverInterval: Number(values['hover-interval']),
    reconnectAttempts: Number(values['reconnect-attempts'].trim() || NaN),
    reply: values.reply,
    botId: values['bot-id'],
    onlyFrom: values['only-from'],
    headless: values.headless,
    send: values.send,
  });
  const stop = new AbortController();
  const shutdown = () => stop.abort();
  process.once('SIGINT', shutdown);
  try {
    await runBot(settings, {
      signal: stop.signal,
      log: (message, level) => (level === 'error' ? console.error : console.log)(message),
    });
  } finally {
    process.removeListener('SIGINT', shutdown);
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
