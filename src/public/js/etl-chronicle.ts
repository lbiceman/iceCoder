// @ts-nocheck
import { t } from './i18n.ts';
/**
 * 执行流编年史 — 纯装配。
 *
 * 把已有 UI 消息 / structured / 检查点时间轴装配成章 / 轮 / 工具行。
 * 不读写 session 文件、不 fetch、不碰 DOM。
 */

/* exported EtlChronicle */

export const EtlChronicle = (() => {

  const PREVIEW_MAX = 72;
  const TOOL_PREVIEW_MAX = 40;

  const WRITE_TOOLS = {
    write_file: true, append_file: true, edit_file: true,
    patch_file: true, batch_edit_file: true, fs_operation: true,
    apply_patch: true, undo_edit: true, create_file: true, multi_edit: true,
  };
  const READ_TOOLS = {
    read_file: true, file_info: true, notebook_read: true,
    parse_document: true, parse_pptx_deep: true, parse_doc_legacy: true,
    parse_xmind_deep: true, parse_xlsx_deep: true, open_file: true,
    read_image: true, image_read: true, xmind_parse: true, xlsx_parse: true,
    browse_directory: true, list_drives: true, diff_files: true,
  };
  const SEARCH_TOOLS = { glob: true, grep: true };

  /** 与 src/harness/chapter-scene.ts 的 TEST_COMMAND_RE 同步。 */
  const TEST_COMMAND_RE = /(?:^|[;&|\n])\s*(?:\w+=\S+\s+)*(?:(?:npx|bunx|pnpm\s+exec|uv\s+run)\s+)?(?:[^\s;&|]*[\\/])?(?:(?:npm|pnpm|yarn|bun)(?:\s+run)?\s+test\b|(?:vitest|jest|pytest|phpunit|rspec|ctest)\b|(?:go|cargo|gradlew?(?:\.bat)?|dotnet|swift)\s+test\b|(?:bundle\s+exec\s+rspec|php\s+\S*phpunit)\b|mvnw?(?:\.cmd)?\s+(?:test|verify)\b|(?:python(?:3(?:\.\d+)?)?(?:\.exe)?|py)\s+-m\s+(?:pytest|unittest)\b|node\s+(?:--test\b|(?:\S*[\\/])?(?:test|[\w.-]+\.(?:test|spec))\.[cm]?js\b))/i;

  const STATUS_LABELS = {
    get running() { return t('etl.status.running'); },
    get done() { return t('etl.status.done'); },
    get failed() { return t('etl.status.failed'); },
    get paused() { return t('etl.status.paused'); },
    get stopped() { return t('etl.status.stopped'); },
    get interrupted() { return t('etl.status.interrupted'); },
  };

  const MARKER_LABELS = {
    get compaction() { return t('etl.marker.compaction'); },
    get circuit() { return t('etl.marker.circuit'); },
    get subagent() { return t('etl.marker.subagent'); },
  };

  function isBlankPreview(text) {
    return !text || text === '（无消息摘要）' || text === '(No summary)' || text === t('etl.noPreview');
  }

  function clamp(s, max) {
    s = String(s || '');
    if (s.length <= max) return s;
    return `${s.slice(0, Math.max(0, max - 1))}…`;
  }

  function extractText(content) {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    const parts = [];
    for (let i = 0; i < content.length; i++) {
      const block = content[i];
      if (typeof block === 'string') parts.push(block);
      else if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
    }
    return parts.join('\n');
  }

  function stripSkillWall(text) {
    let raw = String(text || '');
    raw = raw.replace(/\[Active Skill:[^\]]*\]/gi, '');
    raw = raw.replace(/\[skill:[^\]]*\]/gi, '');
    const lines = raw.split(/\r?\n/);
    const kept = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      if (/^\[System:/i.test(line)) continue;
      kept.push(line);
    }
    return kept.join(' ').replace(/\s+/g, ' ').trim();
  }

  function isAlsoNote(msg) {
    return !!(msg && msg.alsoNote);
  }

  function isSystemInjectedUserText(text) {
    const t = String(text || '');
    if (!t) return false;
    if (t.includes('[System: Skill File Guide]')) return true;
    if (t.includes('[System:') && t.includes('Skill')) return true;
    return false;
  }

  function isRealUiUser(msg) {
    if (!msg || msg.role !== 'user' || isAlsoNote(msg)) return false;
    const text = stripSkillWall(extractText(msg.content));
    return text.length > 0;
  }

  function isRealStructuredUser(msg) {
    if (!msg || msg.role !== 'user' || isAlsoNote(msg)) return false;
    const text = extractText(msg.content);
    if (!String(text).trim()) return false;
    return !isSystemInjectedUserText(text);
  }

  function previewFromUser(msg) {
    const body = extractText(msg && msg.content).split(/(?:^|\r?\n)(?:【引用内容】|\[References\])\r?\n/, 1)[0];
    const text = stripSkillWall(body);
    if (!text) return t('etl.noPreview');
    return clamp(text, PREVIEW_MAX);
  }

  function parseArgs(raw) {
    if (!raw) return {};
    if (typeof raw === 'object') return raw;
    if (typeof raw !== 'string') return {};
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (_e) {
      return {};
    }
  }

  function extractToolTarget(toolName, args) {
    args = parseArgs(args);
    if (toolName === 'run_command') return String(args.command || '');
    if (SEARCH_TOOLS[toolName]) {
      const pattern = args.pattern || args.glob || args.query || '';
      const scope = args.path || args.directory || '';
      if (pattern && scope) return `${String(pattern)} · ${String(scope)}`;
      return String(pattern || scope || '');
    }
    const pathVal = args.path || args.file || args.filePath || args.filename;
    return pathVal ? String(pathVal) : '';
  }

  function formatToolPreview(toolName, args) {
    const target = extractToolTarget(toolName, args);
    if (target) return clamp(target, TOOL_PREVIEW_MAX);
    return '';
  }

  function inferToolIntent(toolName, target) {
    const shown = target ? clamp(String(target).replace(/\\/g, '/'), 32) : '';
    const hint = shown ? t('etl.targetHint', { text: shown }) : '';
    if (toolName === 'fs_operation') {
      const detail = String(target || '').toLowerCase();
      if (/\bdelete\b/.test(detail)) return t('etl.deletePath', { hint });
      if (/\b(mkdir|create_dir)\b/.test(detail)) return t('etl.mkdir', { hint });
      if (/\b(move|rename)\b/.test(detail)) return t('etl.move', { hint });
      if (/\bcopy\b/.test(detail)) return t('etl.copy', { hint });
      return t('etl.fsOp', { hint });
    }
    if (toolName && String(toolName).indexOf('mcp_') === 0) {
      const parts = String(toolName).slice(4).split('_');
      if (parts.length >= 2) return t('etl.callMcp', { name: parts[0] + '/' + parts.slice(1).join('_') });
      return t('etl.callMcpExt');
    }
    if (toolName === 'read_file' || READ_TOOLS[toolName]) return shown ? t('etl.readTarget', { target: shown }) : t('etl.readFile');
    if (toolName === 'grep') return shown ? t('etl.searchTarget', { target: shown }) : t('etl.search');
    if (toolName === 'glob') return shown ? t('etl.findTarget', { target: shown }) : t('etl.findFiles');
    if (toolName === 'write_file' || toolName === 'create_file' || toolName === 'append_file') {
      return shown ? t('etl.writeTarget', { target: shown }) : t('etl.writeFile');
    }
    if (toolName === 'edit_file' || toolName === 'patch_file' || toolName === 'apply_patch' || toolName === 'batch_edit_file' || toolName === 'multi_edit') {
      return shown ? t('etl.editTarget', { target: shown }) : t('etl.editFile');
    }
    if (toolName === 'run_command') return shown ? clamp(shown, 40) : t('etl.runCommand');
    if (SEARCH_TOOLS[toolName]) return shown ? t('etl.searchTarget', { target: shown }) : t('etl.search');
    if (WRITE_TOOLS[toolName]) return shown ? t('etl.editTarget', { target: shown }) : t('etl.editFile');
    return shown ? `${toolName || t('etl.tool')} ${shown}` : (toolName || t('etl.tool'));
  }

  function toolStatus(raw) {
    if (raw === 'interrupted') return 'interrupted';
    if (raw === 'failed' || raw === 'error') return 'failed';
    if (raw === 'running' || raw === 'pending') return 'running';
    return 'done';
  }

  function makeTool(tc, extras) {
    extras = extras || {};
    const name = tc && (tc.name || tc.toolName) ? String(tc.name || tc.toolName) : '';
    const args = tc && (tc.arguments || tc.toolArgs || tc.args);
    const target = extractToolTarget(name, args);
    const preview = formatToolPreview(name, args);
    const tool = {
      toolCallId: (tc && (tc.id || tc.toolCallId)) ? String(tc.id || tc.toolCallId) : '',
      toolName: name,
      intent: inferToolIntent(name, target),
      preview,
      target,
      durationMs: typeof extras.durationMs === 'number' ? extras.durationMs : 0,
      status: toolStatus(extras.status || (tc && tc.status)),
    };
    const iteration = normalizeIter(extras.iteration != null ? extras.iteration : (tc && tc.iteration));
    if (iteration) tool.iteration = iteration;
    return tool;
  }

  function normalizeIter(v) {
    if (typeof v === 'number' && isFinite(v) && v > 0) return Math.floor(v);
    if (typeof v === 'string' && /^\d+$/.test(v)) {
      const n = parseInt(v, 10);
      return n > 0 ? n : 0;
    }
    return 0;
  }

  function isTestCommand(command) {
    return TEST_COMMAND_RE.test(String(command || '').trim());
  }

  function testVerdictFromTools(tools) {
    const results = new Map();
    if (!Array.isArray(tools)) return 'none';
    for (let i = 0; i < tools.length; i++) {
      const tool = tools[i];
      if (!tool || tool.toolName !== 'run_command') continue;
      const command = String(tool.target || tool.preview || '').trim();
      if (!isTestCommand(command)) continue;
      results.set(command, tool.status);
    }
    const current = new Set(results.values());
    if (current.has('failed') || current.has('error') || current.has('warn')) return 'failed';
    if (current.has('running') || current.has('pending')) return 'running';
    return current.size ? 'passed' : 'none';
  }

  function collectWritePaths(tools) {
    const seen = Object.create(null);
    const out = [];
    for (let i = 0; i < tools.length; i++) {
      const tool = tools[i];
      if (!WRITE_TOOLS[tool.toolName]) continue;
      const pathVal = tool.target || '';
      if (!pathVal || seen[pathVal]) continue;
      seen[pathVal] = true;
      out.push(pathVal);
    }
    return out;
  }

  function deriveRoundTitle(tools, isFinal, isLastWithoutTools) {
    if (isFinal || isLastWithoutTools) return t('etl.phase.final');
    if (!tools.length) return t('etl.phase.intent');
    let hasWrite = false;
    let hasRead = false;
    let hasSearch = false;
    let hasTest = false;
    for (let i = 0; i < tools.length; i++) {
      const name = tools[i].toolName;
      if (WRITE_TOOLS[name]) hasWrite = true;
      if (READ_TOOLS[name]) hasRead = true;
      if (SEARCH_TOOLS[name]) hasSearch = true;
      if (name === 'run_command') {
        hasTest = true;
      }
    }
    if (hasTest) return t('etl.phase.verification');
    if (hasWrite) return t('etl.phase.editing');
    if (hasRead || hasSearch) return t('etl.phase.context');
    return t('etl.advance');
  }

  function roundStatusFromTools(tools, fallback) {
    for (let i = 0; i < tools.length; i++) {
      if (tools[i].status === 'failed') return 'failed';
      if (tools[i].status === 'running') return 'running';
    }
    return fallback || 'done';
  }

  function uniqueMarkers(list) {
    const seen = Object.create(null);
    const out = [];
    if (!Array.isArray(list)) return out;
    for (let i = 0; i < list.length; i++) {
      const key = list[i];
      if (!key || seen[key]) continue;
      if (!MARKER_LABELS[key]) continue;
      seen[key] = true;
      out.push(key);
    }
    return out;
  }

  function chapterStatusFromRounds(rounds, explicit, isLastIncomplete) {
    if (explicit) return explicit;
    if (isLastIncomplete) return 'running';
    if (!rounds.length) return 'done';
    const last = rounds[rounds.length - 1];
    if (last.stopReason === 'circuit_breaker' || last.stopReason === 'completion_failed'
      || last.stopReason === 'error') {
      return 'failed';
    }
    if (last.stopReason === 'user_stop' || last.stopReason === 'cancelled'
      || last.stopReason === 'user_abort') {
      return 'stopped';
    }
    if (last.stopReason === 'completion_paused') return 'paused';
    if (last.status === 'failed') return 'failed';
    if (last.status === 'running') return 'running';
    return 'done';
  }

  function sumDuration(rounds, startTs, endTs) {
    if (typeof startTs === 'number' && typeof endTs === 'number' && endTs >= startTs) {
      return endTs - startTs;
    }
    let total = 0;
    for (let i = 0; i < rounds.length; i++) {
      if (typeof rounds[i].durationMs === 'number') total += rounds[i].durationMs;
    }
    return total;
  }

  function countTools(rounds) {
    let n = 0;
    for (let i = 0; i < rounds.length; i++) {
      n += (rounds[i].tools || []).length;
    }
    return n;
  }

  function attachPlan(chapter, plan, isCurrent) {
    if (!isCurrent || !plan) return;
    chapter.goal = typeof plan.goal === 'string' ? plan.goal : '';
    chapter.phase = typeof plan.phase === 'string' ? plan.phase : '';
    chapter.progress = typeof plan.progress === 'number' ? plan.progress : null;
    chapter.intent = typeof plan.intent === 'string' ? plan.intent : '';
  }

  function buildChapter(opts) {
    const rounds = opts.rounds || [];
    const allTools = [];
    for (let i = 0; i < rounds.length; i++) {
      const ts = rounds[i].tools || [];
      for (let j = 0; j < ts.length; j++) allTools.push(ts[j]);
    }
    const writePaths = collectWritePaths(allTools);
    const chapter = {
      messageId: opts.messageId || '',
      preview: opts.preview || t('etl.noPreview'),
      status: chapterStatusFromRounds(rounds, opts.status, opts.isLastIncomplete),
      roundCount: rounds.length,
      filesChangedCount: writePaths.length,
      testVerdict: testVerdictFromTools(allTools),
      durationMs: sumDuration(rounds, opts.startTs, opts.endTs),
      markers: uniqueMarkers(opts.markers),
      toolCount: allTools.length,
      rounds,
      goal: '',
      phase: '',
      progress: null,
      intent: '',
      startTs: typeof opts.startTs === 'number' ? opts.startTs : null,
      endTs: typeof opts.endTs === 'number' ? opts.endTs : null,
    };
    attachPlan(chapter, opts.plan, opts.isCurrent);
    return chapter;
  }

  function assistantToolCalls(msg) {
    if (!msg) return [];
    if (Array.isArray(msg.toolCalls) && msg.toolCalls.length) return msg.toolCalls;
    if (Array.isArray(msg.tool_calls) && msg.tool_calls.length) return msg.tool_calls;
    return [];
  }

  function roundsFromAssistants(slice) {
    const assistants = [];
    for (let i = 0; i < slice.length; i++) {
      if (slice[i] && slice[i].role === 'assistant') assistants.push(slice[i]);
    }
    const rounds = [];
    for (let a = 0; a < assistants.length; a++) {
      const msg = assistants[a];
      const calls = assistantToolCalls(msg);
      const tools = [];
      for (let t = 0; t < calls.length; t++) {
        tools.push(makeTool(calls[t]));
      }
      const isLast = a === assistants.length - 1;
      const isFinal = isLast && tools.length === 0;
      rounds.push({
        iteration: a + 1,
        title: deriveRoundTitle(tools, isFinal, isFinal),
        status: roundStatusFromTools(tools, 'done'),
        durationMs: 0,
        isFinal,
        stopReason: '',
        tools,
      });
    }
    return rounds;
  }

  function isAgentMsg(msg) {
    return !!(msg && (msg.role === 'assistant' || msg.role === 'agent'));
  }

  function msgHasText(msg) {
    return stripSkillWall(extractText(msg && msg.content)).length > 0;
  }

  function msgTs(msg) {
    if (!msg) return null;
    if (typeof msg.sentAt === 'number') return msg.sentAt;
    if (typeof msg.completedAt === 'number') return msg.completedAt;
    if (typeof msg.createdAt === 'number') return msg.createdAt;
    if (typeof msg.ts === 'number') return msg.ts;
    return null;
  }

  function guessArgsFromDetail(toolName, detail) {
    const d = String(detail || '');
    if (toolName === 'run_command') return { command: d };
    if (SEARCH_TOOLS[toolName]) return { pattern: d, path: d };
    return { path: d };
  }

  function toolsFromTraceList(traces) {
    const tools = [];
    if (!Array.isArray(traces)) return tools;
    for (let i = 0; i < traces.length; i++) {
      const tr = traces[i];
      if (!tr) continue;
      const name = tr.toolName || tr.name || '';
      if (!name) continue;
      tools.push(makeTool({
        id: tr.toolCallId || tr.id || '',
        name,
        arguments: guessArgsFromDetail(name, tr.detail || tr.target || ''),
        iteration: tr.iteration,
      }, { status: tr.status, iteration: tr.iteration }));
    }
    return tools;
  }

  function tracesFromUiMessages(uiMessages) {
    const traces = {};
    if (!Array.isArray(uiMessages)) return traces;
    for (let i = 0; i < uiMessages.length; i++) {
      const m = uiMessages[i];
      if (!m || m.role !== 'tool_trace') continue;
      const pid = m.parentId || '';
      if (!pid) continue;
      if (!traces[pid]) traces[pid] = [];
      const row = {
        toolName: m.toolName || '',
        detail: m.detail || '',
        status: m.status || 'done',
        toolCallId: m.toolCallId || '',
      };
      const iter = normalizeIter(m.iteration);
      if (iter) row.iteration = iter;
      traces[pid].push(row);
    }
    return traces;
  }

  function mergeTraceMaps(a, b) {
    const out = {};
    function add(src) {
      if (!src || typeof src !== 'object') return;
      const keys = Object.keys(src);
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        if (!out[k]) out[k] = [];
        const list = src[k];
        if (!Array.isArray(list)) continue;
        for (let j = 0; j < list.length; j++) out[k].push(list[j]);
      }
    }
    add(a);
    add(b);
    return out;
  }

  function uiSliceAfterUser(uiMessages, userMsg) {
    const out = [];
    if (!Array.isArray(uiMessages) || !userMsg) return out;
    let started = false;
    for (let i = 0; i < uiMessages.length; i++) {
      const msg = uiMessages[i];
      if (!started) {
        if (msg === userMsg) started = true;
        else if (userMsg && userMsg.id && msg && msg.id && String(msg.id) === String(userMsg.id) && isRealUiUser(msg)) {
          started = true;
        }
        continue;
      }
      if (isRealUiUser(msg)) break;
      out.push(msg);
    }
    return out;
  }

  function makeRound(tools, isFinal, iteration) {
    tools = tools || [];
    const it = normalizeIter(iteration) || 1;
    return {
      iteration: it,
      title: deriveRoundTitle(tools, isFinal, isFinal),
      status: roundStatusFromTools(tools, 'done'),
      durationMs: 0,
      isFinal: !!isFinal,
      stopReason: '',
      tools,
    };
  }

  function collectSliceTraces(userMsg, slice, toolTraces) {
    toolTraces = toolTraces || {};
    const out = [];
    const used = Object.create(null);
    function take(key) {
      if (!key || used[key]) return;
      const list = toolTraces[key];
      if (!Array.isArray(list) || !list.length) return;
      used[key] = true;
      for (let i = 0; i < list.length; i++) out.push(list[i]);
    }
    for (let s = 0; s < slice.length; s++) {
      if (isAgentMsg(slice[s]) && slice[s].id) take(String(slice[s].id));
    }
    if (userMsg && userMsg.id) take(String(userMsg.id));
    return out;
  }

  function tracesHaveIteration(traces) {
    if (!Array.isArray(traces)) return false;
    for (let i = 0; i < traces.length; i++) {
      if (normalizeIter(traces[i] && traces[i].iteration)) return true;
    }
    return false;
  }

  function roundsFromIteratedTools(tools, addFinal) {
    const buckets = Object.create(null);
    const order = [];
    const orphans = [];
    let i;
    for (i = 0; i < tools.length; i++) {
      const it = normalizeIter(tools[i].iteration);
      if (!it) {
        orphans.push(tools[i]);
        continue;
      }
      if (!buckets[it]) {
        buckets[it] = [];
        order.push(it);
      }
      buckets[it].push(tools[i]);
    }
    order.sort((a, b) =>  a - b);
    const rounds = [];
    for (i = 0; i < order.length; i++) {
      rounds.push(makeRound(buckets[order[i]], false, order[i]));
    }
    if (orphans.length) {
      const extraIter = order.length ? (order[order.length - 1] + 1) : 1;
      rounds.push(makeRound(orphans, false, extraIter));
    }
    if (addFinal) {
      const last = rounds[rounds.length - 1];
      if (!last || !last.isFinal) {
        rounds.push(makeRound([], true, last ? last.iteration + 1 : 1));
      }
    }
    return finalizeRoundOrder(rounds);
  }

  function roundsFromUiSlice(userMsg, slice, toolTraces) {
    toolTraces = toolTraces || {};
    const agents = [];
    let i;
    for (i = 0; i < slice.length; i++) {
      if (isAgentMsg(slice[i]) && !slice[i]._streaming) agents.push(slice[i]);
    }
    const rawTraces = collectSliceTraces(userMsg, slice, toolTraces);
    const lastAgent = agents.length ? agents[agents.length - 1] : null;
    const lastKey = lastAgent && lastAgent.id ? String(lastAgent.id) : '';
    const lastHasTraces = !!(lastKey && toolTraces[lastKey] && toolTraces[lastKey].length);
    const addFinal = !!(lastAgent && msgHasText(lastAgent) && !lastHasTraces);
    if (tracesHaveIteration(rawTraces) && rawTraces.length) {
      return roundsFromIteratedTools(toolsFromTraceList(rawTraces), addFinal);
    }
    const rounds = [];
    const usedParents = Object.create(null);
    for (i = 0; i < agents.length; i++) {
      const msg = agents[i];
      const parentKey = msg.id ? String(msg.id) : '';
      const traces = parentKey && toolTraces[parentKey] ? toolTraces[parentKey] : [];
      if (parentKey) usedParents[parentKey] = true;
      const tools = toolsFromTraceList(traces);
      const isLast = i === agents.length - 1;
      if (!tools.length && !isLast) continue;
      const isFinal = isLast && tools.length === 0;
      if (isFinal && !msgHasText(msg)) continue;
      rounds.push(makeRound(tools, isFinal, rounds.length + 1));
    }
    const userKey = userMsg && userMsg.id ? String(userMsg.id) : '';
    if (userKey && toolTraces[userKey] && !usedParents[userKey]) {
      const extra = toolsFromTraceList(toolTraces[userKey]);
      if (extra.length) rounds.unshift(makeRound(extra, false, 1));
    }
    return finalizeRoundOrder(rounds);
  }

  function toolKey(tool) {
    if (tool && tool.toolCallId) return `id:${tool.toolCallId}`;
    return 'np:' + ((tool && tool.toolName) || '') + '|' + ((tool && (tool.preview || tool.target)) || '');
  }

  function flattenTools(rounds) {
    const out = [];
    for (let i = 0; i < rounds.length; i++) {
      const tools = rounds[i].tools || [];
      for (let j = 0; j < tools.length; j++) out.push(tools[j]);
    }
    return out;
  }

  function countWorkRounds(rounds) {
    let n = 0;
    if (!Array.isArray(rounds)) return 0;
    for (let i = 0; i < rounds.length; i++) {
      if (rounds[i] && !rounds[i].isFinal) n++;
    }
    return n;
  }

  function cloneRound(round) {
    return {
      iteration: normalizeIter(round && round.iteration) || 1,
      title: (round && round.title) || '',
      status: (round && round.status) || 'done',
      durationMs: round && typeof round.durationMs === 'number' ? round.durationMs : 0,
      isFinal: !!(round && round.isFinal),
      stopReason: (round && round.stopReason) || '',
      tools: round && Array.isArray(round.tools) ? round.tools.slice() : [],
    };
  }

  function refreshRoundMeta(round) {
    round.title = deriveRoundTitle(round.tools || [], !!round.isFinal, !!round.isFinal);
    round.status = roundStatusFromTools(round.tools || [], round.status || 'done');
  }

  function finalizeRoundOrder(rounds) {
    if (!Array.isArray(rounds)) return [];
    rounds.sort((a, b) => {
      if (a.isFinal && !b.isFinal) return 1;
      if (!a.isFinal && b.isFinal) return -1;
      const ia = typeof a.iteration === 'number' ? a.iteration : 0;
      const ib = typeof b.iteration === 'number' ? b.iteration : 0;
      return ia - ib;
    });
    const seenWork = Object.create(null);
    let collision = false;
    let hasHigh = false;
    for (let i = 0; i < rounds.length; i++) {
      const it = typeof rounds[i].iteration === 'number' ? rounds[i].iteration : 1;
      if (it > 1) hasHigh = true;
      if (rounds[i].isFinal) continue;
      if (seenWork[String(it)]) collision = true;
      seenWork[String(it)] = true;
    }
    if (!hasHigh || collision) {
      for (let j = 0; j < rounds.length; j++) rounds[j].iteration = j + 1;
    }
    return rounds;
  }

  function enrichTool(base, extra) {
    if (!base || !extra) return;
    if (toolStatus(extra.status) === 'failed') base.status = 'failed';
    if (extra.preview && extra.preview.length > String(base.preview || '').length) {
      base.preview = extra.preview;
      base.target = extra.target || base.target;
      base.intent = extra.intent || base.intent;
    }
    if (!base.iteration && extra.iteration) base.iteration = extra.iteration;
  }

  function lastWorkRound(list) {
    let found = null;
    for (let i = 0; i < list.length; i++) {
      if (!list[i].isFinal) found = list[i];
    }
    return found;
  }

  function insertWorkRound(list, byIter, round) {
    const it = round.iteration;
    if (it && byIter[it] && !byIter[it].isFinal) return byIter[it];
    if (it) byIter[it] = round;
    for (let i = 0; i < list.length; i++) {
      if (list[i].isFinal) {
        list.splice(i, 0, round);
        return round;
      }
    }
    list.push(round);
    return round;
  }

  function mergeRoundLists(primary, secondary) {
    if (!primary.length) return finalizeRoundOrder(secondary.slice().map(cloneRound));
    if (!secondary.length) return finalizeRoundOrder(primary.slice().map(cloneRound));
    const list = primary.map(cloneRound);
    const byIter = Object.create(null);
    const byId = Object.create(null);
    let i;
    let j;
    let tools;
    let t;
    let key;

    function indexRound(round) {
      if (typeof round.iteration === 'number' && round.iteration > 0 && !round.isFinal) {
        if (!byIter[round.iteration]) byIter[round.iteration] = round;
      }
      tools = round.tools || [];
      for (j = 0; j < tools.length; j++) byId[toolKey(tools[j])] = tools[j];
    }
    for (i = 0; i < list.length; i++) indexRound(list[i]);

    const unmatchedNoIter = [];
    for (i = 0; i < secondary.length; i++) {
      const sec = secondary[i];
      if (sec.isFinal) continue;
      tools = sec.tools || [];
      const secIter = normalizeIter(sec.iteration);
      for (j = 0; j < tools.length; j++) {
        t = tools[j];
        key = toolKey(t);
        if (byId[key]) {
          enrichTool(byId[key], t);
          continue;
        }
        const destIter = normalizeIter(t.iteration) || secIter;
        if (destIter && byIter[destIter]) {
          byIter[destIter].tools.push(t);
          byId[key] = t;
          continue;
        }
        if (destIter > 1) {
          const dest = insertWorkRound(list, byIter, makeRound([], false, destIter));
          dest.tools.push(t);
          byId[key] = t;
          indexRound(dest);
          continue;
        }
        unmatchedNoIter.push(t);
      }
    }

    if (unmatchedNoIter.length) {
      const workN = countWorkRounds(list);
      const lastWork = lastWorkRound(list);
      let primaryToolN = 0;
      for (i = 0; i < list.length; i++) primaryToolN += (list[i].tools || []).length;
      if (workN <= 1 && lastWork) {
        lastWork.tools = (lastWork.tools || []).concat(unmatchedNoIter);
      } else if (unmatchedNoIter.length >= Math.max(4, primaryToolN)) {
        let minIter = Infinity;
        for (i = 0; i < list.length; i++) {
          if (list[i].isFinal) continue;
          if (typeof list[i].iteration === 'number' && list[i].iteration < minIter) {
            minIter = list[i].iteration;
          }
        }
        const prefixIter = isFinite(minIter) && minIter > 1 ? minIter - 1 : 1;
        list.unshift(makeRound(unmatchedNoIter, false, prefixIter));
      } else if (lastWork) {
        lastWork.tools = (lastWork.tools || []).concat(unmatchedNoIter);
      } else {
        list.unshift(makeRound(unmatchedNoIter, false, 1));
      }
    }

    const secFinal = secondary.length && secondary[secondary.length - 1].isFinal;
    const baseFinal = list.length && list[list.length - 1].isFinal;
    if (secFinal && !baseFinal) {
      const lw = lastWorkRound(list);
      list.push(makeRound([], true, lw ? lw.iteration + 1 : list.length + 1));
    }
    for (i = 0; i < list.length; i++) refreshRoundMeta(list[i]);
    return finalizeRoundOrder(list);
  }

  function pickRicherRounds(structRounds, uiRounds) {
    const uiWork = countWorkRounds(uiRounds);
    const structWork = countWorkRounds(structRounds);
    if (tracesHaveIteration(flattenTools(uiRounds)) && uiWork >= structWork) {
      return mergeRoundLists(uiRounds, structRounds);
    }
    if (structWork > 1 && uiWork <= 1) {
      return mergeRoundLists(structRounds, uiRounds);
    }
    if (countTools(uiRounds) > countTools(structRounds)) {
      return mergeRoundLists(uiRounds, structRounds);
    }
    return mergeRoundLists(structRounds, uiRounds);
  }

  function hasCompletedReply(uiSlice, structSlice, rounds) {
    if (rounds && rounds.length && rounds[rounds.length - 1].isFinal) return true;
    let i;
    if (Array.isArray(uiSlice)) {
      for (i = 0; i < uiSlice.length; i++) {
        const m = uiSlice[i];
        if (!isAgentMsg(m) || m._streaming || assistantToolCalls(m).length) continue;
        if (msgHasText(m)) return true;
      }
    }
    if (Array.isArray(structSlice)) {
      for (i = 0; i < structSlice.length; i++) {
        const msg = structSlice[i];
        if (msg?.role === 'assistant' && !assistantToolCalls(msg).length && msgHasText(msg)) return true;
      }
    }
    return false;
  }

  function collectRealUiUsers(uiMessages) {
    const out = [];
    if (!Array.isArray(uiMessages)) return out;
    for (let i = 0; i < uiMessages.length; i++) {
      if (isRealUiUser(uiMessages[i])) out.push(uiMessages[i]);
    }
    return out;
  }

  function usersFromCheckpoints(entries) {
    const out = [];
    if (!Array.isArray(entries)) return out;
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      if (!e || !e.messageId) continue;
      out.push({
        role: 'user',
        id: String(e.messageId),
        content: e.preview || '',
        sentAt: typeof e.userMessageTime === 'number' ? e.userMessageTime : null,
      });
    }
    return out;
  }

  function usersFromStructured(structured) {
    const out = [];
    if (!Array.isArray(structured)) return out;
    for (let i = 0; i < structured.length; i++) {
      if (!isRealStructuredUser(structured[i])) continue;
      out.push(structured[i]);
    }
    return out;
  }

  function collectChapterUsers(uiMessages, checkpointEntries, structured) {
    const uiUsers = collectRealUiUsers(uiMessages);
    if (uiUsers.length) return uiUsers;
    const fromCp = usersFromCheckpoints(checkpointEntries);
    if (fromCp.length) return fromCp;
    return usersFromStructured(structured);
  }

  function checkpointByMessageId(entries, messageId) {
    if (!messageId || !Array.isArray(entries)) return null;
    for (let i = 0; i < entries.length; i++) {
      if (entries[i] && entries[i].messageId === messageId) return entries[i];
    }
    return null;
  }

  function normalizeForMatch(msg) {
    return stripSkillWall(extractText(msg && msg.content)).replace(/\s+/g, ' ').trim();
  }

  function alignStructuredUsers(structured, uiUsers) {
    // 中断时用户消息可能已落盘，但结构化记录缺少这一轮。先匹配原文，
    // 仅在相邻匹配点之间轮数相等时按位置补齐，防止借用下一轮回复。
    const rows = [];
    for (let i = 0; i < structured.length; i++) {
      if (isRealStructuredUser(structured[i])) rows.push({ index: i, text: normalizeForMatch(structured[i]) });
    }
    const result = uiUsers.map(() => -1);
    const texts = uiUsers.map(normalizeForMatch);
    let start = 0;
    let next = 0;
    for (let n = 0; n <= texts.length; n++) {
      let match = next;
      if (n === texts.length) match = rows.length;
      else {
        if (!texts[n]) continue;
        while (match < rows.length && rows[match].text !== texts[n]) match++;
        if (match === rows.length) continue;
        result[n] = rows[match].index;
      }
      if (match - next === n - start) {
        for (let k = start; k < n; k++) result[k] = rows[next + k - start].index;
      }
      next = match + 1;
      start = n + 1;
    }
    return result;
  }

  function sliceStructuredBetween(structured, startIdx, nextIdx) {
    if (startIdx < 0) return [];
    const start = startIdx + 1;
    const end = nextIdx >= 0 ? nextIdx : structured.length;
    if (end < start) return [];
    for (let i = start; i < end; i++) {
      if (isRealStructuredUser(structured[i])) return structured.slice(start, i);
    }
    return structured.slice(start, end);
  }

  function isWorkMsg(msg) {
    if (!msg) return false;
    if (msg.role === 'tool_trace') return true;
    return isAgentMsg(msg);
  }

  /** 章结束时刻只看模型/工具工作，不含回滚系统提示和下一句用户空闲等待。 */
  function lastSliceTs(slice, fallback) {
    if (!Array.isArray(slice)) return fallback;
    for (let i = slice.length - 1; i >= 0; i--) {
      if (!isWorkMsg(slice[i])) continue;
      const ts = msgTs(slice[i]);
      if (typeof ts === 'number') return ts;
    }
    return fallback;
  }

  function markersFor(messageId, markersByMessageId) {
    if (!markersByMessageId || !messageId) return [];
    return uniqueMarkers(markersByMessageId[messageId]);
  }

  /**
   * @param {object} input
   * @param {Array} [input.uiMessages]
   * @param {Array} [input.structured]
   * @param {object} [input.toolTraces]  parentId → [{ toolName, detail, status, toolCallId }]
   * @param {Array} [input.checkpointEntries]
   * @param {object} [input.currentPlan] 只填当前（最后）章
   * @param {boolean} [input.activeTurn] 当前会话是否仍有任务在运行
   * @param {object} [input.markersByMessageId]
   */
  function assemble(input) {
    input = input || {};
    const uiMessages = Array.isArray(input.uiMessages) ? input.uiMessages : [];
    const structured = Array.isArray(input.structured) ? input.structured : [];
    const uiUsers = collectChapterUsers(uiMessages, input.checkpointEntries, structured);
    const toolTraces = mergeTraceMaps(input.toolTraces, tracesFromUiMessages(uiMessages));
    const chapters = [];

    if (!uiUsers.length) {
      return { chapters };
    }

    const structIndexes = alignStructuredUsers(structured, uiUsers);

    for (let n = 0; n < uiUsers.length; n++) {
      const ui = uiUsers[n];
      const structIdx = structIndexes[n];
      const nextStructIdx = n + 1 < structIndexes.length ? structIndexes[n + 1] : -1;
      const structUser = structIdx >= 0 ? structured[structIdx] : null;
      const uiSlice = uiSliceAfterUser(uiMessages, ui);
      const isLast = n === uiUsers.length - 1;
      const gap = !isLast && uiMessages.includes(ui) && !uiSlice.some(isWorkMsg)
        && !toolTraces[ui.id]?.length && uiMessages.some(isAgentMsg);
      const structSlice = gap ? [] : sliceStructuredBetween(structured, structIdx, nextStructIdx);
      const rounds = pickRicherRounds(
        roundsFromAssistants(structSlice),
        roundsFromUiSlice(ui, uiSlice, toolTraces),
      );
      // A saved progress message can contain assistant text while its last tool
      // has no result. Such text alone does not establish completion on reconnect.
      const unfinished = (!isLast || input.activeTurn === false) &&
        rounds.some(r => r.tools?.some(tool => tool.status === 'running'));
      const complete = !unfinished && hasCompletedReply(uiSlice, structSlice, rounds);
      const isLastIncomplete = isLast && !complete && input.activeTurn !== false;
      const interrupted = unfinished || !complete && !isLastIncomplete
        && !['failed', 'paused', 'stopped'].includes(chapterStatusFromRounds(rounds, undefined, false));
      const messageId = (ui && ui.id) ? String(ui.id) : '';
      if (interrupted) {
        for (const r of rounds) {
          if (!r.tools?.some(tool => tool.status === 'running')) continue;
          r.status = 'interrupted';
          r.isFinal = false;
          for (const tool of r.tools) if (tool.status === 'running') tool.status = 'interrupted';
        }
      }
      const cp = checkpointByMessageId(input.checkpointEntries, messageId);
      let startTs = msgTs(ui);
      if (startTs == null && cp && typeof cp.userMessageTime === 'number') startTs = cp.userMessageTime;
      const endTs = lastSliceTs(uiSlice, lastSliceTs(structSlice, null));
      let preview = previewFromUser(ui || structUser);
      if (isBlankPreview(preview) && cp && cp.preview) preview = clamp(cp.preview, PREVIEW_MAX);
      chapters.push(buildChapter({
        messageId,
        preview,
        rounds,
        markers: markersFor(messageId, input.markersByMessageId),
        plan: input.currentPlan,
        isCurrent: isLast,
        isLastIncomplete,
        startTs,
        endTs,
        status: interrupted ? 'interrupted' : isLastIncomplete ? 'running' : undefined,
      }));
    }
    return { chapters };
  }

  function durationOf(start, end) {
    if (typeof start !== 'number') return 0;
    const finish = typeof end === 'number' ? end : start;
    return Math.max(0, finish - start);
  }

  function toolFromLiveRecord(rec) {
    const target = rec.target || rec.detail || '';
    const tool = {
      toolCallId: rec.toolCallId || '',
      toolName: rec.toolName || '',
      intent: inferToolIntent(rec.toolName || '', target),
      preview: clamp(rec.detail || rec.target || '', TOOL_PREVIEW_MAX),
      target,
      durationMs: durationOf(rec.callTs, rec.resultTs),
      status: toolStatus(rec.status),
    };
    const iteration = normalizeIter(rec.iteration);
    if (iteration) tool.iteration = iteration;
    return tool;
  }

  /**
   * 把面板当前活章的 roundRecords / toolRecords 封成一章。
   */
  function fromLive(input) {
    input = input || {};
    const toolsById = Object.create(null);
    const toolRecords = Array.isArray(input.toolRecords) ? input.toolRecords : [];
    for (let i = 0; i < toolRecords.length; i++) {
      const raw = toolRecords[i];
      if (raw && raw.toolCallId) toolsById[raw.toolCallId] = raw;
    }
    const roundRecords = Array.isArray(input.roundRecords) ? input.roundRecords : [];
    const rounds = [];
    for (let r = 0; r < roundRecords.length; r++) {
      const rec = roundRecords[r] || {};
      const tools = [];
      const ids = Array.isArray(rec.toolCallIds) ? rec.toolCallIds : [];
      for (let k = 0; k < ids.length; k++) {
        if (toolsById[ids[k]]) tools.push(toolFromLiveRecord(toolsById[ids[k]]));
      }
      const isLast = r === roundRecords.length - 1;
      const isFinal = !!rec.isFinal || (isLast && !tools.length);
      rounds.push({
        iteration: typeof rec.iteration === 'number' && rec.iteration > 0 ? rec.iteration : (r + 1),
        title: rec.activeTitle
          ? String(rec.activeTitle)
          : deriveRoundTitle(tools, isFinal, isFinal),
        status: rec.status === 'running'
          ? 'running'
          : roundStatusFromTools(tools, rec.status === 'done' ? 'done' : 'done'),
        durationMs: durationOf(rec.startTs, rec.endTs),
        startTs: typeof rec.startTs === 'number' ? rec.startTs : null,
        isFinal,
        stopReason: rec.stopReason ? String(rec.stopReason) : '',
        tools,
      });
    }
    return buildChapter({
      messageId: input.messageId || '',
      preview: input.preview || t('etl.noPreview'),
      rounds,
      markers: input.markers,
      plan: input.plan,
      isCurrent: true,
      status: input.status,
      startTs: input.startedAt,
      endTs: input.endedAt,
    });
  }

  return {
    assemble,
    fromLive,
    previewFromUser,
    stripSkillWall,
    inferToolIntent,
    STATUS_LABELS,
    MARKER_LABELS,
    WRITE_TOOLS,
    PREVIEW_MAX,
    countTools,
  };
})();

if (typeof window !== 'undefined') {
  window.EtlChronicle = EtlChronicle;
}
