import { t } from './i18n.ts';
import { wt } from './locales/workbench.ts';
import { el, tr } from './review-ui.ts';
import { action } from './views/preview-controls.ts';
import { copyImage, downloadImage, imageMenu } from './views/image-actions.ts';
import { imageZoom } from './views/image-zoom.ts';
import type { TabHost, TabView } from './workspace-types.ts';

export function mountImage(host: TabHost, file: string): TabView {
  const bar = el('div', 'workspace-bar');
  const path = el('strong','workspace-path',file);
  path.title = file;
  const stage = el('div','workspace-image-stage');
  const img = el('img','workspace-image');
  img.alt = file;
  img.dataset.filename = file.split('/').pop();
  img.draggable = false;
  const tools = el('div','workspace-image-tools');
  const open = () => window.ChatImagePreview?.open(img.src, file, img.dataset.filename);
  const zoom = imageZoom(stage, img, tools, open);
  const status = el('div','workspace-status');
  status.setAttribute('role','status');
  const copy = action('copy',t('image.copy'),() => copyImage(img));
  const download = action('download',t('image.download'),() => downloadImage(img));
  const enlarge = action('maximize',t('chat.preview'),open);
  img.oncontextmenu = event => imageMenu(event, img, open);
  bar.append(path,action('reload',tr('刷新图片','Reload image'),refresh),copy,download,enlarge);
  stage.append(img);
  host.page.append(bar, stage, tools, status);
  const observer = new ResizeObserver(zoom.draw);
  observer.observe(stage);
  let controller: AbortController;
  let url: string | undefined;
  function release() {
    controller?.abort();
    if (url) URL.revokeObjectURL(url);
    url = undefined;
  }
  async function refresh() {
    release();
    controller = new AbortController();
    const {signal} = controller;
    img.hidden = tools.hidden = copy.disabled = download.disabled = enlarge.disabled = true;
    status.textContent = wt('source.loading');
    try {
      const res = await fetch('/api/workspace/image', {method:'POST', signal,
        headers:{'Content-Type':'application/json','X-Ice-Workspace':'1'},
        body: JSON.stringify({sessionId:host.session, path:file})});
      if (!res.ok) {
        if (res.status === 403) throw Error(tr('请在本机窗口查看文件。','Open files in the local window.'));
        const reason = (await res.json()).error;
        throw Error(reason?.includes('20 MB') ? tr('图片超过 20 MB，无法预览。','Image exceeds the 20 MB limit.') : t('image.unavailable'));
      }
      const data = await res.blob();
      if (signal.aborted) return;
      url = URL.createObjectURL(data);
      img.src = url;
      await img.decode();
      if (signal.aborted) return;
      img.hidden = tools.hidden = copy.disabled = download.disabled = enlarge.disabled = false;
      zoom.reset();
      status.textContent = img.naturalWidth + ' × ' + img.naturalHeight + ' · ' + data.size.toLocaleString() + ' B';
    } catch (error) {
      if (signal.aborted) return;
      status.textContent = error instanceof Error && error.name === 'Error' ? error.message : t('image.unavailable');
      release();
    }
  }
  void refresh();
  return { refresh, dispose() { observer.disconnect(); release(); } };
}
