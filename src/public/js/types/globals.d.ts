export type EditCommand = 'undo' | 'redo' | 'cut' | 'copy' | 'paste' | 'delete' | 'selectAll';

/** Electron preload 注入；未注入时为 undefined。 */
interface IceDesktopApi {
  webPreview?: {
    onOpen(handler: (sessionId: string, url: string) => void): () => void;
    send(id: number, action: 'open' | 'navigate' | 'bounds' | 'back' | 'forward' | 'reload' | 'stop' | 'close' | 'clear' | 'external',
      value?: string | DOMRectInit | {sessionId: string; url: string}): void;
    subscribe(id: number, handler: (state: { url?: string; busy?: boolean; back?: boolean; forward?: boolean; failed?: boolean;
      logs?: {level: string; text: string}[]; reset?: boolean }) => void): () => void;
  };
  quit?: () => void;
  pickProjectDirectory?: (locale?: string) => Promise<string | null>;
  notifyTaskDone?: (payload: unknown) => void;
  onTaskDoneNotifyClick?: (handler: (sessionId: string) => void) => void;
  onScreenPingPaste?: (handler: (dataUrl: string) => void) => void;
  getScreenPing?: () => Promise<{ supported: boolean; enabled: boolean; cropWidth: number; cropHeight: number }>;
  setScreenPing?: (patch: { enabled?: boolean; cropWidth?: number; cropHeight?: number }) => Promise<{ supported: boolean; enabled: boolean; cropWidth: number; cropHeight: number }>;
  windowControls?: boolean;
  windowChrome?: 'overlay' | 'traffic-lights';
  windowSetTitleBarOverlay?: (colors: { color: string; symbolColor: string }) => void;
  windowMinimize?: () => void;
  windowToggleMaximize?: () => void;
  windowClose?: () => void;
  windowEdit?: (command: EditCommand) => void;
  windowGetChromeState?: (locale?: string) => Promise<{ maximized: boolean; focused: boolean; version?: string; electron?: string; chrome?: string }>;
  onWindowMaximized?: (handler: (maximized: boolean) => void) => () => void;
  onWindowFocus?: (handler: (focused: boolean) => void) => () => void;
  [key: string]: unknown;
}

interface IceUiNotify {
  notify?: (message: string, type?: string, opts?: unknown) => unknown;
  [key: string]: unknown;
}

declare global {
  interface Window {
    iceDesktop?: IceDesktopApi;
    WindowChrome?: { mount: () => void };
    UI?: IceUiNotify;
    AppIcon?: any;
    Notification?: any;
    Modal?: any;
    DiffViewer?: any;
    EtlPrefs?: any;
    ModelNames?: any;
    ToolTraceFormat?: any;
    ToolDisplayHistory?: any;
    ModelConfigPanel?: any;
    McpConfigPanel?: any;
    SettingsPage?: any;
    ConfigPage?: any;
    SessionPet?: any;
    SESSION_PET_DISPLAY_NAME?: string;
    ChatWebSocket?: any;
    ChatSession?: any;
    ChatSessionStore?: any;
    ChatSessionSidebar?: any;
    ChatUI?: any;
    ChatImagePreview?: { bind(): void; open(src: string, alt?: string, filename?: string): void; close(): void };
    ChatWelcome?: any;
    ChatDropdown?: any;
    ChatCommands?: any;
    ChatModelPicker?: any;
    ChatReasoningStepper?: any;
    ChatFile?: any;
    ComposerReuse?: any;
    ChatQR?: any;
    ChatPetBridge?: any;
    TaskStopNotice?: {
      describe: (input: {
        stopReason?: string;
        completionStatus?: string;
        completionReason?: string;
      }) => { summary: string; line: string } | null;
      background: (input: {
        phase?: string;
        stopReason?: string;
        completionStatus?: string;
        completionReason?: string;
      }) => { success: boolean; summary: string } | null;
    };
    EtlShellDock?: any;
    EtlChronicle?: any;
    ChatExecutionPlan?: any;
    ChatExecutionFlowStore?: any;
    ChatExecutionPlanBridge?: any;
    ChatVirtualHistory?: any;
    ChatStaircaseNav?: any;
    BgTaskChip?: any;
    ChatSkills?: any;
    ChatFileRef?: any;
    WorkspaceReferences?: {
      snapshot(): { label: string; content: string }[];
      restore(items?: { label: string; content: string }[]): void;
      clear(): void;
      text(): string;
    };
    MobileSessionDrawer?: any;
    MobileComposerHost?: any;
    MobileShell?: any;
    MobileWorkPage?: any;
    MobileChatPage?: any;
    MobileMemoryPage?: any;
    MobileSkillsPage?: any;
    MobileRulesPage?: any;
    MobileConfigPage?: any;
    ChatTaskQueue?: any;
    ChatShellDock?: any;
    ChatWsStreamHandlers?: any;
    ChatWsSessionHandlers?: any;
    ChatWsRestoreHandlers?: any;
    ChatWsBgTaskHandlers?: any;
    ChatAgentCards?: any;
    ChatAgentDrawer?: any;
    ChatPage?: any;
    MemoryPage?: any;
    SkillsPage?: any;
    RulesPage?: any;
    StatsPage?: any;
    AppShell?: any;
    AppRouter?: any;
    [key: string]: any;
  }
}
