/** Accept a location copied from a compiler message without splitting a Windows drive. */
export function fileQuery(input: string) {
  const value = input.trim();
  const match = /^(.+?)(?::|#L)([1-9]\d{0,8})(?::\d+)?$/i.exec(value);
  return match ? {query:match[1], line:Number(match[2])} : {query:value, line:undefined};
}

/** Only offer navigation for a single relative source location in an assistant reply. */
export function sourceLocation(text: string) {
  if (text.length > 4096) return;
  const {query, line} = fileQuery(text);
  if (!line || !/^[\p{L}\p{N}_.@+\\/ -]+\.[a-z][\w-]*$/iu.test(query)) return;
  const file = query.replace(/\\/g, '/').replace(/^\.\//, '');
  if (file.split('/').some(part => !part.trim() || part === '.' || part === '..')) return;
  return { file, line };
}
