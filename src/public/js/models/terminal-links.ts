import type { IBuffer, ILinkProvider } from '@xterm/xterm';
import { webLinks } from './web-links.ts';

/** Buffer columns differ from JS offsets for CJK and wrapped URLs. Read only
 * the hovered logical line, bounded even for very long minified output. */
export function terminalLinks(getBuffer: () => IBuffer, open: (href: string) => void): ILinkProvider {
  return {
    provideLinks(row, respond) {
      const buffer = getBuffer();
      let first = row - 1;
      while (first > 0 && buffer.getLine(first)?.isWrapped && row - first < 32) first--;
      let text = '';
      const positions: { x: number; y: number }[] = [];
      for (let y = first; y < buffer.length && text.length < 8192; y++) {
        const line = buffer.getLine(y);
        if (!line || (y > first && !line.isWrapped)) break;
        for (let x = 0; x < line.length; x++) {
          const cell = line.getCell(x);
          if (!cell?.getWidth()) continue;
          const value = cell.getChars() || ' ';
          text += value;
          for (let i = 0; i < value.length; i++) positions.push({ x: x + 1, y: y + 1 });
        }
      }
      const links = [];
      for (const { index, end, label, href } of webLinks(text)) {
        const range = { start: positions[index], end: positions[end - 1] };
        if (range.start.y <= row && range.end.y >= row) {
          links.push({ text: label, range, activate: () => open(href) });
        }
      }
      respond(links);
    },
  };
}
