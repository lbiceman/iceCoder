import { intlLocale } from './i18n.ts';
import { checkStateLabel, wt } from './locales/workbench.ts';
import type { TabHost } from './workspace-types.ts';
import type { Delivery } from '../../types/github-delivery.ts';
import { current, el, button, useReviewPrompt } from './review-ui.ts';
import { reviewDraft } from './review-drafts.ts';

interface DeliveryControls {
  id: string;
  host: TabHost;
  area: HTMLElement;
  feedback: HTMLElement;
  pending: () => boolean;
  read: (signal:AbortSignal) => Promise<Delivery>;
  mutate: (body:object, confirm:string, onSuccess:()=>void) => Promise<void>;
}

/** Reads may retry. A write is only issued by a confirmed button click. */
export function createDeliveryPanel({id, host, area, feedback, pending, read, mutate}: DeliveryControls) {
  let watching = false;
  let onlyFailures = false;
  let failures = 0;
  let poll: ReturnType<typeof setTimeout> | undefined;
  let controller: AbortController | undefined;
  function stop() {
    clearTimeout(poll);
    watching = false;
    onlyFailures = false;
    failures = 0;
    controller?.abort();
    controller = undefined;
  }
  function editing() {
    return area.contains(document.activeElement) && !!document.activeElement?.matches('input,textarea');
  }
  function schedule() {
    clearTimeout(poll);
    if (!watching) return;
    const delay = failures ? Math.min(120_000, 5000 * 2 ** Math.min(5, failures - 1)) : 45_000;
    const tick = () => {
      if (!watching || !host.isOpen() || current() !== id) return;
      if (document.hidden || !host.page.getClientRects().length || pending() || editing()) poll = setTimeout(tick, 10_000);
      else void refresh(true);
    };
    poll = setTimeout(tick, delay);
  }
  async function refresh(automatic = false) {
    clearTimeout(poll);
    controller?.abort();
    const request = controller = new AbortController();
    const active = () => controller === request && host.isOpen() && current() === id;
    try {
      const data = await read(request.signal);
      if (!active() || (automatic && (editing() || pending()))) return;
      const top = area.querySelector('.ir-delivery')?.scrollTop ?? 0;
      failures = 0;
      feedback.textContent = '';
      render(data);
      const panel = area.querySelector('.ir-delivery');
      if (panel) panel.scrollTop = top;
    } catch (error) {
      if (!active()) return;
      failures++;
      const message = (error as Error).message;
      if (area.querySelector('.ir-delivery')) {
        feedback.textContent = message + (watching
          ? wt('delivery.retrying')
          : wt('delivery.previous'));
      } else {
        area.replaceChildren(el('p','ir-empty',message),button(wt('delivery.retry'), () => refresh()));
      }
    } finally {
      if (active()) schedule();
    }
  }

  function render(view: Delivery) {
    const content=el('div','ir-context ir-delivery');
    const {pr,ci,branch,base,pushed,head,repo}=view;
    const short = (sha:string)=>sha.slice(0,10);
    content.append(el('span','ir-repo',repo+'  /  '+branch+' → '+base),
      el('h2','',pr?'#'+pr.number+'  '+pr.title:wt('delivery.newDraft')));
    if (pr) {
      const link = el('a','',wt('delivery.github'));
      link.href=pr.url;
      link.target='_blank';
      link.rel='noopener noreferrer';
      content.append(link);
    }
    const badges=el('div','ir-ci-state');
    const requests = (view.reviews?.decisions ?? []).filter(r=>r.state === 'changes_requested');
    const reviewWarning = requests.length ? wt('delivery.changesPending') :
      view.reviews?.partial ? wt('delivery.reviewsPending') : '';
    const state=el('strong','',!view.matchesHead?wt('delivery.different')
      :view.dirty?wt('delivery.dirty')
      :!ci.complete?wt('delivery.incomplete')
      :ci.state==='failure'?wt('delivery.failed')
      :ci.state==='pending'?wt('delivery.pending'):reviewWarning || (view.verified?wt('delivery.passed'):wt('delivery.unverified')));
    state.dataset.state=view.verified && !reviewWarning?'ok':ci.state==='failure'?'error':'wait';
    badges.append(state,el('code','',view.matchesHead?short(head):'HEAD '+short(head)+' · origin '+short(pushed)));
    const watch=button(watching?wt('delivery.unwatch'):wt('delivery.watch'),()=>{
      watching = !watching;
      clearTimeout(poll);
      watch.textContent = watching ? wt('delivery.unwatch') : wt('delivery.watch');
      watch.setAttribute('aria-pressed', String(watching));
      if (watching) schedule();
    });
    watch.setAttribute('aria-pressed',String(watching));
    badges.append(watch);
    content.append(badges);
    content.append(el('small', 'ir-updated', wt('delivery.updated', { time: new Date().toLocaleTimeString(intlLocale()) })));
    if(!pr) {
      const store = reviewDraft('pr', id, repo, branch, base);
      const draft = store.read() ?? { title:branch, body:'', revision:head };
      if (draft.revision !== head) content.append(el('p', 'ir-change-note',
        wt('delivery.changed')));
      const title=el('input');
      title.value=draft.title;
      title.maxLength=200;
      title.ariaLabel=wt('delivery.title');
      const desc=el('textarea');
      desc.value=draft.body;
      desc.rows=4;
      desc.maxLength=30000;
      desc.placeholder=wt('delivery.description');
      desc.ariaLabel=desc.placeholder;
      title.oninput = desc.oninput = () => store.write({ title:title.value, body:desc.value, revision:head });
      const publish=button(wt('delivery.create'),()=>{
        if(!title.value.trim())return title.focus();
        void mutate({action:'createDraft',confirm:true,version:view.version,title:title.value,body:desc.value},
          wt('delivery.confirmCreate')+'\n'+repo+' · '+branch+' → '+base+' · '+short(head)+'\n'+title.value+'\n'+desc.value, () => store.clear());
      });
      publish.disabled=!view.matchesHead || view.dirty || head===view.baseHead;
      content.append(title,desc,publish);
      if(publish.disabled)content.append(el('p','',wt('delivery.pushFirst')));
    }
    const failed=ci.details.filter(d=>!['success','skipped','neutral','pending'].includes(d.state));
    const recent=view.comments.filter(c=>c.current);
    const decisions = view.reviews?.decisions ?? [];
    if (view.reviews?.partial) content.append(el('p','ir-change-note',wt('delivery.partialReviews')));
    if (decisions.length) {
      content.append(el('strong','',wt('delivery.reviewSummary',{approved:decisions.length-requests.length,changes:requests.length})));
      for (const request of requests) content.append(el('p','ir-change-note','@'+request.author+' · '+request.text));
    }
    if(failed.length || recent.length || requests.length)content.append(button(wt('delivery.investigate'),async ()=>{
      if (current() !== id || pending()) return;
      const check = controller;
      feedback.textContent = wt('delivery.recheck');
      let fresh: Delivery;
      try { fresh = await read(check!.signal); }
      catch (error) {
        if (controller === check && current() === id) feedback.textContent = (error as Error).message;
        return;
      }
      if (!host.isOpen() || controller !== check || current() !== id || pending()) return;
      const evidence = (d:Delivery) => JSON.stringify([d.version,d.ci,d.reviews,d.comments,d.annotations,d.commentsPartial,d.annotationsPartial]);
      if (evidence(fresh) !== evidence(view)) {
        render(fresh);
        feedback.textContent = wt('delivery.stale');
        return;
      }
      if (!fresh.matchesHead || fresh.dirty) {
        feedback.textContent = wt('delivery.reconcile');
        return;
      }
      host.toChat();
      useReviewPrompt(wt('delivery.investigatePrompt')
        +'\n'+JSON.stringify({repo,branch,pushed,failed:failed.slice(0, 8),annotations:fresh.annotations,
          requests:requests.slice(0,8),comments:fresh.comments.filter(c=>c.current).slice(0, 8)}).slice(0,8000));
    }));
    content.append(el('h3','',wt('delivery.results', { passed: ci.details.filter(r=>r.state==='success').length, total: ci.details.length })));
    if (!ci.complete) content.append(el('p','ir-change-note',wt('delivery.partial')));
    if (!failed.length) onlyFailures = false;
    const failedSet = new Set(failed);
    const rows = el('div','ir-checks');
    if (failed.length && failed.length < ci.details.length) {
      const toggle=button('',()=>{
        onlyFailures = !onlyFailures;
        applyFilter();
      });
      const applyFilter=()=>{
        toggle.textContent=onlyFailures ? wt('delivery.showAll')
          : wt('delivery.showIssues')+' · '+failed.length;
        toggle.setAttribute('aria-pressed',String(onlyFailures));
        rows.querySelectorAll<HTMLElement>('[data-nonfailure]').forEach(row=>{ row.hidden=onlyFailures; });
      };
      applyFilter();
      content.append(toggle);
    }
    for(const check of [...failed,...ci.details.filter(d=>!failedSet.has(d))]) {
      const row=el('div','ir-memory ir-check');
      if (!failedSet.has(check)) {
        row.dataset.nonfailure='true';
        row.hidden=onlyFailures;
      }
      const tag=el('code','',checkStateLabel(check.state));
      tag.dataset.state=check.state==='success'?'ok':failedSet.has(check)?'error':'wait';
      row.append(el('strong','',check.name),tag);
      if(check.summary)row.append(el('span','',check.summary));
      rows.append(row);
    }
    content.append(rows);
    function location(prefix:string, file:string, line:number|null, currentRevision:boolean) {
      const label = prefix+file+(line?' · '+line:'');
      if (!currentRevision || !view.matchesHead || view.dirty || !file || /[:\\\x00-\x1f]/.test(file) ||
          file.split('/').some(p=>!p || p==='.' || p==='..')) return el('strong','',label);
      const jump = button(label, () => {
        if (host.isOpen() && current() === id) host.openFile(file,Number.isSafeInteger(line) && line > 0 ? line : undefined);
      },'ir-delivery-location');
      jump.title = wt('delivery.openLocation');
      return jump;
    }
    for (const a of view.annotations ?? []) {
      content.append(location(a.check+' · ',a.path,a.line,true), el('p','',a.message));
    }
    if (view.annotationsPartial || view.commentsPartial) content.append(el('p','ir-change-note',
      wt('delivery.partialNotes')));
    content.append(el('h3','',wt('delivery.recent')+' · '+view.comments.length));
    for(const c of view.comments) {
      content.append(location(c.current?'':wt('delivery.older'),c.path,c.line,c.current),el('p','',c.text));
    }
    area.replaceChildren(content);
  }


  return { stop, refresh };
}
