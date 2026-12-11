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
    let captured;
    assert.equal(await generateAiReply(ai, '你好', { key, onRequest: value => { captured = value; } }), '你好，有什么可以帮你？');
    assert.deepEqual(requests[0], {
      url: '/v1/chat/completions', auth: `Bearer ${key}`,
      body: {
        model: 'local-test',
        messages: [{ role: 'system', content: '请简短回复。' }, { role: 'user', content: '你好' }],
        stream: false,
      },
    });
    assert.deepEqual(captured, requests[0].body);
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
    await generateAiReply(ai, '第二项是什么？', {
      key, work: { kind: 'mixed', photos: [
        { index: 2, time: 4, image: visionTestImage },
        { index: 4, animated: true, image: visionTestImage },
      ] },
    });
    const mixed = requests.at(-1).body.messages.at(-1).content;
    assert.equal(JSON.parse(mixed[0].text).作品类型, '图文混排');
    assert.equal(mixed[1].text, '作品第 2 项视频，采样画面 0:04.0');
    assert.equal(mixed[3].text, '作品第 4 项动图截图（单帧）');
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

test('方舟联网搜索、思考等级和图片按相应接口格式发送', async t => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const body = JSON.parse(options.body);
    requests.push({ url, body });
    if (url.endsWith('/responses')) {
      return Response.json({
        status: 'completed',
        output: [
          { type: 'message', role: 'assistant', phase: 'commentary', content: [{ type: 'output_text', text: '正在查询。' }] },
          { type: 'web_search_call', status: 'completed' },
          { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: '最终回答。' }] },
        ],
      });
    }
    return Response.json({
      choices: [{ message: { content: '最终回答。' }, finish_reason: 'stop' }],
    });
  });

  const ark = validateAiSettings({
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3/chat/completions/',
    model: 'deepseek-v4-1-flash-261017', reasoningEffort: 'max', webSearch: true,
  });
  const search = [];
  const onSearch = used => search.push(used);
  assert.equal(await generateAiReply(ark, '北京的天气怎么样？', { onSearch }), '最终回答。');
  assert.equal(requests[0].url, 'https://ark.cn-beijing.volces.com/api/v3/responses');
  assert.equal(requests[0].body.model, 'deepseek-v4-1-flash-261017');
  assert.deepEqual(requests[0].body.input.at(-1), { role: 'user', content: '北京的天气怎么样？' });
  assert.deepEqual(requests[0].body.thinking, { type: 'enabled' });
  assert.deepEqual(requests[0].body.reasoning, { effort: 'max' });
  assert.deepEqual(requests[0].body.tools, [{ type: 'web_search', max_keyword: 2 }]);
  assert.equal(requests[0].body.store, false);
  assert.equal(requests[0].body.web_search_options, undefined);
  await generateAiReply({ ...ark, reasoningEffort: 'none', webSearch: false }, '直接回答', { onSearch });
  assert.equal(requests[1].url, 'https://ark.cn-beijing.volces.com/api/v3/chat/completions');
  assert.deepEqual(requests[1].body.thinking, { type: 'disabled' });
  assert.equal(requests[1].body.reasoning_effort, undefined);
  assert.equal(requests[1].body.tools, undefined);

  const withHistory = validateAiSettings({
    ...ark, baseUrl: 'https://ark.cn-beijing.volces.com/api/v3/responses/', reasoningEffort: 'high',
  });
  const history = [{ role: 'user', content: '先前的问题' }, { role: 'assistant', content: '先前的回答' }];
  assert.equal(await generateAiReply(withHistory, '这是什么颜色？', {
    history, onSearch, work: { photos: [{ index: 1, image: visionTestImage }] },
  }), '最终回答。');
  const responses = requests[2];
  assert.equal(responses.url, 'https://ark.cn-beijing.volces.com/api/v3/responses');
  assert.deepEqual(responses.body.reasoning, { effort: 'high' });
  assert.deepEqual(responses.body.input.slice(1, 3), history);
  assert.deepEqual(responses.body.input.at(-1).content.at(-1), {
    type: 'input_image', image_url: visionTestImage, detail: 'auto',
  });
  assert.deepEqual(search, [true, true]);

  await generateAiReply({ ...ark, reasoningEffort: 'none' }, '联网但关闭深度思考');
  assert.deepEqual(requests[3].body.thinking, { type: 'disabled' });
  assert.equal(requests[3].body.reasoning, undefined);
  assert.deepEqual(requests[3].body.tools, [{ type: 'web_search', max_keyword: 2 }]);

  await generateAiReply({ ...ark, reasoningEffort: '' }, '联网并使用模型默认思考等级');
  assert.equal(requests[4].body.thinking, undefined);
  assert.equal(requests[4].body.reasoning, undefined);

  await generateAiReply({ ...ark, reasoningEffort: 'low', webSearch: false }, '启用深度思考');
  assert.equal(requests[5].url, 'https://ark.cn-beijing.volces.com/api/v3/chat/completions');
  assert.deepEqual(requests[5].body.thinking, { type: 'enabled' });
  assert.equal(requests[5].body.reasoning_effort, 'low');

  assert.throws(() => validateAiSettings({ ...ark, reasoningEffort: 'extreme' }), /深度思考等级/);
  assert.throws(() => validateAiSettings({ ...ark, webSearch: 'false' }), /联网搜索设置/);
});
