import { t } from './i18n.ts';
/**
 * 聊天底部模型下拉选择器。
 * 浮层已统一为 ChatDropdown；本模块只负责拉取 providers + 切换默认 + 写回 label。
 *
 * 用法：
 *   const Model = ChatModelPicker;
 *   Model.init({ chipEl, labelEl });
 *   Model.open();
 *   Model.close();
 *   Model.toggle();
 *   Model.setProviders(providers);
 *   Model.refreshFromServer();
 *   Model.isOpen();
 */

/* exported ChatModelPicker */

export const ChatModelPicker = (() => {

  let elChip = null;
  let elLabel = null;
  let cachedProviders = [];
  let refreshPromise = null;
  let onChange;

  function parseModelNames(modelName) {
    if (window.ModelNames && typeof window.ModelNames.parseModelNames === 'function') {
      return window.ModelNames.parseModelNames(modelName);
    }
    return (modelName || '').split(',').map((s) =>  s.trim()).filter(Boolean);
  }

  function resolveActiveModelName(provider) {
    if (window.ModelNames && typeof window.ModelNames.resolveActiveModelName === 'function') {
      return window.ModelNames.resolveActiveModelName(provider);
    }
    const names = parseModelNames(provider && provider.modelName);
    return names.includes(provider?.activeModelName) ? provider.activeModelName : names[0] || '';
  }

  function isCurrentSelection(provider, modelName, def) {
    if (!def || !provider) return false;
    if (def.id && provider.id) {
      return provider.id === def.id && modelName === resolveActiveModelName(def);
    }
    return provider.modelName === def.modelName && modelName === resolveActiveModelName(def);
  }

  function apiUrlGroupLabel(apiUrl) {
    if (window.ModelNames && typeof window.ModelNames.apiUrlGroupLabel === 'function') {
      return window.ModelNames.apiUrlGroupLabel(apiUrl);
    }
    return '';
  }

  function buildItems() {
    const def = cachedProviders.find((p) =>  p.isDefault) || cachedProviders[0];
    const items = [];
    for (let i = 0; i < cachedProviders.length; i++) {
      const p = cachedProviders[i];
      items.push({
        type: 'separator',
        key: `sep-${i}`,
        label: apiUrlGroupLabel(p.apiUrl),
      });
      let names = parseModelNames(p.modelName);
      if (!names.length) {
        names = [p.modelName || p.id || 'model'];
      }
      for (let j = 0; j < names.length; j++) {
        const name = names[j];
        items.push({
          type: 'item',
          key: `${p.id}::${name}`,
          providerId: p.id,
          modelName: name,
          name,
          isCurrent: isCurrentSelection(p, name, def),
        });
      }
    }
    return items;
  }

  function defaultProvider() {
    return cachedProviders.find((p) =>  p.isDefault) || cachedProviders[0] || null;
  }

  function writeLabel() {
    if (!elLabel) return;
    const def = defaultProvider();
    elLabel.textContent = def ? (resolveActiveModelName(def) || t('chat.unconfigured')) : t('chat.unconfigured');
    syncReasoningStepper();
  }

  function syncReasoningStepper() {
    if (!window.ChatReasoningStepper || typeof window.ChatReasoningStepper.setLevels !== 'function') return;
    const def = defaultProvider();
    window.ChatReasoningStepper.setLevels(def && def.reasoningEffort);
  }

  let revision = 0;
  let switching = false;
  let pendingSelection;
  const loadProviders = async () => {
    const response = await fetch('/api/config', {cache:'no-store',signal:AbortSignal.timeout(15000)});
    if (!response.ok) throw Error(t('common.saveFailed'));
    const data = await response.json();
    if (!Array.isArray(data?.providers)) throw Error(t('common.saveFailed'));
    return data.providers;
  };

  // Serialize writes and coalesce clicks. A slow response cannot undo a later
  // selection or overwrite credentials, protocol and model limits from Settings.
  async function selectDefault(target, activeModel) {
    if (!target || (!switching && isCurrentSelection(target, activeModel, defaultProvider()))) return;
    pendingSelection = {providerId:target.id, activeModelName:activeModel};
    if (switching) return;
    switching = true;
    revision++;
    elChip?.setAttribute('aria-busy','true');
    if (elLabel) elLabel.textContent = t('chat.switching');
    let refreshed = false;
    try {
      while (pendingSelection) {
        const selection = pendingSelection;
        pendingSelection = undefined;
        refreshed = false;
        try {
          const response = await fetch('/api/config/active-model', {
            method:'PATCH', headers:{'Content-Type':'application/json'}, body:JSON.stringify(selection),
            signal:AbortSignal.timeout(15000),
          });
          const body = await response.json();
          if (!response.ok || !body.success) throw new Error(body.error || t('common.saveFailed'));
          // A partial acknowledgement needs the same single read-back as a
          // lost response. Do not send a message under an unconfirmed label.
          if (body.providerId !== selection.providerId || body.activeModelName !== selection.activeModelName) {
            throw Error(t('common.saveFailed'));
          }
          cachedProviders = cachedProviders.map(p => p.id === selection.providerId
            ? {...p, isDefault:true, activeModelName:selection.activeModelName} : {...p, isDefault:false});
        } catch (err) {
          // A timeout can occur after the server committed the change. Reconcile
          // once, without another write or a send against the previous provider.
          if (pendingSelection) continue;
          try {
            cachedProviders = await loadProviders();
            refreshed = true;
          } catch { /* Keep the previous label and report the original error. */ }
          const chosen = defaultProvider();
          if (!pendingSelection && !(refreshed && chosen?.id === selection.providerId &&
              resolveActiveModelName(chosen) === selection.activeModelName)) {
            window.Notification.error(t('model.switchFailed', {message:err?.message || err}));
          }
        }
      }
    } finally {
      switching = false;
      elChip?.removeAttribute('aria-busy');
      revision++;
      writeLabel();
      onChange?.(defaultProvider());
      window.AppRouter?.refreshStatus?.();
      if (!refreshed) void refreshFromServer();
    }
  }

  function open() {
    if (!window.ChatDropdown) return;
    // 先确保 providers 已加载：之前在打开前只 fire-and-forget，
    // 用户点 chip 太快就会拿到空数组、显示「暂无可选项」。
    const ensure = cachedProviders.length ? Promise.resolve(cachedProviders) : refreshFromServer();
    Promise.resolve(ensure).then(() => {
      const items = buildItems();
      if (!items.length) {
        window.Notification.info(t('model.none'));
        return;
      }
      // 如果在 await 期间用户已经切换到别的会话、或 dropdown 被关掉了，直接放弃
      if (!elChip) return;
      const chipRect = elChip.getBoundingClientRect();
      window.ChatDropdown.open({
        anchor: elChip,
        items,
        variant: 'model',
        placement: 'top',
        placementRef: 'toolbar',
        align: 'start',
        fitContent: true,
        minWidth: Math.ceil(chipRect.width),
        maxWidth: 300,
        onSelect(item) {
          if (!item || item.type === 'separator') return;
          const target = cachedProviders.find((p) =>  p.id === item.providerId);
          if (target) selectDefault(target, item.modelName);
        },
      });
    }).catch(() => window.Notification.error(t('model.none')));
  }

  function close() { if (window.ChatDropdown) window.ChatDropdown.close(); }
  function toggle() {
    if (isOpen()) close();
    else open();
  }
  function isOpen() { return !!(window.ChatDropdown && window.ChatDropdown.isOpen()); }

  function setProviders(providers) {
    if (switching) return;
    revision++;
    cachedProviders = Array.isArray(providers) ? providers : [];
    writeLabel();
    onChange?.(defaultProvider());
  }

  function refreshFromServer() {
    if (switching) return Promise.resolve(cachedProviders);
    if (refreshPromise?.revision === revision) return refreshPromise.request;
    const rev = revision;
    const request = loadProviders()
      .then(providers => {
        if (rev === revision) setProviders(providers);
        return cachedProviders;
      })
      .catch(() => cachedProviders)
      .finally(() => { if (refreshPromise?.request === request) refreshPromise = null; });
    refreshPromise = {revision:rev, request};
    return request;
  }

  function chipClick(e) {
    e.preventDefault();
    e.stopPropagation();
    toggle();
  }
  function init(opts) {
    opts = opts || {};
    elChip?.removeEventListener('click', chipClick);
    elChip = opts.chipEl || null;
    elLabel = opts.labelEl || null;
    onChange = opts.onChange;
    if (elChip) {
      elChip.setAttribute('aria-haspopup', 'menu');
      elChip.setAttribute('aria-expanded', 'false');
      elChip.addEventListener('click', chipClick);
    }
    writeLabel();
  }

  return {
    init,
    isSwitching: () => switching,
    open,
    close,
    toggle,
    setProviders,
    syncInitialLabel(data) {
      if (!elLabel || cachedProviders.length || switching) return;
      const provider = data.providers?.find(p => p.isDefault) || data.providers?.[0];
      const name = provider ? resolveActiveModelName(provider) : data.modelName;
      if (name) elLabel.textContent = name;
    },
    refreshFromServer,
    isOpen,
  };
})();

if (typeof window !== 'undefined') {
  window.ChatModelPicker = ChatModelPicker;
}
