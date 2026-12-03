import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { generateAiReply, validateAiSettings, visionTestImage } from './ai-reply.mjs';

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
    await generateAiReply(ai, '0:42 有什么？', {
      key, work: { title: '颜色演示', frames: [{ time: 42, image: visionTestImage }] },
    });
    const message = requests.at(-1).body.messages.at(-1).content;
    assert.deepEqual(JSON.parse(message[0].text), { 作品标题: '颜色演示', 需要回复的评论: '0:42 有什么？' });
    assert.equal(message[1].text, '采样画面 0:42.0');
    assert.deepEqual(message[2], { type: 'image_url', image_url: { url: visionTestImage } });
    await generateAiReply(ai, '第三张是什么颜色？', {
      key, work: { kind: 'photo', title: '颜色演示', photos: [{ index: 3, image: visionTestImage }] },
    });
    const gallery = requests.at(-1).body.messages.at(-1).content;
    assert.equal(JSON.parse(gallery[0].text).作品类型, '图文');
    assert.equal(gallery[1].text, '作品配图第 3 张');
    assert.equal(gallery[2].image_url.url, visionTestImage);
    await generateAiReply(ai, '那什么时候输出？', { key, work: {
      title: 'Boss 演示',
      thread: {
        current: { id: '102', author: '提问者', parentId: '103', replyTo: 'Bot' },
        history: [{ id: '103', author: 'Bot', text: '第二阶段先躲地刺。', relation: '直接回复的评论' }],
      },
    } });
    const withThread = JSON.parse(requests.at(-1).body.messages.at(-1).content);
    assert.equal(withThread.需要回复的评论, '那什么时候输出？');
    assert.equal(withThread.当前评论信息.回复的评论ID, '103');
    assert.deepEqual(withThread.同楼上文, [{ 评论ID: '103', 作者: 'Bot', 正文: '第二阶段先躲地刺。', 关系: '直接回复的评论' }]);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
