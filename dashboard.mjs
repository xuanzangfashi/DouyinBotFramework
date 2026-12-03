import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { generateAiReply, validateAiKey, validateAiSettings, visionTestImage } from './ai-reply.mjs';
import { defaultSettings, runBot, stateDirectory, validateSettings } from './bot-runner.mjs';

const host = '127.0.0.1';
const publicFiles = new Map([
  ['/', ['index.html', 'text/html']],
  ['/dashboard.css', ['dashboard.css', 'text/css']],
  ['/dashboard.js', ['dashboard.js', 'text/javascript']],
]);

class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function readJson(request) {
  if (request.headers['content-type']?.split(';', 1)[0] !== 'application/json') {
    throw new RequestError(415, '请提交 JSON 配置');
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > 32 * 1024) {
      request.resume();
      throw new RequestError(413, '配置内容过长');
    }
    chunks.push(chunk);
  }
  try {
    const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (input && typeof input === 'object' && !Array.isArray(input)) return input;
  } catch {
    // Invalid JSON and non-object bodies use the same error.
  }
  throw new RequestError(400, '配置格式无效');
}

function validateInput(validate) {
  try {
    return validate();
  } catch (error) {
    throw new RequestError(400, error.message);
  }
}

function nextCredential(input, baseUrl, existing) {
  if (input === undefined) return existing;
  if (input === null) return undefined;
  return { baseUrl, key: validateAiKey(input) };
}

async function saveSettings(file, settings) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  await mkdir(dirname(file), { recursive: true });
  try {
    await writeFile(temporary, JSON.stringify(settings, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function startDashboard({ port = 4173, directory = stateDirectory, runner = runBot } = {}) {
  const file = join(directory, 'dashboard-settings.json');
  const logs = [];
  let sequence = 0;
  let configuration = defaultSettings;
  let credential;
  let aiTest;
  let phase = 'stopped';
  let run;
  let busy = false;
  let closing = false;
  const log = (message, level = 'info') => {
    logs.push({ id: ++sequence, time: new Date().toISOString(), message, level });
    if (logs.length > 150) logs.shift();
  };
  try {
    const stored = JSON.parse(await readFile(file, 'utf8'));
    configuration = validateSettings({ ...defaultSettings, ...stored });
    if (stored.aiCredential) {
      const { baseUrl } = validateAiSettings({ baseUrl: stored.aiCredential.baseUrl }, false);
      credential = nextCredential(stored.aiCredential.key, baseUrl);
    }
  } catch (error) {
    if (error.code !== 'ENOENT') log('读取本地配置时出错，请检查运行设置。', 'error');
  }
  log('后台已就绪，可启动 Bot。');

  function startBot() {
    const controller = new AbortController();
    const settings = configuration;
    const aiKey = credential?.baseUrl === settings.ai.baseUrl ? credential.key : undefined;
    phase = 'starting';
    log(`正在启动 ${settings.browser === 'chrome' ? 'Chrome' : 'Edge'}。`);
    const done = Promise.resolve().then(() => runner(settings, {
      signal: controller.signal,
      log,
      aiKey,
      onListening: () => { if (!controller.signal.aborted) phase = 'listening'; },
    })).then(() => {
      phase = 'stopped';
    }).catch(error => {
      phase = controller.signal.aborted ? 'stopped' : 'failed';
      log(`${controller.signal.aborted ? '停止期间出现错误' : 'Bot 已退出'}：${error.message}`, 'error');
    }).finally(() => { run = undefined; });
    run = { controller, settings, done };
  }

  function stopBot() {
    if (run && !run.controller.signal.aborted) {
      phase = 'stopping';
      log('正在停止 Bot，等待浏览器关闭。');
      run.controller.abort();
    }
    return run?.done;
  }

  const snapshot = () => ({
    phase, settings: configuration, activeSettings: run?.settings ?? null,
    aiKeyFor: credential?.baseUrl ?? null, logs,
  });
  const server = createServer({ requestTimeout: 10_000 }, async (request, response) => {
    const reply = (status, value, type = 'application/json') => {
      response.writeHead(status, {
        'Content-Type': `${type}; charset=utf-8`,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
      });
      response.end(type === 'application/json' ? JSON.stringify(value) : value);
    };
    try {
      const allowedHosts = [`${host}:${server.address().port}`, `localhost:${server.address().port}`];
      if (!allowedHosts.includes(request.headers.host) ||
        (request.headers.origin && request.headers.origin !== `http://${request.headers.host}`)) {
        throw new RequestError(403, '请通过本机后台访问');
      }
      const path = request.url;
      if (request.method === 'GET') {
        if (path === '/api/status') return reply(200, snapshot());
        const asset = publicFiles.get(path);
        if (asset) return reply(200, await readFile(new URL(`dashboard/${asset[0]}`, import.meta.url)), asset[1]);
      }
      if (request.method === 'POST' && path === '/api/ai/test') {
        if (closing || aiTest) throw new RequestError(409, '正在测试 AI 连接，请稍后重试');
        const controller = new AbortController();
        aiTest = controller;
        try {
          const input = await readJson(request);
          const ai = validateInput(() => validateAiSettings(input.ai));
          const selected = validateInput(() => nextCredential(input.aiKey, ai.baseUrl, credential));
          const key = selected?.baseUrl === ai.baseUrl ? selected.key : undefined;
          try {
            const video = ai.videoFrames ? { frames: [{ time: 0, image: visionTestImage }] } : undefined;
            const text = video ? '请说出示例图片的主要颜色。' : '你好，请用一句话打个招呼。';
            const sample = await generateAiReply(ai, text, { key, signal: controller.signal, video });
            return reply(200, { sample });
          } catch (error) {
            throw new RequestError(502, error.message);
          }
        } finally {
          aiTest = undefined;
        }
      }
      if (request.method === 'POST' && ['/api/settings', '/api/start', '/api/stop'].includes(path)) {
        if (busy || closing) throw new RequestError(409, '后台正在处理操作，请稍后重试');
        busy = true;
        try {
          if (path === '/api/stop') {
            stopBot();
          } else {
            if (path === '/api/start' && run) throw new RequestError(409, 'Bot 已在运行或正在停止');
            const input = await readJson(request);
            const incoming = validateInput(() => validateSettings(input));
            const next = validateInput(() => nextCredential(input.aiKey, incoming.ai.baseUrl, credential));
            await saveSettings(file, { ...incoming, aiCredential: next });
            configuration = incoming;
            credential = next;
            if (path === '/api/start' && !closing) startBot();
            else if (path === '/api/settings') log('已保存运行设置。');
          }
          return reply(200, snapshot());
        } finally {
          busy = false;
        }
      }
      throw new RequestError(404, '页面不存在');
    } catch (error) {
      if (!(error instanceof RequestError)) log(error.message, 'error');
      reply(error.status ?? 500, { error: error.status ? error.message : '后台操作失败，请查看日志' });
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  return {
    url: `http://${host}:${server.address().port}`,
    async close() {
      closing = true;
      aiTest?.abort();
      const closed = new Promise(resolve => server.close(resolve));
      await Promise.all([stopBot(), closed]);
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values } = parseArgs({ options: { port: { type: 'string', default: '4173' } } });
    const port = Number(values.port);
    if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('端口要填 1 到 65535 之间的整数');
    const dashboard = await startDashboard({ port });
    console.log(`本地管理后台 ${dashboard.url}`);
    process.on('SIGINT', () => dashboard.close());
  } catch (error) {
    console.error(error.code === 'EADDRINUSE' ? '端口已被占用，可用 --port 指定其他端口。' : error.message);
    process.exitCode = 1;
  }
}
