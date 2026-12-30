// @ts-nocheck
import { t, getLocale, setLocale } from './i18n.ts';
/**
 * 设置页面：Tab 切换「通用」「模型配置」与「MCP 配置」。
 */

/* exported ConfigPage, SettingsPage */

export const SettingsPage = (() => {

  let container = null;
  let activeTab = 'general';

  function isMobileViewport() {
    return window.innerWidth <= 720;
  }

  function bindMobileBlankDismiss(rootEl) {
    if (!rootEl || rootEl._configMobileBlankBound) return;
    rootEl._configMobileBlankBound = true;
    rootEl.addEventListener('click', (e) => {
      if (!isMobileViewport()) return;
      if (e.target.closest('.config-list-item')) return;
      if (e.target.closest('.config-detail-panel')) return;
      if (e.target.closest('.config-list-panel-head')) return;
      if (e.target.closest('.chat-sidebar-new-btn')) return;
      if (window.ModelConfigPanel && typeof window.ModelConfigPanel.collapseMobile === 'function') {
        window.ModelConfigPanel.collapseMobile();
      }
      if (window.McpConfigPanel && typeof window.McpConfigPanel.collapseMobile === 'function') {
        window.McpConfigPanel.collapseMobile();
      }
    });
  }

  function localeOptionsHtml() {
    const current = getLocale();
    const choices = [
      { id: 'zh', label: t('locale.zh') },
      { id: 'en', label: t('locale.en') },
    ];
    return choices.map((choice) => {
      const on = current === choice.id;
      return '<button type="button" class="settings-locale-option' + (on ? ' is-active' : '') + '" data-locale="' + choice.id + '" role="radio" aria-checked="' + (on ? 'true' : 'false') + '">' + choice.label + '</button>';
    }).join('');
  }

  function bindLocaleOptions(parentEl) {
    const options = parentEl.querySelectorAll('.settings-locale-option');
    for (let i = 0; i < options.length; i++) {
      options[i].addEventListener('click', () => {
        const next = options[i].getAttribute('data-locale');
        if (!next || next === getLocale()) return;
        setLocale(next);
      });
    }
  }

  function renderGeneralPanel(parentEl) {
    const shell = window.AppShell;
    const theme = (shell && typeof shell.getTheme === 'function') ? shell.getTheme() : 'dark';
    const dataDirectorySection =
      '<section class="settings-section settings-section-spaced" id="settings-data-directory-section">' +
        '<h2 class="settings-section-title">' + t('settings.data.title') + '</h2>' +
        '<p class="settings-section-desc">' + t('settings.data.desc') + '</p>' +
        '<div class="settings-card" id="settings-data-directory-card">' +
          '<div class="settings-card-info">' +
            '<div class="settings-card-title-row"><span class="settings-card-title">' + t('settings.data.folder') + '</span><span class="config-badge is-off" id="settings-data-directory-env-badge">' + t('settings.data.checking') + '</span></div>' +
            '<p class="settings-card-desc" id="settings-data-directory-desc">' + t('settings.data.pathHint') + '</p>' +
          '</div>' +
          '<div class="settings-data-directory-controls">' +
            '<input class="settings-data-directory-input" id="settings-data-directory-input" type="text" spellcheck="false" disabled aria-label="' + t('settings.data.pathLabel') + '" />' +
            '<button type="button" class="btn btn-secondary" id="settings-data-directory-browse" disabled>' + t('settings.data.browse') + '</button>' +
            '<button type="button" class="btn btn-secondary" id="settings-data-directory-repair" hidden title="' + t('settings.data.repairHint') + '">' + t('settings.data.repair') + '</button>' +
          '</div>' +
          '<div id="settings-repair-result" role="status" aria-live="polite"></div>' +
          '<p class="settings-data-directory-note" id="settings-data-directory-note"></p>' +
          '<div class="settings-card-footer">' +
            '<button type="button" class="btn btn-secondary" id="settings-data-directory-reset" disabled>' + t('settings.data.reset') + '</button>' +
            '<button type="button" class="btn btn-primary" id="settings-data-directory-save" disabled>' + t('settings.data.save') + '</button>' +
          '</div>' +
        '</div>' +
      '</section>';

    // 主题预览：用几个色块示意真实界面（左侧栏 + 顶栏 + 用户气泡 + 回复 + 输入框），
    // 具体配色由 CSS 里各主题的 --stp-* 变量提供。
    const themePreview = (variant) =>
      '<span class="settings-theme-preview settings-theme-preview-' + variant + '" aria-hidden="true">' +
        '<span class="stp-side">' +
          '<span class="stp-side-head"></span>' +
          '<span class="stp-side-row"></span>' +
          '<span class="stp-side-row"></span>' +
        '</span>' +
        '<span class="stp-main">' +
          '<span class="stp-topbar"></span>' +
          '<span class="stp-msg stp-msg--user"></span>' +
          '<span class="stp-msg stp-msg--agent"></span>' +
          '<span class="stp-input"></span>' +
        '</span>' +
      '</span>';

    const themeChoices = [
      { id: 'dark', label: t('theme.dark'), icon: 'moon' },
      { id: 'light', label: t('theme.light'), icon: 'sun' },
      { id: 'modern', label: t('theme.modern'), icon: 'work' },
      // 森绿用 spark 而非 sun：浅色已占用 sun，重复图标会让人分不清两张卡
      { id: 'fresh', label: t('theme.fresh'), icon: 'spark' },
    ];
    const themeOptionsHtml = themeChoices.map((choice) => {
      const on = theme === choice.id;
      const icon = window.AppIcon
        ? window.AppIcon.html(choice.icon, { width: 14, className: 'settings-theme-option-icon' })
        : '';
      return '<button type="button" class="settings-theme-option' + (on ? ' is-active' : '') + '" data-theme="' + choice.id + '" role="radio" aria-checked="' + (on ? 'true' : 'false') + '">' +
        themePreview(choice.id) +
        '<span class="settings-theme-option-label">' + icon + choice.label + '</span>' +
      '</button>';
    }).join('');

    parentEl.innerHTML =
      '<div class="settings-general">' +
        '<section class="settings-section">' +
          '<h2 class="settings-section-title">' + t('locale.title') + '</h2>' +
          '<p class="settings-section-desc">' + t('locale.desc') + '</p>' +
          '<div class="settings-locale-options" role="radiogroup" aria-label="' + t('locale.group') + '">' +
            localeOptionsHtml() +
          '</div>' +
        '</section>' +
        '<section class="settings-section settings-section-spaced">' +
          '<h2 class="settings-section-title">' + t('settings.appearance.title') + '</h2>' +
          '<p class="settings-section-desc">' + t('settings.appearance.desc') + '</p>' +
          '<div class="settings-theme-options" role="radiogroup" aria-label="' + t('theme.group') + '">' +
            themeOptionsHtml +
          '</div>' +
          '<div class="settings-card">' +
            '<div class="settings-card-row">' +
              '<div class="settings-card-info">' +
                '<label class="settings-card-title" for="settings-show-pet">' + t('settings.pet.show') + '</label>' +
                '<p class="settings-card-desc" id="settings-pet-hint">' + t('settings.pet.hint') + '</p>' +
              '</div>' +
              '<div class="settings-card-control">' +
                '<label class="config-default-switch settings-card-switch" title="' + t('settings.pet.show') + '">' +
                  '<input type="checkbox" role="switch" id="settings-show-pet" aria-describedby="settings-pet-hint" disabled />' +
                  '<span class="config-default-switch-track" aria-hidden="true"></span>' +
                '</label>' +
              '</div>' +
            '</div>' +
          '</div>' +
        '</section>' +
        dataDirectorySection +
        '<section class="settings-section settings-section-spaced" id="settings-sub-agents-section">' +
          '<h2 class="settings-section-title">' + t('settings.subagents.title') + '</h2>' +
          '<p class="settings-section-desc">' + t('settings.subagents.desc') + '</p>' +
          '<div class="settings-card" id="settings-sub-agents-card" hidden>' +
            '<div class="settings-card-row">' +
              '<div class="settings-card-info">' +
                '<span class="settings-card-title">' + t('settings.subagents.enable') + '</span>' +
                '<p class="settings-card-desc">' + t('settings.subagents.hint') + '</p>' +
              '</div>' +
              '<div class="settings-card-control">' +
                '<label class="config-default-switch settings-card-switch" title="' + t('settings.subagents.enable') + '">' +
                  '<input type="checkbox" id="settings-sub-agents-input" checked />' +
                  '<span class="config-default-switch-track" aria-hidden="true"></span>' +
                '</label>' +
              '</div>' +
            '</div>' +
          '</div>' +
        '</section>' +
        '<section class="settings-section settings-section-spaced" id="settings-use-windows-section">' +
          '<div class="settings-section-head">' +
            '<h2 class="settings-section-title">' + t('settings.windows.title') + '</h2>' +
            '<span class="config-badge is-starting">' + t('settings.windows.badge') + '</span>' +
          '</div>' +
          '<p class="settings-section-desc">' + t('settings.windows.desc') + '</p>' +
          '<div class="settings-card" id="settings-use-windows-card" hidden>' +
            '<div class="settings-card-row">' +
              '<div class="settings-card-info">' +
                '<span class="settings-card-title">' + t('settings.windows.enable') + '</span>' +
                '<p class="settings-card-desc" id="settings-use-windows-desc">' + t('settings.windows.hint') + '</p>' +
              '</div>' +
              '<div class="settings-card-control">' +
                '<label class="config-default-switch settings-card-switch" title="' + t('settings.windows.enable') + '">' +
                  '<input type="checkbox" id="settings-use-windows-input" />' +
                  '<span class="config-default-switch-track" aria-hidden="true"></span>' +
                '</label>' +
              '</div>' +
            '</div>' +
          '</div>' +
        '</section>' +
        '<section class="settings-section settings-section-spaced" id="settings-etl-section">' +
          '<div class="settings-section-head">' +
            '<h2 class="settings-section-title">' + t('settings.workbench.title') + '</h2>' +
          '</div>' +
          '<p class="settings-section-desc">' + t('settings.workbench.desc') + '</p>' +
          '<div class="settings-card" id="settings-etl-main-card">' +
            '<div class="settings-card-row">' +
              '<div class="settings-card-info">' +
                '<div class="settings-card-title-row">' +
                  '<span class="settings-card-title">' + t('settings.workbench.show') + '</span>' +
                '</div>' +
                '<p class="settings-card-desc">' + t('settings.workbench.showHint') + '</p>' +
              '</div>' +
              '<div class="settings-card-control">' +
                '<label class="config-default-switch settings-card-switch" title="' + t('settings.workbench.show') + '">' +
                  '<input type="checkbox" id="etl-show-panel" />' +
                  '<span class="config-default-switch-track" aria-hidden="true"></span>' +
                '</label>' +
              '</div>' +
            '</div>' +
            '<div class="settings-etl-subgroup" id="settings-etl-subgroup">' +
              '<div class="settings-etl-row">' +
                '<div class="settings-etl-row-info">' +
                  '<span class="settings-etl-row-label">' + t('settings.workbench.expand') + '</span>' +
                  '<span class="settings-etl-row-hint">' + t('settings.workbench.expandHint') + '</span>' +
                '</div>' +
                '<div class="settings-card-control">' +
                  '<label class="config-default-switch settings-etl-switch" title="' + t('settings.workbench.expand') + '">' +
                    '<input type="checkbox" id="etl-panel-default-expanded" />' +
                    '<span class="config-default-switch-track" aria-hidden="true"></span>' +
                  '</label>' +
                '</div>' +
              '</div>' +
              '<div class="settings-etl-row" id="etl-panel-auto-collapse-row">' +
                '<div class="settings-etl-row-info">' +
                  '<span class="settings-etl-row-label">' + t('settings.workbench.idle') + '</span>' +
                  '<span class="settings-etl-row-hint">' + t('settings.workbench.idleHint') + '</span>' +
                '</div>' +
                '<div class="settings-card-control">' +
                  '<label class="config-default-switch settings-etl-switch" title="' + t('settings.workbench.idle') + '">' +
                    '<input type="checkbox" id="etl-panel-auto-collapse" />' +
                    '<span class="config-default-switch-track" aria-hidden="true"></span>' +
                  '</label>' +
                '</div>' +
              '</div>' +
            '</div>' +
          '</div>' +
        '</section>' +
        '<section class="settings-section settings-section-spaced" id="settings-task-notification-section">' +
          '<div class="settings-section-head">' +
            '<h2 class="settings-section-title">' + t('settings.notify.title') + '</h2>' +
          '</div>' +
          '<p class="settings-section-desc">' + t('settings.notify.desc') + '</p>' +
          '<div class="settings-card" id="settings-task-notification-card">' +
            '<div class="settings-card-row">' +
              '<div class="settings-card-info">' +
                '<span class="settings-card-title">' + t('settings.notify.label') + '</span>' +
                '<p class="settings-card-desc">' + t('settings.notify.hint') + '</p>' +
              '</div>' +
              '<div class="settings-card-control">' +
                '<label class="config-default-switch settings-card-switch" title="' + t('settings.notify.label') + '">' +
                  '<input type="checkbox" id="settings-task-done-notification" />' +
                  '<span class="config-default-switch-track" aria-hidden="true"></span>' +
                '</label>' +
              '</div>' +
            '</div>' +
          '</div>' +
        '</section>' +
        '<section class="settings-section settings-section-spaced" id="settings-security-section">' +
          '<div class="settings-section-head">' +
            '<h2 class="settings-section-title">' + t('settings.security.title') + '</h2>' +
            '<span class="settings-section-loading" id="settings-security-loading" aria-hidden="true">' + t('common.loading') + '</span>' +
          '</div>' +
          '<p class="settings-section-desc">' + t('settings.security.desc') + '</p>' +
          '<div class="settings-security-grid">' +
          '<div class="settings-card" id="settings-skip-permission-card" hidden>' +
            '<div class="settings-card-row">' +
              '<div class="settings-card-info">' +
                '<div class="settings-card-title-row">' +
                  '<span class="settings-card-title">' + t('settings.skip.label') + '</span>' +
                  '<span class="config-badge is-error settings-risk-badge" id="settings-skip-risk-badge" hidden>' + t('settings.skip.risk') + '</span>' +
                '</div>' +
                '<p class="settings-card-desc">' + t('settings.skip.hint') + '</p>' +
              '</div>' +
              '<div class="settings-card-control">' +
                '<label class="config-default-switch settings-card-switch" title="' + t('settings.skip.label') + '">' +
                  '<input type="checkbox" id="settings-skip-permission-input" />' +
                  '<span class="config-default-switch-track" aria-hidden="true"></span>' +
                '</label>' +
              '</div>' +
            '</div>' +
          '</div>' +
          '<div class="settings-card" id="settings-sandbox-card" hidden>' +
            '<div class="settings-card-row">' +
              '<div class="settings-card-info">' +
                '<label for="settings-sandbox-input" class="settings-card-title">' + t('settings.sandbox.label') + '</label>' +
                '<p id="settings-sandbox-desc" class="settings-card-desc">' + t('settings.sandbox.desc') + '</p>' +
              '</div>' +
              '<div class="settings-card-control">' +
                '<label class="config-default-switch settings-card-switch">' +
                  '<input type="checkbox" role="switch" id="settings-sandbox-input" aria-describedby="settings-sandbox-desc" disabled />' +
                  '<span class="config-default-switch-track" aria-hidden="true"></span>' +
                '</label>' +
              '</div>' +
            '</div>' +
          '</div>' +
          '</div>' +
        '</section>' +
        '<section class="settings-section settings-section-spaced" id="settings-other-section" hidden>' +
          '<h2 class="settings-section-title">' + t('settings.other.title') + '</h2>' +
          '<div class="settings-card" id="settings-screen-ping-row">' +
            '<div class="settings-card-row">' +
              '<div class="settings-card-info">' +
                '<span class="settings-card-title">' + t('settings.wheel.label') + '</span>' +
                '<p class="settings-card-desc" id="settings-screen-ping-hint">' + t('settings.wheel.hint') + '</p>' +
              '</div>' +
              '<div class="settings-card-control">' +
                '<label class="config-default-switch settings-card-switch" title="' + t('settings.wheel.label') + '">' +
                  '<input type="checkbox" id="settings-screen-ping" />' +
                  '<span class="config-default-switch-track" aria-hidden="true"></span>' +
                '</label>' +
              '</div>' +
            '</div>' +
          '</div>' +
        '</section>' +
      '</div>';

    if (window.AppIcon) window.AppIcon.hydrate(parentEl);
    bindLocaleOptions(parentEl);
    bindThemeOptions(parentEl, shell);
    bindDataDirectorySettings(parentEl);
    loadGeneralSecuritySettings(parentEl);
    bindEtlSettings(parentEl);
    bindScreenPingSettings(parentEl);
    bindTaskNotificationSettings(parentEl);
  }

  function syncEtlSettingsUi(parentEl, prefs) {
    if (!prefs) {
      prefs = window.EtlPrefs && typeof window.EtlPrefs.get === 'function'
        ? window.EtlPrefs.get()
        : {};
    }

    const showPet = parentEl.querySelector('#settings-show-pet');
    if (showPet && !showPet.disabled) showPet.checked = prefs.showPet !== false;
    const showPanel = !!prefs.showTransparencyPanel;
    const subgroupDisabled = !showPanel;

    const showPanelInput = parentEl.querySelector('#etl-show-panel');
    const subgroup = parentEl.querySelector('#settings-etl-subgroup');

    if (showPanelInput) {
      showPanelInput.checked = showPanel;
      showPanelInput.disabled = false;
    }
    if (subgroup) subgroup.classList.toggle('is-disabled', subgroupDisabled);

    const panelDefaultExpanded = parentEl.querySelector('#etl-panel-default-expanded');
    const panelAutoCollapse = parentEl.querySelector('#etl-panel-auto-collapse');

    if (panelDefaultExpanded) {
      panelDefaultExpanded.checked = prefs.panelDefaultExpanded !== false;
      panelDefaultExpanded.disabled = subgroupDisabled;
    }
    if (panelAutoCollapse) {
      panelAutoCollapse.checked = prefs.panelAutoCollapse === true;
      panelAutoCollapse.disabled = subgroupDisabled;
    }
  }

  function syncTaskNotificationUi(parentEl, prefs) {
    if (!prefs) {
      prefs = window.EtlPrefs && typeof window.EtlPrefs.get === 'function'
        ? window.EtlPrefs.get()
        : {};
    }
    const taskDoneNotification = parentEl.querySelector('#settings-task-done-notification');
    if (taskDoneNotification) {
      taskDoneNotification.checked = prefs.taskDoneNotification === true;
      taskDoneNotification.disabled = !(
        window.iceDesktop
        && typeof window.iceDesktop.notifyTaskDone === 'function'
      );
    }
  }

  function bindTaskNotificationSettings(parentEl) {
    if (!parentEl || !window.EtlPrefs) return;
    if (parentEl._taskNotificationBound) return;
    parentEl._taskNotificationBound = true;

    syncTaskNotificationUi(parentEl);

    const taskDoneNotification = parentEl.querySelector('#settings-task-done-notification');
    if (taskDoneNotification) {
      taskDoneNotification.addEventListener('change', () => {
        const next = taskDoneNotification.checked;
        taskDoneNotification.disabled = true;
        window.EtlPrefs.set({ taskDoneNotification: next })
          .then((ok) => {
            if (!ok) throw new Error(t('common.updateFailed'));
            syncTaskNotificationUi(parentEl);
            if (window.Notification) {
              window.Notification.success(
                next ? t('settings.notify.on') : t('settings.notify.off')
              );
            }
          })
          .catch((err) => {
            taskDoneNotification.checked = !next;
            syncTaskNotificationUi(parentEl);
            if (window.Notification) {
              window.Notification.error((err && err.message) || t('common.updateFailed'));
            }
          })
          .finally(() => { taskDoneNotification.disabled = false; });
      });
    }

    window.EtlPrefs.whenReady().then(() => {
      syncTaskNotificationUi(parentEl);
    });

    if (typeof parentEl._taskNotificationUnsubscribe !== 'function') {
      parentEl._taskNotificationUnsubscribe = window.EtlPrefs.onChange(() => {
        syncTaskNotificationUi(parentEl);
      });
    }
  }

  function bindEtlSettings(parentEl) {
    if (!parentEl || !window.EtlPrefs) return;
    if (parentEl._etlBound) return;
    parentEl._etlBound = true;

    syncEtlSettingsUi(parentEl);

    const showPet = parentEl.querySelector('#settings-show-pet');
    showPet?.addEventListener('change', async () => {
      showPet.disabled = true;
      try {
        if (!await window.EtlPrefs.set({ showPet: showPet.checked })) throw new Error(t('common.updateFailed'));
      } catch (err) {
        window.Notification?.error?.(err?.message || t('common.updateFailed'));
      } finally {
        showPet.disabled = false;
        syncEtlSettingsUi(parentEl);
      }
    });

    const showPanelInput = parentEl.querySelector('#etl-show-panel');
    if (showPanelInput) {
      showPanelInput.addEventListener('change', () => {
        const next = showPanelInput.checked;
        showPanelInput.disabled = true;
        window.EtlPrefs.set({ showTransparencyPanel: next })
          .then((ok) => {
            if (!ok) throw new Error(t('common.updateFailed'));
            syncEtlSettingsUi(parentEl);
            if (window.Notification) {
              window.Notification.success(
                next ? t('settings.workbench.on') : t('settings.workbench.off')
              );
            }
          })
          .catch((err) => {
            showPanelInput.checked = !next;
            syncEtlSettingsUi(parentEl);
            if (window.Notification) {
              window.Notification.error((err && err.message) || t('common.updateFailed'));
            }
          })
          .finally(() => { syncEtlSettingsUi(parentEl); });
      });
    }

    const panelDefaultExpanded = parentEl.querySelector('#etl-panel-default-expanded');
    if (panelDefaultExpanded) {
      panelDefaultExpanded.addEventListener('change', () => {
        const next = panelDefaultExpanded.checked;
        panelDefaultExpanded.disabled = true;
        window.EtlPrefs.set({ panelDefaultExpanded: next })
          .catch(() => {
            panelDefaultExpanded.checked = !next;
            if (window.Notification) window.Notification.error(t('common.updateFailed'));
          })
          .finally(() => { syncEtlSettingsUi(parentEl); });
      });
    }

    const panelAutoCollapse = parentEl.querySelector('#etl-panel-auto-collapse');
    if (panelAutoCollapse) {
      panelAutoCollapse.addEventListener('change', () => {
        const next = panelAutoCollapse.checked;
        panelAutoCollapse.disabled = true;
        window.EtlPrefs.set({ panelAutoCollapse: next })
          .catch(() => {
            panelAutoCollapse.checked = !next;
            if (window.Notification) window.Notification.error(t('common.updateFailed'));
          })
          .finally(() => { syncEtlSettingsUi(parentEl); });
      });
    }

    window.EtlPrefs.whenReady().then(() => {
      if (showPet) showPet.disabled = false;
      syncEtlSettingsUi(parentEl);
    });

    activateEtlSettings(parentEl);
  }

  function activateEtlSettings(parentEl) {
    if (!parentEl || !window.EtlPrefs) return;
    syncEtlSettingsUi(parentEl);
    if (typeof parentEl._etlUnsubscribe !== 'function') {
      parentEl._etlUnsubscribe = window.EtlPrefs.onChange(() => {
        syncEtlSettingsUi(parentEl);
      });
    }
  }

  function unbindEtlSettings(parentEl) {
    if (!parentEl) return;
    if (typeof parentEl._etlUnsubscribe === 'function') {
      parentEl._etlUnsubscribe();
      parentEl._etlUnsubscribe = null;
    }
  }

  function bindScreenPingSettings(parentEl) {
    const section = parentEl.querySelector('#settings-other-section');
    const row = parentEl.querySelector('#settings-screen-ping-row');
    const input = parentEl.querySelector('#settings-screen-ping');
    const hint = parentEl.querySelector('#settings-screen-ping-hint');
    const desktop = window.iceDesktop;
    if (!section || !row || !input || !desktop || typeof desktop.getScreenPing !== 'function') return;

    section.hidden = false;
    const apply = (state) => {
      input.checked = !!state.enabled;
      input.disabled = !state.supported;
      if (!state.supported && hint) hint.textContent = t('settings.wheel.windowsOnly');
    };
    desktop.getScreenPing().then(apply).catch(() => {
      section.hidden = true;
    });
    input.addEventListener('change', () => {
      const next = input.checked;
      input.disabled = true;
      desktop.setScreenPing({ enabled: next })
        .then((state) => {
          apply(state);
          if (window.Notification) {
            window.Notification.success(state.enabled ? t('settings.wheel.on') : t('settings.wheel.off'));
          }
        })
        .catch(() => {
          input.checked = !next;
          input.disabled = false;
          if (window.Notification) window.Notification.error(t('common.updateFailed'));
        });
    });
  }

  function bindDataDirectorySettings(parentEl) {
    const desktop = window.iceDesktop;
    const field = name => parentEl.querySelector('#settings-data-directory-' + name);
    const input = field('input');
    const browse = field('browse');
    const save = field('save');
    const reset = field('reset');
    const repair = field('repair');
    const badge = field('env-badge');
    const result = parentEl.querySelector('#settings-repair-result');
    const canPick = typeof desktop?.pickDataDirectory === 'function';
    let editable = false;
    field('note').textContent = t('settings.data.migration');
    if (!canPick) browse.title = t('settings.data.browserPath');

    function setBusy(busy) {
      input.disabled = save.disabled = reset.disabled = busy || !editable;
      browse.disabled = busy || !editable || !canPick;
      repair.disabled = busy || !input.value.trim();
    }

    function status(text, error = false) {
      result.textContent = text;
      result.dataset.error = String(error);
    }

    function applyPayload(data) {
      editable = !!data.canPersist;
      input.value = data.pendingDir || data.dataDir || '';
      badge.textContent = t(editable ? 'settings.data.editable' : 'settings.data.dev');
      badge.classList.remove('is-off');
      badge.classList.toggle('is-ready', editable);
      badge.classList.toggle('is-starting', !editable);
      repair.hidden = !data.canRepair;
      setBusy(false);
      status('');
    }

    fetch('/api/config/data-directory', { cache: 'no-store' })
      .then(res => {
        if (!res.ok) throw new Error();
        return res.json();
      })
      .then(data => {
        applyPayload(data);
        const link = parentEl.closest('.settings-center')?.querySelector('#setup-data-repair');
        if (!link || !data.canRepair) return;
        link.hidden = false;
        link.addEventListener('click', () => {
          setActiveTab('general');
          field('section').scrollIntoView({ block: 'center' });
          repair.focus({ preventScroll: true });
        });
      })
      .catch(() => status(t('settings.data.readFailed'), true));

    input.addEventListener('input', () => {
      status('');
      repair.disabled = !input.value.trim();
    });
    browse.addEventListener('click', async () => {
      if (!canPick) return;
      setBusy(true);
      try {
        const dir = await desktop.pickDataDirectory();
        if (dir) { input.value = dir; status(''); }
      } catch { status(t('settings.data.pickFailed'), true); }
      finally { setBusy(false); }
    });

    repair.addEventListener('click', async () => {
      const dataDir = input.value.trim();
      if (!dataDir || repair.disabled || repair.hidden) return;
      setBusy(true);
      repair.textContent = t('settings.data.repairing');
      status('');
      try {
        const res = await fetch('/api/config/data-directory/repair', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Ice-Repair': '1' },
          body: JSON.stringify({ dataDir }),
        });
        const report = await res.json();
        if (!res.ok) {
          status(t('settings.data.' + (report.code || 'repairDenied')), true);
          return;
        }
        const { failed, checked, repaired } = report;
        if (failed.length) {
          const files = failed.map(f => f.name === '.' ? dataDir : f.name).join(', ');
          const busy = failed.some(f => f.code === 'busy');
          status(t('settings.data.partial', { repaired, files }) + ' ' +
            t(busy ? 'settings.data.fileBusy' : 'settings.data.repairDenied'), true);
        } else {
          status(t(repaired ? 'settings.data.repaired' : 'settings.data.healthy', { checked, repaired }));
        }
      } catch { status(t('common.operationFailed'), true); }
      finally {
        repair.textContent = t('settings.data.repair');
        setBusy(false);
      }
    });

    async function persist(dataDir) {
      if (dataDir === '') { status(t('settings.data.required'), true); return; }
      setBusy(true);
      try {
        const res = await fetch('/api/config/data-directory', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ dataDir }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || t('common.saveFailed'));
        applyPayload(data);
        window.Notification?.success?.(t('settings.data.saved'));
      } catch (error) { status(error.message || t('common.saveFailed'), true); }
      finally { setBusy(false); }
    }
    save.addEventListener('click', () => persist(input.value.trim()));
    reset.addEventListener('click', () => persist(null));
  }

  function bindThemeOptions(parentEl, shell) {
    const options = parentEl.querySelectorAll('.settings-theme-option');
    for (let i = 0; i < options.length; i++) {
      ((btn) => {
        btn.addEventListener('click', () => {
          const next = btn.getAttribute('data-theme');
          if (!next || !shell || typeof shell.setTheme !== 'function') return;
          if (shell.getTheme() === next) return;
          shell.setTheme(next);
          syncThemeOptions(parentEl);
        });
      })(options[i]);
    }

    if (shell && typeof shell.addThemeChangeListener === 'function') {
      parentEl._themeListener = function () { syncThemeOptions(parentEl); };
      shell.addThemeChangeListener(parentEl._themeListener);
    }
  }

  function syncSkipPermissionUi(parentEl, enabled) {
    const input = parentEl.querySelector('#settings-skip-permission-input');
    const badge = parentEl.querySelector('#settings-skip-risk-badge');
    if (input) input.checked = !!enabled;
    if (badge) badge.hidden = !enabled;
  }

  function loadGeneralSecuritySettings(parentEl) {
    fetch('/api/config')
      .then((res) => {
        if (!res.ok) throw new Error('fetch failed');
        return res.json();
      })
      .then((data) => {
        if (data && data.error) throw new Error(data.error);

        const loading = parentEl.querySelector('#settings-security-loading');
        const skipCard = parentEl.querySelector('#settings-skip-permission-card');
        const sandboxCard = parentEl.querySelector('#settings-sandbox-card');
        const subAgentCard = parentEl.querySelector('#settings-sub-agents-card');
        const windowsCard = parentEl.querySelector('#settings-use-windows-card');
        if (loading) loading.hidden = true;
        if (skipCard) skipCard.hidden = false;
        if (sandboxCard) sandboxCard.hidden = false;
        if (subAgentCard) subAgentCard.hidden = false;
        if (windowsCard) windowsCard.hidden = false;

        const skipEnabled = data && data.skipPermissionChecks === true;
        syncSkipPermissionUi(parentEl, skipEnabled);
        const subAgentInput = parentEl.querySelector('#settings-sub-agents-input');
        if (subAgentInput) subAgentInput.checked = !data || data.enableSubAgents !== false;
        syncUseWindowsUi(parentEl, data);

        const sandbox = parentEl.querySelector('#settings-sandbox-input');
        if (sandbox) {
          sandbox.checked = data.sandboxEnabled === true;
          sandbox.disabled = false;
        }

        bindGeneralSecurityEvents(parentEl);
      })
      .catch(() => {
        const loading = parentEl.querySelector('#settings-security-loading');
        const skipCard = parentEl.querySelector('#settings-skip-permission-card');
        const sandboxCard = parentEl.querySelector('#settings-sandbox-card');
        const subAgentCard = parentEl.querySelector('#settings-sub-agents-card');
        const windowsCard = parentEl.querySelector('#settings-use-windows-card');
        if (loading) {
          loading.textContent = t('settings.security.failed');
          loading.classList.add('is-error');
        }
        if (skipCard) skipCard.hidden = false;
        if (sandboxCard) sandboxCard.hidden = false;
        if (subAgentCard) subAgentCard.hidden = false;
        if (windowsCard) windowsCard.hidden = false;
        bindGeneralSecurityEvents(parentEl);
        if (window.Notification) window.Notification.error(t('settings.security.loadFailed'));
      });
  }

  function syncUseWindowsUi(parentEl, data) {
    const input = parentEl.querySelector('#settings-use-windows-input');
    const desc = parentEl.querySelector('#settings-use-windows-desc');
    const supported = !data || data.useWindowsSupported !== false;
    if (input) {
      input.checked = !!(data && data.useWindows === true);
      input.disabled = !supported;
      input.dataset.supported = supported ? '1' : '0';
    }
    if (desc && !supported) {
      desc.textContent = t('settings.windows.unsupported');
    }
  }

  function bindGeneralSecurityEvents(parentEl) {
    if (parentEl._securityBound) return;
    parentEl._securityBound = true;

    const windowsInput = parentEl.querySelector('#settings-use-windows-input');
    if (windowsInput) {
      windowsInput.addEventListener('change', () => {
        if (windowsInput.dataset.supported === '0') {
          windowsInput.checked = false;
          return;
        }
        const next = windowsInput.checked;
        windowsInput.disabled = true;
        fetch('/api/config/use-windows', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ useWindows: next }),
        })
          .then((res) => { return res.json().then((body) => ({ ok: res.ok, body })); })
          .then((result) => {
            if (result.ok && result.body.success) {
              windowsInput.checked = result.body.useWindows === true;
              if (window.Notification) {
                window.Notification.success(
                  windowsInput.checked
                    ? t('settings.windows.on')
                    : t('settings.windows.off')
                );
              }
            } else {
              windowsInput.checked = !next;
              if (window.Notification) {
                window.Notification.error((result.body && result.body.error) || t('common.updateFailed'));
              }
            }
          })
          .catch(() => {
            windowsInput.checked = !next;
            if (window.Notification) window.Notification.error(t('common.updateFailed'));
          })
          .finally(() => {
            windowsInput.disabled = windowsInput.dataset.supported === '0';
          });
      });
    }

    const subAgentInput = parentEl.querySelector('#settings-sub-agents-input');
    if (subAgentInput) {
      subAgentInput.addEventListener('change', () => {
        const next = subAgentInput.checked;
        subAgentInput.disabled = true;
        fetch('/api/config/sub-agents', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enableSubAgents: next }),
        })
          .then((res) => { return res.json().then((body) => ({ ok: res.ok, body })); })
          .then((result) => {
            if (result.ok && result.body.success) {
              subAgentInput.checked = result.body.enableSubAgents !== false;
              if (window.Notification) {
                window.Notification.success(
                  subAgentInput.checked
                    ? t('settings.subagents.on')
                    : t('settings.subagents.off')
                );
              }
            } else {
              subAgentInput.checked = !next;
              if (window.Notification) {
                window.Notification.error((result.body && result.body.error) || t('common.updateFailed'));
              }
            }
          })
          .catch(() => {
            subAgentInput.checked = !next;
            if (window.Notification) window.Notification.error(t('common.updateFailed'));
          })
          .finally(() => { subAgentInput.disabled = false; });
      });
    }

    const skipInput = parentEl.querySelector('#settings-skip-permission-input');
    if (skipInput) {
      skipInput.addEventListener('change', () => {
        const next = skipInput.checked;
        skipInput.disabled = true;
        fetch('/api/config/skip-permission-checks', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ skipPermissionChecks: next }),
        })
          .then((res) => { return res.json().then((body) =>  ({ ok: res.ok, body })); })
          .then((result) => {
            if (result.ok && result.body.success) {
              syncSkipPermissionUi(parentEl, result.body.skipPermissionChecks === true);
              if (window.Notification) {
                window.Notification.success(
                  result.body.skipPermissionChecks
                    ? t('settings.skip.on')
                    : t('settings.skip.off')
                );
              }
            } else {
              skipInput.checked = !next;
              syncSkipPermissionUi(parentEl, skipInput.checked);
              if (window.Notification) {
                window.Notification.error((result.body && result.body.error) || t('common.updateFailed'));
              }
            }
          })
          .catch(() => {
            skipInput.checked = !next;
            syncSkipPermissionUi(parentEl, skipInput.checked);
            if (window.Notification) window.Notification.error(t('common.updateFailed'));
          })
          .finally(() => { skipInput.disabled = false; });
      });
    }

    const sandbox = parentEl.querySelector('#settings-sandbox-input');
    sandbox?.addEventListener('change', async () => {
      const enabled = sandbox.checked;
      sandbox.disabled = true;
      try {
        const res = await fetch('/api/config/sandbox', {
          method: 'PATCH', headers: {'Content-Type':'application/json'},
          body: JSON.stringify({sandboxEnabled:enabled}),
        });
        const body = await res.json();
        if (!res.ok || !body.success || body.sandboxEnabled !== enabled) throw Error();
        if (body.compatibilitySandbox) window.Notification?.error?.(t('settings.sandbox.fallback'));
        else window.Notification?.success?.(t(enabled ? 'settings.sandbox.on' : 'settings.sandbox.off'));
      } catch {
        sandbox.checked = !enabled;
        window.Notification?.error?.(t('common.updateFailed'));
      } finally { sandbox.disabled = false; }
    });
  }

  function syncThemeOptions(panelEl) {
    if (!panelEl) return;
    const shell = window.AppShell;
    const theme = (shell && typeof shell.getTheme === 'function') ? shell.getTheme() : 'dark';
    const options = panelEl.querySelectorAll('.settings-theme-option');
    for (let i = 0; i < options.length; i++) {
      const btn = options[i];
      const on = btn.getAttribute('data-theme') === theme;
      btn.classList.toggle('is-active', on);
      btn.setAttribute('aria-checked', on ? 'true' : 'false');
    }
  }

  function render(parentEl) {
    container = parentEl;

    const showSetupBanner = window.AppRouter
      && window.AppRouter.isSetupRequired
      && window.AppRouter.isSetupRequired();
    activeTab = showSetupBanner ? 'model' : 'general';

    parentEl.innerHTML =
      '<div class="config-center settings-center">' +
        '<header class="config-center-header">' +
          '<div class="config-center-header-text">' +
            '<h1 class="config-center-title">' + t('settings.title') + '</h1>' +
            '<p class="config-center-subtitle">' + t('settings.subtitle') + '</p>' +
            '<p class="config-center-format-hint">' + t('settings.apiHint') + '</p>' +
          '</div>' +
        '</header>' +
        '<nav class="config-tabs" role="tablist" aria-label="' + t('settings.tabs') + '">' +
          '<button type="button" class="config-tab' + (activeTab === 'general' ? ' is-active' : '') + '" data-tab="general" role="tab" aria-selected="' + (activeTab === 'general' ? 'true' : 'false') + '">' + t('settings.tab.general') + '</button>' +
          '<button type="button" class="config-tab' + (activeTab === 'model' ? ' is-active' : '') + '" data-tab="model" role="tab" aria-selected="' + (activeTab === 'model' ? 'true' : 'false') + '">' + t('settings.tab.models') + '</button>' +
          '<button type="button" class="config-tab' + (activeTab === 'mcp' ? ' is-active' : '') + '" data-tab="mcp" role="tab" aria-selected="' + (activeTab === 'mcp' ? 'true' : 'false') + '">' + t('settings.tab.mcp') + '</button>' +
        '</nav>' +
        '<div class="config-tab-panels">' +
          '<div class="config-tab-panel' + (activeTab === 'general' ? ' is-active' : '') + '" data-panel="general" role="tabpanel" id="config-tab-general"' + (activeTab === 'general' ? '' : ' hidden') + '></div>' +
          '<div class="config-tab-panel' + (activeTab === 'model' ? ' is-active' : '') + '" data-panel="model" role="tabpanel" id="config-tab-model"' + (activeTab === 'model' ? '' : ' hidden') + '></div>' +
          '<div class="config-tab-panel' + (activeTab === 'mcp' ? ' is-active' : '') + '" data-panel="mcp" role="tabpanel" id="config-tab-mcp"' + (activeTab === 'mcp' ? '' : ' hidden') + '></div>' +
        '</div>' +
      '</div>';

    container = parentEl.querySelector('.config-center') || parentEl;
    bindMobileBlankDismiss(container);

    const tabs = parentEl.querySelectorAll('.config-tab');
    for (let i = 0; i < tabs.length; i++) {
      ((tab) => {
        tab.addEventListener('click', () => {
          setActiveTab(tab.getAttribute('data-tab'));
        });
      })(tabs[i]);
    }

    renderGeneralPanel(parentEl.querySelector('#config-tab-general'));

    if (window.ModelConfigPanel) {
      window.ModelConfigPanel.render(parentEl.querySelector('#config-tab-model'), {
        showSetupBanner
      });
    }

    setActiveTab(activeTab);
  }

  function setActiveTab(tab) {
    if (!tab) return;

    const switching = tab !== activeTab;
    activeTab = tab;

    const tabs = container.querySelectorAll('.config-tab');
    for (let i = 0; i < tabs.length; i++) {
      const on = tabs[i].getAttribute('data-tab') === tab;
      tabs[i].classList.toggle('is-active', on);
      tabs[i].setAttribute('aria-selected', on ? 'true' : 'false');
    }

    const panels = container.querySelectorAll('.config-tab-panel');
    for (let j = 0; j < panels.length; j++) {
      const panelOn = panels[j].getAttribute('data-panel') === tab;
      panels[j].classList.toggle('is-active', panelOn);
      panels[j].hidden = !panelOn;
    }

    if (tab === 'mcp' && window.McpConfigPanel) {
      const mcpEl = container.querySelector('#config-tab-mcp');
      if (mcpEl && !mcpEl.dataset.mounted) {
        mcpEl.dataset.mounted = '1';
        window.McpConfigPanel.render(mcpEl);
      } else if (switching && mcpEl && mcpEl.dataset.mounted) {
        if (window.McpConfigPanel.resume) {
          window.McpConfigPanel.resume();
        } else if (window.McpConfigPanel.reload) {
          window.McpConfigPanel.reload();
        }
      }
    } else if (switching && window.McpConfigPanel && window.McpConfigPanel.pause) {
      window.McpConfigPanel.pause();
    }
  }

  function onDeactivate() {
    if (window.McpConfigPanel && window.McpConfigPanel.pause) {
      window.McpConfigPanel.pause();
    }
    if (container) {
      unbindEtlSettings(container.querySelector('#config-tab-general'));
    }
  }

  function onActivate() {
    if (container) {
      activateEtlSettings(container.querySelector('#config-tab-general'));
    }
  }

  return { render, onActivate, onDeactivate };
})();

export const ConfigPage = SettingsPage;
if (typeof window !== 'undefined') {
  window.ConfigPage = SettingsPage;
}

if (typeof window !== 'undefined') {
  window.SettingsPage = SettingsPage;
}
