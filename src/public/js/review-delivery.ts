import { intlLocale } from './i18n.ts';
import { checkStateLabel, wt } from './locales/workbench.ts';
import type { TabHost } from './workspace-types.ts';
import type { Delivery } from '../../types/github-delivery.ts';
import { current, el, button, useReviewPrompt } from './review-ui.ts';
import { reviewDraft } from './review-drafts.ts';
import { checkLink, deliveryEvidence, followup, forgetFailures, isIssue, trackFailures } from './models/ci-followup.ts';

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
  const pageSize = 8;
  let shown = pageSize;
  let revision = '';
  let rendered = '';
  const updated = () => wt('delivery.updated', { time: new Date().toLocaleTimeString(intlLocale()) });
  let failures = 0;
  let poll: ReturnType<typeof setTimeout> | undefined;
  let controller: AbortController | undefined;
  let investigating = false;
  function stop() {
    clearTimeout(poll);
    watching = false;
    onlyFailures = false;
    shown = pageSize;
    rendered = '';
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
      if (document.hidden || !host.page.getClientRects().length || pending() || investigating || editing()) poll = setTimeout(tick, 10_000);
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
      if (!active() || (automatic && (editing() || pending() || investigating))) return;
      const top = area.querySelector('.ir-delivery')?.scrollTop ?? 0;
      failures = 0;
      feedback.textContent = '';
      // A heartbeat should not reset focus, selection, or expanded results.
      const clock = area.querySelector<HTMLElement>('.ir-delivery .ir-updated');
      if (automatic && clock && rendered === JSON.stringify(data)) {
        clock.textContent = updated();
        return;
      }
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
    const key = JSON.stringify([repo,branch,pushed,base,view.baseHead,pr?.number]);
    if (revision !== key) {
      revision = key;
      shown = pageSize;
      onlyFailures = false;
    }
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
    const mergeWarning = pr?.mergeability === 'conflict' ? wt('delivery.conflict')
      : pr?.mergeability === 'draft' ? wt('delivery.mergeDraft')
      : pr?.mergeability === 'behind' ? wt('delivery.mergeBehind')
      : pr?.mergeability === 'blocked' ? wt('delivery.mergeBlocked')
      : pr?.mergeability === 'checking' ? wt('delivery.mergeChecking')
      : pr?.mergeability === 'unknown' ? wt('delivery.mergeUnknown') : '';
    const state=el('strong','',!view.matchesHead?wt('delivery.different')
      :view.dirty?wt('delivery.dirty')
      :!ci.complete?wt('delivery.incomplete')
      :ci.state==='failure'?wt('delivery.failed')
      :ci.state==='pending'?wt('delivery.pending'):mergeWarning || reviewWarning || (view.verified?wt('delivery.passed'):wt('delivery.unverified')));
    state.dataset.state=ci.state==='failure' || pr?.mergeability==='conflict' ? 'error'
      :view.verified && !reviewWarning && !mergeWarning ? 'ok' : 'wait';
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
    if (mergeWarning && state.textContent !== mergeWarning) content.append(el('p','ir-change-note',mergeWarning));
    const tracked = followup(id,view);
    if (tracked) {
      if (view.verified && !tracked.passed) {
        state.textContent = wt('delivery.verifyMissing');
        state.dataset.state = 'wait';
      }
      const follow = el('div','ir-followup');
      const status = el('span','',wt(tracked.passed ? 'delivery.followed' : 'delivery.following',
        {head:short(tracked.head),n:tracked.total}));
      status.dataset.state = tracked.passed ? 'ok' : 'wait';
      status.setAttribute('role','status');
      follow.append(status);
      if (tracked.unresolved.length) {
        const names = tracked.unresolved.slice(0,3).join(' · ') + (tracked.unresolved.length > 3 ? ' …' : '');
        follow.append(el('small','',wt('delivery.unresolved',{names})));
      }
      follow.append(button(wt('delivery.reverify'),()=>{ if (!pending() && !investigating) void refresh(); }),
        button(wt('delivery.dismiss'),()=>{ forgetFailures(id,view); render(view); }));
      content.append(follow);
    }
    content.append(el('small', 'ir-updated', updated()));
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
    const failed=ci.details.filter(isIssue);
    const recent=view.comments.filter(c=>c.current);
    const decisions = view.reviews?.decisions ?? [];
    if (view.reviews?.partial) content.append(el('p','ir-change-note',wt('delivery.partialReviews')));
    if (decisions.length) {
      content.append(el('strong','',wt('delivery.reviewSummary',{approved:decisions.length-requests.length,changes:requests.length})));
      for (const request of requests) content.append(el('p','ir-change-note','@'+request.author+' · '+request.text));
    }
    if (pr?.mergeability === 'conflict') {
      content.append(button(wt('delivery.analyzeConflict'), () => void investigate(true)));
    }
    if (failed.length || recent.length || requests.length) {
      content.append(button(wt('delivery.investigate'), () => void investigate(false)));
    }
    async function investigate(conflictOnly:boolean) {
      if (current() !== id || pending() || investigating || !controller) return;
      const check = controller;
      investigating = true;
      feedback.textContent = wt('delivery.recheck');
      let fresh: Delivery;
      try { fresh = await read(check.signal); }
      catch (error) {
        if (controller === check && current() === id) feedback.textContent = (error as Error).message;
        return;
      } finally { investigating = false; }
      if (!host.isOpen() || controller !== check || current() !== id || pending()) return;
      const evidence = (d:Delivery) => JSON.stringify([d.version,d.pr?.mergeability,d.ci,d.reviews,d.comments,d.annotations,d.commentsPartial,d.annotationsPartial]);
      if (evidence(fresh) !== evidence(view)) {
        render(fresh);
        feedback.textContent = wt('delivery.stale');
        return;
      }
      if (!fresh.matchesHead || fresh.dirty) {
        feedback.textContent = wt('delivery.reconcile');
        return;
      }
      feedback.textContent = '';
      if (conflictOnly) {
        const {repo,branch,pushed,base,baseHead} = fresh;
        host.toChat();
        useReviewPrompt(wt('delivery.conflictPrompt') + '\n' + JSON.stringify({repo,branch,pushed,base,baseHead}));
        return;
      }
      trackFailures(id,fresh);
      if (failed.length) render(fresh);
      host.toChat();
      useReviewPrompt(wt('delivery.investigatePrompt') + '\n' + deliveryEvidence(fresh));
    }
    content.append(el('h3','',wt('delivery.results', { passed: ci.details.filter(r=>r.state==='success').length, total: ci.details.length })));
    if (!ci.complete) content.append(el('p','ir-change-note',wt('delivery.partial')));
    if (!failed.length) onlyFailures = false;
    const ordered = [...failed, ...ci.details.filter(d=>d.state==='pending'),
      ...ci.details.filter(d=>!isIssue(d) && d.state!=='pending')];
    const rows = el('div','ir-checks');
    const more = button('',()=>{
      const total = onlyFailures ? failed.length : ordered.length;
      shown = shown < total ? shown + pageSize : pageSize;
      renderChecks();
    });
    if (failed.length && failed.length < ci.details.length) {
      const toggle=button('',()=>{
        onlyFailures = !onlyFailures;
        shown = pageSize;
        applyFilter();
        renderChecks();
      });
      const applyFilter=()=>{
        toggle.textContent=onlyFailures ? wt('delivery.showAll')
          : wt('delivery.showIssues')+' · '+failed.length;
        toggle.setAttribute('aria-pressed',String(onlyFailures));
      };
      applyFilter();
      content.append(toggle);
    }
    function renderChecks() {
      const list = onlyFailures ? failed : ordered;
      const fragment = document.createDocumentFragment();
      for(const check of list.slice(0,shown)) {
        const row=el('div','ir-memory ir-check');
        const tag=el('code','',checkStateLabel(check.state));
        tag.dataset.state=check.state==='success'?'ok':isIssue(check)?'error':'wait';
        const name = el('strong','',check.name);
        const url = checkLink(repo,check);
        if (url) {
          const link = el('a','ir-run',check.name + ' ↗');
          link.href=url;
          link.target='_blank';
          link.rel='noopener noreferrer';
          link.title = wt('delivery.openCheck');
          name.replaceChildren(link);
        }
        row.append(name,tag);
        if(check.summary)row.append(el('span','',check.summary));
        fragment.append(row);
      }
      rows.replaceChildren(fragment);
      more.hidden = list.length <= pageSize;
      more.textContent = shown < list.length ? wt('delivery.moreChecks',{n:list.length-shown}) : wt('delivery.lessChecks');
    }
    renderChecks();
    content.append(rows,more);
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
    rendered = JSON.stringify(view);
  }


  return { stop, refresh };
}
