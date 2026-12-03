import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { generateAiReply, validateAiSettings } from './ai-reply.mjs';

test('兼容接口使用 Chat Completions、Bearer Key 和独立的评论正文', async () => {
  const requests = [];
  const key = 'test-key-only';
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    requests.push({ url: request.url, auth: request.headers.authorization, body });
    const content = body.messages.at(-1).content;
    if (content === '限流') {
      response.writeHead(429).end(`模拟服务错误信息可能包含 ${key}`);
    } else {
      const answer = content === '回显' ? key : '你好，有什么可以帮你？';
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ choices: [{ message: { content: answer }, finish_reason: 'stop' }] }));
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const ai = validateAiSettings({
      baseUrl: `http://127.0.0.1:${server.address().port}/v1/chat/completions/`,
      model: 'local-test', prompt: '请简短回复。',
    });
    assert.equal(await generateAiReply(ai, '你好', { key }), '你好，有什么可以帮你？');
    assert.deepEqual(requests[0], {
      url: '/v1/chat/completions', auth: `Bearer ${key}`,
      body: {
        model: 'local-test',
        messages: [{ role: 'system', content: '请简短回复。' }, { role: 'user', content: '你好' }],
        stream: false,
      },
    });
    await assert.rejects(generateAiReply(ai, '限流', { key }), error =>
      error.message.includes('HTTP 429') && !error.message.includes(key));
    await assert.rejects(generateAiReply(ai, '回显', { key }), /回复包含凭据信息/);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
