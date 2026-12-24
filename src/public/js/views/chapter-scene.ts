import { t } from '../i18n.ts';

interface Chapter {
  messageId: string;
  live?: boolean;
  status?: string;
  filesChangedCount?: number;
  testVerdict?: string;
  rounds?: { tools: { toolName: string; target?: string; status?: string; toolCallId?: string }[] }[];
}
interface SceneFile { path: string; op: string }
interface Summary { messageId: string; fileCount: number; test: string; sealed: boolean }
interface Detail extends Summary { files: SceneFile[] }
interface Diff { pending?: boolean; diff: string; binary: boolean; truncated?: boolean; additions?: number; deletions?: number }
interface Options {
  getSelectedChapter(): Chapter | null;
  getActiveSessionIdForSnapshot(): string;
  isSyntheticLiveId(id: string): boolean;
  renderChapterDirectory(): void;
  isWriteTool(name: string): boolean;
  safeWarn(area: string, error: unknown): void;
  checkpointTimeline: {
    load<K extends keyof Resources>(key: K, url: string, publish: (data: Resources[K] | null) => void): void;
  };
}
interface Resources { summary: { chapters: Summary[] }; detail: Detail; diff: Diff }

/** One scene cache per timeline. Mounting switches DOM listeners without changing the selected chapter. */
export function createChapterScene({ checkpointTimeline, getSelectedChapter, getActiveSessionIdForSnapshot,
  isSyntheticLiveId, renderChapterDirectory, safeWarn, isWriteTool }: Options) {
  let hostEl: HTMLElement | null = null;
  let chapterSceneEl: HTMLElement | null = null;
  let binding: AbortController | undefined;
  let chapterSceneSummaries: Record<string, Summary> = Object.create(null);
  let sceneDetailCache: Record<string, Detail> = Object.create(null);
  let sceneDiffCache: Record<string, Diff> = Object.create(null);
  let expandedScenePath = '';
  let expandedSceneMessageId = '';
  let flowTab = 'flow';

  function chapterSceneSummaryFor(chapter: Chapter) {
    const live = chapter?.status === 'running';
    const remote = !live && chapter && chapter.messageId ? chapterSceneSummaries[chapter.messageId] : null;
    const incomplete = chapter?.status === 'interrupted' && !remote?.fileCount;
    const count = incomplete ? sceneFilesFromChapter(chapter).length : remote && typeof remote.fileCount === 'number'
      ? remote.fileCount
      : (chapter && typeof chapter.filesChangedCount === 'number' ? chapter.filesChangedCount : 0);
    const test = remote && remote.test ? remote.test : ((chapter && chapter.testVerdict) || 'none');
    return { count, test: chapter?.status === 'interrupted' ? 'none' : test, incomplete };
  }

  function sceneOpLabel(op: string) {
    if (op === 'added') return t('etl.fileOp.add');
    if (op === 'deleted') return t('etl.fileOp.delete');
    if (op === 'command') return t('etl.scene.op.command');
    return t('etl.fileOp.edit');
  }

  function sceneOpBadgeClass(op: string) {
    if (op === 'added') return 'is-add';
    if (op === 'deleted') return 'is-del';
    if (op === 'command') return 'is-command';
    return 'is-edit';
  }

  function fillChapterSceneLine(line: Element, chapter: Chapter) {
    if (!line) return;
    const summary = chapterSceneSummaryFor(chapter);
    line.textContent = '';
    const files = document.createElement('span');
    files.className = 'etl-chapter-scene-count';
    files.textContent = summary.count > 0
      ? t('etl.scene.files', { n: summary.count }) + (summary.incomplete ? ' · ' + t('etl.scene.unverified') : '')
      : t(chapter.status === 'interrupted' ? 'etl.scene.unverified' : 'etl.scene.noFiles');
    line.appendChild(files);
    line.classList.remove('is-passed', 'is-failed', 'is-running');
    if (summary.test !== 'passed' && summary.test !== 'failed' && summary.test !== 'running') return;
    const pill = document.createElement('span');
    pill.className = 'etl-chapter-scene-pill is-' + summary.test;
    pill.textContent = summary.test === 'passed'
      ? t('etl.scene.testPassed')
      : summary.test === 'failed'
        ? t('etl.scene.testFailed')
        : t('etl.scene.testRunning');
    line.appendChild(pill);
    line.classList.add('is-' + summary.test);
  }

  function sceneFilesFromChapter(chapter: Chapter) {
    const seen = Object.create(null);
    const out = [];
    const rounds = chapter && chapter.rounds ? chapter.rounds : [];
    for (let i = 0; i < rounds.length; i++) {
      const tools = rounds[i] && rounds[i].tools ? rounds[i].tools : [];
      for (let j = 0; j < tools.length; j++) {
        const tool = tools[j];
        if (!tool || !isWriteTool(tool.toolName)) continue;
        if (tool.status === 'failed') continue;
        const path = String(tool.target || '').replace(/\\/g, '/').replace(/^\.\//, '').trim();
        if (!path || path === '.' || path === '..' || path.indexOf('..') >= 0) continue;
        const key = path.toLowerCase();
        if (seen[key]) continue;
        seen[key] = true;
        let op = 'modified';
        if (tool.toolName === 'write_file' || tool.toolName === 'create_file') op = 'added';
        else if (tool.toolName === 'undo_edit') op = 'deleted';
        out.push({ path, op, toolCallId: tool.toolCallId || '' });
      }
    }
    return out;
  }

  function sceneDiffKey(messageId: string, path: string) {
    return String(messageId || '') + '\n' + String(path || '');
  }

  function dropSceneDiffs(messageId: string) {
    const prefix = String(messageId || '') + '\n';
    const keys = Object.keys(sceneDiffCache);
    for (let i = 0; i < keys.length; i++) {
      if (keys[i].indexOf(prefix) === 0) delete sceneDiffCache[keys[i]];
    }
  }

  function makeSceneDiffBlock(diff: Diff | undefined) {
    const block = document.createElement('div');
    block.className = 'etl-chapter-scene-diff';
    if (!diff) {
      const note = document.createElement('div');
      note.className = 'etl-chapter-scene-diff-note';
      note.textContent = t('etl.scene.loading');
      block.appendChild(note);
      return block;
    }
    if (diff.binary) {
      block.textContent = t('etl.scene.binary');
      return block;
    }
    if (diff.pending || !diff.diff) {
      block.textContent = t('etl.scene.noDiff');
      return block;
    }
    const lines = String(diff.diff).split('\n');
    const body = document.createElement('div');
    body.className = 'etl-chapter-scene-diff-body';
    for (let i = 0; i < lines.length; i++) {
      const text = lines[i];
      const row = document.createElement('div');
      const mark = text.charAt(0);
      row.className = 'etl-chapter-scene-diff-line'
        + (mark === '+' ? ' is-add' : mark === '-' ? ' is-del' : mark === '@' ? ' is-hunk' : '');
      const cell = document.createElement('span');
      cell.textContent = text;
      row.appendChild(cell);
      body.appendChild(row);
    }
    block.appendChild(body);
    if (diff.truncated) {
      const note = document.createElement('div');
      note.className = 'etl-chapter-scene-diff-note';
      note.textContent = t('etl.scene.truncated', { n: lines.length });
      block.appendChild(note);
    }
    return block;
  }

  function makeSceneFileRow(chapter: Chapter, file: SceneFile) {
    const li = document.createElement('li');
    li.className = 'etl-snapshot-file etl-chapter-scene-file';
    const messageId = chapter && chapter.messageId ? chapter.messageId : '';
    const open = expandedScenePath === file.path && expandedSceneMessageId === messageId;
    if (open) li.classList.add('is-open');
    li.setAttribute('data-path', file.path);
    const row = document.createElement('div');
    row.className = 'etl-chapter-scene-file-row';
    row.setAttribute('role', 'button');
    row.tabIndex = 0;
    const badge = document.createElement('span');
    badge.className = 'etl-chapter-scene-badge ' + sceneOpBadgeClass(file.op);
    badge.textContent = sceneOpLabel(file.op);
    const name = document.createElement('span');
    name.className = 'etl-chapter-scene-path';
    name.textContent = file.path.replace(/\\/g, '/').split('/').slice(-2).join('/');
    name.title = file.path;
    row.appendChild(badge);
    row.appendChild(name);
    const diff = sceneDiffCache[sceneDiffKey(messageId, file.path)];
    if (diff && !diff.pending && !diff.binary) {
      const stat = document.createElement('span');
      stat.className = 'etl-chapter-scene-stat';
      const added = document.createElement('span');
      added.className = 'etl-chapter-scene-stat-add';
      added.textContent = '+' + (diff.additions || 0);
      const removed = document.createElement('span');
      removed.className = 'etl-chapter-scene-stat-del';
      removed.textContent = '-' + (diff.deletions || 0);
      stat.appendChild(added);
      stat.appendChild(removed);
      row.appendChild(stat);
    }
    li.appendChild(row);
    if (open) li.appendChild(makeSceneDiffBlock(diff));
    return li;
  }

  function syncSceneTabCount(chapter: Chapter) {
    const el = hostEl?.querySelector('#etl-scene-tab-count');
    if (!el) return;
    const summary = chapter ? chapterSceneSummaryFor(chapter) : { count: 0 };
    el.textContent = summary.count > 0 ? String(summary.count) : '';
  }

  function applyFlowTab() {
    const root = hostEl?.querySelector('#etl-panel-flow');
    if (!root) return;
    const showingScene = flowTab === 'scene';
    root.classList.toggle('is-showing-flow', !showingScene);
    root.classList.toggle('is-showing-scene', showingScene);
    const tabs = root.querySelectorAll('.etl-flow-tab');
    const pages = root.querySelectorAll('.etl-flow-page');
    for (let i = 0; i < tabs.length; i++) {
      const on = tabs[i].getAttribute('data-flow-tab') === flowTab;
      tabs[i].classList.toggle('is-active', on);
      tabs[i].setAttribute('aria-selected', on ? 'true' : 'false');
    }
    for (let i = 0; i < pages.length; i++) {
      pages[i].classList.toggle('is-active', pages[i].getAttribute('data-flow-page') === flowTab);
    }
  }

  function bindFlowTabs() {
    const root = hostEl?.querySelector('#etl-panel-flow');
    if (!root) return;
    root.addEventListener('click', (event) => {
      const tab = event.target instanceof Element && event.target.closest('.etl-flow-tab');
      if (!tab || !root.contains(tab)) return;
      const next = tab.getAttribute('data-flow-tab') || 'flow';
      if (next === flowTab) return;
      flowTab = next;
      applyFlowTab();
    }, { signal: binding?.signal });
  }

  function paintChapterScene() {
    const el = chapterSceneEl;
    if (!el) return;
    const chapter = getSelectedChapter();
    syncSceneTabCount(chapter);
    if (!chapter) {
      el.textContent = '';
      const empty = document.createElement('div');
      empty.className = 'etl-chapter-scene-empty';
      empty.textContent = t('etl.scene.empty');
      el.appendChild(empty);
      return;
    }
    const live = chapter.status === 'running';
    const cached = !live && chapter.messageId ? sceneDetailCache[chapter.messageId] : null;
    const needsEvidence = chapter.status === 'interrupted' && !cached?.files?.length;
    const files = !needsEvidence && cached && Array.isArray(cached.files) ? cached.files : sceneFilesFromChapter(chapter);
    el.textContent = '';
    if (cached) {
      chapterSceneSummaries[cached.messageId] = {
        messageId: cached.messageId,
        fileCount: cached.fileCount,
        test: cached.test || 'none',
        sealed: !!cached.sealed,
      };
      syncSceneTabCount(chapter);
    }
    if (needsEvidence) {
      const notice = document.createElement('div');
      notice.className = 'etl-chapter-scene-diff-note';
      notice.textContent = t('etl.scene.interruptedEvidence');
      el.appendChild(notice);
      if (!files.length) return;
    }
    if (!files.length) {
      const summary = chapterSceneSummaryFor(chapter);
      const empty = document.createElement('div');
      empty.className = 'etl-chapter-scene-empty';
      empty.textContent = summary.count > 0 && !cached
        ? t('etl.scene.loading')
        : t('etl.scene.empty');
      el.appendChild(empty);
      return;
    }
    const list = document.createElement('ol');
    list.className = 'etl-chapter-scene-files';
    const limit = Math.min(files.length, 40);
    for (let i = 0; i < limit; i++) list.appendChild(makeSceneFileRow(chapter, files[i]));
    el.appendChild(list);
  }

  function resetChapterSceneCache() {
    chapterSceneSummaries = Object.create(null);
    sceneDetailCache = Object.create(null);
    sceneDiffCache = Object.create(null);
    expandedScenePath = '';
    expandedSceneMessageId = '';
    flowTab = 'flow';
    applyFlowTab();
  }

  function requestSceneDiff(chapter: Chapter, path: string) {
    const messageId = chapter && chapter.messageId ? chapter.messageId : '';
    const key = sceneDiffKey(messageId, path);
    if (!messageId || isSyntheticLiveId(messageId)) {
      sceneDiffCache[key] = { pending: true, diff: '', binary: false };
      paintChapterScene();
      return;
    }
    const sid = getActiveSessionIdForSnapshot();
    const url = '/api/sessions/' + encodeURIComponent(sid)
      + '/chapters/' + encodeURIComponent(messageId)
      + '/scene/diff?path=' + encodeURIComponent(path);
    checkpointTimeline.load('diff', url, data => {
      sceneDiffCache[key] = data ?? { pending: true, diff: '', binary: false };
      if (expandedScenePath === path && expandedSceneMessageId === messageId) paintChapterScene();
    });
  }

  function renderChapterScene() {
    try {
      paintChapterScene();
      const chapter = getSelectedChapter();
      if (!chapter || !chapter.messageId || isSyntheticLiveId(chapter.messageId)) return;
      if (chapter.status === 'running') return;
      if (sceneDetailCache[chapter.messageId]) return;
      const messageId = chapter.messageId;
      const sid = getActiveSessionIdForSnapshot();
      const url = '/api/sessions/' + encodeURIComponent(sid) + '/chapters/' + encodeURIComponent(messageId) + '/scene';
      checkpointTimeline.load('detail', url, data => {
        if (!data || data.messageId !== messageId) return;
        if (sceneDetailCache[messageId]) dropSceneDiffs(messageId);
        sceneDetailCache[messageId] = data;
        chapterSceneSummaries[messageId] = {
          messageId,
          fileCount: typeof data.fileCount === 'number' ? data.fileCount : (data.files || []).length,
          test: data.test || 'none',
          sealed: !!data.sealed,
        };
        const selected = getSelectedChapter();
        if (selected && selected.messageId === messageId) {
          paintChapterScene();
          const node = hostEl?.querySelector(
            '.etl-chapter-node[data-message-id="' + messageId.replace(/"/g, '\\"') + '"] .etl-chapter-scene-line',
          );
          if (node) fillChapterSceneLine(node, selected);
        }
      });
    } catch (e) {
      safeWarn('renderChapterScene', e);
    }
  }

  function handleChapterSceneClick(event: Event) {
    try {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (target.closest('.etl-chapter-scene-diff')) return;
      const row = target.closest('.etl-chapter-scene-file');
      if (!row) return;
      event.preventDefault();
      const path = row.getAttribute('data-path') || '';
      const chapter = getSelectedChapter();
      if (!chapter || !path) return;
      const messageId = chapter.messageId || '';
      if (expandedScenePath === path && expandedSceneMessageId === messageId) {
        expandedScenePath = '';
        expandedSceneMessageId = '';
        paintChapterScene();
        return;
      }
      expandedScenePath = path;
      expandedSceneMessageId = messageId;
      paintChapterScene();
      const previous = sceneDiffCache[sceneDiffKey(messageId, path)];
      if (!previous || previous.pending) requestSceneDiff(chapter, path);
    } catch (e) {
      safeWarn('chapterSceneClick', e);
    }
  }


  function fetchChapterScenes(sessionId: string) {
    const sid = sessionId || getActiveSessionIdForSnapshot();
    const url = '/api/sessions/' + encodeURIComponent(sid) + '/chapter-scenes';
    checkpointTimeline.load('summary', url, data => {
      if (!data || !Array.isArray(data.chapters)) return;
      const list = data.chapters;
      const next = Object.create(null);
      for (let i = 0; i < list.length; i++) {
        const item = list[i];
        if (!item || !item.messageId) continue;
        next[item.messageId] = item;
        const prev = sceneDetailCache[item.messageId];
        if (prev && (!prev.sealed || prev.fileCount !== item.fileCount || prev.test !== item.test || prev.sealed !== item.sealed)) {
          delete sceneDetailCache[item.messageId];
          dropSceneDiffs(item.messageId);
        }
      }
      chapterSceneSummaries = next;
      renderChapterDirectory();
    });
  }

  function detach() {
    binding?.abort();
    binding = undefined;
    chapterSceneEl = hostEl = null;
  }

  function mount(host: HTMLElement) {
    detach();
    binding = new AbortController();
    hostEl = host;
    chapterSceneEl = host.querySelector('#etl-chapter-scene');
    chapterSceneEl?.addEventListener('click', handleChapterSceneClick, { signal: binding.signal });
    chapterSceneEl?.addEventListener('keydown', event => {
      if (event.key === 'Enter' || event.key === ' ') handleChapterSceneClick(event);
    }, { signal: binding.signal });
    bindFlowTabs();
    applyFlowTab();
  }

  return { mount, detach, fillChapterSceneLine, renderChapterScene, fetchChapterScenes, resetChapterSceneCache };
}
