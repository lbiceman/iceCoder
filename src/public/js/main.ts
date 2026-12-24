/**
 * Vite 入口文件。
 * 首屏加载聊天与导航，次级页面由 page-registry 按需加载。
 * CSS 通过 index.html 的 <link> 标签加载，兼容非 Vite 环境。
 */
import { taskStopNoticeApi } from '../../harness/task-stop-notice.ts';
import './i18n.ts';
import './window-chrome.ts';
import './icon.ts';
import './notification.ts';
import './modal.ts';
import './menu.ts';
import './diff-viewer.ts';
import './etl-prefs.ts';
import './model-names.ts';
import './config-model-panel.ts';
import './config-mcp-panel.ts';
import './config-page.ts';
import './session-pet.js';
import './chat-websocket.ts';
import './chat-session.ts';
import './chat-session-store.ts';
import './chat-session-sidebar.ts';
import './chat-markdown.ts';
import './chat-ui.ts';
import './chat-image-preview.ts';
import './review-actions.ts';
import './chat-welcome.ts';
import './chat-dropdown.ts';
import './chat-commands.ts';
import './chat-model-picker.ts';
import './chat-reasoning-stepper.ts';
import './chat-file.ts';
import './chat-qr.ts';
import './chat-pet-bridge.ts';
import './chat-etl-shell-dock.ts';
import './etl-chronicle.ts';
import './chat-execution-plan.ts';
import './chat-execution-flow-store.ts';
import './chat-execution-plan-bridge.ts';
import './tool-trace-format.ts';
import './tool-display-history.ts';
import './chat-virtual-history.ts';
import './chat-staircase-nav.ts';
import './chat-bg-task-chip.ts';
import './chat-agent-cards.ts';
import './chat-agent-session-drawer.ts';
import './chat-skills.ts';
import './chat-file-ref.ts';
import './composer-reuse.ts';
import './shell/mobile-session-drawer.ts';
import './shell/mobile-composer-host.ts';
import './shell/mobile-shell.ts';
import './pages/mobile/mobile-work-page.ts';
import './pages/mobile/mobile-chat-page.ts';
import './pages/mobile/mobile-config-page.ts';
import './chat-task-queue.ts';
import './chat-shell-dock.ts';
import './chat-ws-stream-handlers.ts';
import './chat-ws-session-handlers.ts';
import './chat-ws-restore-handlers.ts';
import './chat-ws-bg-task-handlers.ts';
import './chat-page.ts';
import './knowledge-tabs.ts';
import './task-tabs.ts';
import './app.ts';

window.TaskStopNotice = taskStopNoticeApi;
