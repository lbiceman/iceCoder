import { getLocale, t } from '../i18n.ts';

const paths = {
  open: 'M3 18V5h7l2 2h8v3M3 19l3-8h16l-3 8H3z',
  files: 'M8 7V3h8l4 4v10h-4M14 3v5h6M4 7h8l4 4v10H4zM8 14h4m-4 3h4',
  terminal: 'M3 5h18v14H3zM7 9l3 3-3 3m6 0h4',
  plan: 'M9 5h11M9 12h11M9 19h7M3 5l1 1 2-3M3 12l1 1 2-3M3 19h2',
  preview: 'M3 4h18v16H3zM3 9h18M6 6.5h.1M9 6.5h.1M10 12l4 2.5-4 2.5z',
  context: 'M3 6l9-4 9 4-9 4zM3 11l9 4 9-4M3 16l9 4 9-4',
  branch: 'M6 8v8m0-1c0-6 12 0 12-7M9 5a3 3 0 1 1-6 0 3 3 0 0 1 6 0zm12 0a3 3 0 1 1-6 0 3 3 0 0 1 6 0zM9 19a3 3 0 1 1-6 0 3 3 0 0 1 6 0z',
  next: 'M9 6l6 6-6 6',
  search: 'M21 21l-5-5m2-6a7.5 7.5 0 1 1-15 0 7.5 7.5 0 0 1 15 0z',
  keys: 'M2 5h20v14H2zM6 9h.1M10 9h.1M14 9h.1M18 9h.1M6 12h.1M10 12h.1M14 12h.1M18 12h.1M8 15h8',
};

function icon(name: keyof typeof paths) {
  return `<svg class="ice-glyph" viewBox="0 0 24 24" aria-hidden="true"><path d="${paths[name]}"/></svg>`;
}

export function projectHome() {
  const en = getLocale() === 'en';
  const action = (kind: keyof typeof paths, attrs: string, label:string) =>
    `<button type="button" ${attrs}>${icon(kind)}<span>${label}</span></button>`;
  const review = en ? 'Review changes' : '审查改动';
  const shortcut = /Mac|iPad|iPhone/.test(navigator.platform) ? '⌘ K' : 'Ctrl K';
  return `<header class="chat-welcome-header">
    <div class="ice-project-heading">
      <h1 class="chat-welcome-title">${t('welcome.workspace')}</h1>
      <button class="ice-current-project" type="button" data-review-tab="git" title="${review}" hidden>
        <span class="ice-branch" hidden>${icon('branch')}<bdi></bdi></span>
        <span class="ice-changes">${review}</span>${icon('next')}
      </button>
    </div>
    <img class="ice-station" src="/icons/ice-station.svg" alt="" draggable="false" width="256" height="112">
  </header>
  <div class="ice-start-actions">
    ${action('open','data-start-project', en ? 'Open project' : '打开项目')}
    ${action('files','data-workspace-tool="files"', en ? 'Browse files' : '浏览文件')}
    ${action('terminal','data-workspace-tool="terminal"', en ? 'Terminal' : '终端')}
    ${action('plan','data-start-plan', en ? 'Plan a task' : '制定计划')}
    ${action('preview','data-app-preview', t('chat.previewApp'))}
    ${action('context','data-review-tab="context"', en ? 'Context & memory' : '上下文与记忆')}
  </div>
  <section class="ice-history">
    <div class="ice-history-head">
      <h2 hidden>${en ? 'Recent sessions' : '最近会话'}</h2>
      <button type="button" data-home-search>${icon('search')}<span>${en ? 'Search' : '搜索'}</span>
        <span class="ice-search-scope">${en ? 'files, commands and sessions' : '文件、命令和会话'}</span>
        <kbd>${shortcut}</kbd>
      </button>
    </div>
    <div class="ice-recent" hidden></div>
  </section>`;
}

export function homeDetailsLabel() {
  return icon('keys') + (getLocale() === 'en' ? 'Shortcuts and runtime' : '快捷指令与运行状态') + icon('next');
}
