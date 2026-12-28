import { expect, it } from 'vitest';
import { createMcpSearch } from '../../src/mcp/tool-discovery.js';
import { registeredDefinition } from '../../src/mcp/tool-catalog.js';
import fixture from '../../scripts/discovery-eval-cases.json';

const cases: [string, string | null, string?][] = [
  ['把这个库最近的提交记录给我看看','github_list_commits'],
  ['帮我开个 PR，目标分支是 main','github_create_pull_request'],
  ['这个 PR 的自动检查都绿了吗','github_get_pull_request_checks'],
  ['PR 里有哪些人给了评审意见','github_list_pull_request_reviews'],
  ['查一下 GitLab 上这次流水线的输出日志','gitlab_get_pipeline_logs'],
  ['CI 编译出来的产物有哪些？先别下载','ci_list_build_artifacts','ci_download_build_artifact'],
  ['生产环境退回上个版本','ci_rollback'],
  ['单测挂了，调出 CI 测试日志','ci_get_test_logs'],
  ['翻翻收件箱，找出小周上周发的报价邮件','mail_search_emails'],
  ['看下我周五的日历上都有什么安排','calendar_list_events'],
  ['把明早的例会挪到下午三点','calendar_update_event'],
  ['截张当前网页的图给我','browser_take_screenshot'],
  ['搜一下团队文档里有没有报销流程','docs_search_documents'],
  ['改一下这份项目文档的标题','docs_edit_document'],
  ['远端目录下都有哪些文件，只列名称，不要删除','files_list_files','files_delete_file'],
  ['把上个月的发票存到本地','billing_download_invoice'],
  ['帮我预约一辆去机场的出租车',null],
  ['把这段录音转成文字',null],
  ['这边明天会下雨吗',null],
  ['列出当前 CPU 温度',null],
  ['找一下已删除的邮件', 'mail_search_emails', 'mail_delete_email'],
  ['翻一翻上周发送给我的邮件，只查看', 'mail_search_emails', 'mail_send_message'],
  ['删除昨天的报价邮件', 'mail_delete_email'],
  ['发起一个合并请求，源分支 dev', 'github_create_pull_request'],
  ['切回上一个稳定版本', 'ci_rollback'],
  ['帮我截一下浏览器窗口的图', 'browser_take_screenshot'],
];

for (const annotated of [true, false]) {
  const search = createMcpSearch(fixture.entries.map(entry => {
    const [,server,...parts] = entry.name.split('_');
    return registeredDefinition(server, {command:'offline'}, {
      name: parts.join('_'), inputSchema: {type:'object', properties:{}},
      ...(annotated ? { annotations:{ destructiveHint:entry.name.includes('_delete_') } } : {}),
    }, entry.description);
  }));
  it.each(cases)('Chinese MCP (' + (annotated ? 'annotated' : 'plain') + ') %s', (text, expected, excluded) => {
    const hits = search(text, '').ranked.map(t => t.name);
    if (expected) expect(hits[0]).toBe('mcp_' + expected);
    else expect(hits).toEqual([]);
    if (excluded) expect(hits).not.toContain('mcp_' + excluded);
    if (expected === 'mail_search_emails') expect(hits).not.toContain('mcp_mail_delete_email');
  });
  it('does not activate deletion on a noun alone or through a translated fallback (' + annotated + ')', () => {
    for (const query of ['邮件', '只看邮件，不删除', '只读查询']) {
      const { ranked, keep } = search(query, '', 50, ['delete email']);
      const deletion = search('mcp_mail_delete_email','').ranked[0];
      expect(ranked).not.toContain(deletion);
      expect(keep(deletion)).toBe(false);
    }
  });
}
