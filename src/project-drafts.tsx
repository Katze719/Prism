import { Download, Layers3, ListTodo, Plus, Upload } from 'lucide-react';
import { useState } from 'react';
import type { FormEvent } from 'react';
import { api, ApiError } from './api.ts';
import { mapLimit } from './concurrency.ts';
import { Modal } from './modal.tsx';
import { Dropdown } from './dropdown.tsx';
import { MarkdownEditor } from './markdown-editor.tsx';
import type { Issue, IssueRef, Project, WorkEdit } from './model.ts';
import { issueKey, matchesTabQuery, pageOf } from './model.ts';
import { useResource } from './resource.ts';
import { Card, Empty, errorMessage, Notice, Pager, TabSearch, TextLink } from './ui.tsx';
import type { IssueDraft } from './workspace-tools.ts';
import { displayDuration, parseDuration, readDrafts } from './workspace-tools.ts';
import { downloadFile, projectTitle, useWorkspace, WorkspaceRefresh, WorkspaceStatus } from './workspace-views.tsx';
import { usePreference } from './workspace-state.ts';

function DraftEditor({ initial, projects, epics, draftEpics, group, base, ai, close, save }: {
  initial: IssueDraft; projects: Project[]; epics: Issue[]; draftEpics: IssueDraft[]; group: number; base: string; ai: boolean; close: () => void; save: (draft: IssueDraft) => void;
}) {
  const [draft, setDraft] = useState(initial);
  const [estimate, setEstimate] = useState(initial.estimate === undefined ? '' : displayDuration(initial.estimate));
  const [error, setError] = useState('');
  const [thinking, setThinking] = useState(false);
  const [suggestion, setSuggestion] = useState('');
  const [duplicates, setDuplicates] = useState('');
  const options = useResource(`draft-options:${group}:${draft.projectId}`, () => api.projectWorkOptions(group, draft.projectId));
  const set = (patch: Partial<IssueDraft>) => setDraft(current => ({ ...current, ...patch }));
  const submit = (event: FormEvent) => {
    event.preventDefault();
    try {
      if (!draft.title.trim()) throw new Error('Enter an issue title.');
      if (draft.startDate && draft.dueDate && draft.startDate > draft.dueDate) throw new Error('Choose a due date on or after the start date.');
      save({ ...draft, title: draft.title.trim(), estimate: estimate.trim() ? parseDuration(estimate) : undefined });
    } catch (failure) { setError(errorMessage(failure)); }
  };
  const useAI = async (action: 'title' | 'duplicates') => {
    setThinking(true); setError('');
    try {
      const result = await api.workspaceAI(action, {
        title: draft.title, description: draft.description, kind: draft.epic ? 'Epic' : 'Issue',
        ...(action === 'duplicates' && { candidates: epics.filter(issue => issue.projectId === draft.projectId).slice(0, 60).map(issue => ({ title: issue.title, iid: issue.iid })) }),
      });
      if (action === 'title') setSuggestion(result.trim().slice(0, 255));
      else setDuplicates(result);
    } catch (failure) { setError(errorMessage(failure)); }
    finally { setThinking(false); }
  };
  return <Modal title={draft.existing ? 'Edit issue draft' : draft.epic ? 'Epic draft' : 'Issue draft'} close={close} width="record-modal">
    <form onSubmit={submit} className="record-content workspace-stack">
      {error && <Notice error>{error}</Notice>}
      {options.error && <Notice>{options.error}</Notice>}
      <div className="workspace-fields">
        <label>Project<Dropdown label="Project" value={draft.projectId} disabled={Boolean(draft.existing || draft.attempted)}
          options={projects.map(project => ({ value: project.id, label: projectTitle(project, projects) }))}
          onChange={projectId => set({ projectId, assigneeIds: undefined, milestoneId: undefined, milestoneTitle: undefined, labels: undefined })} /></label>
        <label>Type<Dropdown label="Type" value={draft.epic ? 'epic' : 'issue'} disabled={Boolean(draft.existing || draft.attempted)}
          options={[{ value: 'issue', label: 'Issue' }, { value: 'epic', label: 'Epic' }]}
          onChange={type => set({ epic: type === 'epic', epicRef: null, epicDraftId: undefined, startDate: null })} /></label>
      </div>
      <label className="workspace-field">Title<input required maxLength={255} value={draft.title} onChange={event => set({ title: event.target.value })} /></label>
      <MarkdownEditor label="Description" value={draft.description} onChange={description => set({ description })} base={base}
        projectPath={projects.find(project => project.id === draft.projectId)?.path} />
      <div className="workspace-fields">
        <label>Assignees<Dropdown label="Assignees" selectedValues={draft.assigneeIds ?? []} value={undefined} placeholder="Select assignees…"
          options={(options.data?.people ?? []).map(person => ({ value: person.id, label: person.name, detail: '@' + person.username }))}
          onChange={id => set({ assigneeIds: draft.assigneeIds?.includes(id) ? draft.assigneeIds.filter(person => person !== id) :
            [...(draft.assigneeIds ?? []), id] })} /></label>
        <label>Labels<Dropdown label="Labels" selectedValues={draft.labels ?? []} value={undefined} placeholder="Select labels…"
          options={(options.data?.labels ?? []).map(label => ({ value: label.name, label: label.name }))}
          onChange={name => set({ labels: draft.labels?.includes(name) ? draft.labels.filter(label => label !== name) :
            [...(draft.labels ?? []), name] })} /></label>
        <label>Milestone<Dropdown label="Milestone" value={draft.milestoneId ?? ''}
          options={[{ value: '', label: 'No milestone' }, ...(options.data?.milestones ?? []).map(item => ({ value: item.id, label: item.title }))]}
          onChange={milestone => set({ milestoneId: milestone || null, milestoneTitle: undefined })} /></label>
        <label>Estimate<input value={estimate} placeholder="e.g. 3h" onChange={event => setEstimate(event.target.value)} /></label>
        {draft.epic && <label>Start date<input type="date" value={draft.startDate ?? ''} onChange={event => set({ startDate: event.target.value || null })} /></label>}
        <label>Due date<input type="date" value={draft.dueDate ?? ''} onChange={event => set({ dueDate: event.target.value || null })} /></label>
      </div>
      {!draft.epic && <label className="workspace-field">Epic<Dropdown label="Epic"
        value={draft.epicDraftId ? 'draft:' + draft.epicDraftId : draft.epicRef ? issueKey(draft.epicRef) : ''}
        options={[{ value: '', label: 'No epic selected' }, ...epics.filter(item => item.epic).map(epic =>
          ({ value: issueKey(epic), label: `${epic.project} · ${epic.title}` })), ...draftEpics.filter(item => item.id !== draft.id).map(epic =>
          ({ value: 'draft:' + epic.id, label: `${epic.title} · Draft` }))]} onChange={value => {
        const parent = epics.find(issue => issueKey(issue) === value);
        set({ epicRef: parent ? { projectId: parent.projectId, iid: parent.iid } : null, epicDraftId: value.startsWith('draft:') ? value.slice(6) : undefined });
      }} /></label>}
      {ai && <div className="workspace-inline">
        <button className="button" type="button" disabled={thinking || !draft.title && !draft.description} onClick={() => void useAI('title')}>Suggest title with AI</button>
        <button className="button" type="button" disabled={thinking || !draft.title && !draft.description} onClick={() => void useAI('duplicates')}>Check for duplicates with AI</button>
      </div>}
      {suggestion && <Notice action={<button type="button" className="text-link" onClick={() => { set({ title: suggestion }); setSuggestion(''); }}>Use title</button>}>{suggestion}</Notice>}
      {duplicates && <p className="workspace-result-text">{duplicates}</p>}
      <div className="workspace-inline"><button className="button primary" type="submit">Save draft</button></div>
    </form>
  </Modal>;
}

type ImportPreview = { drafts: IssueDraft[]; warnings: string[] };
type DraftResult = { title: string; error?: string; warning?: string };

export function ProjectDrafts({ group, base, preference, revision, writable, ai, open, afterChange }: {
  group: number; base: string; preference: string; revision: number; writable: boolean; ai: boolean;
  open: (issue: Issue) => void; afterChange: () => void;
}) {
  const [drafts, setDrafts] = usePreference<IssueDraft[]>(preference + ':drafts', []);
  const [selected, setSelected] = usePreference<number | null>(preference + ':project', null);
  const [editor, setEditor] = useState<IssueDraft>();
  const [imported, setImported] = useState<ImportPreview>();
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [results, setResults] = useState<DraftResult[]>();
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(1);
  const [parent, setParent] = useState<Issue>();
  const workspace = useWorkspace(group, revision);
  const projects = workspace.data?.projects ?? [];
  const active = projects.find(project => project.id === selected) ?? projects[0];
  const records = workspace.data?.issues ?? [];
  const epics = records.filter(issue => issue.epic);
  const epicMembers = useResource(parent ? issueKey(parent) + ':' + revision : '', () => api.epic(group, parent!), Boolean(parent));
  const activeIssues = records.filter(issue => issue.projectId === active?.id && matchesTabQuery(query, issue.title, `#${issue.iid}`));
  const visible = pageOf(activeIssues, page);
  const projectIds = new Set(projects.map(project => project.id));
  const save = (draft: IssueDraft) => setDrafts([...drafts.filter(item => item.id !== draft.id &&
    (!draft.existing || !item.existing || issueKey(item.existing) !== issueKey(draft.existing))), draft]);
  const draftFor = async (issue: Issue, link?: IssueRef | null, previous?: IssueRef) => {
    setError('');
    const existing = drafts.find(draft => draft.existing && issueKey(draft.existing) === issueKey(issue));
    try {
      if (existing) {
        if (link !== undefined) save({ ...existing, epicRef: link, epicDraftId: undefined, previousEpic: previous ?? existing.previousEpic });
        else setEditor(existing);
        return;
      }
      const ref = { projectId: issue.projectId, iid: issue.iid };
      const detail = await api.work({ ...ref, kind: 'issue' });
      const draft = { id: crypto.randomUUID(), projectId: issue.projectId, title: detail.title, description: detail.description,
        epic: Boolean(issue.epic), existing: ref, expectedUpdatedAt: detail.updatedAt, epicRef: link, previousEpic: previous,
        ...(link === undefined && { assigneeIds: detail.assignees.map(person => person.id), labels: detail.labels,
          milestoneId: detail.milestone?.id ?? null, dueDate: detail.dueDate, startDate: detail.epic?.startDate }),
      };
      if (link === undefined) setEditor(draft); else save(draft);
    } catch (failure) { setError(errorMessage(failure)); }
  };
  const newDraft = (epic: boolean) => {
    if (active) setEditor({ id: crypto.randomUUID(), projectId: active.id, title: '', description: '', epic });
  };
  const importFile = async (file: File) => {
    if (file.size > 5_000_000) throw new Error('Choose a JSON file smaller than 5 MB.');
    const result = readDrafts(JSON.parse(await file.text()), active?.id);
    const warnings: string[] = result.skipped ? [`${result.skipped} invalid or duplicate rows were skipped.`] : [];
    const visibleDrafts = result.drafts.filter(draft => {
      if (!projectIds.has(draft.projectId) || draft.existing && draft.existing.projectId !== draft.projectId ||
        draft.epicRef && !projectIds.has(draft.epicRef.projectId)) {
        warnings.push(`“${draft.title}” references a project outside the selected scope.`);
        return false;
      }
      return true;
    });
    const catalogs = new Map(await mapLimit([...new Set(visibleDrafts.filter(draft => draft.milestoneId || draft.milestoneTitle).map(draft => draft.projectId))], 4,
      async project => [project, (await api.projectWorkOptions(group, project)).milestones] as const));
    const validated = visibleDrafts.map(draft => {
      if (!draft.milestoneId && !draft.milestoneTitle) return draft;
      const matching = (catalogs.get(draft.projectId) ?? []).filter(item =>
        draft.milestoneId ? item.id === draft.milestoneId : item.title === draft.milestoneTitle);
      if (matching.length === 1) return { ...draft, milestoneId: matching[0].id };
      warnings.push(`Choose a milestone for “${draft.title}”. The imported milestone could not be resolved.`);
      return { ...draft, milestoneId: undefined, milestoneTitle: undefined };
    });
    setImported({ drafts: validated, warnings });
  };
  const submit = async () => {
    if (busy) return;
    setBusy(true); setError(''); setResults(undefined);
    let next = [...drafts];
    const update = (item: IssueDraft | undefined, id: string) => {
      next = item ? next.map(value => value.id === id ? item : value) : next.filter(value => value.id !== id);
      setDrafts(next);
    };
    const report: DraftResult[] = [];
    const ordered = [...drafts].sort((a,b) => Number(b.epic) - Number(a.epic));
    for (const original of ordered) {
      let draft = next.find(item => item.id === original.id) ?? original;
      try {
        if (!projectIds.has(draft.projectId)) throw new Error('This project is outside the selected scope.');
        if (draft.epicDraftId) throw new Error('Create the parent epic before submitting this issue draft.');
        let ref = draft.created ?? draft.existing;
        let warning: string | undefined;
        if (!ref) {
          const recoverOnly = Boolean(draft.attempted);
          draft = { ...draft, attempted: true };
          update(draft, draft.id);
          try {
            const created = await api.createWorkspaceIssue(group, draft, recoverOnly);
            ref = { projectId: created.issue.projectId, iid: created.issue.iid };
            warning = created.warning;
          } catch (failure) {
            if (!recoverOnly && failure instanceof ApiError && [400, 401, 403, 404, 422, 429].includes(failure.status)) update({ ...draft, attempted: false }, draft.id);
            throw failure;
          }
          draft = { ...draft, created: ref };
          update(draft, draft.id);
        }
        if (draft.existing && (draft.existing.projectId !== draft.projectId || !records.some(issue => issueKey(issue) === issueKey(draft.existing!)))) {
          throw new Error('This issue is unavailable in the current workspace.');
        }
        if (draft.existing && !draft.created) {
          const target = { ...ref, kind: 'issue' as const };
          const work = await api.work(target);
          const patch: WorkEdit = { expectedUpdatedAt: draft.expectedUpdatedAt ?? work.updatedAt,
            title: draft.title === work.title ? undefined : draft.title,
            description: draft.description === work.description ? undefined : draft.description,
            labels: draft.labels && !sameSet(draft.labels, work.labels) ? draft.labels : undefined,
            assigneeIds: draft.assigneeIds && draft.assigneeIds.length !== 1 && !sameSet(draft.assigneeIds, work.assignees.map(person => person.id)) ? draft.assigneeIds : undefined,
            milestoneId: draft.milestoneId === work.milestone?.id || draft.milestoneId === null && !work.milestone ? undefined : draft.milestoneId,
            dueDate: draft.dueDate === work.dueDate ? undefined : draft.dueDate,
            startDate: draft.epic && draft.startDate !== work.epic?.startDate ? draft.startDate : undefined,
          };
          if (Object.entries(patch).some(([key, value]) => key !== 'expectedUpdatedAt' && value !== undefined)) {
            const result = await api.editWork(target, patch, group);
            draft = { ...draft, expectedUpdatedAt: result.updatedAt };
            update(draft, draft.id);
          }
        }
        if (draft.estimate !== undefined || draft.existing && draft.assigneeIds?.length === 1) {
          const current = await api.work({ ...ref, kind: 'issue' });
          const [result] = await api.changeWorkspaceIssues(group, [{ ...ref,
            estimate: draft.estimate, expectedUpdatedAt: draft.expectedUpdatedAt ?? current.updatedAt,
            assigneeId: draft.existing && draft.assigneeIds?.length === 1 ? draft.assigneeIds[0] : undefined }]);
          if (result.issue) {
            draft = { ...draft, expectedUpdatedAt: result.issue.updatedAt };
            update(draft, draft.id);
          }
          if (result.errors.length) throw new Error(result.errors.map(item => item.message).join(' '));
        }
        if (draft.epicRef) {
          if (!projectIds.has(draft.epicRef.projectId)) throw new Error('The selected epic is outside the current scope.');
          await api.setEpicMember(group, draft.epicRef, ref, false);
        }
        if (draft.previousEpic && (!draft.epicRef || issueKey(draft.previousEpic) !== issueKey(draft.epicRef))) {
          await api.setEpicMember(group, draft.previousEpic, ref, true);
        }
        if (draft.epic) {
          next = next.map(item => item.epicDraftId === draft.id ? { ...item, epicDraftId: undefined, epicRef: ref } : item);
        }
        update(undefined, draft.id);
        report.push({ title: draft.title, warning });
      } catch (failure) { report.push({ title: draft.title, error: errorMessage(failure) }); }
    }
    setResults(report); setBusy(false); workspace.reload(); afterChange();
  };
  const drop = (key: string, epic: Issue) => {
    const issue = records.find(item => issueKey(item) === key);
    if (!issue || issue.epic) return;
    const previous = parent && epicMembers.data?.issues.some(member => issueKey(member) === key) ? parent : undefined;
    void draftFor(issue, epic, previous);
  };
  return <div className="workspace-stack">
    <div className="workspace-inline">
      {!!projects.length && <Dropdown label="Breakdown project" value={active?.id ?? ''} options={projects.map(project => ({
        value: project.id, label: projectTitle(project, projects),
      }))} onChange={id => { setSelected(id); setPage(1); setParent(undefined); }} />}
      <WorkspaceRefresh workspace={workspace} />
      {writable && <><button className="button" type="button" disabled={!active} onClick={() => newDraft(false)}><Plus size={15} /> New issue draft</button>
        <button className="button" type="button" disabled={!active} onClick={() => newDraft(true)}><Plus size={15} /> New epic draft</button></>}
    </div>
    <WorkspaceStatus workspace={workspace} />
    {error && <Notice error>{error}</Notice>}
    <div className="dashboard-grid">
      <Card title="Project issues and epics" icon={ListTodo} action={<TabSearch label="Search project issues" value={query}
        onChange={value => { setQuery(value); setPage(1); }} />}>
        {visible.items.length ? <div className="workspace-results">{visible.items.map(issue => <div
          key={issueKey(issue)} draggable={writable && !issue.epic}
          onDragStart={event => event.dataTransfer.setData('text/plain', issueKey(issue))}
          onDragOver={event => { if (writable && issue.epic) event.preventDefault(); }}
          onDrop={event => { if (writable && issue.epic) { event.preventDefault(); drop(event.dataTransfer.getData('text/plain'), issue); } }}>
          <div className="workspace-inline"><button className="row-title" type="button" onClick={() => open(issue)}>{issue.title}</button></div>
          <span className="workspace-caption">{issue.epic ? 'Epic' : 'Issue'} · #{issue.iid}</span>
          <div className="workspace-inline">
            {issue.epic && <TextLink onClick={() => setParent(issue)}>Members</TextLink>}
            {writable && <TextLink onClick={() => void draftFor(issue)}>Edit as draft</TextLink>}
          </div>
        </div>)}</div> : <Empty title="No matching work items" />}
        <Pager page={page} data={visible} onPage={setPage} />
      </Card>
      <Card title="Pending drafts" icon={Layers3} action={<div className="workspace-inline">
        {writable && <label className="button workspace-file-button"><Upload size={15} /> Import JSON<input type="file" accept=".json,application/json" onChange={event => {
          const file = event.target.files?.[0]; event.target.value = ''; setError('');
          if (file) void importFile(file).catch(failure => setError(errorMessage(failure)));
        }} /></label>}
        <button className="button" type="button" disabled={!drafts.length} onClick={() => downloadFile('prism-drafts.json',
          JSON.stringify({ version: 1, drafts }, null, 2), 'application/json')}><Download size={15} /> Export JSON</button>
      </div>}>
        {!drafts.length ? <Empty title="No pending drafts" /> : <div className="workspace-results">{drafts.map(draft =>
          <div key={draft.id}>
            <strong>{draft.title}</strong><p>{projects.find(item => item.id === draft.projectId)?.path ?? 'Unavailable project'} · {draft.epic ? 'Epic' : 'Issue'}
              {draft.created ? ` · Created #${draft.created.iid}` : draft.attempted ? ' · Confirm creation' : ''}</p>
            {draft.epicRef && <p>Epic · {epics.find(item => issueKey(item) === issueKey(draft.epicRef!))?.title ?? '#' + draft.epicRef.iid}</p>}
            {draft.epicDraftId && <p>Epic draft · {drafts.find(item => item.id === draft.epicDraftId)?.title ?? 'Select a parent draft'}</p>}
            {writable && <div className="workspace-inline">
              <TextLink onClick={() => setEditor(draft)}>Edit</TextLink>
              <TextLink onClick={() => setDrafts(drafts.filter(item => item.id !== draft.id))}>Discard draft</TextLink>
            </div>}
          </div>)}</div>}
        {drafts.length > 0 && writable && <div className="workspace-card-footer"><button className="button primary" type="button" onClick={() => { setConfirm(true); setResults(undefined); }}>Review {drafts.length} drafts</button></div>}
      </Card>
    </div>
    {parent && <Card title={parent.title} icon={Layers3} action={<TextLink onClick={() => setParent(undefined)}>Close</TextLink>}>
      {epicMembers.error && <Notice error>{epicMembers.error}</Notice>}
      {epicMembers.data?.issues.length ? <div className="workspace-results">{epicMembers.data.issues.map(issue => <div key={issueKey(issue)}
        draggable={writable} onDragStart={event => event.dataTransfer.setData('text/plain', issueKey(issue))}>
        <button className="row-title" type="button" onClick={() => open(issue)}>{issue.title}</button>
        {writable && <div className="workspace-inline"><TextLink onClick={() => void draftFor(issue, null, parent)}>Draft removal</TextLink></div>}
      </div>)}</div> : <Empty title={epicMembers.data ? 'No linked issues' : 'Loading linked issues…'} />}
    </Card>}
    {editor && <DraftEditor initial={editor} projects={projects} epics={records} draftEpics={drafts.filter(item => item.epic)} base={base} group={group} ai={ai} close={() => setEditor(undefined)} save={draft => { save(draft); setEditor(undefined); }} />}
    {imported && <Modal title="Review imported drafts" close={() => setImported(undefined)} width="record-modal"><div className="record-content workspace-stack">
      {imported.warnings.map((warning, index) => <Notice key={index}>{warning}</Notice>)}
      <div className="workspace-results">{imported.drafts.map(draft => <div key={draft.id}><strong>{draft.title}</strong><p>{projects.find(project => project.id === draft.projectId)?.path}</p></div>)}</div>
      <div className="workspace-inline"><button type="button" className="button primary" disabled={!imported.drafts.length} onClick={() => {
        const match = (item: IssueDraft) => item.existing ? issueKey(item.existing) : item.id;
        setDrafts([...new Map([...imported.drafts, ...drafts].map(draft => [match(draft), draft])).values()]); setImported(undefined);
      }}>Import {imported.drafts.length} drafts</button></div>
    </div></Modal>}
    {confirm && <Modal title={results ? 'Draft submission results' : 'Submit changes to GitLab'} close={() => { if (!busy) setConfirm(false); }} width="record-modal">
      <div className="record-content workspace-stack"><div className="workspace-results">
        {results ? results.map((result, index) => <div key={index}><strong>{result.title}</strong><p className={result.error ? 'workspace-error' : ''}>{result.error ?? result.warning ?? 'Saved'}</p></div>) :
          drafts.map(draft => <div key={draft.id}><strong>{draft.title}</strong><p>{draft.attempted && !draft.created
            ? 'Check creation' : draft.existing || draft.created ? 'Update' : 'Create'} · {projects.find(project => project.id === draft.projectId)?.path}</p></div>)}
      </div><div className="workspace-inline">{results ? <button className="button primary" type="button" onClick={() => setConfirm(false)}>Done</button> :
        <button className="button primary" type="button" disabled={busy} onClick={() => void submit()}>{busy ? 'Submitting…' : 'Submit drafts'}</button>}</div></div>
    </Modal>}
  </div>;
}

function sameSet<T>(left: T[], right: T[]) { return left.length === right.length && left.every(item => right.includes(item)); }
