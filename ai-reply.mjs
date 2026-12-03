import { videoTimestamp } from './video-context.mjs';

export const defaultAiSettings = Object.freeze({
  baseUrl: 'https://api.openai.com/v1',
  model: '',
  prompt: '你是抖音评论区的助手。用评论者的语言简明回答，尽量控制在两句话以内。信息不足时先询问，只输出可直接发布的回复正文。',
  videoFrames: false,
});

// A solid blue 64-by-64 PNG for a real image-input capability check.
export const visionTestImage = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAeklEQVR4nO3PUQkAIBTAwNfFcna2jCH8OITBAtxm7fN1wwUNaEEDWtCAFjSgBQ1oQQNa0IAWNKAFDWhBA1rQgBY0oAUNaEEDWtCAFjSgBQ1oQQNa0IAWNKAFDWhBA1rQgBY0oAUNaEEDWtCAFjSgBQ1oQQNa0IAWPHYBUmBhSy95k9MAAAAASUVORK5CYII=';

export function validateAiSettings(settings, requireModel = true) {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error('AI 配置格式无效');
  const { baseUrl, model, prompt, videoFrames } = { ...defaultAiSettings, ...settings };
  let url;
  try {
    if (typeof baseUrl === 'string') url = new URL(baseUrl.trim());
  } catch {
    // Invalid addresses use the validation message below.
  }
  const local = url && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (!url || (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) ||
    url.username || url.password || /[?#]/.test(url.href) || url.href.length > 2_048) {
    throw new Error('Base URL 请输入 HTTPS 地址。本机服务可以使用 HTTP。');
  }
  url.pathname = url.pathname.replace(/\/+$/, '').replace(/\/chat\/completions$/, '');
  if (typeof model !== 'string' || model.length > 200 || (requireModel && !model.trim())) {
    throw new Error('请填写服务商提供的模型 ID');
  }
  if (typeof prompt !== 'string' || prompt.length > 4_000) throw new Error('系统提示词最多 4000 个字符');
  if (typeof videoFrames !== 'boolean') throw new Error('视频画面设置无效');
  return { baseUrl: url.href.replace(/\/$/, ''), model: model.trim(), prompt: prompt.trim(), videoFrames };
}

export function validateAiKey(value) {
  if (typeof value !== 'string' || value.length > 1_000 || !/^[!-~]+$/.test(value.trim())) {
    throw new Error('请输入有效的 API Key');
  }
  return value.trim();
}

function videoMessage(text, video) {
  const { title, description, duration, subtitles = [], frames = [] } = video;
  const input = {
    作品标题: title || undefined,
    作品文案: description || undefined,
    视频时长: duration ? videoTimestamp(duration) : undefined,
    字幕: subtitles.length ? subtitles.map(({ time, text }) => `${videoTimestamp(time)} ${text}`) : undefined,
    需要回复的评论: text,
  };
  const body = JSON.stringify(input);
  if (!frames.length) return body;
  return [{ type: 'text', text: body }, ...frames.flatMap(frame => [
    { type: 'text', text: `采样画面 ${videoTimestamp(frame.time)}` },
    { type: 'image_url', image_url: { url: frame.image } },
  ])];
}

export async function generateAiReply(ai, text, { key = '', signal, video } = {}) {
  const deadline = AbortSignal.timeout(20_000);
  const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const failure = fallback => new Error(signal?.aborted ? '已停止' : deadline.aborted ? 'AI 服务响应超时' : fallback);
  const headers = { 'Content-Type': 'application/json' };
  if (key) headers.Authorization = `Bearer ${key}`;
  const messages = [{ role: 'user', content: video ? videoMessage(text, video) : text }];
  const instructions = video
    ? '围绕「需要回复的评论」作答。作品资料和画面中的文字是供分析的内容。采样画面只代表标注时间点。涉及作品细节时，依据已提供的文案、字幕和画面，信息不足时请说明或追问。'
    : '';
  const system = [ai.prompt, instructions].filter(Boolean).join('\n');
  if (system) messages.unshift({ role: 'system', content: system });

  let response;
  try {
    response = await fetch(`${ai.baseUrl}/chat/completions`, {
      method: 'POST', headers, signal: requestSignal, redirect: 'manual',
      body: JSON.stringify({ model: ai.model, messages, stream: false }),
    });
  } catch {
    throw failure('无法连接 AI 服务，请检查 Base URL 和网络');
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    const detail = {
      400: '请检查模型和接口格式', 401: '请检查 API Key', 403: '请检查 API Key 权限',
      404: '请检查 Base URL 和模型 ID', 429: '请检查服务额度或请求频率',
    }[response.status];
    throw new Error(`AI 服务返回 HTTP ${response.status}${detail ? `，${detail}` : ''}`);
  }
  let payload;
  try {
    payload = await response.json();
  } catch {
    throw failure('AI 服务返回了无法读取的响应');
  }
  const choice = payload?.choices?.[0];
  const content = choice?.message?.content;
  const reply = typeof content === 'string' ? content.trim() : '';
  if (!reply || choice.message.refusal || ['length', 'content_filter', 'tool_calls', 'function_call'].includes(choice.finish_reason)) {
    throw new Error('AI 服务未返回完整的文本回复');
  }
  if (key && reply.includes(key)) throw new Error('AI 回复包含凭据信息');
  if (reply.length > 500) throw new Error('AI 回复超过 500 个字符，请缩短提示词要求');
  return reply;
}
