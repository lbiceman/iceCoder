/** Shared query and metadata normalization. Keep actions separate from objects:
 * a release can be inspected without deploying anything. */
const reads = [
  'download|下载', 'search|find|lookup|look up|搜索|查询|查找|找一下|找找|搜一下|搜一搜|搜搜|搜下',
  'list|列出|罗列|列表|列一下|列举|列出来', 'get|view|show|fetch|查看|获取|显示|看看|看一下|看下|查询',
  'read|reads|reading|retrieve|读取|阅读|读出|查阅|读一下|读一读', 'describe|inspect|描述|检查结构', 'explain|解释|说明执行',
  'browse|enumerate|浏览|遍历|枚举', 'preview|预览|预先查看',
];
const writes = [
  'upload|uploads|uploading|上传', 'create|creates|creating|add|invite|新建|新增|创建|添加|邀请|建一个|加一条',
  'remove|removes|removing|delete|deletes|deleting|wipe|删除|删掉|删去|移除|去掉',
  'update|updates|edit|edits|editing|updating|adjust|modify|modifies|modifying|更新|修改|更改|改写|改一下|编辑|调整|调到|改为|改成',
  'set|adjust|设置为|设为|设置成|设成|调整|调到|调成|调为|调一下|改为|改成',
  'send|sends|sending|发送', 'write|writes|writing|写入|写到',
  'deploy|deployment|deploying|部署|上线', 'rollback|roll back|回滚|回退',
  'publish|ship|发布|发行', 'retry|rerun|re run|redeliver|resend|重试|重新运行|重跑|重发|重新投递|再次投递|重新发送|再发一次|再投一次',
  'restore|recover|还原|恢复', 'purge|clear|flush|清空|清掉|清除|清理掉',
  'override|replace|替换|换班|调班|替班|代班|换人|换一个人|改班',
  'restart|reboot|重启', 'cancel|stop|abort|取消|停止|中止',
  'assign|assignee|分配|指派', 'close|关闭', 'reopen|重新打开|重开',
  'mute|silence|静音|屏蔽', 'click|press|点击|单击|按下', 'open|launch|打开|开启',
  'export|导出', 'import|导入', 'rotate|轮换', 'refund|退款', 'append|追加',
  'run|execute|执行|运行', 'move|moves|moving|移动|移到|搬到|挪动',
  'rename|renames|renaming|重命名|改名|更名', 'overwrite|overwrites|覆盖写|覆写|覆盖文件',
  'erase|destroy|wipe|抹掉|擦除|销毁',
  'dismiss|dismisses|清除通知|忽略通知|驳回', 'star|favorite|加星|加收藏', 'unstar|unfavorite|取消收藏|取消星标',
  'merge|merges|合入', 'trigger|triggering|触发', 'subscribe|订阅', 'unsubscribe|退订',
  'mark|标为|标记为|标成', 'manage|管理订阅', 'push|推送', 'fork|派生仓库',
  // Common interactions across editors, desktop automation and dashboards.
  'start|begin|启动|开始录制|开始采集|开始跟踪', 'pause|暂停', 'resume|恢复运行|继续运行',
  'fill|populate|填写|填充|填入|填好|填上', 'paste|粘贴', 'drag|拖拽|拖动',
  'hover|悬停|悬浮在', 'scroll|滚动|翻页', 'focus|聚焦|移入焦点',
  'resize|调整大小|调整尺寸|缩放|改尺寸',
];
const other = [
  'parse|解析', 'compare|diff|differ|differences|比较|对比|比对|差异',
  'capture|take|generate|生成|捕获|截取|截屏|抓拍',
];
const topics = [
  'pull request|pull requests|merge request|merge requests|pr|mr|合并请求|拉取请求', 'check|checks|检查|校验',
  'build|builds|构建|编译', 'artifact|artifacts|产物|制品', 'log|logs|日志|记录日志',
  'issue|issues|ticket|tickets|议题|问题|工单', 'customer|customers|client|clients|客户',
  'calendar|日历|日程|行事历', 'event|events|日程|活动|事件|会议|例会|周会|晨会|站会', 'meeting|meetings|会议|例会|周会|晨会|站会',
  'repository|repositories|repo|仓库', 'branch|branches|分支', 'commit|commits|提交',
  'pipeline|pipelines|ci|流水线|持续集成', 'test|tests|testing|测试',
  'deployment|deployments|部署|上线记录',
  'review|reviews|审查|评审',
  'document|documents|docs|文档', 'database|databases|db|数据库', 'email|emails|mail|inbox|邮件|邮箱|收件箱|信箱',
  'invoice|invoices|发票', 'message|messages|消息', 'file|files|文件|档案|附件',
  'attachment|attachments|附件|附加文件', 'form|forms|表单', 'input|输入框|输入栏',
  'clipboard|剪贴板|剪切板', 'selection|选中内容|选区', 'cursor|光标|插入点',
  'text|plaintext|文本|纯文字', 'media|image|images|音视频|多媒体|媒体|图片|图像',
  'multiple|many|多个|多份|多文件|批量读取', 'tree|hierarchy|目录树|树状|层级|目录结构',
  'allowed|permitted|获准|允许|授权范围|可访问|准许', 'content|contents|正文|内容',
  'package|packages|软件包|包名|依赖包', 'dependency|dependencies|依赖项|依赖关系|依赖库',
  'image|images|图片|图像|镜像', 'screenshot|screenshots|screen shot|截图|截屏|截个屏|截下图', 'browser|浏览器', 'project|projects|项目',
  'chat|聊天', 'comment|comments|评论', 'user|users|username|usernames|用户', 'folder|directory|directories|目录|文件夹',
  'discussion|discussions|thread|threads|讨论|话题', 'category|categories|分类|类别',
  'type|types|类型|种类', 'organization|organizations|org|orgs|组织|机构',
  'favorite|favorites|starred|bookmarks|已收藏|收藏夹|收藏的|收藏了|星标',
  'snippet|snippets|代码片段|代码段', 'scan|scans|scanning|扫描',
  // Files and development
  'append|追加|末尾添加', 'overwrite|覆盖写', 'undo|撤销|撤回', 'batch|batches|批量|批次|批号',
  'metadata|info|stat|元数据|属性|信息|详情', 'size|bytes|大小|尺寸|字节|占用空间|多大', 'time|date|mtime|时间|日期|何时|几时',
  'drive|drives|disk|磁盘|盘符|硬盘', 'environment|env|环境', 'command|commands|命令|指令',
  'terminal|shell|终端|命令行', 'diff|compare|differ|differences|比较|差异|对比', 'patch|补丁',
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
  'width|宽度|横向尺寸', 'height|高度|纵向尺寸', 'viewport|视口|可视区域',
  'memory|内存|存储器', 'heap|堆内存|内存堆', 'stack|调用栈|堆栈',
  'performance|profiling|性能', 'cpu|处理器', 'network|网络|联网',
  // Version control, CI and incident management
  'tag|tags|tagged|标签|标记', 'label|labels|标注|分类标签', 'release|releases|version|versions|版本|发行版', 'notes|changelog|release notes|发布说明|版本说明|变更日志|更新日志',
  'digest|digests|checksum|checksums|hash|hashes|摘要|校验和|哈希|散列', 'summary|summaries|摘要|概述|概要|总结',
  'signature|signatures|签名', 'certificate|certificates|cert|证书', 'expiry|expiration|expires|有效期|过期时间',
  'archive|archives|归档|压缩包', 'incident|incidents|故障|事故', 'timeline|时间线|时间轴',
  'job|jobs|作业|构建任务', 'report|reports|results|报告|结果', 'workflow|workflows|工作流',
  'trace|traces|tracing|链路|追踪|跟踪', 'request|requests|请求', 'service|services|服务',
  'alert|alerts|alarm|alarms|告警|警报|报警', 'rule|rules|ruleset|rulesets|规则',
  'quality|质量|品质', 'security|安全', 'policy|policies|策略|政策',
  'latency|response time|duration|how long|延迟|耗时|响应时间',
  'table|tables|数据表|表格|库里的表|库中的表|所有表|列出表', 'column|columns|field|fields|字段|列的|列名',
  'index|indexes|indices|索引', 'schema|structure|结构', 'plan|执行计划|计划', 'sql|sql语句',
  'page|pages|webpage|页面|网页', 'tab|tabs|标签页|选项卡', 'console|控制台', 'element|button|元素|按钮',
  'pdf|便携式文档', 'csv|逗号分隔', 'draft|drafts|草稿', 'history|历史|历史记录',
  // Infrastructure, identity and business objects
  'secret|secrets|credential|credentials|密钥|凭据', 'instance|instances|vm|虚拟机|实例',
  'storage|存储', 'quota|quotas|配额', 'bucket|buckets|存储桶|桶里', 'object|objects|对象',
  'team|teams|团队', 'member|members|成员', 'collaborator|collaborators|协作者|协作人', 'contributor|contributors|贡献者',
  'whoami|who am i|current user|logged in user|authenticated user|my profile|my user profile|当前用户|本人资料|我的资料|登录用户',
  'balance|remaining|余额|剩余|还剩|结余', 'account|accounts|账户|账号',
  'order|orders|订单', 'payment|payments|付款|支付', 'wiki|knowledge base|知识库',
  'permission|permissions|权限', 'role|roles|角色', 'channel|channels|频道', 'notification|notifications|通知',
  'container|containers|容器', 'cluster|clusters|集群', 'pod|pods',
  // Reusable business concepts. Keep qualifiers (due, remaining, etc.) separate
  // from the thing being queried so they compose across different providers.
  'product|products|商品|产品', 'inventory|stock|库存|存货', 'warehouse|warehouses|仓库|仓储',
  'supplier|suppliers|vendor|vendors|供应商', 'shipment|shipments|freight|运单|货运|货物',
  'tracking|track|物流|跟踪', 'customs|海关|通关|清关|报关', 'route|routes|路线|路由|线路',
  'receipt|receipts|收据|回执|签收', 'address|addresses|地址', 'temperature|温度|气温',
  'exception|exceptions|异常', 'threshold|thresholds|阈值|限值', 'equipment|device|devices|设备|仪器',
  'calibration|calibrate|校准|标定', 'yield|良率|合格率|产量', 'defect|defects|缺陷|不合格品',
  'maintenance|维护|保养', 'downtime|停机|停工',
  'cost|costs|费用|成本', 'price|prices|价格|单价', 'budget|budgets|预算', 'expense|expenses|支出|报销',
  'overdue|past due|逾期|超期', 'bank|banks|银行', 'reconciliation|reconcile|对账|核账',
  'transaction|transactions|交易|流水明细', 'contract|contracts|合同|合约',
  'department|departments|部门', 'employee|employees|员工|职员', 'attendance|考勤|出勤',
  'leave|vacation|holiday|年假|休假|假期|请假',
  'approval|approvals|审批|批准', 'roster|duty|排班|值班|当班|轮值|值守',
  // Operations: match the resource independently of the action or provider.
  'flag|flags|toggle|toggles|功能开关|特性开关|功能标志|特性标志',
  'rollout|rollouts|roll out|canary|灰度|放量|流量比例|流量分配|分批发布',
  'percentage|percent|百分比|百分之|占比|比例',
  'queue|queues|队列', 'depth|backlog|pending|waiting|积压|深度|待处理|排队|等着|等待处理|未消费|没处理',
  'dns|domain|domains|域名|域名解析', 'record|records|解析项|解析记录|资源记录|别名记录|cname',
  'backup|backups|备份', 'snapshot|snapshots|快照',
  'manifest|manifests|清单', 'registry|registries|镜像仓库|制品库',
  'webhook|webhooks|web hook|web hooks|钩子|回调',
  'delivery|deliveries|redelivery|deliver|redeliver|投递|送达', 'status code|response code|response codes|响应码|状态码',
  'oncall|on call|值班|当班|轮值|值守',
  // 调班 and similar compounds supply both an action and its object.
  'schedule|schedules|shift|shifts|rotation|排班|班次|排期|换班|调班|改班|替班|代班',
  'monitoring|monitor|observability|可观测性|监控', 'metrics|metric|指标|监控',
  'dashboard|dashboards|仪表盘|看板|监控面板|仪表板|大盘',
];

const split = (items: string[]) => items.map(item => item.split('|'));
export const readActions = split(reads);
export const writeActions = split(writes);
export const actions = [...readActions, ...writeActions, ...split(other)];
export const subjects = split(topics);
const actionWords = new Set(actions.flat());
const nounGroups = new Set(subjects);
// Some providers join adjacent nouns even in snake_case names. Restore only
// unambiguous two-word compounds from the shared vocabulary.
const englishNouns = new Set(subjects.flat().filter(t => /^[a-z]{4,}$/.test(t)));
function splitCompound(word: string) {
  if (englishNouns.has(word)) return word;
  for (let i = 4; i <= word.length - 4; i++) {
    if (englishNouns.has(word.slice(0, i)) && englishNouns.has(word.slice(i))) {
      return word.slice(0, i) + ' ' + word.slice(i);
    }
  }
  return word;
}
const stop = new Set('the for from with this use and please mcp tool tools an it is in of or as by on how to do are at all these which what my its me that can'.split(' '));

export function words(text: string) {
  // Preserve product names across camel-case splitting, including in snake_case identifiers.
  return ' ' + text.replace(/(?<![a-z0-9])(?:git(?:hub|lab)|webhooks?|websockets?|oncall)(?![a-z0-9])/gi, s => s.toLowerCase())
    .replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().replace(/[^a-z0-9]+/g, ' ')
    .replace(/\b[a-z]{8,32}\b/g, splitCompound).trim() + ' ';
}

/** Space-bounded English phrases; overlapping pairs retain unknown Chinese names. */
export function features(text: string) {
  text = text.normalize('NFKC');
  const phrase = words(text);
  const lower = text.toLowerCase();
  const matches = (t: string) => /^[a-z0-9]/.test(t) ? phrase.includes(' ' + t + ' ') : lower.includes(t);
  const tokens = new Set<string>();
  for (const word of phrase.trim().split(' ')) {
    if (word.length > 1 && !stop.has(word) && !actionWords.has(word)) tokens.add(word);
    if (tokens.size >= 64) break;
  }
  for (const chunk of text.match(/\p{Script=Han}+/gu) ?? []) {
    for (let i = 1; i < chunk.length && tokens.size < 64; i++) {
      const pair = chunk.slice(i - 1, i + 1);
      if (!actionWords.has(pair)) tokens.add(pair);
    }
  }
  // Accept regular plural labels without changing action or alias matching.
  const has = (group: string[]) => group.some(matches) || (nounGroups.has(group) &&
    group.some(t => /^[a-z]{3,}$/.test(t) && !t.endsWith('s') && matches(t + 's')));
  return {phrase, tokens, matches, has};
}
