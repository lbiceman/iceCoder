import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type Page } from 'playwright';
import { classicWindowSource } from './classic-window-source.ts';


const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PANEL_SOURCE = classicWindowSource(readFileSync(
  path.join(__dirname, '../../src/public/js/chat-execution-plan.ts'),
  'utf-8',
));
const CHRONICLE_SOURCE = classicWindowSource(readFileSync(
  path.join(__dirname, '../../src/public/js/etl-chronicle.ts'),
  'utf-8',
));
const BRIDGE_SOURCE = classicWindowSource(readFileSync(
  path.join(__dirname, '../../src/public/js/chat-execution-plan-bridge.ts'),
  'utf-8',
));
const FLOW_STORE_SOURCE = classicWindowSource(readFileSync(
  path.join(__dirname, '../../src/public/js/chat-execution-flow-store.ts'),
  'utf-8',
));
const CONFIG_SOURCE = classicWindowSource(readFileSync(
  path.join(__dirname, '../../src/public/js/config-page.ts'),
  'utf-8',
));
const CONFIG_CSS_SOURCE = readFileSync(
  path.join(__dirname, '../../src/public/css/config.css'),
  'utf-8',
);
const CHAT_PAGE_SOURCE = classicWindowSource(readFileSync(
  path.join(__dirname, '../../src/public/js/chat-page.ts'),
  'utf-8',
));
const CHAT_SHELL_DOCK_SOURCE = classicWindowSource(readFileSync(
  path.join(__dirname, '../../src/public/js/chat-shell-dock.ts'),
  'utf-8',
));
const CHAT_WS_STREAM_HANDLERS_SOURCE = classicWindowSource(readFileSync(
  path.join(__dirname, '../../src/public/js/chat-ws-stream-handlers.ts'),
  'utf-8',
));
const CHAT_WS_SESSION_HANDLERS_SOURCE = classicWindowSource(readFileSync(
  path.join(__dirname, '../../src/public/js/chat-ws-session-handlers.ts'),
  'utf-8',
));
const CHAT_WS_RESTORE_HANDLERS_SOURCE = classicWindowSource(readFileSync(
  path.join(__dirname, '../../src/public/js/chat-ws-restore-handlers.ts'),
  'utf-8',
));
const CHAT_WS_BG_TASK_HANDLERS_SOURCE = classicWindowSource(readFileSync(
  path.join(__dirname, '../../src/public/js/chat-ws-bg-task-handlers.ts'),
  'utf-8',
));
const APP_SOURCE = classicWindowSource(readFileSync(
  path.join(__dirname, '../../src/public/js/app.ts'),
  'utf-8',
));

let browser: Browser;
const openPages = new Set<Page>();

beforeAll(async () => {
  browser = await chromium.launch({ headless: true });
}, 30_000);

afterAll(async () => {
  await browser.close();
}, 30_000);

afterEach(async () => {
  await Promise.all([...openPages].map(async (page) => {
    try {
      if (!page.isClosed()) await page.close();
    } finally {
      openPages.delete(page);
    }
  }));
});

async function loadObserver(options: {
  showPanel?: boolean;
  mobile?: boolean;
  sessionId?: string | null;
} = {}): Promise<Page> {
  const page = await browser.newPage({ viewport: { width: 1200, height: 844 } });
  openPages.add(page);
  await page.setContent(
    `<html${options.mobile ? ' data-shell="mobile"' : ''}><body>` +
      '<nav id="top-nav"></nav><div id="app"><main id="page-container" class="page-container"></main></div>' +
      '<main id="settings-root"></main><div id="pet-canvas"></div></body></html>',
  );
  await page.evaluate(({ showPanel, sessionId }) => {
    const localValues: Record<string, string> = {};
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      value: {
        getItem: (key: string) => localValues[key] ?? null,
        setItem: (key: string, value: string) => { localValues[key] = String(value); },
        removeItem: (key: string) => { delete localValues[key]; },
        clear: () => { Object.keys(localValues).forEach((key) => delete localValues[key]); },
      },
    });
    (window as any).__localValues = localValues;
    const prefs: Record<string, unknown> = {
      showTransparencyPanel: showPanel,
      panelDefaultExpanded: true,
      panelWidth: 320,
    };
    const listeners: Array<() => void> = [];
    let activeSessionId = sessionId;
    const requests: Array<{
      url: string;
      resolve: (response: { ok: boolean; json: () => Promise<unknown> }) => void;
    }> = [];

    (window as any).__prefs = prefs;
    (window as any).__fetchRequests = requests;
    (window as any).__setSessionId = (value: string | null) => { activeSessionId = value; };
    (window as any).__resolveFetch = (index: number, body: unknown, ok = true) => {
      requests[index].resolve({ ok, json: () => Promise.resolve(body) });
    };
    (window as any).EtlPrefs = {
      get: () => ({ ...prefs }),
      getKey: (key: string) => prefs[key],
      set: (patch: Record<string, unknown>) => {
        Object.assign(prefs, patch);
        listeners.slice().forEach((listener) => listener());
        return Promise.resolve(true);
      },
      onChange: (listener: () => void) => {
        listeners.push(listener);
        return () => {
          const index = listeners.indexOf(listener);
          if (index >= 0) listeners.splice(index, 1);
        };
      },
      whenReady: () => Promise.resolve(),
    };
    (window as any).ChatSessionStore = {
      getActiveSessionId: () => activeSessionId,
      setActiveSessionId: (value: string | null) => { activeSessionId = value; },
    };
    (window as any).ChatPetBridge = { syncExecPlanFoot: () => {} };
    (window as any).AppShell = { getTheme: () => 'dark' };
    (window as any).AppRouter = { isSetupRequired: () => false };
    (window as any).fetch = (url: string) => {
      const href = String(url);
      // 只把 /plan 推进可控队列；/checkpoints、/config 等立即返回，避免占位导致下标错位。
      if (href.includes('/plan')) {
        return new Promise((resolve) => {
          requests.push({ url: href, resolve });
        });
      }
      const body = href.includes('/checkpoints')
        ? { entries: [], changedFiles: [] }
        : {};
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve(body),
      });
    };
  }, {
    showPanel: options.showPanel ?? true,
    sessionId: options.sessionId ?? 'integration-session',
  });
  await page.addScriptTag({ content: CHRONICLE_SOURCE });
  await page.addScriptTag({ content: PANEL_SOURCE });
  await page.addScriptTag({ content: FLOW_STORE_SOURCE });
  await page.addScriptTag({ content: BRIDGE_SOURCE });
  await page.evaluate(() => {
    (window as any).ChatExecutionPlan.setPageActive(true);
    (window as any).__chapterElapsed = () => {
      const el = document.querySelector('.etl-chapter-node.is-current .etl-chapter-clock')
        || document.querySelector('.etl-chapter-clock');
      return el ? el.textContent : null;
    };
  });
  return page;
}

async function loadChatPageObserver(): Promise<Page> {
  const page = await loadObserver();
  await page.evaluate(() => {
    const handlers: Record<string, (data: unknown) => void> = {};
    const messages: unknown[] = [];
    let processing = false;
    const noOpProxy = (overrides: Record<string, unknown>) => new Proxy(overrides, {
      get(target, property) {
        if (property in target) return target[property as string];
        return () => undefined;
      },
    });

    (window as any).__wsHandlers = handlers;
    (window as any).__emitWs = (type: string, data: unknown) => {
      if (!handlers[type]) throw new Error(`missing real WS handler: ${type}`);
      handlers[type](data);
    };
    (window as any).__petStepCalls = 0;
    (window as any).__uiToolCalls = 0;

    (window as any).ChatWebSocket = noOpProxy({
      on: (type: string, handler: (data: unknown) => void) => { handlers[type] = handler; },
      connect: () => {},
      isConnected: () => true,
      sendMessage: () => true,
      isProcessing: () => processing,
      setProcessing: (value: boolean) => { processing = value; },
      startSyncPolling: () => {},
      stopSyncPolling: () => {},
    });
    (window as any).ChatSession = noOpProxy({
      getMessages: () => messages,
      getStructuredMessages: () => [],
      getToolTraces: () => [],
      getActiveId: () => 'integration-session',
      getLastMessage: () => messages[messages.length - 1] || null,
      stripStatusTag: (value: string) => value || '',
      fetchServerMessages: (callback: (rows: unknown[], result: { ok: boolean }) => void) => {
        callback([], { ok: true });
      },
      fetchStructuredMessages: (callback: (rows: unknown[]) => void) => callback([]),
      separateToolTraces: (rows: unknown[]) => ({ messages: rows, toolTraces: [] }),
      applyServerChatSnapshot: () => {},
      initSession: () => {},
      loadLiveToolBatch: () => [],
      hasStreamingModelBubble: () => false,
      pushToolBatch: () => {},
    });
    (window as any).ChatUI = noOpProxy({
      init: () => {},
      renderMessagesOnly: () => {},
      setStreamingState: () => {},
      setComposerAction: () => {},
      isLiveToolRoundActive: () => false,
      appendToolAction: () => { (window as any).__uiToolCalls += 1; },
      promoteAssistantBubbleToThinking: () => {},
    });
    (window as any).ChatCommands = noOpProxy({
      init: () => null,
      handleKeydown: () => false,
      setRemoteMode: () => {},
      setAnchor: () => {},
      setInputAnchor: () => {},
    });
    (window as any).ChatFile = noOpProxy({
      init: () => {},
      getUploadedFiles: () => [],
      getPendingImages: () => [],
    });
    (window as any).ChatQR = noOpProxy({});
    (window as any).ChatPetBridge = noOpProxy({
      init: () => {},
      syncExecPlanFoot: () => {},
      isUserCheckpointActive: () => false,
      isModelDoneNoticeActive: () => false,
      applyHarnessStepToPet: () => { (window as any).__petStepCalls += 1; },
    });
    (window as any).SessionPet = {
      create: () => noOpProxy({
        isVisible: () => true,
      }),
    };
  });
  await page.addScriptTag({ content: CHAT_SHELL_DOCK_SOURCE });
  await page.addScriptTag({ content: CHAT_WS_STREAM_HANDLERS_SOURCE });
  await page.addScriptTag({ content: CHAT_WS_SESSION_HANDLERS_SOURCE });
  await page.addScriptTag({ content: CHAT_WS_RESTORE_HANDLERS_SOURCE });
  await page.addScriptTag({ content: CHAT_WS_BG_TASK_HANDLERS_SOURCE });
  await page.addScriptTag({ content: CHAT_PAGE_SOURCE });
  await page.evaluate(() => {
    (window as any).ChatPage.render(document.querySelector('#page-container'));
  });
  return page;
}

function makePlan(planId = 'integration-plan') {
  const now = Date.now() - 5000;
  return {
    planId,
    progress: 0,
    activeStepId: 'step-0',
    createdAt: now,
    updatedAt: now,
    steps: [{
      id: 'step-0',
      title: '执行集成验证',
      status: 'running',
      startedAt: now,
    }],
  };
}

describe('ETL 真实 Observer 链路', () => {
  it('ChatPage 真实会话切换通知 bridge 按新 activeSessionId 重同步并废弃旧响应', async () => {
    const page = await loadChatPageObserver();
    await page.evaluate(() => {
      (window as any).ChatExecutionPlanBridge.notifyConnected({
        features: { executionPlan: true },
      });
      (window as any).ChatSessionStore.setActiveSessionId('session-b');
      (window as any).ChatPage.onSessionSwitched('session-b', null);
    });

    expect(await page.evaluate(() => (
      (window as any).__fetchRequests
        .map((request: { url: string }) => request.url)
        .filter((url: string) => url.endsWith('/plan'))
    ))).toEqual([
      '/api/sessions/integration-session/plan',
      '/api/sessions/session-b/plan',
    ]);

    await page.evaluate(({ oldPlan, newPlan }) => {
      (window as any).__resolveFetch(1, { plan: newPlan });
      (window as any).__resolveFetch(0, { plan: oldPlan });
    }, {
      oldPlan: makePlan('stale-session-plan'),
      newPlan: makePlan('session-b-plan'),
    });
    await page.waitForFunction(() => (
      (window as any).ChatExecutionPlan.getPlan()?.planId === 'session-b-plan'
    ));

    expect(await page.evaluate(() => (
      (window as any).ChatExecutionPlan.getPlan()?.planId
    ))).toBe('session-b-plan');
  });

  it('connected capability=false 后注入计划事件仍不挂载', async () => {
    const page = await loadObserver();
    const result = await page.evaluate((plan) => {
      const bridge = (window as any).ChatExecutionPlanBridge;
      bridge.notifyConnected({ features: { executionPlan: false } });
      bridge.handleStep({ type: 'execution_plan_init', plan });
      return {
        enabled: bridge.isEnabled(),
        plan: (window as any).ChatExecutionPlan.getPlan(),
        panelCount: document.querySelectorAll('#exec-transparency-panel').length,
        petHidden: document.body.classList.contains('etl-pet-hidden-by-panel'),
      };
    }, makePlan('blocked-plan'));

    expect(result).toEqual({
      enabled: false,
      plan: null,
      panelCount: 0,
      petHidden: false,
    });
    await page.close();
  });

  it('REST 每次读取 active session，乱序响应只应用最新会话', async () => {
    const page = await loadObserver({ sessionId: 'session-a' });
    await page.evaluate(() => {
      (window as any).ChatExecutionPlanBridge.notifyConnected({
        features: { executionPlan: true },
      });
      (window as any).__setSessionId('session-b');
      (window as any).ChatExecutionPlanBridge.fetchAndApply();
    });
    expect(await page.evaluate(() => (
      (window as any).__fetchRequests.map((request: { url: string }) => request.url)
    ))).toEqual([
      '/api/sessions/session-a/plan',
      '/api/sessions/session-b/plan',
    ]);

    await page.evaluate(({ planA, planB }) => {
      (window as any).__resolveFetch(1, { plan: planB });
      (window as any).__resolveFetch(0, { plan: planA });
    }, {
      planA: makePlan('stale-plan-a'),
      planB: makePlan('current-plan-b'),
    });
    await page.waitForFunction(() => (
      (window as any).ChatExecutionPlan.getPlan()?.planId === 'current-plan-b'
    ));

    expect(await page.evaluate(() => (
      (window as any).ChatExecutionPlan.getPlan()?.planId
    ))).toBe('current-plan-b');
    await page.close();
  });

  it('execution_plan_init 计划保留 Footer 消费的时间字段', async () => {
    const page = await loadObserver();
    const result = await page.evaluate((plan) => {
      const bridge = (window as any).ChatExecutionPlanBridge;
      (window as any).ChatExecutionPlan.beginTurnTimer(10_000);
      bridge.notifyConnected({ features: { executionPlan: true } });
      bridge.handleStep({ type: 'execution_plan_init', plan });
      (window as any).ChatExecutionPlan.endTurnTimer(15_000);
      const projected = (window as any).ChatExecutionPlan.getPlan();
      return {
        createdAt: projected?.createdAt,
        updatedAt: projected?.updatedAt,
        planStartedAt: projected?.startedAt,
        planEndedAt: projected?.endedAt,
        footerTime: (window as any).__chapterElapsed(),
        hasLegacyTimeline: !!document.querySelector('.etl-tl-total, #etl-timeline'),
      };
    }, {
      ...makePlan('timed-graph-plan'),
      progress: 100,
      activeStepId: null,
      createdAt: 10_000,
      updatedAt: 15_000,
      startedAt: 10_000,
      endedAt: 15_000,
      steps: [{
        id: 'step-0',
        title: '已完成图节点',
        status: 'done',
        startedAt: 10_000,
        endedAt: 15_000,
      }],
    });

    expect(result).toEqual({
      createdAt: 10_000,
      updatedAt: 15_000,
      planStartedAt: 10_000,
      planEndedAt: 15_000,
      footerTime: '5秒',
      hasLegacyTimeline: false,
    });
  });

  it('关闭期间经 bridge 消费 patch，重开后恢复最新完成态', async () => {
    const page = await loadObserver();
    const result = await page.evaluate((plan) => {
      const bridge = (window as any).ChatExecutionPlanBridge;
      bridge.notifyConnected({ features: { executionPlan: true } });
      bridge.handleStep({ type: 'execution_plan_init', plan });
      (window as any).EtlPrefs.set({ showTransparencyPanel: false });
      const hiddenCount = document.querySelectorAll('#exec-transparency-panel').length;
      bridge.handleStep({
        type: 'execution_plan_update',
        planId: plan.planId,
        patch: {
          stepPatches: [{
            id: 'step-0',
            status: 'done',
            endedAt: plan.createdAt + 5000,
          }],
          activeStepId: null,
          progress: 100,
          updatedAt: plan.createdAt + 5000,
        },
      });
      const hiddenProgress = (window as any).ChatExecutionPlan.getPlan()?.progress;
      (window as any).EtlPrefs.set({ showTransparencyPanel: true });
      return {
        hiddenCount,
        hiddenProgress,
        restoredCount: document.querySelectorAll('#exec-transparency-panel').length,
        restoredStatus: document.querySelector('#etl-current-step .etl-cs-status')?.textContent,
        open: document.body.classList.contains('etl-panel-open'),
      };
    }, makePlan());

    expect(result).toEqual({
      hiddenCount: 0,
      hiddenProgress: 100,
      restoredCount: 1,
      restoredStatus: '✅ 已完成 · 用时 00:05',
      open: true,
    });
    await page.close();
  });

  it('真实顺序保留完成态，并按 toolCallId 处理并发工具', async () => {
    const page = await loadObserver();
    const result = await page.evaluate((plan) => {
      const bridge = (window as any).ChatExecutionPlanBridge;
      bridge.notifyConnected({ features: { executionPlan: true } });
      bridge.handleStep({ type: 'execution_plan_init', plan });
      bridge.handleStep({
        type: 'tool_call',
        toolCallId: 'call-a',
        toolName: 'read_file',
        ts: plan.createdAt + 1000,
      });
      bridge.handleStep({
        type: 'tool_call',
        toolCallId: 'call-b',
        toolName: 'run_command',
        ts: plan.createdAt + 2000,
      });
      bridge.handleStep({
        type: 'tool_result',
        toolCallId: 'call-a',
        toolName: 'read_file',
        status: 'done',
        ts: plan.createdAt + 3000,
      });
      bridge.handleStep({
        type: 'execution_plan_update',
        planId: plan.planId,
        patch: {
          stepPatches: [{ id: 'step-0', status: 'done', endedAt: plan.createdAt + 5000 }],
          activeStepId: null,
          progress: 100,
          updatedAt: plan.createdAt + 5000,
        },
      });
      const tool = (id: string) => {
        const node = document.querySelector(`[data-tool-call-id="${id}"]`) as HTMLElement;
        return { status: node?.dataset.status, resultTs: node?.dataset.resultTs };
      };
      return {
        progress: (window as any).ChatExecutionPlan.getPlan()?.progress,
        status: document.querySelector('#etl-current-step .etl-cs-status')?.textContent,
        hasLegacySupervisor: !!document.querySelector('.etl-tl-node--supervisor'),
        roundTools: document.querySelectorAll('.etl-round-tool').length,
        toolCount: document.querySelector('.etl-foot-tool b')?.textContent,
        a: tool('call-a'),
        b: tool('call-b'),
      };
    }, makePlan());

    expect(result.progress).toBe(100);
    expect(result.status).toBe('✅ 已完成 · 用时 00:05');
    expect(result.hasLegacySupervisor).toBe(false);
    expect(result.roundTools).toBe(2);
    expect(result.toolCount).toBe('2');
    expect(result.a.status).toBe('done');
    expect(result.a.resultTs).toBeTruthy();
    expect(result.b).toEqual({ status: 'running', resultTs: undefined });
    await page.close();
  });

  it('真实 AppRouter 跨页隐藏后恢复同一计划', async () => {
    const page = await loadObserver();
    await page.evaluate(() => {
      window.location.hash = '#/chat';
      (window as any).ChatSessionSidebar = { create: () => {} };
      (window as any).ChatPage = { render: () => {}, onActivate: () => {} };
      (window as any).SettingsPage = {
        render: () => {},
        onActivate: () => {},
        onDeactivate: () => {},
      };
      (window as any).matchMedia = () => ({
        matches: false,
        addEventListener: () => {},
        removeEventListener: () => {},
      });
    });
    await page.addScriptTag({ content: APP_SOURCE });
    const result = await page.evaluate((plan) => {
      const bridge = (window as any).ChatExecutionPlanBridge;
      const panel = (window as any).ChatExecutionPlan;
      bridge.notifyConnected({ features: { executionPlan: true } });
      bridge.handleStep({ type: 'execution_plan_init', plan });
      (window as any).AppRouter.navigate('settings');
      const away = {
        page: document.body.dataset.page,
        open: document.body.classList.contains('etl-panel-open'),
        petHidden: document.body.classList.contains('etl-pet-hidden-by-panel'),
        planId: panel.getPlan()?.planId,
      };
      (window as any).AppRouter.navigate('chat');
      return {
        away,
        returned: {
          page: document.body.dataset.page,
          open: document.body.classList.contains('etl-panel-open'),
          planId: panel.getPlan()?.planId,
        },
      };
    }, makePlan());

    expect(result).toEqual({
      away: {
        page: 'settings',
        open: false,
        petHidden: false,
        planId: 'integration-plan',
      },
      returned: {
        page: 'chat',
        open: true,
        planId: 'integration-plan',
      },
    });
    await page.close();
  });

  it('设置页接收晚到 capability，且不再提供面板宽度', async () => {
    const page = await loadObserver({ mobile: true });
    await page.addScriptTag({ content: CONFIG_SOURCE });
    await page.addStyleTag({ content: CONFIG_CSS_SOURCE });
    const result = await page.evaluate(() => {
      (window as any).SettingsPage.render(document.querySelector('#settings-root'));
      const input = document.querySelector('#etl-show-panel') as HTMLInputElement;
      const initiallyDisabled = input.disabled;
      (window as any).ChatExecutionPlanBridge.notifyConnected({
        features: { executionPlan: true },
      });
      return {
        initiallyDisabled,
        enabledAfterConnected: !input.disabled,
        capabilityBadge: document.querySelector('#settings-etl-capability-badge'),
        widthRow: document.querySelector('#etl-panel-width-row'),
      };
    });

    expect(result).toEqual({
      initiallyDisabled: false,
      enabledAfterConnected: true,
      capabilityBadge: null,
      widthRow: null,
    });
    await page.close();
  });

  it('设置页主开关关闭时禁用子项，能力状态不再锁设置', async () => {
    const page = await loadObserver({ showPanel: true });
    await page.addScriptTag({ content: CONFIG_SOURCE });
    const result = await page.evaluate(() => {
      (window as any).SettingsPage.render(document.querySelector('#settings-root'));
      const allChildrenDisabled = () => [...document.querySelectorAll(
        '#settings-etl-subgroup input, #settings-etl-subgroup select',
      )].every((node) => (node as HTMLInputElement | HTMLSelectElement).disabled);
      const allChildrenEnabled = () => [...document.querySelectorAll(
        '#settings-etl-subgroup input, #settings-etl-subgroup select',
      )].every((node) => !(node as HTMLInputElement | HTMLSelectElement).disabled);
      const main = document.querySelector('#etl-show-panel') as HTMLInputElement;

      const initial = { mainDisabled: main.disabled, childrenDisabled: allChildrenDisabled() };
      (window as any).ChatExecutionPlanBridge.notifyConnected({
        features: { executionPlan: false },
      });
      const capabilityOff = {
        badge: document.querySelector('#settings-etl-capability-badge'),
        mainDisabled: main.disabled,
        childrenDisabled: allChildrenDisabled(),
      };
      (window as any).EtlPrefs.set({ showTransparencyPanel: false });
      const mainOff = {
        mainEnabled: !main.disabled,
        childrenDisabled: allChildrenDisabled(),
      };
      (window as any).EtlPrefs.set({ showTransparencyPanel: true });
      const mainOn = {
        mainEnabled: !main.disabled,
        childrenEnabled: allChildrenEnabled(),
      };
      return { initial, capabilityOff, mainOff, mainOn };
    });

    expect(result).toEqual({
      initial: { mainDisabled: false, childrenDisabled: false },
      capabilityOff: { badge: null, mainDisabled: false, childrenDisabled: false },
      mainOff: { mainEnabled: true, childrenDisabled: true },
      mainOn: { mainEnabled: true, childrenEnabled: true },
    });
  });

  it('工作台无 Tab，检查点与执行流同屏', async () => {
    const desktop = await loadObserver();
    const desktopResult = await desktop.evaluate((plan) => {
      const bridge = (window as any).ChatExecutionPlanBridge;
      bridge.notifyConnected({ features: { executionPlan: true } });
      bridge.handleStep({ type: 'execution_plan_init', plan });
      return {
        tabs: document.querySelectorAll('.etl-tab').length,
        chapters: !!document.querySelector('#etl-chapter-timeline'),
        flow: !!document.querySelector('#etl-panel-flow'),
        filesFoot: !!document.querySelector('#etl-foot-files'),
        clock: !!document.querySelector('#etl-wb-clock'),
        nodeCount: !!document.querySelector('#etl-chapter-node-count'),
        wbStatus: !!document.querySelector('#etl-wb-status'),
        snapshotHint: !!document.querySelector('.etl-snapshot-hint'),
      };
    }, makePlan('desktop-tabs'));
    expect(desktopResult).toEqual({
      tabs: 0,
      chapters: true,
      flow: true,
      filesFoot: true,
      clock: false,
      nodeCount: true,
      wbStatus: false,
      snapshotHint: false,
    });

    const mobile = await loadObserver({ mobile: true });
    const mobileResult = await mobile.evaluate((plan) => {
      const bridge = (window as any).ChatExecutionPlanBridge;
      bridge.notifyConnected({ features: { executionPlan: true } });
      bridge.handleStep({ type: 'execution_plan_init', plan });
      return {
        tabs: document.querySelectorAll('.etl-tab').length,
        chapters: !!document.querySelector('#etl-chapter-timeline'),
        flow: !!document.querySelector('#etl-panel-flow'),
      };
    }, makePlan('mobile-tabs'));
    expect(mobileResult).toEqual({ tabs: 0, chapters: true, flow: true });
  });

  it('真实 panel render 异常被隔离，bridge 后续事件仍更新并恢复 UI', async () => {
    const page = await loadObserver();
    const result = await page.evaluate((plan) => {
      const bridge = (window as any).ChatExecutionPlanBridge;
      bridge.notifyConnected({ features: { executionPlan: true } });
      bridge.handleStep({ type: 'execution_plan_init', plan });
      const current = document.querySelector('#etl-current-step') as HTMLElement;
      Object.defineProperty(current, 'innerHTML', {
        configurable: true,
        set() { throw new Error('integration render injection'); },
      });

      let escaped = false;
      try {
        bridge.handleStep({
          type: 'execution_plan_update',
          planId: plan.planId,
          patch: { progress: 20, updatedAt: plan.updatedAt + 1000 },
        });
      } catch {
        escaped = true;
      }
      const afterFailureCount = document.querySelectorAll('#exec-transparency-panel').length;
      bridge.handleStep({
        type: 'execution_plan_update',
        planId: plan.planId,
        patch: { progress: 30, updatedAt: plan.updatedAt + 2000 },
      });
      return {
        escaped,
        afterFailureCount,
        recoveredCount: document.querySelectorAll('#exec-transparency-panel').length,
        open: document.body.classList.contains('etl-panel-open'),
        progress: (window as any).ChatExecutionPlan.getPlan()?.progress,
      };
    }, makePlan());

    expect(result).toEqual({
      escaped: false,
      afterFailureCount: 0,
      recoveredCount: 1,
      open: true,
      progress: 30,
    });
    await page.close();
  });

  it('真实 ChatPage WS wiring 在 ETL 异常后继续分发 Panel、Pet 与 UI', async () => {
    const page = await loadChatPageObserver();
    const result = await page.evaluate((plan) => {
      const emit = (window as any).__emitWs;
      emit('connected', { features: { executionPlan: true } });
      emit('step', { step: { type: 'execution_plan_init', plan } });

      const current = document.querySelector('#etl-current-step') as HTMLElement;
      Object.defineProperty(current, 'innerHTML', {
        configurable: true,
        set() { throw new Error('real WS render injection'); },
      });
      emit('step', {
        step: {
          type: 'execution_plan_update',
          planId: plan.planId,
          patch: { progress: 20, updatedAt: plan.updatedAt + 1000 },
        },
      });
      const afterFailureCount = document.querySelectorAll('#exec-transparency-panel').length;

      emit('step', {
        step: {
          type: 'tool_call',
          toolCallId: 'ws-tool',
          toolName: 'read_file',
          toolArgs: { path: 'src/public/js/chat-page.ts' },
          ts: plan.createdAt + 1500,
        },
      });
      emit('step', {
        step: {
          type: 'execution_plan_update',
          planId: plan.planId,
          patch: { progress: 30, updatedAt: plan.updatedAt + 2000 },
        },
      });

      return {
        registeredConnected: typeof (window as any).__wsHandlers.connected === 'function',
        registeredStep: typeof (window as any).__wsHandlers.step === 'function',
        enabled: (window as any).ChatExecutionPlanBridge.isEnabled(),
        afterFailureCount,
        recoveredCount: document.querySelectorAll('#exec-transparency-panel').length,
        progress: (window as any).ChatExecutionPlan.getPlan()?.progress,
        toolCount: document.querySelector('.etl-foot-tool b')?.textContent,
        uiToolCalls: (window as any).__uiToolCalls,
        petStepCalls: (window as any).__petStepCalls,
      };
    }, makePlan('real-chat-page-plan'));

    expect(result).toEqual({
      registeredConnected: true,
      registeredStep: true,
      enabled: true,
      afterFailureCount: 0,
      recoveredCount: 1,
      progress: 30,
      toolCount: '1',
      uiToolCalls: 1,
      petStepCalls: 4,
    });
    await page.close();
  });

  it('发送下一条用户提示词时封存上一章，新一轮出现在下方', async () => {
    const page = await loadChatPageObserver();
    const result = await page.evaluate(() => {
      const emit = (window as any).__emitWs;
      emit('connected', { features: { executionPlan: true } });
      emit('step', {
        step: {
          type: 'tool_call',
          iteration: 1,
          toolCallId: 'previous-turn-tool',
          toolName: 'read_file',
          toolArgs: { path: 'src/previous.ts' },
        },
      });
      const before = {
        rounds: document.querySelectorAll('#etl-round-timeline .etl-round-node').length,
        chapters: document.querySelectorAll('.etl-chapter-node').length,
        footer: document.querySelector('.etl-foot-tool b')?.textContent,
      };

      const input = document.querySelector('#chat-input') as HTMLTextAreaElement;
      input.value = '开始下一轮任务';
      Date.now = () => 100_000;
      (document.querySelector('#btn-send') as HTMLButtonElement).click();
      const afterSend = {
        liveRounds: document.querySelectorAll('#etl-round-timeline .etl-round-node').length,
        chapters: document.querySelectorAll('.etl-chapter-node').length,
        footer: document.querySelector('.etl-foot-tool b')?.textContent,
        chapterEmpty: document.querySelector('.etl-chapter-empty')?.classList.contains('hidden'),
      };

      emit('step', {
        step: {
          type: 'tool_call',
          iteration: 1,
          toolCallId: 'current-turn-tool',
          toolName: 'glob',
          toolArgs: { pattern: 'src/**/*.ts' },
        },
      });
      Date.now = () => 105_000;
      emit('status', { status: 'idle' });
      const titles = Array.from(document.querySelectorAll('.etl-chapter-title')).map((el) => el.textContent);
      const nodes = Array.from(document.querySelectorAll('.etl-chapter-node'));
      return {
        before,
        afterSend,
        currentRoundText: document.querySelector('#etl-round-timeline .etl-round-node')?.textContent,
        elapsed: (window as any).__chapterElapsed(),
        titles,
        chaptersAfter: nodes.length,
        previousCollapsed: nodes[0] ? !nodes[0].classList.contains('is-selected') : false,
        currentExpanded: !!document.querySelector('.etl-chapter-node.is-current.is-selected'),
        parkedNodes: document.querySelectorAll('#etl-panel-flow #etl-round-timeline .etl-round-node').length,
        restoreInFlow: !!document.querySelector('#etl-panel-flow .etl-snapshot-restore-btn'),
        prefixHint: document.querySelector('#etl-round-prefix-hint')?.textContent || '',
      };
    });

    expect(result.before).toEqual({ rounds: 1, chapters: 1, footer: '1' });
    expect(result.afterSend.chapters).toBeGreaterThanOrEqual(2);
    expect(result.afterSend.liveRounds).toBe(0);
    expect(result.afterSend.footer).toBe('1');
    expect(result.afterSend.chapterEmpty).toBe(true);
    expect(result.currentRoundText).toMatch(/查找/);
    expect(result.currentRoundText).toContain('src/**/*.ts');
    expect(result.currentRoundText).not.toContain('previous.ts');
    expect(result.elapsed).toBe('5秒');
    expect(result.chaptersAfter).toBeGreaterThanOrEqual(2);
    expect(result.previousCollapsed).toBe(true);
    expect(result.currentExpanded).toBe(true);
    expect(result.parkedNodes).toBeGreaterThanOrEqual(1);
    expect(result.restoreInFlow).toBe(false);
    expect(result.prefixHint).not.toContain('未载入本面板');
    await page.close();
  });

  it('还原 runningTurn 时跳过 execution_plan_clear 并从 startedAt 走检查点计时', async () => {
    const page = await loadChatPageObserver();
    const result = await page.evaluate(() => {
      const emit = (window as any).__emitWs;
      const startedAt = Date.now() - 90_000;
      emit('connected', {
        features: { executionPlan: true },
        sessionId: 'integration-session',
        activeSessionId: 'integration-session',
        runningTurn: {
          isProcessing: true,
          startedAt,
          iteration: 2,
          streamingText: '',
          streamingReasoningText: '',
          toolTimeline: [],
          petState: 'running',
          petBubble: '',
          petStatusText: '',
          lastInputTokens: 0,
          lastOutputTokens: 0,
          lastEffectiveUsed: 0,
          contextWindow: 0,
          planEvents: [
            { type: 'execution_plan_clear' },
            {
              type: 'execution_plan_init',
              plan: {
                planId: 'rt-restore-plan',
                progress: 50,
                activeStepId: 'step-0',
                createdAt: startedAt,
                steps: [{
                  id: 'step-0',
                  title: '继续施工',
                  status: 'running',
                  startedAt,
                }],
              },
            },
          ],
        },
      });
      return (window as any).__chapterElapsed();
    });
    expect(result).toBe('1分30秒');
    await page.close();
  });

  it.each([
    ['paused','operation_pending','paused'],
    ['completed_unverified','verification_failed','failed'],
    ['completed_unverified','verification_plan_unavailable','unverified'],
    ['completed','verification_passed','done'],
  ])('最终回合按实际验收结果显示状态 %s %s', async (completionStatus,completionReason,visual) => {
    const page = await loadChatPageObserver();
    const badge = await page.evaluate(({completionStatus,completionReason})=>{
      const emit = (window as any).__emitWs;
      emit('connected',{features:{executionPlan:true}});
      (document.querySelector('#chat-input') as HTMLTextAreaElement).value='检查修改';
      (document.querySelector('#btn-send') as HTMLButtonElement).click();
      emit('step',{step:{type:'thinking',iteration:1}});
      emit('step',{step:{type:'final',iteration:1,stopReason:'model_done',completionStatus,completionReason}});
      return document.querySelector('#etl-round-timeline .etl-round-node .etl-round-badge')?.className;
    },{completionStatus,completionReason});
    expect(badge).toContain('status-'+visual);
  });

  it('执行流按模型轮次纵向展示动作、耗时与结构化原因且不泄露 thinking 正文', async () => {
    const page = await loadChatPageObserver();
    const result = await page.evaluate((basePlan) => {
      const emit = (window as any).__emitWs;
      Date.now = () => 100_000;
      emit('connected', { features: { executionPlan: true } });
      const input = document.querySelector('#chat-input') as HTMLTextAreaElement;
      input.value = '实现轮次时间轴';
      (document.querySelector('#btn-send') as HTMLButtonElement).click();

      Date.now = () => 100_500;
      emit('step', {
        step: {
          type: 'execution_plan_init',
          plan: { ...basePlan, goal: '实现轮次时间轴', intent: 'edit' },
        },
      });
      Date.now = () => 101_000;
      emit('step', {
        step: {
          type: 'thinking',
          iteration: 1,
          content: 'SECRET_CHAIN_OF_THOUGHT',
        },
      });
      Date.now = () => 102_000;
      emit('step', {
        step: {
          type: 'tool_call',
          iteration: 1,
          toolCallId: 'round-1-command',
          toolName: 'run_command',
          toolArgs: { command: 'npm test' },
        },
      });
      Date.now = () => 103_000;
      emit('step', {
        step: {
          type: 'tool_result',
          iteration: 1,
          toolCallId: 'round-1-command',
          toolName: 'run_command',
          toolSuccess: false,
        },
      });
      Date.now = () => 104_000;
      emit('step', { step: { type: 'context_usage', iteration: 1 } });

      Date.now = () => 105_000;
      emit('step', {
        step: {
          type: 'thinking',
          iteration: 2,
          content: 'ANOTHER_PRIVATE_REASONING',
        },
      });
      Date.now = () => 106_000;
      emit('step', {
        step: {
          type: 'tool_call',
          iteration: 2,
          toolCallId: 'round-2-read',
          toolName: 'read_file',
          toolArgs: { path: 'src/retry.ts' },
        },
      });
      Date.now = () => 107_000;
      emit('step', {
        step: {
          type: 'tool_result',
          iteration: 2,
          toolCallId: 'round-2-read',
          toolName: 'read_file',
          toolSuccess: true,
        },
      });
      Date.now = () => 108_000;
      emit('step', {
        step: { type: 'thinking', iteration: 3, content: 'THIRD_ROUND_REASONING' },
      });
      Date.now = () => 109_000;
      emit('step', { step: { type: 'final', iteration: 3, stopReason: 'model_done' } });

      const nodes = [...document.querySelectorAll('#etl-round-timeline .etl-round-node')];
      const lastNode = nodes[nodes.length - 1] as HTMLElement | undefined;
      lastNode?.querySelector('.etl-round-row')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      const panelText = document.querySelector('#exec-transparency-panel')?.textContent || '';
      return {
        overview: document.querySelector('#etl-task-overview')?.textContent,
        iterations: nodes.map((node) => (node as HTMLElement).dataset.iteration),
        durations: nodes.map((node) => node.querySelector('.etl-round-duration')?.textContent),
        roundTexts: nodes.map((node) => node.textContent),
        finalMarker: lastNode?.querySelector('.etl-round-marker')?.textContent,
        finalComplete: lastNode?.querySelector('.etl-round-complete')?.textContent,
        finalRoundText: lastNode?.textContent || '',
        footerLabel: document.querySelector('.etl-foot-token')?.textContent,
        leakedThinking: panelText.includes('SECRET_CHAIN_OF_THOUGHT')
          || panelText.includes('ANOTHER_PRIVATE_REASONING')
          || panelText.includes('THIRD_ROUND_REASONING'),
      };
    }, makePlan('round-timeline-plan'));

    expect(result.overview).toContain('实现轮次时间轴');
    expect(result.overview).toContain('意图：实现');
    expect(result.iterations).toEqual(['1', '2', '3']);
    expect(result.durations).toEqual(['4.0s', '3.0s', '2.0s']);
    expect(result.roundTexts[0]).toMatch(/npm test|运行命令|run_command|Run Command/i);
    expect(result.roundTexts[1]).toMatch(/read_file|Read File|读取/i);
    expect(result.finalMarker).toBe('3');
    expect(result.finalComplete).toBe('✅ 模型已完成本次任务');
    expect(result.finalRoundText).toContain('本轮结果');
    expect(result.footerLabel).toContain('上下文');
    expect(result.leakedThinking).toBe(false);
    await page.close();
  });

  it('增量追加执行流轮次时会裁剪超出可见窗口的旧节点', async () => {
    const page = await loadChatPageObserver();
    const result = await page.evaluate((basePlan) => {
      const emit = (window as any).__emitWs;
      let now = 100_000;
      Date.now = () => now;
      emit('connected', { features: { executionPlan: true } });
      const input = document.querySelector('#chat-input') as HTMLTextAreaElement;
      input.value = '多轮执行流裁剪';
      (document.querySelector('#btn-send') as HTMLButtonElement).click();

      now = 100_500;
      emit('step', {
        step: {
          type: 'execution_plan_init',
          plan: { ...basePlan, goal: '多轮执行流裁剪', intent: 'edit' },
        },
      });

      for (let iteration = 1; iteration <= 25; iteration += 1) {
        now += 1_000;
        emit('step', {
          step: {
            type: 'tool_call',
            iteration,
            toolCallId: `round-${iteration}-read`,
            toolName: 'read_file',
            toolArgs: { path: `src/file-${iteration}.ts` },
          },
        });
        now += 500;
        emit('step', {
          step: {
            type: 'tool_result',
            iteration,
            toolCallId: `round-${iteration}-read`,
            toolName: 'read_file',
            toolSuccess: true,
          },
        });
      }

      const nodes = [...document.querySelectorAll('#etl-round-timeline .etl-round-node')];
      const loadMore = document.querySelector('#etl-round-load-more') as HTMLButtonElement | null;
      return {
        iterations: nodes.map((node) => (node as HTMLElement).dataset.iteration),
        nodeCount: nodes.length,
        loadMoreHidden: loadMore?.classList.contains('hidden') ?? true,
        loadMoreText: loadMore?.textContent || '',
      };
    }, makePlan('round-prune-plan'));

    expect(result.nodeCount).toBe(20);
    expect(result.iterations).toEqual([
      '6', '7', '8', '9', '10', '11', '12', '13', '14', '15',
      '16', '17', '18', '19', '20', '21', '22', '23', '24', '25',
    ]);
    expect(result.loadMoreHidden).toBe(false);
    expect(result.loadMoreText).toContain('(5)');

    const afterLoadMore = await page.evaluate(() => {
      const loadMore = document.querySelector('#etl-round-load-more') as HTMLButtonElement;
      loadMore.click();
      const nodes = [...document.querySelectorAll('#etl-round-timeline .etl-round-node')];
      return {
        iterations: nodes.map((node) => (node as HTMLElement).dataset.iteration),
        nodeCount: nodes.length,
        loadMoreHidden: loadMore.classList.contains('hidden'),
      };
    });

    expect(afterLoadMore.nodeCount).toBe(25);
    expect(afterLoadMore.iterations).toEqual([
      '1', '2', '3', '4', '5', '6', '7', '8', '9', '10',
      '11', '12', '13', '14', '15', '16', '17', '18', '19', '20',
      '21', '22', '23', '24', '25',
    ]);
    expect(afterLoadMore.loadMoreHidden).toBe(true);
    await page.close();
  });

  it('每个 session 仅持久化最近一次执行流并在切换会话时恢复', async () => {
    const page = await loadObserver({ sessionId: 'session-a' });
    const planA = makePlan('persist-plan-a');
    await page.evaluate((plan) => {
      const bridge = (window as any).ChatExecutionPlanBridge;
      bridge.notifyConnected({ features: { executionPlan: true } });
      bridge.handleStep({ type: 'execution_plan_init', plan });
      (window as any).ChatExecutionPlan.applyToolActivity({
        type: 'tool_call',
        iteration: 1,
        toolCallId: 'persist-tool-a',
        toolName: 'read_file',
        toolArgs: { path: 'src/a.ts' },
      });
    }, planA);

    await page.waitForTimeout(350);

    const storedA = await page.evaluate(() => {
      const raw = (window as any).__localValues['ice-etl-flow:session-a'];
      return raw ? JSON.parse(raw) : null;
    });
    expect(storedA).toBeTruthy();
    expect(Array.isArray(storedA)).toBe(true);
    expect(storedA).toHaveLength(1);
    expect(storedA[0].planId).toBe('persist-plan-a');
    expect(storedA[0].panel.toolRecords[0].toolName).toBe('read_file');

    await page.evaluate(() => {
      (window as any).ChatExecutionPlanBridge.flushOutgoingSession('session-a');
      (window as any).__setSessionId('session-b');
      (window as any).ChatExecutionPlanBridge.notifySessionSwitched();
    });

    await page.evaluate((plan) => {
      const bridge = (window as any).ChatExecutionPlanBridge;
      bridge.handleStep({ type: 'execution_plan_init', plan });
      (window as any).ChatExecutionPlan.applyToolActivity({
        type: 'tool_call',
        iteration: 1,
        toolCallId: 'persist-tool-b',
        toolName: 'glob',
        toolArgs: { pattern: '**/*' },
      });
    }, makePlan('persist-plan-b'));

    await page.waitForTimeout(350);

    const storedB = await page.evaluate(() => {
      const raw = (window as any).__localValues['ice-etl-flow:session-b'];
      return raw ? JSON.parse(raw) : null;
    });
    expect(storedB?.[0]?.panel?.toolRecords?.[0]?.toolName).toBe('glob');

    await page.evaluate(() => {
      (window as any).__setSessionId('session-a');
      (window as any).ChatExecutionPlanBridge.notifySessionSwitched();
    });

    const pendingIndex = await page.evaluate(() => (window as any).__fetchRequests.length - 1);
    await page.evaluate((index: number) => {
      (window as any).__resolveFetch(index, { plan: null });
    }, pendingIndex);

    await page.waitForFunction(() => {
      const snap = (window as any).ChatExecutionPlan.getFlowSnapshot();
      return snap?.toolRecords?.[0]?.toolName === 'read_file';
    });

    const restored = await page.evaluate(() => {
      const panel = (window as any).ChatExecutionPlan;
      const snap = panel.getFlowSnapshot();
      return {
        planId: panel.getPlan()?.planId,
        toolName: snap.toolRecords[0]?.toolName,
        roundCount: snap.roundRecords.length,
      };
    });

    expect(restored).toEqual({
      planId: 'persist-plan-a',
      toolName: 'read_file',
      roundCount: 1,
    });
    await page.close();
  });

  it('离开会话前 flush 可保存防抖窗口内尚未落盘的执行流', async () => {
    const page = await loadObserver({ sessionId: 'session-a' });
    const planA = makePlan('flush-plan-a');
    await page.evaluate((plan) => {
      const bridge = (window as any).ChatExecutionPlanBridge;
      bridge.notifyConnected({ features: { executionPlan: true } });
      bridge.handleStep({ type: 'execution_plan_init', plan });
      (window as any).ChatExecutionPlan.applyToolActivity({
        type: 'tool_call',
        iteration: 1,
        toolCallId: 'flush-tool-a',
        toolName: 'grep',
        toolArgs: { pattern: 'TODO' },
      });
      bridge.flushOutgoingSession('session-a');
    }, planA);

    const storedA = await page.evaluate(() => {
      const raw = (window as any).__localValues['ice-etl-flow:session-a'];
      return raw ? JSON.parse(raw) : null;
    });
    expect(storedA?.[0]?.panel?.toolRecords?.[0]?.toolName).toBe('grep');
    await page.close();
  });

  it('不兼容版本的本地执行流快照会被忽略', async () => {
    const page = await loadObserver({ sessionId: 'session-a' });
    await page.evaluate(() => {
      (window as any).__localValues['ice-etl-flow:session-a'] = JSON.stringify([{
        version: 99,
        planId: 'stale-plan',
        panel: { roundRecords: [{ iteration: 1, toolCallIds: [], signals: [], branchReasons: [] }] },
      }]);
      (window as any).ChatExecutionPlanBridge.notifyConnected({ features: { executionPlan: true } });
    });

    const pendingIndex = await page.evaluate(() => (window as any).__fetchRequests.length - 1);
    await page.evaluate((index: number) => {
      (window as any).__resolveFetch(index, { plan: null });
    }, pendingIndex);

    const restored = await page.evaluate(() => {
      const snap = (window as any).ChatExecutionPlan.getFlowSnapshot();
      return snap.roundRecords.length;
    });
    expect(restored).toBe(0);
    await page.close();
  });

  it('hydrateFromStructured 把两句用户话装配成两章，页脚工具与目录合计一致', async () => {
    const page = await loadObserver();
    const result = await page.evaluate(() => {
      const panel = (window as any).ChatExecutionPlan;
      panel.setVisible(true);
      panel.hydrateFromStructured(
        [
          { role: 'user', content: '补测试并跑 vitest' },
          {
            role: 'assistant',
            toolCalls: [
              { id: 'h1', name: 'read_file', arguments: { path: 'a.ts' } },
              { id: 'h2', name: 'write_file', arguments: { path: 'a.test.ts' } },
            ],
          },
          { role: 'assistant', content: '测过了' },
          { role: 'user', content: '登录失败时不要清掉表单' },
          {
            role: 'assistant',
            toolCalls: [{ id: 'h3', name: 'edit_file', arguments: { path: 'LoginForm.tsx' } }],
          },
        ],
        [
          { role: 'user', id: 'u1', content: '补测试并跑 vitest' },
          { role: 'user', id: 'u2', content: '登录失败时不要清掉表单' },
        ],
      );
      const titles = Array.from(document.querySelectorAll('.etl-chapter-title')).map((el) => el.textContent);
      const footer = document.querySelector('.etl-foot-tool b')?.textContent;
      const prefix = document.querySelector('#etl-round-prefix-hint');
      const expandedCurrent = !!document.querySelector('.etl-chapter-node.is-current.is-selected');
      const olderRow = document.querySelector('.etl-chapter-node:not(.is-current) .etl-chapter-row');
      if (olderRow instanceof HTMLElement) olderRow.click();
      return {
        chapters: document.querySelectorAll('.etl-chapter-node').length,
        titles,
        footer,
        prefixHidden: prefix?.classList.contains('hidden') ?? true,
        restoreInFlow: !!document.querySelector('#etl-panel-flow .etl-snapshot-restore-btn'),
        expandedCurrent,
        afterPickOld: {
          selectedCount: document.querySelectorAll('.etl-chapter-node.is-selected').length,
          currentIsSelected: !!document.querySelector('.etl-chapter-node.is-current.is-selected'),
          latestTag: !!document.querySelector('.etl-chapter-latest'),
        },
      };
    });
    expect(result.chapters).toBe(2);
    expect(result.titles[0]).toContain('补测试');
    expect(result.titles[1]).toContain('登录失败');
    expect(result.footer).toBe('3');
    expect(result.prefixHidden).toBe(true);
    expect(result.restoreInFlow).toBe(false);
    expect(result.expandedCurrent).toBe(true);
    expect(result.afterPickOld).toEqual({
      selectedCount: 1,
      currentIsSelected: false,
      latestTag: false,
    });
    await page.close();
  });

  it('hydrate 用 session toolTraces 补齐 structured 缺失的工具，末章显示完成', async () => {
    const page = await loadObserver();
    const result = await page.evaluate(() => {
      const panel = (window as any).ChatExecutionPlan;
      panel.setVisible(true);
      panel.hydrateFromStructured(
        [
          { role: 'user', content: '新增一个2.txt文件' },
          { role: 'assistant', content: '已创建' },
          { role: 'user', content: '修改1.txt文件，内容随便一首诗' },
          { role: 'assistant', content: '已改为《江雪》' },
        ],
        [
          { role: 'user', id: 'u1', content: '新增一个2.txt文件' },
          { role: 'agent', id: 'a1', content: '已创建' },
          { role: 'user', id: 'u2', content: '修改1.txt文件，内容随便一首诗' },
          { role: 'agent', id: 'a2', content: '已改为《江雪》' },
        ],
        {
          a1: [{ toolName: 'write_file', detail: '2.txt', status: 'done', toolCallId: 'w2' }],
          a2: [
            { toolName: 'read_file', detail: '1.txt', status: 'done', toolCallId: 'r1' },
            { toolName: 'write_file', detail: '1.txt', status: 'done', toolCallId: 'w1' },
          ],
        },
      );
      const nodes = Array.from(document.querySelectorAll('.etl-chapter-node'));
      const current = document.querySelector('.etl-chapter-node.is-current');
      const empty = document.querySelector('.etl-round-empty');
      const tools = Array.from(document.querySelectorAll('.etl-round-action-target'))
        .map((el) => el.textContent);
      return {
        chapters: nodes.length,
        currentStatus: current?.className || '',
        currentMeta: current?.querySelector('.etl-chapter-meta')?.textContent || '',
        footer: document.querySelector('.etl-foot-tool b')?.textContent,
        roundEmptyHidden: empty?.classList.contains('hidden') ?? true,
        waitingCopy: document.querySelector('#etl-panel-flow')?.textContent?.includes('等待模型开始执行') &&
          !document.querySelector('.etl-chapter-empty')?.classList.contains('hidden'),
        tools,
      };
    });
    expect(result.chapters).toBe(2);
    expect(result.currentStatus).toContain('status-done');
    expect(result.currentStatus).not.toContain('status-running');
    expect(result.footer).toBe('3');
    expect(result.roundEmptyHidden).toBe(true);
    expect(result.waitingCopy).toBe(false);
    await page.close();
  });

  it('已结束的当前章轮次可以点击展开再收起', async () => {
    const page = await loadObserver();
    const result = await page.evaluate(() => {
      const panel = (window as any).ChatExecutionPlan;
      panel.setVisible(true);
      panel.hydrateFromStructured(
        [
          { role: 'user', content: '你是谁?' },
          { role: 'assistant', content: '我是助手' },
        ],
        [
          { role: 'user', id: 'u-q', content: '你是谁?' },
          { role: 'agent', id: 'a-q', content: '我是助手' },
        ],
      );
      const current = document.querySelector('.etl-chapter-node.is-current');
      const round = document.querySelector('#etl-round-timeline .etl-round-node');
      const row = round && round.querySelector('.etl-round-row');
      const before = round ? round.classList.contains('is-expanded') : null;
      if (row instanceof HTMLElement) row.click();
      const afterExpand = round ? round.classList.contains('is-expanded') : null;
      if (row instanceof HTMLElement) row.click();
      const afterCollapse = round ? round.classList.contains('is-expanded') : null;
      const parked = document.querySelector('#etl-panel-flow #etl-round-timeline');
      const chapterRow = current && current.querySelector('.etl-chapter-row');
      if (chapterRow instanceof HTMLElement) chapterRow.click();
      const afterChapterClick = {
        currentSelected: !!document.querySelector('.etl-chapter-node.is-current.is-selected'),
        flowNodes: document.querySelectorAll('#etl-panel-flow #etl-round-timeline .etl-round-node').length,
      };
      return {
        before,
        afterExpand,
        afterCollapse,
        inChapter: current ? current.querySelectorAll('.etl-round-node').length : 0,
        parkedHidden: !parked || parked.classList.contains('hidden'),
        afterChapterClick,
      };
    });
    expect(result.before).toBe(false);
    expect(result.afterExpand).toBe(true);
    expect(result.afterCollapse).toBe(false);
    expect(result.inChapter).toBe(0);
    expect(result.parkedHidden).toBe(false);
    expect(result.afterChapterClick.currentSelected).toBe(true);
    expect(result.afterChapterClick.flowNodes).toBeGreaterThanOrEqual(1);
    await page.close();
  });
});
