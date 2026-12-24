interface Upload {
  fileId: string;
  filename?: string;
  size?: number;
}

interface PendingUpload extends Partial<Upload> {
  localId?: string;
  status?: string;
}

interface PendingImage {
  dataUrl: string;
  file: File | null;
}

interface ReuseContent {
  text?: string;
  skills?: string[];
  fileRefs?: string[];
  uploadedFiles?: Upload[];
  images?: string[];
}

interface ComposerDraft {
  text?: string;
  skills?: string[];
  fileRefs?: string[];
  uploadedFiles?: PendingUpload[];
  pendingImages?: PendingImage[];
}

function appendUnique<T>(current: T[] | undefined, incoming: T[], keyOf: (value: T) => string): T[] {
  const out = Array.isArray(current) ? current.slice() : [];
  const seen = new Set(out.map(keyOf));
  for (const value of incoming) {
    const key = keyOf(value);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(value);
  }
  return out;
}

function mergeText(current: string, incoming: string): string {
  if (!incoming) return current;
  const trimmed = current.replace(/\u00A0/g, ' ').trim();
  if (!trimmed) return incoming;
  if (trimmed === incoming || trimmed.endsWith('\n' + incoming)) return current;
  return trimmed + '\n' + incoming;
}

// 复用历史消息时保留现有上传对象（包括上传中且尚无 fileId 的对象）和原始路径写法。
export function reuseComposerContent(payload: ReuseContent, current?: ComposerDraft) {
  const uploadedFiles = (payload.uploadedFiles ?? []).filter(file => file?.fileId).map(file => ({
    localId: 'reuse-' + file.fileId,
    fileId: file.fileId,
    filename: file.filename || 'file',
    status: 'ready',
    ...(Number.isFinite(file.size) ? { size: file.size } : {}),
  }));
  const pendingImages = (payload.images ?? []).filter(Boolean).map(dataUrl => ({ dataUrl, file: null }));
  const text = payload.text ?? '';
  const skills = payload.skills ?? [];
  const fileRefs = payload.fileRefs ?? [];
  if (!current) return { text, skills: [...skills], fileRefs: [...fileRefs], uploadedFiles, pendingImages };
  const removePrefix = (name: string) => String(name || '').replace(/^#/, '');
  return {
    text: mergeText(current.text ?? '', text),
    skills: appendUnique(current.skills, skills.map(removePrefix), name => removePrefix(name).toLowerCase()),
    fileRefs: appendUnique(current.fileRefs, fileRefs, path => String(path || '').replace(/\\/g, '/').toLowerCase()),
    uploadedFiles: appendUnique<PendingUpload>(current.uploadedFiles, uploadedFiles, file => file?.fileId),
    pendingImages: appendUnique<PendingImage>(current.pendingImages, pendingImages, image => image?.dataUrl),
  };
}
