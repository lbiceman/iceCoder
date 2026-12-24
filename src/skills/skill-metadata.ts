export const SKILL_ID = /^[\p{L}\p{N}_][\p{L}\p{N}_.-]{0,79}$/u;

function scalar(value: string) {
  return value.trim().replace(/^(['"])(.*)\1$/, '$2').trim().slice(0, 400);
}

/** Parse the bounded scalar/list subset used by discovery. Never evaluate YAML tags. */
function items(value: string) {
  const list = value.trim().replace(/^\[|\]$/g, '');
  const out: string[] = [];
  let quote = '', start = 0;
  for (let i = 0; i <= list.length; i++) {
    const c = list[i];
    if (!quote && (c === '"' || c === "'") && !list.slice(start, i).trim()) quote = c;
    else if (quote && c === quote && list[i - 1] !== '\\') quote = '';
    else if (!quote && (c === ',' || i === list.length)) {
      const s = scalar(list.slice(start, i));
      if (s && s.length <= 160 && !/[\u0000-\u001f]/.test(s)) out.push(s);
      start = i + 1;
    }
  }
  return out;
}

export function metadata(text: string) {
  const header = text.match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1] ?? '';
  const fields = new Map<string, string>();
  const aliases = new Set<string>();
  const phrases = new Set<string>();
  const lines = header.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].match(/^(name|description|aliases|triggers|keywords|version|disable-model-invocation):\s*(.*)$/i);
    if (!match) continue;
    const key = match[1].toLowerCase();
    const value = match[2];
    const rest: string[] = [];
    if (!value || /^[>|][+-]?$/.test(value)) {
      while (i + 1 < lines.length && /^\s+/.test(lines[i + 1])) {
        rest.push(lines[++i].trim().replace(/^-\s+/, ''));
      }
    }
    if (key === 'aliases' || key === 'triggers' || key === 'keywords') {
      for (const phrase of rest.length ? rest.map(scalar) : items(value)) {
        if (!phrase || phrase.length > 160 || /[\u0000-\u001f]/.test(phrase)) continue;
        if (phrases.size < 30) phrases.add(phrase);
        // Preserve legacy single-token triggers, but never make free text a command or path.
        if (key !== 'keywords' && SKILL_ID.test(phrase) && aliases.size < 10) aliases.add(phrase);
      }
    } else fields.set(key, scalar(rest.length ? rest.join(' ') : value));
  }
  return {
    name: fields.get('name'), description: fields.get('description') ?? '',
    aliases: [...aliases], phrases: [...phrases], version: fields.get('version')?.slice(0, 64),
    manual: /^true$/i.test(fields.get('disable-model-invocation') ?? ''),
  };
}
