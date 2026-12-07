const byId = id => document.getElementById(id);
const form = byId('config');
const fields = form.elements;
const keywordRows = byId('keyword-rules');
const timeFormat = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
const phaseNames = {
  connecting: '连接中', offline: '连接中断', stopped: '已停止', starting: '启动中',
  listening: '正在监听', stopping: '停止中', failed: '运行异常',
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
let dirty = false;
let feedbackTimer;
let requestVersion = 0;
let lastLogKey;
let isTestingAi = false;
let aiDraftVersion = 0;

byId('address').textContent = location.host;

function updateNavigation() {
  const selected = location.hash || '#overview';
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
  for (const key of ['browser', 'hoverInterval', 'botId', 'onlyFrom', 'reply']) fields[key].value = settings[key];
  fields.windowMode.value = settings.headless ? 'headless' : 'visible';
  fields.replyMode.value = settings.send ? 'send' : 'preview';
  fields.replySource.value = settings.replySource;
  fields.aiBaseUrl.value = settings.ai.baseUrl;
  fields.aiModel.value = settings.ai.model;
  fields.aiPrompt.value = settings.ai.prompt;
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
  setText('phase-detail', phase === 'starting'
    ? active?.headless ? '正在加载已保存的登录会话并打开通知。' : '正在打开浏览器。首次使用时，在浏览器里登录 Bot 账号。'
    : descriptions[phase]);
  byId('fields').disabled = pending || offline;
  byId('start').disabled = pending || offline || Boolean(active);
  byId('stop').disabled = pending || offline || !['starting', 'listening'].includes(phase);
  byId('save').disabled = pending || offline;
  const aiMode = fields.replySource.value === 'ai';
  byId('ai-panel').hidden = !aiMode;
  byId('fixed-reply').hidden = aiMode;
  fields.reply.required = !aiMode;
  fields.aiBaseUrl.disabled = fields.aiModel.disabled = !aiMode;
  fields.aiVideoFrameCount.disabled = !aiMode;
  fields.aiBaseUrl.required = fields.aiModel.required = aiMode;
  byId('test-ai').disabled = offline || pending || isTestingAi || !aiMode;
  byId('clear-ai-key').hidden = !current?.aiKeyFor;
  const editedUrl = fields.aiBaseUrl.value.trim().replace(/\/+$/, '').replace(/\/chat\/completions$/, '');
  setText('key-note', current?.aiKeyFor && current.aiKeyFor === editedUrl
    ? '此地址已保存 Key，留空可继续使用。'
    : 'Key 保存在本机，并且仅用于当前接口地址。');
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
    signal: AbortSignal.timeout(timeout),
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

form.addEventListener('input', event => {
  dirty = true;
  if (event.target === fields.aiKey) fields.clearAiKey.checked = false;
  if (event.target === fields.clearAiKey && fields.clearAiKey.checked) fields.aiKey.value = '';
  if (byId('ai-panel').contains(event.target)) {
    aiDraftVersion++;
    showAiResult(fields.aiVideoFrames.checked ? '用示例图片验证模型能否回答画面问题。' : '用示例评论验证生成效果。');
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
    const { sample } = await call('ai/test', 'POST', input, 25_000);
    if (version === aiDraftVersion) {
      showAiResult(input.ai.videoFrames ? `示例图片是蓝色。模型回复：${sample}` : `测试通过。示例回复：${sample}`);
    }
  } catch (error) {
    if (version === aiDraftVersion) showAiResult(error.message, 'error');
  } finally {
    isTestingAi = false;
    renderControls();
  }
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
