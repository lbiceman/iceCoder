import { actions, features, readActions, subjects, writeActions } from './terms.js';
import { contextualActions } from './action-context.js';

const negation = /不要|不用|请勿|禁止|避免|切勿|而不是|不许|不得|排除|不含|除了|不能|不允许|不(?:做|进行)?(?=修改|删除|写入|移动|创建|改名|更改|改动|变更|上传|发送)|(?<![识区分性特])别(?!名)|\b(?:do not|don['’]t|never|without|not|instead of|exclude|excluding|except|no)\b/i;
const changeVerb = /^(?:做|进行)?(?:任何)?(?:修改|更改|改动|更动|变更|写入|碰|动(?!态|画|作|物)|改(?!名|成|为|写|一下))/;

// Keep negated actions and nouns out of the positive query, including during fallback.
function splitIntent(raw: string) {
  const blocked = new Set<string[]>();
  const inherited = new Set<string[]>();
  const blockedTerms = new Set<string>();
  let forbidChanges = false;
  if (!negation.test(raw)) return { positive: raw, blocked, inherited, blockedTerms, forbidChanges };
  const clauses = raw.split(/[,，。;；.!！?？\n]|但是|而是|(?=[只仅][需要列查看读])|\b(?:but|just)\b/i);
  const positive = clauses.map(clause => {
    const match = negation.exec(clause);
    if (!match) return clause;
    let body = clause.slice(match.index + match[0].length).trim().replace(/^删(?!掉|除)/, '删除');
    // “不要改动日程” forbids an action. “查看代码改动” still names a resource.
    if (!/^(?:排除|除了|不含|而不是)$/.test(match[0]) && changeVerb.test(body)) {
      forbidChanges = true;
      body = body.replace(changeVerb, '修改');
    }
    const { has, tokens } = features(normalizeIntent(contextualActions(body).normalized));
    const excluded = actions.filter(has);
    const objects = subjects.filter(has);
    if (!excluded.length && !objects.length) {
      // Unknown product names still carry negative intent, e.g. "except Acme".
      // Do not turn the object of a negated verb into a forbidden resource.
      const terms = [...tokens].filter(t => /^[a-z0-9]{3,}$/.test(t));
      if (!terms.length && !/^[\p{Script=Han}]{2,32}$/u.test(body)) return clause;
      for (const term of terms.length ? terms : [body]) blockedTerms.add(term.toLowerCase());
    }
    // Negating a generic lookup with an object excludes the resource. A
    // specific operation such as downloading must leave its object searchable.
    const lookupOnly = objects.length && excluded.every(g => ['search','get','read','browse'].includes(g[0]));
    for (const group of excluded.length && !lookupOnly ? excluded : objects) blocked.add(group);
    if (excluded.length && !lookupOnly) for (const group of objects) inherited.add(group);
    return clause.slice(0, match.index);
  }).join(' ').trim();
  return { positive, blocked, inherited, blockedTerms, forbidChanges };
}

function normalizeIntent(text: string) {
  return text
    // A source/target branch qualifies the requested PR. It is not a request to create a branch.
    .replace(/(?<!打|重|展|公|离)(?:开|提|发起|新建|建)(?:一?个|一?条|一下)?\s*(?=(?:PR|MR)(?![a-z])|拉取请求|合并请求|工单)/gi, '创建 ')
    .replace(/((?:PR|MR)(?![a-z])|拉取请求|合并请求)(.{0,40}?)(?:目标|源|基准)分支/gi, '$1$2')
    .replace(/(?:退回|退到|退回到|恢复到|回到|切回|撤回)(?:到|至)?\s*(?=(?:上|前)一?个?(?:稳定)?版|旧版|稳定版)/g, '回滚 ')
    .replace(/截(?:取|一?[张幅个]|一下|下)?(?=[^，。！？\n]{1,24}(?:网页|页面|浏览器|窗口|屏幕|全屏)[^，。！？\n]{0,8}图)/g, '截图 ')
    .replace(/(?:找出|找下|找一找|搜出|搜一?下|检索|翻翻|翻一翻|查找一下)/g, '搜索 ')
    .replace(/(?:只|仅)(?:允许|需要|想要|想|可|能|做|给我|帮我)?(?:查看|查询|看一看|看一下|看下|看看|查一下|查查|浏览|读取|列出|列一下|显示|获取|检索)/g, s => '只读 ' + s)
    .replace(/(?:不做任何修改|不做修改|不作更改)/g, '只读')
    .replace(/查一?下|查查|查阅一下/g, '查看')
    .replace(/回到(?=.{0,32}(?:快照|备份|还原点))/g, 'restore ')
    .replace(/(?:调整|调一下|更改|更换)(?=.{0,32}(?:排班|值班|轮值|班次))/g, 'override ')
    .replace(/\b(?:fetch|save|copy)\b(?=.{0,72}\bto (?:disk|a local file|my computer)\b)/gi, 'download')
    .replace(/有哪些|哪几[种个条次项份封场张笔组台]|都有啥|有什么/g, ' list ')
    .replace(/(?:最近|最新|过去)\s*(?:[2-9]|[1-9]\d+|[二两三四五六七八九十几]+)\s*[条次项份封场张笔组]/g, ' list ')
    .replace(/截(?:一?[张幅个]|一下)(?:全屏|屏幕|长)?图/g, '截图')
    .replace(/(软件包|依赖包|版本|制品)(?:给我)?发(?:布)?出去/g, '$1发布')
    .replace(/发(?:一条|个|一封|送一条)(?=.{0,24}(?:消息|通知|邮件|评论))/g, '发送')
    .replace(/\b(?:make|build)\s+(?:a |an )?new\b/gi, 'create')
    .replace(/^change\b/i, 'set')
    .replace(/\bload\b(?=.{0,64}\b(?:csv|xlsx)\b)/gi, 'import')
    .replace(/\bopen\b(?=.{0,48}\b(?:dashboard|report|manifest)\b)|打开(?=.{0,24}(?:仪表盘|仪表板|看板|监控面板|报告|清单))/gi, 'view')
    .replace(/(?:灰度|分批)发布|流量分配/g, ' rollout ')
    .replace(/(?:重新|再次)发送/g, ' redeliver ')
    .replace(/(?:状态|响应)代码/g, ' response code ')
    .replace(/\b(?:show|view|display|get|fetch)\s+(?:me\s+)?(?:all|every|each)\b/gi, 'list')
    .replace(/\b(?:save|write)\b(?=.{1,80}\b(?:as|format|csv|pdf|xlsx)\b)/gi, 'export')
    .replace(/\bwhat changed\b(?=.{0,32}\b(?:version|release)\b)|(?:版本|发行版)(?:更新|改|变更)了什么/gi, 'release notes')
    .replace(/\b(?:who|what)\s+(?:changed|edited|modified)\b/gi, 'history changes')
    .replace(/\b(?:who|what)\s+(?:belongs|are|exists?)\b/gi, 'list')
    .replace(/(?:修改|更新|改动)(日期|时间|历史)/g, '$1')
    .replace(/(?:最后|最近|上次)(?:是什么时候|何时|啥时候|什么时候)(?:更新|修改|改动)(?:的)?/g, '修改日期 metadata ')
    .replace(/(?:文件|档案)(?=.{0,16}(?:多少字节|多大|占用空间|时间戳))/g, '文件 metadata ')
    .replace(/\blast (modified|updated)\b/gi, 'metadata time')
    .replace(/回滚部署|roll\s*back (?:the )?deployment/gi, 'rollback')
    .replace(/(的|本次|最近|全部)(修改|编辑)(?=$|记录|内容|历史|[，。！？])/g, '$1变更')
    .replace(/发布说明|发行说明|版本说明|更新日志/g, ' release notes ')
    .replace(/执行计划/g, ' execution plan ')
    .replace(/运行日志/g, ' logs ')
    .replace(/正在运行的|已关闭的|正在执行的/g, '')
    .replace(/重新打开/g, ' reopen ')
    .replace(/重新运行/g, ' retry ')
    .replace(/\b(?:is|as) closed\b/gi, 'close')
    .replace(/\b(?:open .{0,64} again)\b/gi, s => 'reopen ' + s.slice(5, -6))
    .replace(/\b(?:leave a note|add a note)\b/gi, 'add comment');
}

export function parseQuery(raw: string) {
  // A-not-A questions express a request, not a negative constraint on the rest of the clause.
  const request = raw.normalize('NFKC').replace(/能不能|可不可以|能否|可否|是否可以/g, ' ');
  const { positive, blocked, blockedTerms, inherited, forbidChanges } = splitIntent(request);
  const contextual = contextualActions(positive);
  let normalized = normalizeIntent(contextual.normalized);
  if (/日程|日历|会议|例会|周会|晨会|站会|行事历/.test(normalized)) {
    normalized = normalized.replace(/(?:挪|移|推迟|提前|顺延|延后|改)(?:到|至)|改期|改时间/g, '修改');
  }
  const query = features(normalized);
  // “看下…哪几条” asks for a collection. A generic “看下” must not win over the list action.
  const list = query.matches('list');
  const verbs = actions.filter(g => query.has(g) && !(g[0] === 'get' && list));
  const nouns = subjects.filter(query.has);
  // "Pull request" already contains the generic noun "request". Counting
  // both would favour the parent object over its more specific children.
  if (nouns.some(group => group[0] === 'pull request')) {
    const generic = nouns.findIndex(group=>group[0] === 'request');
    if (generic >= 0) nouns.splice(generic,1);
  }
  if (!nouns.length && verbs.length) nouns.push(...inherited);
  const readOnly = forbidChanges || /[只仅](?:读|看|查|列出|显示|获取|浏览|检索)|\bread[ -]?only\b/i.test(normalized)
    || /\b(?:no|without)\s+(?:any\s+)?(?:changes?|writes?|modifications?)\b/i.test(raw);
  const question = /^(?:what|which|when|where|how (?:many|long|much)|who)\b/i.test(positive)
    || /^(?:请|帮我|麻烦|想)?(?:查|看看|列一下|看一?下)|有哪些|多少|有几|是谁|谁(?:在|值|当|负责)|想知道|给我看|怎么[看查]/.test(positive);
  const inspecting = readOnly || ((question || contextual.historical ||
    verbs.some(g => readActions.includes(g))) &&
    !verbs.some(g => writeActions.includes(g)));
  return { positive, blocked, blockedTerms, verbs, nouns, query, inspecting, readOnly };
}

export type SearchIntent = ReturnType<typeof parseQuery>;

/** The first action identifies the tool even when another operation is mentioned later.
 * This is a ranking signal only. Never authorize an invocation from an annotation. */
export function leadingAction(label: string, description: string) {
  function start(text: string) {
    const clean = text.trim().replace(/^\[MCP:[^\]]+\]\s*/i, '')
      .replace(/^(?:(?:this )?(?:tool|operation) (?:can |will |to )?|use (?:this )?tool to |用于|此工具用于|此工具可)/i, '').slice(0, 96);
    const phrase = features(clean).phrase.replace(/^ (?:batch|bulk|multi) /, ' ');
    return actions.find(g => g.some(t => /^[a-z]/.test(t) ? phrase.startsWith(' ' + t + ' ') : clean.startsWith(t)));
  }
  return start(label) ?? start(description);
}
