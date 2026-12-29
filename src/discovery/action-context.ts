import { writeActions } from './terms.js';

// Chinese relative clauses and aspect markers qualify an object. Remove only
// the embedded verb so that a separate, current instruction still wins.
const pastVerbs = [...new Set([...writeActions.flat(), '发出', '寄出', '删', '改', '发', '撤销', '撤回'])]
  .filter(word => /^\p{Script=Han}+$/u.test(word))
  .sort((a,b) => b.length - a.length).join('|');
const past = new RegExp(
  '(?:(?:已经?|曾经?|刚刚?|之前|先前|被)(?:经)?(?:' + pastVerbs + ')(?:过|了)?(?=的|[，。！？]|$)' +
  '|(?:' + pastVerbs + ')(?:过|了)(?=的|哪些|什么|多少|几|吗|没|[，。！？]|$)' +
  '|(?:' + pastVerbs + ')(?=历史|记录|时间戳))', 'gu');

export function contextualActions(text: string) {
  // Historical actions identify a resource without requesting another write.
  // Preserve the object even when an aspect marker consumes its verb.
  const present = text.replace(past, (term: string, offset: number) => {
    const history = /^(?:历史|记录)/.test(text.slice(offset + term.length)) ? ' history ' : ' ';
    if (/部署|上线/.test(term)) return ' deployments ' + history;
    if (/发布|发行/.test(term)) return ' releases ' + history;
    return history;
  })
    .replace(/\b(?:deleted|removed|erased|sent|archived|uploaded|edited|cancelled|canceled|deployed|published)\b/gi, ' ');
  const normalized = present
    .replace(/(?:^|请|帮忙|帮我|麻烦|想要?|需要|给我|可以)\s*[找查搜](?!看|找|查|索|询|阅|一下|一遍|一找|一搜|下|集|证|核|收|重)/g, '搜索 ')
    .replace(/([翻搜捞找查])(?:一?下|一?遍|一?\1)|翻阅|翻查/g, verb =>
      verb.startsWith('查') ? '查看 ' : '搜索 ')
    .replace(/(?:列|给)(?:一?个|一?份|张)?(?:清单|列表|明细)|(?:都|有)?(?:什么|哪些|哪几场|几场)会(?=$|[，。！？?, ]|要|需|可)/g,
      word => word.endsWith('会') ? '列出 会议' : '列出 ')
    .replace(/(?:往|向|到|至)(?:我(?:的)?|自己(?:的)?)?(?:本地|电脑|机器|硬盘|磁盘)(?:上|里)?(?:拉|存|拷|保存|复制|下载)/g, '下载')
    .replace(/(?:往|向)(?:前|后)(?:移|挪|推|调|延)|推后|延迟到|延至|改到|延后|顺延|提前(?=到|至|[半一二三四五六七八九十两\d])|推迟|改期/g, '调整 ')
    .replace(/(?:通过|过了|跑完|绿了|成功|失败)(?:没(?:有)?|了?吗|了?么|了?嘛)/g, '检查 状态 ')
    .replace(/(?:验收|检查|校验|测试|CI)(?:是否|有没有|有无)?(?:通过|过关|全绿|全过)/gi, s => s + ' 检查 ');
  return { normalized, historical: present !== text };
}
