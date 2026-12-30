// @ts-nocheck
import { t } from './i18n.ts';
import { showWorkspace, useReviewPrompt } from './review-ui.ts';
/**
 * 子 Agent 卡片：主 Agent 的 `task` 工具行渲染为卡片，实时展示子 Agent 的工具轨迹、计时与结果。
 *
 * 数据来源：
 * - WS：agent_update（卡片状态）、带 agentId 的 step（工具轨迹）、agent_stream（当前在做什么）
 * - 运行中快照：runningTurn.agents（刷新 / 扫码后恢复）
 * - 历史：带 agentId 的 tool_trace（工具轨迹）+ GET /api/sessions/:id/agents（标题行与结果）
 *
 * `task` 工具行只作锚点（隐藏），卡片放进该轮回复旁的 .agent-delegation，不跟在工具轨迹里。
 * 同一轮的多张卡片合成一组，标题为「N 个 Agent · M 个运行中」。收起时只显示标题和当前一句。
 * 依赖：window.ChatUI（工具行渲染）、window.ChatSession、window.ChatWebSocket、window.ChatAgentDrawer。
 * 暴露：window.ChatAgentCards。
 */

/* exported ChatAgentCards */

export const ChatAgentCards = (() => {
  const RECENT_ROWS = 5;
  const ROWS_MAX = 300;
  const STREAM_MAX_CHARS = 8000;
  const HISTORY_REFETCH_GAP_MS = 3000;

  const STATUS_KEY = {
    queued: 'agent.queued',
    running: 'agent.running',
    completed: 'agent.done',
    failed: 'agent.failed',
    timeout: 'agent.timeout',
    max_rounds: 'agent.roundLimit',
    cancelled: 'agent.cancelled',
  };
  const ACTIVITY_KEY = {
    read_file: 'agent.reading',
    write_file: 'agent.writing',
    append_file: 'agent.appending',
    edit_file: 'agent.editing',
    batch_edit_file: 'agent.editing',
    patch_file: 'agent.patching',
    grep: 'agent.searching',
    glob: 'agent.finding',
    run_command: 'agent.runningCmd',
    fs_operation: 'agent.browsing',
    fetch_url: 'agent.opening',
    browser: 'agent.opening',
    web_search: 'agent.searching',
  };
  const TERMINAL = { completed: 1, failed: 1, timeout: 1, max_rounds: 1, cancelled: 1 };

  /** agentId → { agentId, view, rows, streamText, expanded, detail, detailLoading } */
  const agents = {};
  /** parentToolCallId → agentId */
  const byParentCall = {};
  let historyFetch = { sid: '', at: 0, pending: false };
  let tickTimer = 0;
  let groupRefreshQueued = false;

  function activeSessionId() {
    const S = window.ChatSession;
    return (S && S.getActiveId && S.getActiveId()) || 'default';
  }

  function cssEscape(value) {
    return typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(value) : String(value).replace(/"/g, '\\"');
  }

  function isMobileShell() {
    try {
      return document.documentElement.getAttribute('data-shell') === 'mobile';
    } catch (_e) {
      return false;
    }
  }

  function ensureState(agentId) {
    if (!agents[agentId]) {
      agents[agentId] = {
        agentId,
        view: null,
        rows: [],
        streamText: '',
        expanded: null,
        detail: null,
        detailLoading: false,
      };
    }
    return agents[agentId];
  }

  function isTerminal(view) {
    return !!(view && TERMINAL[view.status]);
  }

  function formatElapsed(ms) {
    const sec = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    const pad = (n) => (n < 10 ? `0${n}` : String(n));
    if (h > 0) return `${h}:${pad(m)}:${pad(s)}`;
    return `${pad(m)}:${pad(s)}`;
  }

  function formatTokens(n) {
    if (!n) return '0';
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
    if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
    return String(n);
  }

  function elapsedOf(view) {
    if (!view || !view.startedAt) return 0;
    const end = view.finishedAt || Date.now();
    return end - view.startedAt;
  }

  function commandSummary(view) {
    const cmds = (view && view.commands) || [];
    if (!cmds.length) return '';
    let failed = 0;
    for (let i = 0; i < cmds.length; i++) {
      if (typeof cmds[i].exitCode === 'number' && cmds[i].exitCode !== 0) failed++;
    }
    return failed ? t('agent.commandsFailed', { n: failed }) : t('agent.commandsOk');
  }

  function statusText(view) {
    if (!view) return '';
    if (view.interrupted) return t('agent.interrupted');
    return STATUS_KEY[view.status] ? t(STATUS_KEY[view.status]) : view.status;
  }

  function typeLabel(type) {
    const key = String(type || 'general');
    if (key === 'explore') return t('agent.explore');
    if (key === 'general') return t('agent.general');
    return key;
  }

  function headMetaParts(view) {
    const parts = [];
    if (view.background) parts.push(t('agent.background'));
    if (view.worktreeState) parts.push(t('agent.worktree.' + view.worktreeState));
    parts.push(statusText(view));
    const elapsed = elapsedOf(view);
    if (elapsed > 0) parts.push(formatElapsed(elapsed));
    const files = (view.filesChanged || []).length;
    if (files) parts.push(t('agent.filesChanged', { n: files }));
    if (isTerminal(view)) {
      const cmd = commandSummary(view);
      if (cmd) parts.push(cmd);
    }
    return parts;
  }

  function rowActivity(row) {
    if (!row) return '';
    const verb = ACTIVITY_KEY[row.toolName] ? t(ACTIVITY_KEY[row.toolName]) : (row.toolName || '');
    const detail = String(row.detail || '').trim();
    if (!verb) return detail;
    return detail ? `${verb} ${detail}` : verb;
  }

  /** 流式输出的最近一句，用作“当前在做什么” */
  function lastSentence(text) {
    const trimmed = String(text || '').replace(/\s+$/, '');
    if (!trimmed) return '';
    const lines = trimmed.split('\n');
    let line = '';
    for (let i = lines.length - 1; i >= 0; i--) {
      if (lines[i].trim()) { line = lines[i].trim(); break; }
    }
    const pieces = line.split(/(?<=[。！？.!?])\s*/).filter(Boolean);
    const last = pieces.length ? pieces[pieces.length - 1] : line;
    return last.length > 120 ? `…${last.slice(-120)}` : last;
  }

  function parseTaskDetail(detail) {
    const m = /^\[([^\]]+)\]\s*(.*)$/.exec(String(detail || ''));
    return m ? { type: m[1], description: m[2] } : { type: 'general', description: String(detail || '') };
  }

  // ---------------------------------------------------------------------------
  // DOM
  // ---------------------------------------------------------------------------

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  function buildCardSkeleton(parentToolCallId) {
    const card = el('div', 'agent-card');
    card.setAttribute('data-parent-call-id', parentToolCallId);

    const head = el('div', 'agent-card__head');
    head.setAttribute('role', 'button');
    head.setAttribute('tabindex', '0');
    head.appendChild(el('span', 'agent-card__type'));
    head.appendChild(el('span', 'agent-card__desc'));
    const lease = el('span', 'agent-card__lease');
    lease.hidden = true;
    head.appendChild(lease);
    head.appendChild(el('span', 'agent-card__meta'));
    const stop = el('button', 'agent-card__stop', t('agent.stop'));
    const guide = el('button','agent-card__guide',t('agent.follow'));
    guide.type='button';
    guide.hidden=true;
    head.appendChild(guide);
    stop.type = 'button';
    stop.hidden = true;
    head.appendChild(stop);
    head.appendChild(el('span', 'agent-card__chevron', '▾'));
    card.appendChild(head);

    const now = el('div', 'agent-card__now');
    now.hidden = true;
    card.appendChild(now);
    const compose=el('form','agent-card__compose');
    compose.hidden=true;
    const field=el('input');
    field.placeholder=t('agent.followHint');
    field.ariaLabel=field.placeholder;
    field.maxLength=1200;
    const submit=el('button','',t('agent.sendNote'));
    submit.type='submit';
    const message=el('span','agent-card__receipt');
    message.setAttribute('role','status');
    compose.appendChild(field);
    compose.appendChild(submit);
    compose.appendChild(message);
    card.appendChild(compose);
    guide.addEventListener('click',ev=>{
      ev.stopPropagation();
      compose.hidden=!compose.hidden;
      guide.setAttribute('aria-expanded',String(!compose.hidden));
      if(!compose.hidden)field.focus();
      notifyLayout(card);
    });
    let nonce='';
    field.oninput=()=>{nonce='';message.textContent='';};
    compose.onsubmit=async ev=>{
      ev.preventDefault();
      const sid=activeSessionId();
      const target=card.getAttribute('data-agent-id');
      if(!target||submit.disabled||!field.value.trim())return;
      nonce ||= crypto.randomUUID?.() ?? Date.now()+'-'+Math.random().toString(36).slice(2);
      field.disabled=submit.disabled=true;
      try {
        const response=await fetch('/api/sessions/'+encodeURIComponent(sid)+'/agents/'+encodeURIComponent(target)+'/messages',{
          method:'POST',headers:{'Content-Type':'application/json','X-Ice-Team':'1'},
          body:JSON.stringify({text:field.value,messageId:nonce}),
        });
        if(!response.ok || !(await response.json()).queued)throw new Error();
        field.value='';
        nonce='';
        message.textContent=t('agent.noteQueued');
      }catch{message.textContent=t('agent.noteFailed');}
      finally{field.disabled=submit.disabled=false;}
    };
    now.addEventListener('click', () => onHeadClick(card));

    const body = el('div', 'agent-card__body');
    const activity = el('div', 'agent-card__activity');
    const process = el('div', 'agent-card__section-title agent-card__process', t('agent.process'));
    process.hidden = true;
    activity.appendChild(process);
    const olderToggle = el('button', 'agent-card__older-toggle');
    olderToggle.type = 'button';
    olderToggle.hidden = true;
    const older = el('div', 'agent-card__older');
    older.hidden = true;
    const recent = el('div', 'agent-card__recent');
    activity.appendChild(olderToggle);
    activity.appendChild(older);
    activity.appendChild(recent);
    body.appendChild(activity);
    body.appendChild(el('div', 'agent-card__result'));
    card.appendChild(body);

    head.addEventListener('click', (ev) => {
      if (ev.target && ev.target.closest && ev.target.closest('.agent-card__stop')) return;
      onHeadClick(card);
    });
    head.addEventListener('keydown', (ev) => {
      if (ev.target !== head) return;
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault();
        onHeadClick(card);
      }
    });
    stop.addEventListener('click', (ev) => {
      ev.stopPropagation();
      const agentId = card.getAttribute('data-agent-id');
      if (agentId) requestStop(agentId, stop);
    });
    olderToggle.addEventListener('click', (ev) => {
      ev.stopPropagation();
      older.hidden = !older.hidden;
      refreshOlderToggle(card);
      notifyLayout(card);
    });
    return card;
  }

  function onHeadClick(card) {
    const agentId = card.getAttribute('data-agent-id');
    if (isMobileShell()) {
      if (agentId && window.ChatAgentDrawer) window.ChatAgentDrawer.openCard(agentId);
      return;
    }
    const state = agentId ? agents[agentId] : null;
    const expanded = !card.classList.contains('is-expanded');
    if (state) state.expanded = expanded;
    card.classList.toggle('is-expanded', expanded);
    if (expanded && state && isTerminal(state.view)) loadDetail(state);
    notifyLayout(card);
  }

  function requestStop(agentId, btn) {
    const WS = window.ChatWebSocket;
    if (!WS || typeof WS.send !== 'function') return;
    if (btn) {
      btn.disabled = true;
      btn.setAttribute('data-stopping', '1');
      btn.textContent = t('agent.stopping');
    }
    WS.send({ type: 'agent_stop', agentId });
  }

  function notifyLayout(node) {
    const UI = window.ChatUI;
    if (UI && typeof UI.notifyNodeLayoutChange === 'function') UI.notifyNodeLayoutChange(node);
  }

  function cardsForParentCall(parentToolCallId) {
    if (!parentToolCallId) return [];
    const list = document.querySelectorAll(`.agent-card[data-parent-call-id="${cssEscape(parentToolCallId)}"]`);
    return Array.prototype.slice.call(list);
  }

  function findTaskBlock(parentToolCallId) {
    const list = document.querySelectorAll(`.tool-action-row-block[data-tool-call-id="${cssEscape(parentToolCallId)}"]`);
    return list.length ? list[list.length - 1] : null;
  }

  /** ChatUI 创建 task 工具行时调用：工具行只留作锚点，卡片稍后归入委派组 */
  function decorateTaskBlock(block, parentToolCallId, detail) {
    if (!block || !parentToolCallId) return;
    block.classList.add('has-agent-card', 'is-agent-anchor');
    const toolRow = block.querySelector(':scope > .tool-action');
    if (toolRow) toolRow.hidden = true;
    let card = block.querySelector('.agent-card');
    if (!card) {
      card = buildCardSkeleton(parentToolCallId);
      block.appendChild(card);
    }
    const agentId = byParentCall[parentToolCallId];
    if (agentId && agents[agentId] && agents[agentId].view) {
      renderCard(card, agents[agentId]);
    } else {
      const parsed = parseTaskDetail(detail);
      card.querySelector('.agent-card__type').textContent = typeLabel(parsed.type);
      card.querySelector('.agent-card__desc').textContent = parsed.description;
      card.querySelector('.agent-card__meta').textContent = t('agent.preparing');
      card.setAttribute('data-status', 'queued');
      scheduleHistoryFetch();
    }
    scheduleGroupRefresh();
  }

  function mountCardsFor(state) {
    const view = state.view;
    if (!view || !view.parentToolCallId) return [];
    let cards = cardsForParentCall(view.parentToolCallId);
    if (!cards.length) {
      const block = findTaskBlock(view.parentToolCallId);
      if (block) {
        decorateTaskBlock(block, view.parentToolCallId, '');
        cards = cardsForParentCall(view.parentToolCallId);
      }
    }
    return cards;
  }

  function renderAll(state) {
    const cards = mountCardsFor(state);
    for (let i = 0; i < cards.length; i++) renderCard(cards[i], state);
    if (window.ChatAgentDrawer) window.ChatAgentDrawer.refresh(state.agentId);
  }

  function renderCard(card, state) {
    const view = state.view;
    if (!view) return;
    card.setAttribute('data-agent-id', state.agentId);
    card.setAttribute('data-status', view.interrupted ? 'failed' : view.status);
    card.querySelector('.agent-card__type').textContent = typeLabel(view.type);
    card.querySelector('.agent-card__desc').textContent = view.description || '';
    card.querySelector('.agent-card__meta').textContent = headMetaParts(view).join(' · ');

    const lease = card.querySelector('.agent-card__lease');
    lease.hidden = !(view.leaseRejects > 0);
    lease.textContent = view.leaseRejects > 0 ? t('agent.lease', { n: view.leaseRejects }) : '';

    const stop = card.querySelector('.agent-card__stop');
    const running = view.status === 'running' || view.status === 'queued';
    stop.hidden = !running;
    const guide=card.querySelector('.agent-card__guide');
    if(guide)guide.hidden=!running;
    const compose=card.querySelector('.agent-card__compose');
    if(compose&&!running)compose.hidden=true;
    if (running && stop.disabled && stop.getAttribute('data-stopping') !== '1') stop.disabled = false;
    if (!running) {
      stop.disabled = false;
      stop.setAttribute('data-stopping', '0');
      stop.textContent = t('agent.stop');
    }

    const expanded = state.expanded === true;
    card.classList.toggle('is-expanded', expanded);

    syncRows(card, state);
    renderNowLine(card, state);
    renderResult(card, state);
    if (expanded && isTerminal(view)) loadDetail(state);
    ensureTicking();
    scheduleGroupRefresh();
    notifyLayout(card);
  }

  /** 子 Agent 工具行不能展开主会话参数/结果（toolCallId 属子会话），去掉 IO 点击外观与已绑事件 */
  function stripIoAffordance(block) {
    if (!block) return;
    const nameEl = block.querySelector('.tool-action .tool-name');
    if (!nameEl) return;
    nameEl.classList.remove('tool-io-toggle', 'tool-io-toggle-pending', 'is-io-open');
    nameEl.removeAttribute('data-io-toggle-bound');
    nameEl.removeAttribute('title');
  }

  function syncRows(card, state) {
    const UI = window.ChatUI;
    if (!UI || typeof UI.createAgentToolRowBlock !== 'function') return;
    const older = card.querySelector('.agent-card__older');
    const recent = card.querySelector('.agent-card__recent');
    const existing = {};
    const blocks = card.querySelectorAll('.agent-card__activity .tool-action-row-block');
    for (let i = 0; i < blocks.length; i++) {
      existing[blocks[i].getAttribute('data-tool-call-id') || ''] = blocks[i];
    }
    for (let r = 0; r < state.rows.length; r++) {
      const row = state.rows[r];
      let block = existing[row.toolCallId];
      if (!block) {
        block = UI.createAgentToolRowBlock(row.toolName, row.detail, row.status, row.toolCallId, row.diffSource);
        stripIoAffordance(block);
        recent.appendChild(block);
      } else {
        setRowStatus(block, row.status);
      }
    }
    while (recent.children.length > RECENT_ROWS) {
      older.appendChild(recent.firstChild);
    }
    refreshOlderToggle(card);
    const process = card.querySelector('.agent-card__process');
    if (process) process.hidden = state.rows.length === 0;
  }

  function setRowStatus(block, status) {
    const icon = block.querySelector('.tool-icon');
    if (!icon || icon.classList.contains(status)) return;
    const UI = window.ChatUI;
    const id = block.getAttribute('data-tool-call-id') || '';
    const row = block.querySelector('.tool-action');
    if (UI && id && row) UI.updateToolActionByCallId(id, row.getAttribute('data-tool') || '', status);
  }

  function refreshOlderToggle(card) {
    const older = card.querySelector('.agent-card__older');
    const toggle = card.querySelector('.agent-card__older-toggle');
    const n = older.children.length;
    toggle.hidden = n === 0;
    toggle.textContent = older.hidden ? t('agent.more', { n }) : t('common.collapse');
  }

  function renderNowLine(card, state) {
    const now = card.querySelector('.agent-card__now');
    const view = state.view;
    const running = view && (view.status === 'running' || view.status === 'queued');
    const row = state.rows.length ? state.rows[state.rows.length - 1] : null;
    const text = running
      ? (lastSentence(state.streamText) || view.currentActivity || rowActivity(row) || '')
      : '';
    now.textContent = text;
    now.hidden = !text;
  }

  function renderResult(card, state) {
    const box = card.querySelector('.agent-card__result');
    const view = state.view;
    const prevReport = box.querySelector('.agent-card__report');
    const reportScroll = prevReport && typeof prevReport.scrollTop === 'number' ? prevReport.scrollTop : 0;
    box.innerHTML = '';
    if (!isTerminal(view)) {
      box.hidden = true;
      return;
    }
    box.hidden = false;
    fillResult(box, state, { withOpenSession: true });
    if (reportScroll > 0) {
      const nextReport = box.querySelector('.agent-card__report');
      if (nextReport) nextReport.scrollTop = reportScroll;
    }
  }

  /** 结果区：报告、改动文件、命令、用量、打开子会话；卡片与移动端抽屉共用 */
  function fillResult(box, state, opts) {
    const view = state.view;
    const session = activeSessionId();
    const detail = state.detail;
    const errorText = view.error || (detail && detail.statusReason) || '';
    if (errorText) box.appendChild(el('div', 'agent-card__error', errorText));

    if (view.worktreeRoot && view.worktreeState !== 'merged') {
      const conflicts = view.worktreeConflicts;
      if (Array.isArray(conflicts) && conflicts.length) {
        box.appendChild(el('div', 'agent-card__section-title', t('agent.worktree.conflicts', {n:conflicts.length})));
        for (const path of conflicts) {
          const inspect = el('button','agent-card__file');
          inspect.type = 'button';
          inspect.appendChild(el('span','agent-card__file-path',path));
          inspect.title = path;
          inspect.addEventListener('click', ev => {
            ev.stopPropagation();
            if (session !== activeSessionId()) return;
            window.ChatAgentDrawer?.close?.();
            void showWorkspace('file',path);
          });
          box.appendChild(inspect);
        }
      }
      box.appendChild(el('div', 'agent-card__section-title', t('agent.worktree.path')));
      box.appendChild(el('code', 'agent-card__report', view.worktreeRoot));
    }
    const report = (detail && detail.report) || view.reportPreview || '';
    if (report) {
      box.appendChild(el('div', 'agent-card__section-title', t('agent.report')));
      box.appendChild(el('div', 'agent-card__report', report));
    } else if (state.detailLoading) {
      box.appendChild(el('div', 'agent-card__muted', t('agent.reportLoading')));
    }

    const files = view.filesChanged || [];
    if (files.length) {
      box.appendChild(el('div', 'agent-card__section-title', t('agent.files', { n: files.length })));
      const list = el('div', 'agent-card__files');
      for (let i = 0; i < files.length; i++) {
        const f = files[i];
        const item = el('button', 'agent-card__file');
        item.type = 'button';
        item.appendChild(el('span', 'agent-card__file-path', f.path));
        item.appendChild(el('span', 'agent-card__file-add', `+${f.additions || 0}`));
        item.appendChild(el('span', 'agent-card__file-del', `-${f.deletions || 0}`));
        item.addEventListener('click', (ev) => {
          ev.stopPropagation();
          revealFileDiff(state, f.path);
        });
        list.appendChild(item);
      }
      box.appendChild(list);
    }

    const cmds = view.commands || [];
    if (cmds.length) {
      box.appendChild(el('div', 'agent-card__section-title', t('agent.commands', { n: cmds.length })));
      const list = el('div', 'agent-card__commands');
      for (let i = 0; i < cmds.length; i++) {
        const c = cmds[i];
        const exit = typeof c.exitCode === 'number' ? c.exitCode : null;
        const item = el('div', `agent-card__command${exit !== null && exit !== 0 ? ' is-failed' : ''}`);
        item.appendChild(el('code', 'agent-card__command-text', c.command));
        item.appendChild(el('span', 'agent-card__command-exit', exit === null ? t('agent.commandOpen') : `exit ${exit}`));
        list.appendChild(item);
      }
      box.appendChild(list);
    }

    const foot = el('div', 'agent-card__foot');
    foot.appendChild(el('span', 'agent-card__usage', t('agent.rounds', { rounds: view.rounds || 0, tokens: formatTokens(view.tokens) })));
    if ((view.interrupted || ['failed','timeout','cancelled','max_rounds'].includes(view.status)) &&
        /^[a-z0-9_.-]{1,128}$/i.test(view.agentId)) {
      const resume = el('button', 'agent-card__open', t('agent.resumeDraft'));
      resume.type = 'button';
      resume.addEventListener('click', ev => {
        ev.stopPropagation();
        if (session !== activeSessionId() || !isTerminal(state.view) || state.view.status === 'completed') return;
        window.ChatAgentDrawer?.close?.();
        useReviewPrompt(t('agent.resumePrompt',{id:view.agentId}));
      });
      foot.appendChild(resume);
    }
    if (opts && opts.withOpenSession) {
      const open = el('button', 'agent-card__open', t('agent.openSession'));
      open.type = 'button';
      open.addEventListener('click', (ev) => {
        ev.stopPropagation();
        if (window.ChatAgentDrawer) window.ChatAgentDrawer.openSession(state.agentId);
      });
      foot.appendChild(open);
    }
    box.appendChild(foot);
  }

  /** 点改动文件：展开折叠的轨迹，滚到该文件最后一次写入行并展开 diff */
  function revealFileDiff(state, filePath) {
    let target = null;
    for (let i = state.rows.length - 1; i >= 0; i--) {
      const row = state.rows[i];
      if (row.detail === filePath || String(row.detail || '').endsWith(filePath)) {
        target = row;
        break;
      }
    }
    if (!target) return;
    const UI = window.ChatUI;
    const cards = cardsForParentCall(state.view && state.view.parentToolCallId);
    for (let c = 0; c < cards.length; c++) {
      const older = cards[c].querySelector('.agent-card__older');
      if (older && older.hidden) {
        older.hidden = false;
        refreshOlderToggle(cards[c]);
      }
    }
    if (UI && typeof UI.scrollToToolCall === 'function') UI.scrollToToolCall(target.toolCallId);
    const block = document.querySelector(`.tool-action-row-block[data-tool-call-id="${cssEscape(target.toolCallId)}"]`);
    const row = block && block.querySelector('.tool-action');
    if (row && block.getAttribute('data-has-diff') === '1') {
      const wrap = block.querySelector('.tool-diff-wrap');
      if (wrap && wrap.classList.contains('is-hidden')) row.click();
    }
  }

  function loadDetail(state) {
    if (state.detail || state.detailLoading) return;
    state.detailLoading = true;
    const sid = activeSessionId();
    fetch(`/api/sessions/${encodeURIComponent(sid)}/agents/${encodeURIComponent(state.agentId)}`, { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : null))
      .then((body) => {
        state.detailLoading = false;
        if (body && body.agent) {
          state.detail = body.agent;
          renderAll(state);
        }
      })
      .catch(() => {
        state.detailLoading = false;
      });
  }

  // ---------------------------------------------------------------------------
  // 并行分组与计时
  // ---------------------------------------------------------------------------

  function scheduleGroupRefresh() {
    if (groupRefreshQueued) return;
    groupRefreshQueued = true;
    const run = () => {
      groupRefreshQueued = false;
      refreshGroups();
    };
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run);
    else setTimeout(run, 0);
  }

  function blockAgentState(block) {
    const card = block.querySelector('.agent-card');
    const agentId = card && card.getAttribute('data-agent-id');
    return agentId ? agents[agentId] : null;
  }

  function ancestorWithClass(node, className) {
    let cur = node;
    while (cur) {
      if (cur.classList && cur.classList.contains(className)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  function ensureHostAfter(node) {
    const next = node.nextElementSibling;
    if (next && next.classList && next.classList.contains('agent-delegation')) return next;
    const host = el('section', 'agent-delegation');
    host.setAttribute('aria-label', t('chat.subAgents'));
    if (node.parentElement) node.parentElement.insertBefore(host, next);
    return host;
  }

  /** 把还留在工具组或平铺列表里的 task 锚点收进委派组 */
  function hoistAnchors() {
    const anchors = document.querySelectorAll('.tool-action-row-block.has-agent-card');
    const byGroup = new Map();
    const loose = [];
    for (let i = 0; i < anchors.length; i++) {
      const block = anchors[i];
      if (ancestorWithClass(block.parentElement, 'agent-delegation')) continue;
      if (ancestorWithClass(block, 'agent-card')) continue;
      const group = ancestorWithClass(block, 'tool-trace-group');
      if (group) {
        const list = byGroup.get(group) || [];
        list.push(block);
        byGroup.set(group, list);
      } else if (block.parentElement) {
        loose.push(block);
      }
    }
    byGroup.forEach((blocks, group) => {
      const host = ensureHostAfter(group);
      for (let i = 0; i < blocks.length; i++) host.appendChild(blocks[i]);
    });
    let run = [];
    const flush = () => {
      if (!run.length) return;
      const host = el('section', 'agent-delegation');
      host.setAttribute('aria-label', t('chat.subAgents'));
      const parent = run[0].parentElement;
      if (parent) parent.insertBefore(host, run[0]);
      for (let i = 0; i < run.length; i++) host.appendChild(run[i]);
      run = [];
    };
    for (let i = 0; i < loose.length; i++) {
      const block = loose[i];
      const prev = run.length ? run[run.length - 1] : null;
      if (prev && block.previousElementSibling !== prev) flush();
      run.push(block);
    }
    flush();
  }

  function delegationLabel(anchors) {
    let runningCount = 0;
    let doneCount = 0;
    let failedCount = 0;
    for (let i = 0; i < anchors.length; i++) {
      const st = blockAgentState(anchors[i]);
      const status = st && st.view ? st.view.status : 'queued';
      if (status === 'running' || status === 'queued') runningCount++;
      else if (status === 'completed') doneCount++;
      else failedCount++;
    }
    const parts = [t('agent.summary', { total: anchors.length })];
    if (runningCount) parts.push(t('agent.summaryRunning', { n: runningCount }));
    if (doneCount) parts.push(t('agent.summaryDone', { n: doneCount }));
    if (failedCount) parts.push(t('agent.summaryIncomplete', { n: failedCount }));
    return parts.join(' · ');
  }

  function refreshGroups() {
    hoistAnchors();
    const hosts = document.querySelectorAll('.agent-delegation');
    for (let i = 0; i < hosts.length; i++) {
      const host = hosts[i];
      const anchors = [];
      for (let c = 0; c < host.children.length; c++) {
        const child = host.children[c];
        if (child.classList && child.classList.contains('has-agent-card')) anchors.push(child);
      }
      let head = null;
      for (let c = 0; c < host.children.length; c++) {
        const child = host.children[c];
        if (child.classList && child.classList.contains('agent-delegation__head')) {
          head = child;
          break;
        }
      }
      if (anchors.length < 2) {
        if (head) head.remove();
        continue;
      }
      if (!head) {
        head = el('div', 'agent-delegation__head');
        host.insertBefore(head, host.firstChild);
      }
      head.textContent = delegationLabel(anchors);
    }
  }

  function hasRunningAgents() {
    for (const id in agents) {
      const v = agents[id].view;
      if (v && (v.status === 'running' || v.status === 'queued')) return true;
    }
    return false;
  }

  function ensureTicking() {
    if (tickTimer || !hasRunningAgents()) return;
    tickTimer = setInterval(() => {
      if (!hasRunningAgents()) {
        clearInterval(tickTimer);
        tickTimer = 0;
        return;
      }
      for (const id in agents) {
        const st = agents[id];
        if (!st.view || isTerminal(st.view)) continue;
        const cards = cardsForParentCall(st.view.parentToolCallId);
        for (let i = 0; i < cards.length; i++) {
          cards[i].querySelector('.agent-card__meta').textContent = headMetaParts(st.view).join(' · ');
        }
      }
    }, 1000);
  }

  // ---------------------------------------------------------------------------
  // 数据入口
  // ---------------------------------------------------------------------------

  let summaryQueued = false;
  function notifySummary() {
    if (summaryQueued || !window.dispatchEvent) return;
    summaryQueued = true;
    queueMicrotask(() => {
      summaryQueued = false;
      window.dispatchEvent(new Event('ice:agents-changed'));
    });
  }

  function summary() {
    return Object.values(agents).map(state => state.view).filter(Boolean).reverse()
      .sort((a, b) => summaryPriority(a) - summaryPriority(b))
      .map(view => ({
        id: view.agentId, name: view.description || typeLabel(view.type),
        state: view.interrupted ? 'failed' : view.status,
        label: view.worktreeConflicts?.length ? t('agent.mergeConflict') : statusText(view),
      }));
  }

  function summaryPriority(view) {
    if (view.worktreeConflicts?.length || view.interrupted) return 0;
    if (!isTerminal(view)) return 1;
    return view.status === 'completed' ? 3 : 2;
  }

  function applyView(view) {
    if (!view || !view.agentId) return;
    const state = ensureState(view.agentId);
    const becameTerminal = isTerminal(view) && !isTerminal(state.view);
    state.view = { ...view };
    if (becameTerminal) state.detail = null;
    if (view.parentToolCallId) byParentCall[view.parentToolCallId] = view.agentId;
    renderAll(state);
    notifySummary();
  }

  function upsertRow(state, row) {
    for (let i = state.rows.length - 1; i >= 0; i--) {
      if (state.rows[i].toolCallId === row.toolCallId) {
        state.rows[i] = { ...state.rows[i], ...row };
        return;
      }
    }
    state.rows.push(row);
    if (state.rows.length > ROWS_MAX) state.rows.splice(0, state.rows.length - ROWS_MAX);
  }

  /** 带 agentId 的 tool_call：新增一行 */
  function onAgentToolCall(step, detail, status, diffSource) {
    const state = ensureState(step.agentId);
    upsertRow(state, {
      toolName: step.toolName,
      detail: detail || '',
      status: status || 'pending',
      toolCallId: step.toolCallId || '',
      diffSource: diffSource || null,
    });
    state.streamText = '';
    if (state.view) renderAll(state);
  }

  /** 带 agentId 的 tool_result：更新行状态 */
  function onAgentToolResult(step, status) {
    const state = ensureState(step.agentId);
    for (let i = state.rows.length - 1; i >= 0; i--) {
      if (state.rows[i].toolCallId === step.toolCallId) {
        state.rows[i].status = status;
        break;
      }
    }
    if (state.view) renderAll(state);
  }

  function onAgentStream(data) {
    if (!data || !data.agentId) return;
    const state = ensureState(data.agentId);
    if (data.kind === 'discard') {
      state.streamText = '';
    } else if (data.kind === 'text' || data.kind === 'reasoning') {
      state.streamText = (state.streamText + (data.delta || '')).slice(-STREAM_MAX_CHARS);
    }
    const view = state.view;
    if (!view) return;
    const cards = cardsForParentCall(view.parentToolCallId);
    for (let i = 0; i < cards.length; i++) renderNowLine(cards[i], state);
    if (window.ChatAgentDrawer) window.ChatAgentDrawer.refreshStream(state.agentId);
  }

  function onStopResult(data) {
    if (!data || data.ok !== false) return;
    const state = agents[data.agentId];
    if (!state || !state.view) return;
    const cards = cardsForParentCall(state.view.parentToolCallId);
    for (let i = 0; i < cards.length; i++) {
      const btn = cards[i].querySelector('.agent-card__stop');
      btn.disabled = false;
      btn.setAttribute('data-stopping', '0');
      btn.textContent = t('agent.stop');
    }
    if (window.Notification && typeof window.Notification.show === 'function') {
      window.Notification.show(data.error || t('agent.stopFailed'), 'error');
    }
  }

  /** 运行中快照：刷新 / 扫码 / 重连后恢复卡片 */
  function restoreFromSnapshot(snapshotAgents) {
    if (!snapshotAgents || typeof snapshotAgents !== 'object') return;
    const ids = Object.keys(snapshotAgents);
    for (let i = 0; i < ids.length; i++) {
      const snap = snapshotAgents[ids[i]];
      if (!snap || !snap.view) continue;
      const state = ensureState(ids[i]);
      const rows = Array.isArray(snap.toolTimeline) ? snap.toolTimeline : [];
      state.rows = rows.map((r) => ({
        toolName: r.toolName || '',
        detail: r.detail || '',
        status: r.status || 'pending',
        toolCallId: r.toolCallId || '',
        diffSource: r.diffSource || null,
      }));
      state.streamText = snap.streamingText || '';
      applyView(snap.view);
    }
  }

  function historyRowsUnchanged(current, incoming) {
    if (!current || current.length !== incoming.length) return false;
    for (let i = 0; i < current.length; i++) {
      const a = current[i];
      const b = incoming[i];
      if (!a || !b) return false;
      if (a.toolCallId !== b.toolCallId || a.toolName !== b.toolName) return false;
      if (a.detail !== b.detail || a.status !== b.status) return false;
      if ((a.diffSource || null) !== (b.diffSource || null)) return false;
    }
    return true;
  }

  /**
   * 历史 tool_trace 中带 agentId 的条目：只在没有更实时的数据时采用。
   * 空闲同步会反复带上同一份轨迹；内容没变就不要 renderAll，否则报告区被拆掉，滚动条回到顶部。
   */
  function setHistoryTraces(map) {
    const ids = Object.keys(map || {});
    for (let i = 0; i < ids.length; i++) {
      const state = ensureState(ids[i]);
      const live = state.view && !isTerminal(state.view);
      if (live && state.rows.length) continue;
      const incomingAll = map[ids[i]] || [];
      if (state.rows.length > incomingAll.length) continue;
      const incoming = incomingAll.slice(-ROWS_MAX);
      if (historyRowsUnchanged(state.rows, incoming)) continue;
      state.rows = incoming;
      if (state.view) renderAll(state);
    }
  }

  function scheduleHistoryFetch() {
    const sid = activeSessionId();
    const now = Date.now();
    if (historyFetch.sid === sid && (historyFetch.pending || now - historyFetch.at < HISTORY_REFETCH_GAP_MS)) return;
    const request = { sid, at: now, pending: true };
    historyFetch = request;
    // The same session can be reopened while its previous request is still in flight.
    const previous = new Map(Object.values(agents).map(state => [state.agentId, state.view]));
    setTimeout(() => {
      if (request !== historyFetch) return;
      fetch(`/api/sessions/${encodeURIComponent(sid)}/agents`, { cache: 'no-store' })
        .then((res) => (res.ok ? res.json() : null))
        .then((body) => {
          if (request !== historyFetch) return;
          request.pending = false;
          request.at = Date.now();
          if (!body || !Array.isArray(body.agents) || sid !== activeSessionId()) return;
          for (let i = 0; i < body.agents.length; i++) {
            const view = body.agents[i];
            if (!view?.agentId) continue;
            const live = agents[view.agentId]?.view;
            if (live && (live !== previous.get(view.agentId) || isTerminal(live) || !isTerminal(view))) continue;
            applyView(view);
          }
        })
        .catch(() => {
          request.pending = false;
        });
    }, 0);
  }

  /** 会话切换：清掉上一会话的卡片状态 */
  function reset() {
    for (const id in agents) delete agents[id];
    notifySummary();
    for (const k in byParentCall) delete byParentCall[k];
    historyFetch = { sid: '', at: 0, pending: false };
    if (tickTimer) {
      clearInterval(tickTimer);
      tickTimer = 0;
    }
    if (window.ChatAgentDrawer) window.ChatAgentDrawer.close();
  }

  function getState(agentId) {
    return agents[agentId] || null;
  }

  function ensureDetail(agentId) {
    const state = agents[agentId];
    if (state) loadDetail(state);
  }

  function findByDescription(description) {
    for (const id in agents) {
      if (agents[id].view && agents[id].view.description === description) return agents[id];
    }
    return null;
  }

  return {
    summary,
    refreshSummary: scheduleHistoryFetch,
    decorateTaskBlock,
    applyView,
    onAgentToolCall,
    onAgentToolResult,
    onAgentStream,
    onStopResult,
    restoreFromSnapshot,
    setHistoryTraces,
    reset,
    getState,
    ensureDetail,
    findByDescription,
    fillResult,
    headMetaParts,
    typeLabel,
    lastSentence,
    isTerminal,
    requestStop,
  };
})();

if (typeof window !== 'undefined') {
  window.ChatAgentCards = ChatAgentCards;
}
