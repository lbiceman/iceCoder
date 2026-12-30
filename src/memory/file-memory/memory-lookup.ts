/** A reference to a rule ("what was forbidden?") is not a new rule. Apply the
 * same distinction to tool availability, feedback, recall and extraction. */
const HISTORY = /之前|此前|以前|上次|先前|原来|最早|刚才|前面|已保存|记得|回忆|记住(?:了|过|的)|记下(?:了|过|的)|我的(?:偏好|习惯)|项目(?:约定|规则)|长期记忆|\b(?:remember(?:ed)?|recall|earlier|previous(?:ly)?|last time|my preferences?|our conventions?)\b/i;
const QUESTION = /[?？]|什么|哪个|哪种|哪些|多少|怎么|如何|是否|还记得|记住了吗|请(?:你)?(?:复述|回忆|说出|列出)|\b(?:what|which|how|do you remember|did you (?:save|remember)|remind me)\b/i;

// A second clause can explicitly provide a new value alongside a question.
const UPDATE = /(?:^|[\n。！？?!，,；;])\s*(?:现在|另外|也|并|同时)?\s*(?:请|帮我|请帮我)?(?:记住|记下)(?!了|过|的|吗|什么|哪些)|(?:以后|今后|从现在起|下次)(?:请|我)?(?:都|只|改|不|要|用|必须)|(?:我(?:的)?(?:偏好|习惯)(?:是|为)|更正为|改成|改为|改用)(?!什么|哪个|哪些|哪种)|\b(?:please remember|save this|from now on|i (?:now )?prefer|update (?:it|that|my preference) to)\b/i;

export function isMemoryLookupOnly(message: string): boolean {
  return HISTORY.test(message) && QUESTION.test(message) && !UPDATE.test(message);
}
