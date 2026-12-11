const states = { preview: '仅预览', pending: '发送待确认', sent: '已发送', cancelled: '发送已中止' };

function fenced(text, language = 'text') {
  let length = 3;
  for (const match of text.matchAll(/`+/g)) length = Math.max(length, match[0].length + 1);
  const marker = '`'.repeat(length);
  return `${marker}${language}\n${text}\n${marker}\n\n`;
}

function formatMessage(content) {
  if (typeof content === 'string') return content;
  let image = 0;
  return content.map(item => {
    if (['image_url', 'input_image'].includes(item.type)) return `[画面 ${++image}，画面数据见 JSON 导出]`;
    return ['text', 'input_text'].includes(item.type) ? item.text : '';
  }).filter(Boolean).join('\n\n');
}

function markdownEntry(row, number) {
  const { comment, ai, work } = row.context;
  const details = [
    ['记录时间', row.time], ['回复对象', row.author], ['回复方式', row.manual ? '手动' : row.status === 'preview' ? '预览' : '自动'],
    ['回复来源', row.source === 'ai' ? 'AI' : '固定文案'], ['AI 模型', ai?.model], ['评论类型', comment.kind === 'reply' ? '回复' : '@'],
    ['深度思考等级', ai?.reasoning_effort ?? ai?.reasoning?.effort ?? (ai?.thinking?.type === 'disabled' ? '关闭' : undefined)],
    ['联网搜索', (ai?.web_search_options || ai?.tools?.some(tool => tool.type === 'web_search')) && '已启用'],
    ['浏览器', row.browser], ['作品标题', row.title], ['作品 ID', row.workId], ['评论 ID', row.commentId],
  ].filter(([, value]) => value).map(([label, value]) => `${label}：${value}`);
  const sections = [
    `## ${number}. ${states[row.status] ?? '未知状态'}\n\n`,
    fenced(details.join('\n')),
    `### 回复正文\n\n${fenced(row.reply)}`,
    `### ${comment.fromNotification ? '评论摘要' : '原评论'}\n\n${fenced(comment.original)}`,
  ];
  if (comment.text !== comment.original) sections.push(`### 提取后的正文\n\n${fenced(comment.text)}`);
  if (ai) {
    for (const message of ai.messages ?? ai.input ?? []) {
      const title = message.role === 'system' ? '系统提示词' : '发给 AI 的上下文';
      sections.push(`### ${title}\n\n${fenced(formatMessage(message.content))}`);
    }
  } else if (work) {
    const { frames = [], photos = [], ...text } = work;
    const metadata = ({ image, ...rest }) => rest;
    const context = { ...text, frames: frames.map(metadata), photos: photos.map(metadata) };
    sections.push(`### 作品和同楼评论\n\n${fenced(JSON.stringify(context, null, 2), 'json')}`);
  }
  return sections.join('');
}

export async function* formatReplyExport(entries, format) {
  if (format === 'json') {
    yield '{"version":1,"records":[';
    let separator = '\n';
    for await (const row of entries) {
      yield separator + JSON.stringify(row);
      separator = ',\n';
    }
    yield '\n]}\n';
    return;
  }

  yield '# 奶包回复记录\n\n';
  let number = 0;
  for await (const row of entries) yield markdownEntry(row, ++number);
  if (!number) yield '还没有回复记录。\n';
}
