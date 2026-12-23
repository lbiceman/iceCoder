// Concepts, not substring replacements. Match whole English words, including
// camelCase identifiers. Score each concept just once in either direction.
const writes = [
  'upload|uploads|uploading|上传', 'create|creates|creating|new|新建|创建|添加',
  'remove|removes|removing|delete|deletes|deleting|删除|删掉|移除',
  'update|updates|edit|edits|editing|updating|更新|修改|改一下|编辑', 'send|sends|sending|发送', 'write|writes|writing|写入|写到',
].map(group => group.split('|'));
const reads = [
  'download|下载',
  'search|find|lookup|搜索|查询|查找|找一下', 'list|列出|罗列|列表|列一下', 'get|view|show|查看|获取|显示',
  'read|读取|读出',
].map(group => group.split('|'));
const actions = [...reads, ...writes, ['run', 'execute', '执行', '运行'], ['parse', '解析']];
const operations = ['deploy|发布|部署|上线', 'rollback|roll back|回滚|回退'].map(g => g.split('|'));
const verbs = [...actions, ...operations];
const actionTerms = new Set(actions.flat());
const topics = [
  'pull request|pull requests|merge request|merge requests|pr|mr|合并请求|拉取请求', 'check|checks|检查|校验',
  'build|构建|编译', 'artifact|artifacts|产物|制品', 'log|logs|日志',
  'issue|issues|议题|问题', 'ticket|tickets|工单', 'customer|customers|客户',
  'calendar|日历|日程', 'event|events|日程|活动|事件', 'meeting|meetings|会议',
  'repository|repositories|repo|仓库', 'branch|branches|分支', 'commit|commits|提交',
  'pipeline|pipelines|ci|流水线|持续集成', 'test|tests|testing|测试',
  'review|reviews|审查|评审', 'deploy|deployment|发布|部署|上线', 'rollback|roll back|回滚|回退',
  'document|documents|docs|文档', 'database|databases|数据库', 'email|emails|mail|邮件|邮箱',
  'invoice|invoices|发票', 'message|messages|消息', 'file|files|文件',
  'image|images|图片|图像', 'screenshot|截图|截屏|截个图|截一张图', 'browser|浏览器', 'project|projects|项目',
  'chat|聊天', 'comment|comments|评论', 'user|users|用户', 'folder|directory|directories|目录|文件夹',
  // Files and development
  'append|追加|末尾添加', 'overwrite|覆盖写', 'undo|撤销|撤回', 'batch|批量',
  'metadata|info|元数据|属性|信息', 'size|大小|尺寸', 'time|date|时间|日期',
  'drive|drives|disk|磁盘|盘符|硬盘', 'environment|env|环境', 'command|commands|命令|指令',
  'terminal|shell|终端|命令行', 'diff|compare|比较|差异|对比', 'patch|补丁',
  'change|changes|改动|变更|未提交', 'staged|unstaged|uncommitted|暂存|未暂存|未提交',
  'definition|definitions|定义', 'reference|references|引用',
  'implementation|implementations|实现', 'symbol|symbols|符号', 'diagnostics|诊断',
  'caller|callers|调用方|谁调用', 'callee|callees|被调用', 'impact|影响范围',
  'regex|regexp|grep|ripgrep|正则', 'glob|通配符', 'code|代码', 'line|lines|行号|指定行',
  // Documents and desktop integrations
  'web|internet|网页|互联网|联网', 'url|网址|链接', 'xlsx|excel|worksheet|spreadsheet|电子表格|工作表',
  'pptx|powerpoint|slide|slides|幻灯片|演示文稿', 'xmind|思维导图|脑图', 'notebook|笔记本',
  'window|windows|窗口|窗体', 'screen|desktop|屏幕|桌面', 'ocr|文字识别|识别文字|识别屏幕',
  'mouse|鼠标|光标', 'keyboard|键盘|按键|快捷键',
].map(group => group.split('|'));

function words(text: string) {
  return ' ' + text.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim() + ' ';
}

function matcher(text: string) {
  const phrase = words(text);
  const token = (term: string) => /^[a-z0-9]+(?: [a-z0-9]+)*$/.test(term)
    ? phrase.includes(' ' + term + ' ') : text.includes(term);
  return { phrase, token, concept: (group: string[]) => group.some(token) };
}

// A search narrows suggestions only. It cannot grant or revoke tool permissions.
// Separate explicit exclusions before scoring so "don't delete" never boosts delete.
function searchIntent(raw: string) {
  const blocked = new Set<string[]>();
  const subjects = new Set<string[]>();
  const readOnly = /只读|\bread[ -]only\b/i.test(raw);
  if (readOnly) for (const group of [...writes, ...operations]) blocked.add(group);
  const negation = /不要|不用|请勿|禁止|避免|切勿|而不是|(?<![识区分性特])别|\b(?:do not|don['’]t|never|without|not|instead of)\b/i;
  if (!negation.test(raw)) return { positive: raw, blocked, subjects };
  const clauses = raw.split(/[,，。;；.!！?？\n]|但是|而是|(?=只[需要列查看读]|仅需)|\b(?:but|just)\b/i);
  const positive = clauses.map(clause => {
    const match = negation.exec(clause);
    if (!match) return clause;
    const body = clause.slice(match.index + match[0].length).trim().replace(/^删(?!掉|除)/, '删除');
    const inClause = matcher(body).concept;
    const excluded = verbs.filter(inClause);
    const objects = topics.filter(inClause);
    if (!excluded.length && !objects.length) return clause;
    for (const group of excluded.length ? excluded : objects) blocked.add(group);
    // "Don't delete the branches, just list them" still needs the object.
    if (excluded.length) for (const group of objects) {
      if (!operations.some(operation => operation[0] === group[0])) subjects.add(group);
    }
    return clause.slice(0, match.index);
  }).join(' ').trim();
  return { positive, blocked, subjects };
}

function excludedCandidate(blocked: Set<string[]>, named: ReturnType<typeof matcher>, description: string) {
  if (!blocked.size) return false;
  for (const group of blocked) if (named.concept(group)) return true;
  // An opaque ID may only reveal the operation in its description. A later
  // reference to another tool (e.g. "Lists files. Use delete_file ...") is not its action.
  if (verbs.some(named.concept)) return false;
  const start = description.trimStart().slice(0, 80);
  const phrase = words(start);
  for (const group of blocked) {
    if (group.some(t => /^[a-z]/.test(t) ? phrase.startsWith(' ' + t + ' ') : start.startsWith(t))) return true;
  }
  return false;
}

/** Lexical retrieval for short capability descriptions. Chinese queries use overlapping pairs. */
function terms(text: string): string[] {
  const tokens = text.toLowerCase().slice(0, 4096).match(/\p{Script=Han}+|[\p{L}\p{N}]+/gu) ?? [];
  const out = new Set<string>();
  for (const token of tokens) {
    if (/^\p{Script=Han}/u.test(token)) {
      for (let i = 0; i + 1 < token.length; i++) out.add(token.slice(i, i + 2));
    } else if (token.length >= 2 && !/^(the|for|from|with|this|use|and|please|mcp|tool|tools)$/.test(token)) out.add(token);
    if (out.size >= 64) break;
  }
  return [...out].slice(0, 64);
}

export function rankCapabilities<T>(
  entries: readonly T[], query: string, fields: (entry: T) => [string, string], limit: number,
): T[] {
  const raw = query.trim().slice(0, 4096);
  if (!raw) return entries.slice(0, limit);
  const { positive, blocked, subjects } = searchIntent(raw);
  if (!positive) return [];
  const needle = positive.toLowerCase();
  const tokens = terms(needle);
  // In phrases like 查看最近的修改, 修改 is the object of 查看, not an edit request.
  const intent = positive.replace(/(的|本次|最近|全部)(修改|编辑)(?=$|记录|内容|历史|[，。！？])/g, '$1变更');
  const inQuery = matcher(intent).concept;
  const requestedActions = actions.filter(inQuery);
  const requestedTopics = topics.filter(inQuery);
  if (!requestedTopics.length && requestedActions.length) requestedTopics.push(...subjects);
  const requestedOperations = operations.filter(inQuery);
  const inspecting = requestedActions.some(group => reads.includes(group))
    && requestedActions.every(group => reads.includes(group));
  const hasSubject = requestedTopics.length > 0 || tokens.some(t => !actionTerms.has(t));
  const queryWords = /^[a-z0-9 _.-]+$/.test(needle) ? words(positive) : '';
  const singleWord = /^[a-z0-9]+$/.test(needle);
  return entries.map(entry => {
    const [label, text] = fields(entry);
    const name = label.toLowerCase();
    const desc = text.slice(0, 2048).toLowerCase();
    const named = matcher(label.slice(0, 512));
    if (excludedCandidate(blocked, named, text)) return { entry, score: 0, specificity: 0 };
    const described = matcher(text.slice(0, 2048));
    const nameMatch = singleWord ? named.token(needle) : name.includes(needle);
    const descMatch = singleWord ? described.token(needle) : desc.includes(needle);
    let score = name === needle ? 10000 : nameMatch ? 100 : descMatch ? 30 : 0;
    let relevant = score > 0;
    let specificity = inspecting && reads.some(named.concept) ? 1 : 0;
    for (const token of tokens) {
      const points = named.token(token) ? 6 : described.token(token) ? 2 : 0;
      if (points && !actionTerms.has(token)) relevant = true;
      score += points;
    }
    if (requestedActions.length || requestedTopics.length) {
      for (const group of requestedActions) score += named.concept(group) ? 9 : described.concept(group) ? 4 : 0;
      if (requestedOperations.length === 1 && !requestedActions.length && named.concept(requestedOperations[0])) score += 6;
      for (const group of requestedTopics) {
        const inName = named.concept(group);
        const inDescription = described.concept(group);
        if (!inName && !inDescription) continue;
        relevant = true;
        // A broad domain such as "code" provides little discrimination in a development catalog.
        const generic = requestedTopics.length > 1 && group[0] === 'code';
        score += generic ? 2 : inName ? 9 : 4;
        // Prefer an explicit subject over an incidental server prefix (e.g. ci_).
        if (inName && inDescription) score++;
        // Resolve equal scores using the requested object. Prefer get_build
        // over get_build_logs for a build, and a matching service when present.
        if (inName && group.some(t => named.phrase.endsWith(' ' + t + ' '))) specificity++;
        if (inName && group.some(t => named.phrase.startsWith(' mcp ' + t + ' '))) specificity++;
        if (group.some(t => needle.startsWith(t))) score += 3;
        if (group.some(t => needle.endsWith(t))) score += 2;
      }
      if (queryWords.trim() && named.phrase.endsWith(queryWords)) score += 8;
    }
    // An action alone, such as "list" in "list restaurants", is weak evidence.
    if (hasSubject && requestedActions.length && !relevant) score = 0;
    return { entry, score, specificity };
  }).filter(row => row.score > 0).sort((a, b) => b.score - a.score || b.specificity - a.specificity)
    .slice(0, limit).map(row => row.entry);
}
