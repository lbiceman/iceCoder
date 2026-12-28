import { createPageRegistry } from './views/page-registry.ts';
import { t } from './i18n.ts';
/**
 * SPA 路由和主应用逻辑
 * 处理设置页面和聊天页面之间的 hash 路由
 * 包含主题切换（桌面默认暗色，移动端默认浅色；桌面侧栏入口在设置页）
 */

/* global ConfigPage, SettingsPage, ChatPage, MemoryPage, SkillsPage, TasksPage, StatsPage */

(() => {

  // ---- 状态 ----
  let currentPage = null;
  let currentShell = 'desktop';
  /**
   * 页面 keep-alive：每个页面独立的子容器 + mount 标志位。
   * 切页只是 display 切换，不销毁聊天 DOM 与其 WS / sessionPet / 流式状态。
   * 见 docs/requirement 关于「切页面状态丢失」的根因分析。
   */
  const { pages, leave, mount } = createPageRegistry(window);

  // ---- DOM 引用 ----
  const pageContainer = document.getElementById('page-container');

  /** 侧栏与主内容区并列，切页时仅切换 page-container 内子页，不隐藏会话栏 */
  function ensureAppShell() {
    const app = document.getElementById('app');
    if (!app || !pageContainer) return null;
    const existing = app.querySelector('.app-shell');
    if (existing) return existing;
    const shell = document.createElement('div');
    shell.className = 'app-shell';
    const main = document.createElement('div');
    main.className = 'app-main';
    app.appendChild(shell);
    const caption = app.querySelector('.window-caption');
    if (caption) app.insertBefore(caption, shell);
    shell.appendChild(main);
    main.appendChild(pageContainer);
    return shell;
  }

  function ensureSessionSidebar() {
    const shell = ensureAppShell();
    if (!shell || !window.ChatSessionSidebar) return;
    const sidebar = window.ChatSessionSidebar.create(shell);
    if (sidebar && !shell.querySelector('.narrow-session-toggle')) {
      bindNarrowSessionMenu(shell, sidebar);
    }
  }

  // Resizing a desktop page must keep the current document, its draft and terminals alive.
  function bindNarrowSessionMenu(shell, sidebar) {
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'narrow-session-toggle';
    toggle.textContent = t('nav.sessions');
    sidebar.id = 'desktop-sessions';
    toggle.setAttribute('aria-controls',sidebar.id);
    sidebar.before(toggle);
    function setOpen(open) {
      toggle.setAttribute('aria-expanded',String(open));
      sidebar.classList.toggle('is-narrow-open',open);
      window.dispatchEvent(new Event('ice:sidebar-state'));
    }
    setOpen(false);
    toggle.onclick = () => setOpen(!sidebar.classList.contains('is-narrow-open'));
    sidebar.addEventListener('click',event => {
      if (!sidebar.classList.contains('is-narrow-open') || sidebar.classList.contains('is-selecting')) return;
      if (event.target.closest('.chat-sidebar-item-more, input, textarea')) return;
      if (event.target.closest('.chat-sidebar-nav-btn, .chat-sidebar-settings-btn, .chat-sidebar-new-btn, .chat-sidebar-item')) setOpen(false);
    });
    document.addEventListener('pointerdown', event => {
      if (sidebar.classList.contains('is-narrow-open') && event.target instanceof Element && event.target.closest('.app-main')) setOpen(false);
    },true);
    document.addEventListener('keydown',event => {
      if (event.key === 'Escape' && !event.defaultPrevented && !event.isComposing &&
        sidebar.classList.contains('is-narrow-open') && !sidebar.classList.contains('is-selecting')) {
        setOpen(false);
        (document.querySelector<HTMLButtonElement>('.caption-sidebar') || toggle).focus();
      }
    });
    window.matchMedia('(max-width: 768px)').addEventListener('change',() => setOpen(false));
  }
  // 顶栏元素已移入侧边栏（IceCoder logo / 设置 / 连接状态），此处不再持有引用。

  let setupRequired = false;

  function applySetupMode(required) {
    setupRequired = !!required;
    document.body.classList.toggle('setup-required', setupRequired);
    if (!setupRequired) return;
    if (isRemoteTokenUrl()) return;
    const route = resolveEntryRoute();
    if (route.shell === 'mobile' && route.page !== 'mConfig') {
      if (usesMobilePathRouting()) {
        window.location.replace(mobileUrl('/m/config'));
      } else {
        window.location.replace('#/m/config');
      }
    } else if (route.shell === 'desktop' && route.page !== 'settings') {
      window.location.replace('#/settings');
    }
  }

  function clearSetupMode() {
    applySetupMode(false);
  }

  function exitSetupMode() {
    clearSetupMode();
    if (currentShell === 'mobile') {
      navigateMobile({ shell: 'mobile', page: 'work' });
    } else {
      navigateDesktop('chat');
    }
  }

  // ---- 主题管理 ----

  const THEME_KEY_DESKTOP = 'ice-theme';
  const THEME_KEY_MOBILE = 'ice-theme-mobile';

  function getThemeStorageKey(shell) {
    return shell === 'mobile' ? THEME_KEY_MOBILE : THEME_KEY_DESKTOP;
  }

  function detectShellForTheme() {
    const path = normalizePathname(window.location.pathname);
    if (parseMobilePathRoute(path)) return 'mobile';
    if (path === '/m/chat') return 'mobile';
    if (path === '/' && isRemoteTokenUrl()) return 'mobile';
    const hash = window.location.hash || '';
    if (hash.startsWith('#/m/')) return 'mobile';
    if (path === '/' && !hash && !isRemoteTokenUrl() && window.matchMedia('(max-width: 768px)').matches) {
      return 'mobile';
    }
    return 'desktop';
  }

  const THEMES = ['dark', 'light', 'modern', 'fresh'];

  function themeLabel(id) {
    return t('theme.' + id);
  }

  function getStoredTheme(shell = undefined) {
    if (!shell) shell = currentShell || detectShellForTheme();
    const stored = localStorage.getItem(getThemeStorageKey(shell));
    if (THEMES.indexOf(stored) !== -1) return stored;
    return shell === 'mobile' ? 'light' : 'dark';
  }

  function nextTheme(theme) {
    const i = THEMES.indexOf(theme);
    return THEMES[(i < 0 ? 0 : i + 1) % THEMES.length];
  }

  function setTheme(theme, shell = undefined) {
    if (THEMES.indexOf(theme) === -1) return;
    if (!shell) shell = currentShell || detectShellForTheme();
    document.documentElement.setAttribute('data-theme', theme);
    localStorage.setItem(getThemeStorageKey(shell), theme);
    if (window.AppShell && typeof window.AppShell.notifyThemeChange === 'function') {
      window.AppShell.notifyThemeChange(theme);
    }
  }

  function toggleTheme() {
    const current = document.documentElement.getAttribute('data-theme') || getStoredTheme();
    setTheme(nextTheme(current));
  }

  function themeToggleTitle(theme) {
    const current = THEMES.indexOf(theme) === -1 ? getStoredTheme() : theme;
    const next = nextTheme(current);
    return t('theme.cycle', { current: themeLabel(current), next: themeLabel(next) });
  }

  function getTheme() {
    return document.documentElement.getAttribute('data-theme') || getStoredTheme();
  }

  let currentConnectionState = 'disconnected';
  function getConnectionState() { return currentConnectionState; }
  function setConnectionState(state) {
    currentConnectionState = state || 'disconnected';
    if (window.AppShell && typeof window.AppShell.notifyConnectionChange === 'function') {
      window.AppShell.notifyConnectionChange(currentConnectionState);
    }
  }

  function createListenerHub() {
    const listeners = [];
    return {
      add(fn) {
        if (typeof fn !== 'function') return;
        if (!listeners.includes(fn)) listeners.push(fn);
      },
      notify(arg) {
        for (let i = 0; i < listeners.length; i++) listeners[i](arg);
      },
    };
  }

  const themeChangeHub = createListenerHub();
  const connectionChangeHub = createListenerHub();

  window.AppShell = {
    getTheme,
    setTheme,
    toggleTheme,
    themeToggleTitle,
    setConnectionState,
    getConnectionState,
    addThemeChangeListener: themeChangeHub.add,
    addConnectionChangeListener: connectionChangeHub.add,
    notifyThemeChange: themeChangeHub.notify,
    notifyConnectionChange: connectionChangeHub.notify,
  };

  // ---- 路由 ----

  function normalizePathname(pathname) {
    const p = String(pathname || '/').replace(/\/+$/, '');
    return p || '/';
  }

  function isRemoteTokenUrl() {
    return !!new URLSearchParams(window.location.search).get('token');
  }

  /** 远程扫码 /m/* 入口：Tab 切换 pathname（/m/memory?token=），不用 hash */
  function usesMobilePathRouting() {
    return isRemoteTokenUrl() || parseMobilePathRoute(window.location.pathname) !== null;
  }

  function mobileUrl(pathname, search = undefined) {
    if (search === undefined) search = window.location.search || '';
    return pathname + search;
  }

  /**
   * @returns {{ shell: 'mobile', page: string, sessionId?: string } | null}
   */
  function parseMobilePathRoute(pathname) {
    const path = normalizePathname(pathname);
    if (path === '/m/chat' || path === '/m/work') {
      return { shell: 'mobile', page: 'work' };
    }
    if (path.startsWith('/m/work/')) {
      const id = path.slice('/m/work/'.length).split('/')[0];
      if (id) return { shell: 'mobile', page: 'workChat', sessionId: decodeURIComponent(id) };
    }
    if (path === '/m/memory') return { shell: 'mobile', page: 'mMemory' };
    if (path === '/m/agents') return { shell: 'mobile', page: 'mAgents' };
    if (path === '/m/skills') return { shell: 'mobile', page: 'mSkills' };
    if (path === '/m/rules') return { shell: 'mobile', page: 'mRules' };
    if (path === '/m/tasks') return { shell: 'mobile', page: 'mTasks' };
    if (path === '/m/todos') return { shell: 'mobile', page: 'mTodos' };
    if (path === '/m/config') return { shell: 'mobile', page: 'mConfig' };
    return null;
  }

  function lastKnowledgeTab() {
    return window.KnowledgeTabs ? window.KnowledgeTabs.lastTab() : 'skills';
  }

  function lastMobileKnowledgePage() {
    const tab = lastKnowledgeTab();
    if (tab === 'agents') return 'mAgents';
    if (tab === 'memory') return 'mMemory';
    if (tab === 'rules') return 'mRules';
    return 'mSkills';
  }

  function mobilePageToPath(page, opts) {
    opts = opts || {};
    if (page === 'workChat' && opts.sessionId) {
      return `/m/work/${encodeURIComponent(opts.sessionId)}`;
    }
    if (page === 'work') return '/m/chat';
    if (page === 'mMemory') return '/m/memory';
    if (page === 'mAgents') return '/m/agents';
    if (page === 'mSkills') return '/m/skills';
    if (page === 'mRules') return '/m/rules';
    if (page === 'mTasks') return '/m/tasks';
    if (page === 'mTodos') return '/m/todos';
    if (page === 'mConfig') return '/m/config';
    return '/m/chat';
  }

  function pushMobilePath(pathname) {
    const url = mobileUrl(pathname);
    if (window.location.pathname + window.location.search === url) return;
    history.pushState(null, '', url);
  }

  function setMobilePath(pathname) {
    const url = mobileUrl(pathname);
    if (window.location.pathname + window.location.search === url) return;
    history.replaceState(null, '', url);
  }

  /** 解析入口：/m/*?token= 用 pathname；窄屏 / 桌面仍用 hash */
  function resolveEntryRoute() {
    const pathRoute = parseMobilePathRoute(window.location.pathname);
    if (pathRoute) return pathRoute;
    const path = normalizePathname(window.location.pathname);
    if (path === '/m/chat') {
      return { shell: 'mobile', page: 'work' };
    }
    return parseRoute(window.location.hash || '#/chat');
  }

  function syncMobileNavActive(route) {
    if (!window.MobileShell || typeof window.MobileShell.syncBottomNavActive !== 'function') return;
    let page = route && route.page;
    if (page === 'workChat') page = 'work';
    window.MobileShell.syncBottomNavActive(page);
  }

  function setMobileHash(newHash) {
    if (window.location.hash === newHash) return;
    history.replaceState(null, '', newHash);
  }

  function pushMobileHash(newHash) {
    if (window.location.hash === newHash) return;
    history.pushState(null, '', newHash);
  }

  /**
   * @returns {{ shell: 'desktop'|'mobile', page: string, sessionId?: string }}
   */
  function parseRoute(hash) {
    const h = hash || window.location.hash || '';
    if (h.startsWith('#/m/')) {
      // "#/m/config".slice(3) => "/config"（slice(4) 会丢掉前导 /，导致全部误判为 work）
      const rest = h.slice(3);
      if (rest.startsWith('/work/')) {
        const id = rest.slice('/work/'.length).split('/')[0];
        if (id) return { shell: 'mobile', page: 'workChat', sessionId: decodeURIComponent(id) };
      }
      if (rest.startsWith('/work')) return { shell: 'mobile', page: 'work' };
      if (rest.startsWith('/memory')) return { shell: 'mobile', page: 'mMemory' };
      if (rest.startsWith('/agents')) return { shell: 'mobile', page: 'mAgents' };
      if (rest.startsWith('/skills')) return { shell: 'mobile', page: 'mSkills' };
      if (rest.startsWith('/rules')) return { shell: 'mobile', page: 'mRules' };
      if (rest.startsWith('/todos')) return { shell: 'mobile', page: 'mTodos' };
      if (rest.startsWith('/tasks')) return { shell: 'mobile', page: 'mTasks' };
      if (rest.startsWith('/knowledge')) {
        return { shell: 'mobile', page: lastMobileKnowledgePage() };
      }
      if (rest.startsWith('/config')) return { shell: 'mobile', page: 'mConfig' };
      return { shell: 'mobile', page: 'work' };
    }
    if (h.startsWith('#/config')) return { shell: 'desktop', page: 'settings' };
    if (h.startsWith('#/settings')) return { shell: 'desktop', page: 'settings' };
    if (h.startsWith('#/memory')) return { shell: 'desktop', page: 'memory' };
    if (h.startsWith('#/agents')) return { shell: 'desktop', page: 'agents' };
    if (h.startsWith('#/skills')) return { shell: 'desktop', page: 'skills' };
    if (h.startsWith('#/rules')) return { shell: 'desktop', page: 'rules' };
    if (h.startsWith('#/knowledge')) return { shell: 'desktop', page: lastKnowledgeTab() };
    if (h.startsWith('#/todos')) return { shell: 'desktop', page: 'todos' };
    if (h.startsWith('#/tasks')) return { shell: 'desktop', page: 'tasks' };
    if (h.startsWith('#/stats')) return { shell: 'desktop', page: 'stats' };
    return { shell: 'desktop', page: 'chat' };
  }

  function getRouteFromHash() {
    return parseRoute(window.location.hash).page;
  }

  function mobilePageToHash(page, opts) {
    opts = opts || {};
    if (page === 'workChat' && opts.sessionId) {
      return `#/m/work/${encodeURIComponent(opts.sessionId)}`;
    }
    if (page === 'work') return '#/m/work';
    if (page === 'mMemory') return '#/m/memory';
    if (page === 'mAgents') return '#/m/agents';
    if (page === 'mSkills') return '#/m/skills';
    if (page === 'mRules') return '#/m/rules';
    if (page === 'mTasks') return '#/m/tasks';
    if (page === 'mTodos') return '#/m/todos';
    if (page === 'mConfig') return '#/m/config';
    return '#/m/work';
  }

  function ensureShell(route) {
    if (route.shell === currentShell) return;
    currentShell = route.shell;
    document.documentElement.setAttribute('data-shell', currentShell);
    window.location.reload();
  }

  function ensurePageRoot(page) {
    const entry = pages[page];
    if (!entry) return null;
    if (!entry.root) {
      entry.root = document.createElement('div');
      entry.root.className = `page-root page-root-${page}`;
      entry.root.dataset.pageRoot = page;
      entry.root.style.display = 'none';
      pageContainer.appendChild(entry.root);
    }
    return entry.root;
  }

  function navigate(page) {
    if (currentShell === 'mobile') {
      navigateMobile({ shell: 'mobile', page });
      return;
    }
    navigateDesktop(page);
  }

  function navigateDesktop(page) {
    if (pages[page]?.shell !== 'desktop') page = 'chat';
    if (setupRequired && page !== 'settings') {
      page = 'settings';
    }
    if (page === currentPage) return;
    const prev = currentPage;
    currentPage = page;

    const newHash = '#/' + page;
    if (window.location.hash !== newHash) {
      history.replaceState(null, '', newHash);
    }

    // 侧栏 tab 高亮依赖 hashchange；replaceState 不会触发，需手动同步。
    window.dispatchEvent(new HashChangeEvent('hashchange'));

    leave(prev, page);
    renderPage(page);
  }

  function navigateMobile(route) {
    let page = route.page;
    if (setupRequired && page !== 'mConfig') {
      page = 'mConfig';
      route = { shell: 'mobile', page };
    }
    if (page === currentPage && page !== 'workChat') {
      renderPage(page, route.sessionId);
      syncMobileNavActive(route);
      return;
    }
    if (page === 'workChat' && page === currentPage && route.sessionId) {
      renderPage('workChat', route.sessionId);
      syncMobileNavActive(route);
      return;
    }

    const prev = currentPage;
    currentPage = page;

    if (usesMobilePathRouting()) {
      setMobilePath(mobilePageToPath(page, { sessionId: route.sessionId }));
    } else {
      setMobileHash(mobilePageToHash(page, { sessionId: route.sessionId }));
    }

    leave(prev, page);
    renderPage(page, route.sessionId);
    syncMobileNavActive(route);
  }

  function handleRouteChange(route) {
    if (!route) route = resolveEntryRoute();
    ensureShell(route);
    if (route.shell === 'mobile') {
      navigateMobile(route);
    } else {
      navigateDesktop(route.page);
    }
  }

  function onRouteLocationChange() {
    const route = resolveEntryRoute();
    if (setupRequired && !isRemoteTokenUrl()) {
      if (route.shell === 'mobile' && route.page !== 'mConfig') {
        if (usesMobilePathRouting()) {
          window.location.replace(mobileUrl('/m/config'));
        } else {
          window.location.replace('#/m/config');
        }
        return;
      }
      if (route.shell === 'desktop' && route.page !== 'settings') {
        window.location.replace('#/settings');
        return;
      }
    }
    handleRouteChange(route);
    syncMobileNavActive(route);
  }

  function renderPage(page, sessionId = undefined) {
    document.body.dataset.page = page;
    document.body.dataset.shell = currentShell;
    if (window.ChatExecutionPlan && typeof window.ChatExecutionPlan.setPageActive === 'function') {
      window.ChatExecutionPlan.setPageActive(page === 'chat' || page === 'workChat');
    }
    for (const k in pages) {
      const entry = pages[k];
      if (entry.root) entry.root.style.display = (k === page) ? '' : 'none';
    }
    const root = ensurePageRoot(page);
    if (!root) return;
    root.style.display = '';
    mount(page, root, sessionId);
  }

  /**
   * 会话 WS（含侧栏会话列表的实时推送）由 ChatPage 建立；首屏不是聊天页时在隐藏的
   * 页面根里先挂载，等同于「进过聊天页再切走」的 keep-alive 状态。
   */
  function ensureChatPageMounted() {
    const entry = pages.chat;
    if (entry.mounted || !window.ChatPage) return;
    mount('chat', ensurePageRoot('chat'));
  }

  // ---- 系统状态 ----

  function fetchSystemStatus() {
    return fetch('/api/config')
      .then((res) => {
        if (!res.ok) throw new Error('获取配置失败');
        return res.json();
      })
      .then((data) => {
        applySetupMode(!!data.setupRequired);
        setConnectionState('connected');

        const providers = data.providers || [];
        if (providers.length > 0) {
          const defaultProvider = providers.find((p) =>  p.isDefault) || providers[0];
          // statusModel.textContent = defaultProvider.modelName || '—';
        } else {
          // statusModel.textContent = '—';
        }
        return data;
      })
      .catch(() => {
        setConnectionState('disconnected');
        // statusModel.textContent = '—';
        return null;
      });
  }

  // ---- 初始化 ----

  function init() {
    const path = normalizePathname(window.location.pathname);
    const search = window.location.search || '';

    // 旧链接 /?token=xxx → /m/chat?token=xxx
    if (path === '/' && isRemoteTokenUrl()) {
      window.location.replace(`/m/chat${search}`);
      return;
    }

    // 旧链接 /m/chat?token=xxx#/m/memory → /m/memory?token=xxx
    if (path === '/m/chat' && window.location.hash && window.location.hash.startsWith('#/m/')) {
      const legacyRoute = parseRoute(window.location.hash);
      window.location.replace(mobileUrl(mobilePageToPath(legacyRoute.page, { sessionId: legacyRoute.sessionId }), search));
      return;
    }

    // 无 hash 时，窄屏自动跳转 H5 工作页（非远程、非 /m/chat）
    if (path === '/' && !window.location.hash && !isRemoteTokenUrl()) {
      if (window.matchMedia('(max-width: 768px)').matches) {
        // A hash change does not reload the document. Continue booting this page.
        history.replaceState(history.state, '', '#/m/work');
      }
    }

    const initialRoute = resolveEntryRoute();
    currentShell = initialRoute.shell;
    document.documentElement.setAttribute('data-shell', currentShell);
    setTheme(getStoredTheme(currentShell));

    if (currentShell === 'mobile') {
      if (window.MobileShell) window.MobileShell.create();
    } else {
      ensureSessionSidebar();
    }

    // hash 路由 + /m/* pathname 路由均监听 popstate；hash 另监听 hashchange
    window.addEventListener('hashchange', onRouteLocationChange);
    window.addEventListener('popstate', onRouteLocationChange);

    // 顶栏三个 tab 的 click 逻辑已移入 ChatSessionSidebar 内部。
    fetchSystemStatus().then(() => {
      if (setupRequired) {
        if (currentShell === 'mobile') {
          handleRouteChange(
            usesMobilePathRouting()
              ? parseMobilePathRoute('/m/config')
              : parseRoute('#/m/config')
          );
        } else {
          handleRouteChange(parseRoute('#/settings'));
        }
      } else {
        handleRouteChange(resolveEntryRoute());
        if (currentShell === 'desktop') ensureChatPageMounted();
      }
    });
    window.addEventListener('visibilitychange', function onVis () {
      if (document.visibilityState === 'visible') {
        fetchSystemStatus();
      }
    });
  }

  window.AppRouter = {
    refreshStatus: fetchSystemStatus,
    clearSetupMode,
    exitSetupMode,
    isSetupRequired() {
      return setupRequired;
    },
    getShell() {
      return currentShell;
    },
    navigate(page, opts) {
      opts = opts || {};
      if (currentShell === 'mobile') {
        if (usesMobilePathRouting()) {
          const newPath = mobilePageToPath(page, opts);
          pushMobilePath(newPath);
          handleRouteChange(parseMobilePathRoute(newPath) || { shell: 'mobile', page });
        } else {
          const hash = mobilePageToHash(page, opts);
          pushMobileHash(hash);
          handleRouteChange(parseRoute(hash));
        }
      } else {
        navigateDesktop(page);
      }
    },
    resolveRoute: resolveEntryRoute,
    usesPathRouting: usesMobilePathRouting,
    navigateWorkChat: function (sessionId) {
      if (!sessionId) return;
      if (currentShell === 'mobile') {
        if (usesMobilePathRouting()) {
          const chatPath = `/m/work/${encodeURIComponent(sessionId)}`;
          pushMobilePath(chatPath);
          handleRouteChange(parseMobilePathRoute(chatPath));
        } else {
          const hash = `#/m/work/${encodeURIComponent(sessionId)}`;
          if (window.location.hash === hash) {
            handleRouteChange(parseRoute(hash));
          } else {
            window.location.hash = hash;
          }
        }
        return;
      }
      const Store = window.ChatSessionStore;
      const wsSend = window.ChatWebSocket ? window.ChatWebSocket.send : null;
      if (Store && typeof Store.switchSession === 'function') {
        Store.switchSession(sessionId, wsSend, (ok, runningTurn, _workspace, _degraded, bgTasks, runtime) => {
          if (!ok) return;
          if (window.ChatPage && typeof window.ChatPage.onSessionSwitched === 'function') {
            window.ChatPage.onSessionSwitched(sessionId, runningTurn, { bgTasks, ...(runtime || {}) });
          }
        });
      }
      if (currentPage !== 'chat') {
        navigateDesktop('chat');
      } else if (window.ChatPage && typeof window.ChatPage.onActivate === 'function') {
        window.ChatPage.onActivate();
      }
    },
    back() {
      if (currentShell === 'mobile' && currentPage === 'workChat') {
        if (usesMobilePathRouting()) {
          setMobilePath('/m/chat');
          handleRouteChange(parseMobilePathRoute('/m/chat'));
        } else {
          history.replaceState(null, '', '#/m/work');
          handleRouteChange(parseRoute('#/m/work'));
        }
      } else {
        history.back();
      }
    },
  };

  // 检测 bfcache 恢复（移动端浏览器关闭后重新打开可能从缓存恢复页面）
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) {
      window.location.reload();
    }
  });

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();

export const AppShell = typeof window !== 'undefined' ? window.AppShell : undefined;
export const AppRouter = typeof window !== 'undefined' ? window.AppRouter : undefined;
