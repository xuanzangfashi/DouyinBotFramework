const normalize = text => text.normalize('NFKC').toLowerCase();

export function validateKeywordRules(rules) {
  if (!Array.isArray(rules)) throw new Error('关键词规则格式无效');
  return rules.map((rule, index) => {
    const label = `第 ${index + 1} 条关键词规则`;
    if (rule?.action !== 'skip') throw new Error(`${label}的行为无效`);
    if (!Array.isArray(rule.keywords) || !rule.keywords.length ||
      rule.keywords.some(keyword => typeof keyword !== 'string' || !keyword.trim() || /[\r\n]/.test(keyword))) {
      throw new Error(`${label}请填写至少一个关键词，每个关键词单独一行`);
    }
    return { keywords: [...new Set(rule.keywords.map(keyword => keyword.trim()))], action: rule.action };
  });
}

export function matchKeywordRule(text, rules = []) {
  if (!rules.length) return;
  const body = normalize(text);
  for (const { keywords, action } of rules) {
    const keyword = keywords.find(keyword => body.includes(normalize(keyword)));
    if (keyword !== undefined) return { keyword, action };
  }
}
