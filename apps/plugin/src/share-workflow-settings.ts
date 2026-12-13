import { Dialog } from 'siyuan';
import { shareDisplayName, type Translate } from './document-home.js';
import { previewShareDocuments } from './siyuan-document.js';
import type { PublishTransport } from './publish-transport.js';
import { SiteError, type Device, type PublishSite, type WorkflowShare } from './site.js';

type Scope = 'tree' | 'notebook';
type Candidate = Awaited<ReturnType<typeof previewShareDocuments>>[number];
const excludedBy = (path: string, ids: Set<string>) => path.slice(1).split('/').some((id) => ids.has(id));

export function createWorkflowSettings(share: WorkflowShare, options: {
  t: Translate; site: PublishSite; device: Device; transport: PublishTransport; active: () => boolean;
  readFlags: () => Promise<{ body: boolean; follow: boolean }>;
  writeFlags: (body: boolean, follow: boolean) => Promise<void>;
  setup: (root: HTMLElement) => void;
  mobile: boolean;
  done: (share: WorkflowShare, additions: string[]) => void; close: () => void; error: (error: unknown) => string;
}) {
  const { t } = options;
  let closed = false;
  const dialog = new Dialog({ title: t('homeLinkSettings'), width: 'min(610px, 94vw)', content: `<div class="syp-dialog syp-workflow-settings">
    <p class="syp-document" data-workflow-title></p>
    <label>${t('homeRemark')}<input class="b3-text-field" maxlength="200" data-workflow-remark></label>
    <section class="syp-section"><label class="syp-check-row" data-workflow-body-row><input type="checkbox" data-workflow-body>${t('homeBodyOnSave')}</label>
    <label class="syp-check-row"><input type="checkbox" data-workflow-follow>${t('homeFollowNew')}</label>
    <p class="syp-record-meta">${t('homeFollowHint')}</p>
    <label data-workflow-scope-row>${t('shareScope')} <select class="b3-select" data-workflow-scope>
      <option value="tree">${t('shareScopeTree')}</option><option value="notebook">${t('shareScopeNotebook')}</option></select></label>
    <label class="syp-check-row" data-workflow-local-row><input type="checkbox" data-workflow-local>${t('homeFollowLocal')}</label>
    <details data-workflow-exclusions><summary>${t('homeExcludeBranches')}</summary><div data-workflow-branches></div></details>
    <div class="syp-record-meta" data-workflow-impact aria-live="polite"></div></section>
    <details class="syp-config-help" data-workflow-setup><summary>${t('configHelpTitle')}</summary>
    <p>${t('configHelpSteps')}</p><div class="syp-home-inline"><button class="b3-button b3-button--outline" data-copy-background type="button">${t('copyBackgroundConfig')}</button>
    <button class="b3-button b3-button--outline" data-verify-background type="button">${t('homeVerify')}</button></div>
    <p data-verify-result role="status"></p></details>
    <p data-workflow-status role="status"></p><div class="syp-actions"><button class="b3-button b3-button--text" type="button" data-workflow-retry hidden>${t('sharePickerRetry')}</button><button class="b3-button b3-button--text" type="button" data-workflow-cancel>${t('cancel')}</button>
    <button class="b3-button" type="button" data-workflow-save>${t('homeSaveSettings')}</button></div></div>`,
    destroyCallback: () => { closed = true; options.close(); } });
  const root = dialog.element;
  const get = <T extends HTMLElement = HTMLElement>(s: string) => root.querySelector<T>(s)!;
  const remark = get<HTMLInputElement>('[data-workflow-remark]');
  const body = get<HTMLInputElement>('[data-workflow-body]'), follow = get<HTMLInputElement>('[data-workflow-follow]');
  const local = get<HTMLInputElement>('[data-workflow-local]');
  const scopeInput = get<HTMLSelectElement>('[data-workflow-scope]');
  const exclusions = get<HTMLDetailsElement>('[data-workflow-exclusions]');
  const setup = get<HTMLDetailsElement>('[data-workflow-setup]');
  const status = get('[data-workflow-status]'), impact = get('[data-workflow-impact]');
  const branches = get('[data-workflow-branches]'), save = get<HTMLButtonElement>('[data-workflow-save]');
  const active = () => !closed && options.active();
  const memberIds = new Set(share.members.map((member) => member.documentId));
  let original = share;
  const originalExclusions = new Set(share.workflow.excludedIds);
  const excluded = new Set(share.workflow.excludedIds);
  let snapshot: Candidate[] | undefined;
  let currentScope: Scope | undefined;
  let generation = 0, busy = false, flagsLoaded = false;
  const scope = (): Scope => scopeInput.value === 'notebook' ? 'notebook' : 'tree';
  const released = () => {
    return (snapshot ?? []).filter((row) => !memberIds.has(row.documentId) && excludedBy(row.treePath, originalExclusions) && !excludedBy(row.treePath, excluded));
  };
  function displayImpact() {
    impact.textContent = '';
    if (!snapshot) return;
    const candidates = released();
    impact.append(document.createTextNode(t('homeBaselineCount', { count: snapshot.length, online: share.members.length })));
    if (candidates.length) {
      const title = document.createElement('p'); title.textContent = t('homeReincludeCount', { count: candidates.length });
      const list = document.createElement('ul');
      for (const candidate of candidates) {
        const li = document.createElement('li'); li.textContent = candidate.hpath || candidate.title; list.append(li);
      }
      impact.append(title, list);
    }
    save.textContent = t(candidates.length ? 'homeSaveAndReview' : 'homeSaveSettings');
  }
  function renderBranches() {
    branches.textContent = '';
    for (const row of snapshot ?? []) {
      if (row.documentId === share.rootDocumentId) continue;
      const label = document.createElement('label'); label.className = 'syp-check-row';
      const checkbox = document.createElement('input'); checkbox.type = 'checkbox';
      const inherited = excludedBy(row.treePath.slice(0, row.treePath.lastIndexOf('/')), excluded);
      checkbox.disabled = inherited; checkbox.checked = inherited || excluded.has(row.documentId);
      checkbox.onchange = () => {
        if (checkbox.checked) excluded.add(row.documentId); else excluded.delete(row.documentId);
        renderBranches(); displayImpact();
      };
      label.append(checkbox, document.createTextNode(row.hpath || row.title)); branches.append(label);
    }
    // 已移动或不可读的排除根仍须可解除，绝不因这次目录读取不到就丢弃持久设置。
    const visible = new Set(snapshot?.map((d) => d.documentId));
    for (const id of excluded) if (!visible.has(id)) {
      const label = document.createElement('label'); label.className = 'syp-check-row';
      const checkbox = document.createElement('input'); checkbox.type = 'checkbox'; checkbox.checked = true;
      checkbox.onchange = () => { excluded.delete(id); renderBranches(); displayImpact(); };
      label.append(checkbox, document.createTextNode(t('homeMissingBranch', { id }))); branches.append(label);
    }
  }
  async function refresh() {
    const request = ++generation;
    exclusions.hidden = get('[data-workflow-scope-row]').hidden = !follow.checked;
    get('[data-workflow-local-row]').hidden = options.mobile || !follow.checked;
    get('[data-workflow-retry]').hidden = true;
    status.textContent = ''; impact.textContent = ''; save.disabled = busy || !flagsLoaded;
    if (!follow.checked) { snapshot = undefined; currentScope = undefined; return; }
    const selectedScope = scope();
    if (snapshot && currentScope === selectedScope) { renderBranches(); displayImpact(); return; }
    save.disabled = true; snapshot = undefined; branches.textContent = ''; status.textContent = t('scanningDocumentTree');
    try {
      const docs = await previewShareDocuments(share.rootDocumentId, share.notebookId, selectedScope, options.transport, t('untitledDocument'));
      if (!active() || request !== generation) return;
      if (!docs.some((d) => d.documentId === share.rootDocumentId)) throw new SiteError('WORKFLOW_BASELINE_INCOMPLETE');
      snapshot = docs; currentScope = selectedScope;
      renderBranches(); displayImpact(); status.textContent = ''; save.disabled = !flagsLoaded;
    } catch (error) {
      if (active() && request === generation) {
        status.textContent = options.error(error);
        get('[data-workflow-retry]').hidden = false;
      }
    }
  }
  get<HTMLButtonElement>('[data-workflow-retry]').onclick = () => void refresh();
  get('[data-workflow-title]').textContent = shareDisplayName(share);
  remark.value = share.remark; follow.checked = share.workflow.enabled; scopeInput.value = share.workflow.scope;
  body.disabled = follow.disabled = local.disabled = save.disabled = true;
  // 跟随规则属于整条分享，本机后台配置只由桌面端维护。
  get('[data-workflow-body-row]').hidden = setup.hidden = options.mobile;
  if (!options.mobile) options.setup(root);
  void (options.mobile ? Promise.resolve({ body: false, follow: false }) : options.readFlags()).then((flags) => {
    if (!active()) return;
    body.checked = flags.body; local.checked = flags.follow; flagsLoaded = true;
    body.disabled = follow.disabled = local.disabled = false; void refresh();
  }, (error) => { if (active()) status.textContent = options.error(error); });
  body.onchange = () => { if (body.checked) setup.open = true; };
  follow.onchange = () => { local.checked = follow.checked; if (follow.checked) setup.open = true; void refresh(); };
  local.onchange = () => { if (local.checked) setup.open = true; };
  scopeInput.onchange = () => { void refresh(); };
  get<HTMLButtonElement>('[data-workflow-cancel]').onclick = () => dialog.destroy();
  save.onclick = async () => {
    if (!active() || busy || !flagsLoaded || (follow.checked && !snapshot)) return;
    busy = true; save.disabled = true;
    // 点击保存后冻结本次表单，避免等待站点时又编辑出第二套未核对的排除范围。
    const controls = root.querySelectorAll<HTMLInputElement>('input,select');
    const previouslyDisabled = Array.from(controls, (input) => input.disabled);
    for (const input of controls) input.disabled = true;
    const nextIds = [...excluded].sort();
    const usedScope = scope();
    const nextRoot = usedScope === 'notebook' ? '/' : snapshot?.find((d) => d.documentId === share.rootDocumentId)?.treePath;
    const enable = follow.checked, localFollow = enable && local.checked, localBody = body.checked;
    const additions = enable ? released().map((doc) => doc.documentId) : [];
    const widening = enable && (!original.workflow.enabled || usedScope !== original.workflow.scope ||
      nextRoot !== original.workflow.rootPath || original.workflow.excludedIds.some((id) => !excluded.has(id)));
    const changed = original.remark !== remark.value.trim() || original.workflow.enabled !== enable || (enable &&
      (widening || JSON.stringify([...original.workflow.excludedIds].sort()) !== JSON.stringify(nextIds)));
    try {
      if (changed) {
        const state = await options.site.updateShareWorkflow(options.device, share.publicationId, {
          baseRevisionId: original.revisionId, version: original.workflow.version, remark: remark.value.trim(), enabled: enable,
          ...(enable && nextRoot ? { scope: usedScope, rootPath: nextRoot, excludedIds: nextIds } : {}),
          ...(widening ? { baselineIds: [...new Set([...snapshot!.map((d) => d.documentId), ...memberIds, ...nextIds])] } : {}),
        });
        if (state.rootDocumentId !== share.rootDocumentId) throw new SiteError('INVALID_RESPONSE');
        original = { ...original, remark: state.remark, workflow: state.workflow };
      }
      if (!active()) return;
      if (!options.mobile) await options.writeFlags(localBody, localFollow);
      if (active()) options.done(original, additions);
    } catch (error) { if (active()) status.textContent = options.error(error); }
    finally {
      busy = false;
      if (active()) { controls.forEach((input, i) => { input.disabled = previouslyDisabled[i]!; }); save.disabled = false; }
    }
  };
  return dialog;
}
