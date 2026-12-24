export type ReviewSection = 'git' | 'trees' | 'delivery' | 'context';
export type WorkspaceTool = 'execution' | 'review' | 'files' | 'file' | 'terminal' | 'preview';
export type WorkspaceTarget = WorkspaceTool | ReviewSection | 'toggle';

export interface TabHost {
  page: HTMLElement;
  session: string;
  label: (name: string, title?: string) => void;
  openFile: (file: string, line?: number) => void;
  filesChanged: () => void;
  canReturn: () => boolean;
  returnToSource: () => boolean;
  openPreview: (url: URL) => void;
  close: () => void;
  toChat: () => void;
  isOpen: () => boolean;
}
export interface TabView {
  refresh?: () => void;
  syncBackButton?: () => void;
  activate?: (target?: WorkspaceTarget) => void;
  deactivate?: () => void;
  restore?: (state: ViewPosition) => void;
  position?: () => ViewPosition;
  dispose?: () => void;
  url?: string;
  navigate?: (url: URL) => void;
  goToLine?: (line: number) => void;
}

export interface ViewPosition {
  top?: number;
  left?: number;
  line?: number;
  directory?: string;
  query?: string;
  folded?: number[];
  section?: ReviewSection;
  compact?: boolean;
}
