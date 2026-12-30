/** Rank exact names ahead of fuzzy matches before the output limit. Keep
 * provider order on ties. A file hint prioritizes nearby declarations
 * without hiding other matches or resolving an ambiguous reference. */
export function symbolSearch(query:string) {
  const term = query.trim().replaceAll('::','.');
  const dot = term.lastIndexOf('.');
  const container = dot < 0 ? '' : term.slice(0,dot);
  const member = term.slice(dot + 1);
  const needle = member.toLowerCase();
  function score(name:string, local:boolean) {
    const lower = name.toLowerCase();
    const match = name === member ? 3 : lower === needle ? 2 : lower.startsWith(needle) ? 1 : 0;
    return match * 2 + Number(local);
  }
  return {container,member,needle,score};
}
