/** 用户希望基于目录内容做推理时使用 Harness，但先注入真实 browse 输出 */
const ANALYSIS_HINT =
  /分析|解读|总结|评价|介绍一下|干什么用|什么项目|readme|看看.*项目|了解下|说明一下|讲讲/i;

/** 是否与「分析/总结目录或文件」语义相近（供 chat-ws 注入「最近一次列出路径」提示） */
export function looksLikeFileAnalysisIntent(text: string): boolean {
  return ANALYSIS_HINT.test(normalizeTyping(text));
}

export function normalizeTyping(text: string): string {
  return text.replace(/：/g, ':').trim();
}
