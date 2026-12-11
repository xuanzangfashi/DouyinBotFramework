const byId = id => document.getElementById(id);
const form = byId('config');
const fields = form.elements;
const keywordRows = byId('keyword-rules');
const reviewForm = byId('review-form');
const reviewCount = byId('review-count');
const replyHistoryPanel = byId('reply-history-panel');
const replyHistoryList = byId('reply-history-list');
const chatMessage = byId('chat-message');
const chatTranscript = byId('chat-transcript');
const chatHistory = [];
const timeFormat = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
const phaseNames = {
  connecting: '连接中', offline: '连接中断', stopped: '已停止', starting: '启动中',
  listening: '正在监听', reconnecting: '正在重连', stopping: '停止中', failed: '运行异常',
};
const descriptions = {
  connecting: '正在连接本地后台。',
  offline: '未能连接本地后台，页面会自动重试。',
  stopped: '启动 Bot 后，新的 @ 和直接回复通知会出现在活动日志里。',
  listening: '正在检查新的 @ 和直接回复通知。评论匹配和回应结果会写入活动日志。',
  stopping: '正在关闭 Bot 的浏览器并保存会话。',
  failed: 'Bot 已退出，详细原因见活动日志。',
};
let current;
let phase = 'connecting';
let pending = false;
let reviewingReplies = false;
let reviewRows = [];
let replyHistoryBusy = false;
let replyHistoryCursor;
let dirty = false;
let feedbackTimer;
let requestVersion = 0;
let lastLogKey;
let isTestingAi = false;
let aiDraftVersion = 0;

byId('address').textContent = location.host;

function updateNavigation() {
  const selected = location.hash === '#ai-panel' ? '#settings' : location.hash || '#overview';
  if (selected === '#reply-history') replyHistoryPanel.open = true;
  for (const link of document.querySelectorAll('.nav-link')) {
    const active = link.hash === selected;
    link.classList.toggle('selected', active);
    if (active) {
      link.setAttribute('aria-current', 'location');
      byId('breadcrumb').textContent = link.textContent.trim();
    } else link.removeAttribute('aria-current');
  }
}
window.addEventListener('hashchange', updateNavigation);
updateNavigation();

function readKeywordRules() {
  return Array.from(keywordRows.rows, row => ({
    keywords: row.querySelector('[data-keywords]').value.split('\n').map(keyword => keyword.trim()).filter(Boolean),
    action: row.querySelector('[data-rule-action]').value,
  }));
}

function addKeywordRule({ keywords = [], action = 'skip' } = {}) {
  const row = byId('keyword-rule-template').content.firstElementChild.cloneNode(true);
  row.querySelector('[data-keywords]').value = keywords.join('\n');
  row.querySelector('[data-rule-action]').value = action;
  keywordRows.append(row);
  byId('keyword-table').hidden = false;
  return row;
}

function fillForm(settings) {
  for (const key of ['browser', 'hoverInterval', 'reconnectAttempts', 'botId', 'onlyFrom', 'reply']) fields[key].value = settings[key];
  fields.windowMode.value = settings.headless ? 'headless' : 'visible';
  fields.replyMode.value = settings.send ? 'send' : 'preview';
  fields.replySource.value = settings.replySource;
  fields.aiBaseUrl.value = settings.ai.baseUrl;
  fields.aiModel.value = settings.ai.model;
  fields.aiPrompt.value = settings.ai.prompt;
  fields.aiReasoningEffort.value = settings.ai.reasoningEffort ?? '';
  fields.aiWebSearch.checked = settings.ai.webSearch === true;
  fields.aiVideoFrames.checked = settings.ai.videoFrames;
  fields.aiVideoFrameCount.value = settings.ai.videoFrameCount;
  fields.aiCommentContext.checked = settings.ai.commentContext !== false;
  if (JSON.stringify(readKeywordRules()) !== JSON.stringify(settings.keywordRules)) {
    keywordRows.replaceChildren();
    byId('keyword-table').hidden = !settings.keywordRules.length;
    for (const rule of settings.keywordRules) addKeywordRule(rule);
  }
}

function setText(id, text) {
  const element = byId(id);
  if (element.textContent !== text) element.textContent = text;
}

function renderControls() {
  const offline = ['connecting', 'offline'].includes(phase);
  const active = current?.activeSettings;
  const metrics = active ?? current?.settings;
  byId('phase-pill').dataset.phase = phase;
  setText('phase', phaseNames[phase]);
  let phaseDetail = descriptions[phase];
  if (phase === 'starting') {
    phaseDetail = active?.headless ? '正在加载已保存的登录会话并打开通知。' : '正在打开浏览器。首次使用时，在浏览器里登录 Bot 账号。';
  } else if (phase === 'reconnecting') {
    phaseDetail = `异常断开，正在进行第 ${current.reconnectAttempt}/${active.reconnectAttempts} 次重连。`;
  }
  setText('phase-detail', phaseDetail);
  byId('fields').disabled = pending || offline;
  byId('start').disabled = pending || offline || Boolean(active);
  byId('stop').disabled = pending || offline || !['starting', 'listening', 'reconnecting'].includes(phase);
  byId('save').disabled = pending || offline;
  const canReview = phase === 'listening' && !pending && !reviewingReplies;
  byId('check-replies').disabled = !canReview;
  reviewCount.disabled = reviewingReplies;
  byId('review-ready').hidden = phase === 'listening';
  for (const button of byId('review-list').querySelectorAll('button')) button.disabled = !canReview;
  const aiMode = fields.replySource.value === 'ai';
  byId('fixed-reply').hidden = aiMode;
  fields.reply.required = !aiMode;
  fields.aiBaseUrl.required = fields.aiModel.required = aiMode;
  byId('test-ai').disabled = offline || pending || isTestingAi;
  byId('send-chat').disabled = offline || pending || isTestingAi || !chatMessage.value.trim();
  byId('clear-chat').disabled = isTestingAi || !chatHistory.length;
  byId('clear-ai-key').hidden = !current?.aiKeyFor;
  const editedUrl = fields.aiBaseUrl.value.trim().replace(/\/+$/, '').replace(/\/(?:chat\/completions|responses)$/, '');
  setText('key-note', current?.aiKeyFor && current.aiKeyFor === editedUrl
    ? '此地址已保存 Key，留空可继续使用。'
    : 'Key 保存在本机，并且仅用于当前接口地址。');
  const ark = /^https:\/\/ark\.[a-z0-9-]+\.volces\.com(?:[/:]|$)/i.test(editedUrl);
  const flash = ark && /^deepseek-v4-1-flash(?:-(?:261017|260910))?$/i.test(fields.aiModel.value.trim());
  const effort = fields.aiReasoningEffort;
  const flashAliases = { minimal: 'low', medium: 'high', xhigh: 'high' };
  for (const option of effort.options) option.disabled = option.hidden = flash && Object.hasOwn(flashAliases, option.value);
  if (flash && Object.hasOwn(flashAliases, effort.value)) effort.value = flashAliases[effort.value];
  setText('reasoning-note', flash ? '当前模型默认开启，等级为高。选择低、高或最高会明确开启深度思考。' : '选择档位会开启深度思考，可用档位由当前模型决定。');
  setText('search-note', ark
    ? '方舟需要开通联网内容插件，模型会按需搜索。'
    : '开启后允许模型按需搜索，需服务商和模型支持。');
  if (metrics) {
    const browser = metrics.browser === 'msedge' ? 'Edge' : 'Chrome';
    setText('metric-browser', browser);
    setText('metric-window', metrics.headless ? '无窗口' : '显示窗口');
    byId('metric-window').hidden = false;
    setText('metric-hover', `${metrics.hoverInterval} 秒`);
    setText('metric-mode', metrics.send ? '自动发送' : '仅预览');
    setText('metric-source', metrics.replySource === 'ai' ? 'AI 生成' : '固定文案');
  }
  setText('settings-description', active ? '当前 Bot 正在运行。保存的设置将在下次启动时应用。' : '设置将在启动 Bot 时应用。');
  setText('mode-note', fields.replyMode.value === 'send' ? '自动发送会实际发布评论回复。' : '预览模式会记录拟回复内容。');
}

function renderLogs(logs) {
  byId('copy').disabled = !logs.length;
  setText('log-count', `${logs.length} 条`);
  byId('log-empty').hidden = Boolean(logs.length);
  const last = logs.at(-1);
  const key = last && `${last.id}:${last.time}`;
  if (key === lastLogKey) return;
  lastLogKey = key;
  const scroller = byId('log-scroll');
  const position = scroller.scrollTop;
  const lines = logs.map(entry => {
    const line = document.createElement('li');
    const time = document.createElement('time');
    const message = document.createElement('span');
    time.dateTime = entry.time;
    time.textContent = timeFormat.format(new Date(entry.time));
    message.textContent = entry.message;
    line.dataset.level = entry.level;
    line.append(time, message);
    return line;
  });
  byId('logs').replaceChildren(...lines);
  scroller.scrollTop = byId('autoscroll').checked ? scroller.scrollHeight : position;
}

function accept(snapshot) {
  current = snapshot;
  phase = snapshot.phase;
  if (!dirty) fillForm(snapshot.settings);
  renderControls();
  renderLogs(snapshot.logs);
}

async function call(path, method = 'GET', settings, timeout = 8_000) {
  const response = await fetch(`/api/${path}`, {
    method,
    ...(settings ? { body: JSON.stringify(settings), headers: { 'Content-Type': 'application/json' } } : {}),
    signal: timeout ? AbortSignal.timeout(timeout) : undefined,
  });
  const body = await response.json();
  if (!response.ok) throw new Error(body.error ?? '后台操作失败');
  return body;
}

async function poll() {
  const version = requestVersion;
  if (!pending) {
    try {
      const snapshot = await call('status');
      if (version === requestVersion) accept(snapshot);
    } catch {
      if (version === requestVersion) {
        phase = 'offline';
        renderControls();
      }
    }
  }
  setTimeout(poll, 1_000);
}

function feedback(message, level = 'info') {
  const element = byId('feedback');
  element.textContent = message;
  element.dataset.level = level;
  element.hidden = false;
  clearTimeout(feedbackTimer);
  feedbackTimer = setTimeout(() => { element.hidden = true; }, 5_000);
}

function appendContextText(parent, label, value) {
  if (!value) return;
  const heading = document.createElement('h3');
  const text = document.createElement('pre');
  heading.textContent = label;
  text.textContent = value;
  parent.append(heading, text);
}

function displayContextText(value) {
  try {
    return JSON.stringify(JSON.parse(value), null, 2);
  } catch {
    return value;
  }
}

function renderReplyContext(parent, context) {
  parent.replaceChildren();
  const { comment, ai, work } = context;
  appendContextText(parent, comment.fromNotification ? '通知中的评论摘要' : '原评论', comment.original);
  if (comment.text !== comment.original) appendContextText(parent, '提取后的正文', comment.text);
  if (!ai) {
    appendContextText(parent, '作品和同楼评论', work && JSON.stringify(work, null, 2));
    return;
  }
  appendContextText(parent, 'AI 模型', ai.model);
  appendContextText(parent, '深度思考等级', ai.reasoning_effort ?? ai.reasoning?.effort ??
    (ai.thinking?.type === 'disabled' ? '关闭' : undefined));
  if (ai.web_search_options || ai.tools?.some(tool => tool.type === 'web_search')) appendContextText(parent, '联网搜索', '已启用');
  for (const message of ai.messages ?? ai.input ?? []) {
    const label = message.role === 'system' ? '系统提示词' : '发给 AI 的上下文';
    const content = typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : message.content;
    for (const item of content) {
      if (['text', 'input_text'].includes(item.type)) appendContextText(parent, label, displayContextText(item.text));
      const url = item.type === 'input_image' ? item.image_url : item.image_url?.url;
      if (/^data:image\/(?:jpeg|png|webp);base64,/i.test(url)) {
        const image = document.createElement('img');
        image.src = url;
        image.alt = '发给 AI 的作品画面';
        image.loading = 'lazy';
        parent.append(image);
      }
    }
  }
}

function replyHistoryRow(row) {
  const item = document.createElement('li');
  item.className = 'history-item';
  const heading = document.createElement('strong');
  const reply = document.createElement('p');
  const details = document.createElement('details');
  const summary = document.createElement('summary');
  const context = document.createElement('div');
  context.className = 'history-context';
  const states = { preview: '仅预览', pending: '发送待确认', sent: '已发送', cancelled: '发送已中止' };
  heading.textContent = `${new Date(row.time).toLocaleString('zh-CN')} · ${states[row.status]} · ${row.manual ? '手动回复' : row.source === 'ai' ? 'AI 回复' : '固定文案'} · ${row.author}`;
  reply.textContent = row.reply;
  summary.textContent = row.title ? `查看上下文 · ${row.title}` : '查看上下文';
  details.append(summary, context);
  item.append(heading, reply, details);
  details.addEventListener('toggle', async () => {
    if (!details.open || context.dataset.loaded) return;
    context.dataset.loaded = 'loading';
    context.textContent = '正在读取上下文…';
    try {
      renderReplyContext(context, await call(`replies/${row.id}`));
      context.dataset.loaded = 'true';
    } catch (error) {
      delete context.dataset.loaded;
      context.textContent = error.message;
    }
  });
  return item;
}

async function loadReplyHistory({ more = false, clear = false } = {}) {
  if (replyHistoryBusy) return;
  replyHistoryBusy = true;
  const refresh = byId('refresh-reply-history');
  const clearButton = byId('clear-reply-history');
  const moreButton = byId('more-reply-history');
  const status = byId('reply-history-status');
  refresh.disabled = clearButton.disabled = moreButton.disabled = true;
  status.dataset.level = 'info';
  status.textContent = clear ? '正在清空记录…' : '正在读取回复记录…';
  try {
    const query = more && replyHistoryCursor ? `?before=${encodeURIComponent(replyHistoryCursor)}` : '';
    const { rows, next } = clear ? await call('replies/clear', 'POST', {}) : await call(`replies${query}`);
    const elements = rows.map(replyHistoryRow);
    if (more) replyHistoryList.append(...elements);
    else replyHistoryList.replaceChildren(...elements);
    replyHistoryCursor = next;
    status.textContent = clear ? '已清空回复记录。' : replyHistoryList.children.length ? '' : '还没有回复记录。';
  } catch (error) {
    status.dataset.level = 'error';
    status.textContent = error.message;
  } finally {
    replyHistoryBusy = false;
    refresh.disabled = moreButton.disabled = false;
    clearButton.disabled = !replyHistoryList.children.length;
    moreButton.hidden = !replyHistoryCursor;
  }
}

replyHistoryPanel.addEventListener('toggle', () => { if (replyHistoryPanel.open) loadReplyHistory(); });
byId('refresh-reply-history').addEventListener('click', () => loadReplyHistory());
byId('more-reply-history').addEventListener('click', () => loadReplyHistory({ more: true }));
byId('clear-reply-history').addEventListener('click', () => {
  if (window.confirm('清空所有本地回复记录及其上下文？')) loadReplyHistory({ clear: true });
});

function renderReviewRows() {
  const labels = { replied: '已回复', unreplied: '未回复', unknown: '待确认' };
  const children = reviewRows.map(row => {
    const item = document.createElement('li');
    const content = document.createElement('div');
    const title = document.createElement('strong');
    const text = document.createElement('p');
    const detail = document.createElement('small');
    item.className = 'review-item';
    title.textContent = `${row.author} · ${row.kind === 'reply' ? '回复' : '@'} · ${labels[row.status]}`;
    text.textContent = row.text || '原通知未显示正文';
    detail.textContent = row.detail;
    content.append(title, text, detail);
    item.append(content);
    if (row.status === 'unreplied') {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'button outline';
      button.dataset.reviewId = row.id;
      button.textContent = '回复';
      button.setAttribute('aria-label', `回复 ${row.author} 的评论`);
      item.append(button);
    }
    return item;
  });
  byId('review-list').replaceChildren(...children);
}

async function reviewAction(input) {
  if (byId('check-replies').disabled) return;
  const status = byId('review-status');
  const sending = Boolean(input.id);
  reviewingReplies = true;
  status.dataset.level = 'info';
  status.textContent = sending ? '正在复查并回复…' : '正在逐条核对抖音评论…';
  if (!sending) {
    reviewRows = [];
    renderReviewRows();
  }
  renderControls();
  try {
    const result = await call(sending ? 'review/reply' : 'review', 'POST', input, 0);
    if (sending) {
      reviewRows = reviewRows.map(row => row.id === result.row.id ? result.row : row);
      status.textContent = result.row.detail;
    } else {
      reviewRows = result.rows;
      status.textContent = reviewRows.length < input.count
        ? `抖音当前显示 ${reviewRows.length} 条符合条件的通知，已检查这些条目。`
        : `已检查最近 ${reviewRows.length} 条通知。`;
    }
    renderReviewRows();
  } catch (error) {
    status.dataset.level = 'error';
    status.textContent = error.message;
  } finally {
    reviewingReplies = false;
    renderControls();
  }
}

reviewForm.addEventListener('submit', event => {
  event.preventDefault();
  if (reviewCount.reportValidity()) reviewAction({ count: reviewCount.valueAsNumber });
});
byId('review-list').addEventListener('click', event => {
  const button = event.target.closest('[data-review-id]');
  if (button) reviewAction({ id: button.dataset.reviewId });
});

async function action(path, settings) {
  if (pending) return;
  requestVersion++;
  pending = true;
  renderControls();
  try {
    const snapshot = await call(path, 'POST', settings);
    if (settings) {
      dirty = false;
      fields.aiKey.value = '';
      fields.clearAiKey.checked = false;
    }
    accept(snapshot);
    if (path === 'settings') feedback(snapshot.activeSettings ? '已保存，将在下次启动时应用。' : '已保存设置。');
  } catch (error) {
    feedback(error.message, 'error');
  } finally {
    pending = false;
    renderControls();
  }
}

function aiInput() {
  const frameCount = fields.aiVideoFrameCount;
  const videoFrameCount = frameCount.value && frameCount.validity.valid
    ? frameCount.valueAsNumber : current.settings.ai.videoFrameCount;
  return {
    ai: {
      baseUrl: fields.aiBaseUrl.value, model: fields.aiModel.value, prompt: fields.aiPrompt.value,
      reasoningEffort: fields.aiReasoningEffort.value,
      webSearch: fields.aiWebSearch.checked,
      videoFrames: fields.aiVideoFrames.checked,
      videoFrameCount,
      commentContext: fields.aiCommentContext.checked,
    },
    aiKey: fields.clearAiKey.checked ? null : fields.aiKey.value.trim() || undefined,
  };
}

function showAiResult(text, level = 'info') {
  const result = byId('ai-test-result');
  result.dataset.level = level;
  result.textContent = text;
}

function searchStatus(used) {
  return used === true ? '本轮使用了联网搜索。' : used === false ? '服务未报告本轮执行搜索。' : '';
}

function showChatStatus(text, level = 'info') {
  const status = byId('chat-status');
  status.dataset.level = level;
  status.textContent = text;
}

function appendChatMessage({ role, content }) {
  const turn = document.createElement('div');
  const author = document.createElement('strong');
  const body = document.createElement('p');
  turn.className = 'chat-turn';
  turn.dataset.role = role;
  author.textContent = role === 'user' ? '你' : 'AI';
  body.textContent = content;
  turn.append(author, body);
  byId('chat-empty').hidden = true;
  chatTranscript.append(turn);
  chatTranscript.scrollTop = chatTranscript.scrollHeight;
  return turn;
}

form.addEventListener('input', event => {
  dirty = true;
  if (event.target === fields.aiKey) fields.clearAiKey.checked = false;
  if (event.target === fields.clearAiKey && fields.clearAiKey.checked) fields.aiKey.value = '';
  if (byId('ai-panel').contains(event.target)) {
    aiDraftVersion++;
    showAiResult(fields.aiWebSearch.checked ? '用时效问题验证联网搜索。'
      : fields.aiVideoFrames.checked ? '用示例图片验证模型能否回答画面问题。' : '用示例评论验证生成效果。');
  }
  renderControls();
});
byId('add-keyword-rule').addEventListener('click', () => {
  dirty = true;
  addKeywordRule().querySelector('[data-keywords]').focus();
});
keywordRows.addEventListener('click', event => {
  const remove = event.target.closest('[data-remove-rule]');
  if (!remove) return;
  dirty = true;
  remove.closest('tr').remove();
  byId('keyword-table').hidden = !keywordRows.rows.length;
  byId('add-keyword-rule').focus();
});
form.addEventListener('submit', event => {
  event.preventDefault();
  const settings = {
    browser: fields.browser.value,
    hoverInterval: fields.hoverInterval.valueAsNumber,
    reconnectAttempts: fields.reconnectAttempts.valueAsNumber,
    botId: fields.botId.value,
    onlyFrom: fields.onlyFrom.value,
    reply: fields.reply.value,
    headless: fields.windowMode.value === 'headless',
    send: fields.replyMode.value === 'send',
    replySource: fields.replySource.value,
    keywordRules: readKeywordRules(),
    ...aiInput(),
  };
  action(event.submitter?.value === 'start' ? 'start' : 'settings', settings);
});
byId('test-ai').addEventListener('click', async () => {
  if (!fields.aiBaseUrl.reportValidity() || !fields.aiModel.reportValidity() || !fields.aiVideoFrameCount.reportValidity()) return;
  const version = aiDraftVersion;
  const input = aiInput();
  isTestingAi = true;
  renderControls();
  showAiResult('正在请求示例回复…');
  try {
    const { sample, searchUsed } = await call('ai/test', 'POST', input, 100_000);
    if (version === aiDraftVersion) {
      const result = input.ai.videoFrames ? `示例图片是蓝色。模型回复：${sample}` : `示例回复：${sample}`;
      showAiResult([searchStatus(searchUsed), result].filter(Boolean).join('\n'));
    }
  } catch (error) {
    if (version === aiDraftVersion) showAiResult(error.message, 'error');
  } finally {
    isTestingAi = false;
    renderControls();
  }
});
chatMessage.addEventListener('input', renderControls);
byId('chat-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (byId('send-chat').disabled) return;
  const draft = chatMessage.value;
  const message = draft.trim();
  const userTurn = { role: 'user', content: message };
  const bubble = appendChatMessage(userTurn);
  isTestingAi = true;
  chatMessage.value = '';
  chatMessage.readOnly = true;
  chatMessage.focus();
  renderControls();
  showChatStatus('正在等待 AI 回复…');
  try {
    const { answer, searchUsed } = await call('ai/chat', 'POST', {
      ...aiInput(), message, history: chatHistory.slice(-12),
    }, 100_000);
    const aiTurn = { role: 'assistant', content: answer };
    chatHistory.push(userTurn, aiTurn);
    appendChatMessage(aiTurn);
    showChatStatus(searchStatus(searchUsed));
  } catch (error) {
    bubble.remove();
    byId('chat-empty').hidden = Boolean(chatHistory.length);
    chatMessage.value = draft;
    showChatStatus(error.message, 'error');
  } finally {
    chatMessage.readOnly = false;
    isTestingAi = false;
    renderControls();
  }
});
byId('clear-chat').addEventListener('click', () => {
  chatHistory.length = 0;
  const empty = byId('chat-empty');
  chatTranscript.replaceChildren(empty);
  empty.hidden = false;
  chatMessage.value = '';
  showChatStatus('');
  renderControls();
  chatMessage.focus();
});
byId('stop').addEventListener('click', () => action('stop'));
byId('autoscroll').addEventListener('change', event => {
  if (event.target.checked) byId('log-scroll').scrollTop = byId('log-scroll').scrollHeight;
});
byId('copy').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(current.logs.map(entry => `${timeFormat.format(new Date(entry.time))} ${entry.message}`).join('\n'));
    feedback('已复制日志。');
  } catch {
    feedback('无法访问剪贴板，可以选中日志文字复制。', 'error');
  }
});
poll();
