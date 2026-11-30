import { ExternalLink, Layers3, List, Network, Plus, Trash2 } from 'lucide-react';
import { useState } from 'react';
import type { FormEvent } from 'react';
import { api } from './api.ts';
import { SearchDialog } from './dialogs.tsx';
import { Modal } from './modal.tsx';
import { Dropdown } from './dropdown.tsx';
import { EpicGraph } from './epic-graph.tsx';
import type { Epic, EpicDetail, Group, Issue, Project } from './model.ts';
import { issueKey, matchesTabQuery } from './model.ts';
import { Empty, errorMessage, issueTerm, Notice, TabSearch } from './ui.tsx';

export function CreateEpicDialog({ group, projects, close, onCreate }: {
  group: Group; projects: Project[]; close: () => void; onCreate: (epic: Epic) => void;
}) {
  const [projectId, setProjectId] = useState<number>();
  const project = projects.find(item => item.id === projectId) ?? projects[0];
  const [start, setStart] = useState('');
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!project) return;
    const fields = new FormData(event.currentTarget);
    setPending(true); setError('');
    try {
      onCreate(await api.createEpic(group.id, {
        projectId: project.id, title: String(fields.get('title')).trim(),
        description: String(fields.get('description')), startDate: start || null, dueDate: String(fields.get('due')) || null,
      }));
    } catch (value) { setError(errorMessage(value)); }
    finally { setPending(false); }
  };
  return <Modal title="Create epic" close={() => { if (!pending) close(); }}><form className="modal-body" onSubmit={submit}>
    {error && <Notice error>{error}</Notice>}
    <label>Title<input name="title" required maxLength={255} autoFocus /></label>
    <label>GitLab project<Dropdown label="GitLab project" value={project?.id} onChange={setProjectId} disabled={pending}
      options={projects.map(item => ({ value: item.id, label: item.path }))} /></label>
    <label>Description<textarea name="description" rows={4} maxLength={50000} /></label>
    <div className="form-grid">
      <label>Start date<input type="date" value={start} onChange={event => setStart(event.target.value)} /></label>
      <label>Due date<input type="date" name="due" min={start || undefined} /></label>
    </div>
    <div className="form-actions"><button className="button primary" disabled={pending || !project}>{pending ? 'Creating…' : 'Create epic'}</button></div>
  </form></Modal>;
}

export function EpicMembers({ group, detail, onIssue, onChange, onDetails }: {
  group: Group; detail: EpicDetail; onIssue: (issue: Issue) => void; onChange: () => void; onDetails?: () => void;
}) {
  const [choosing, setChoosing] = useState(false);
  const [view, setView] = useState<'graph' | 'list'>('graph');
  const [query, setQuery] = useState('');
  const members = detail.issues.filter(issue => matchesTabQuery(query, issue.title, issue.project, `#${issue.iid}`));
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const change = async (issue: Issue, remove: boolean) => {
    setPending(true); setError('');
    try { await api.setEpicMember(group.id, detail.epic, issue, remove); onChange(); }
    catch (value) { setError(errorMessage(value)); }
    finally { setPending(false); }
  };
  return <div className="epic-members">
    <div className="table-actions epic-member-actions">
      <div className="segments" role="group" aria-label="Epic view">
        <button type="button" aria-pressed={view === 'graph'} onClick={() => setView('graph')}><Network size={14} /> Graph</button>
        <button type="button" aria-pressed={view === 'list'} onClick={() => setView('list')}><List size={14} /> Issues</button>
      </div>
      {view === 'list' && <TabSearch label="Search linked issues" value={query} onChange={setQuery} />}
      {detail.editable && <button className="button small-button" type="button" disabled={pending} onClick={() => setChoosing(true)}><Plus size={15} /> Add issue</button>}
      {onDetails && <button className="button small-button" type="button" onClick={onDetails}>Open epic details</button>}
      {detail.epic.url && <button className="button small-button" type="button" onClick={() => void api.open(detail.epic.url)}>Open in GitLab <ExternalLink size={14} /></button>}
    </div>
    {error && <Notice error>{error}</Notice>}
    {view === 'graph' ? <EpicGraph detail={detail} groupId={group.id} onIssue={onIssue} /> : members.length ? <ul className="epic-member-list">{members.map(issue => <li key={issueKey(issue)}>
      <button className="row-title" type="button" onClick={() => onIssue(issue)}><strong>{issue.title}</strong><small>{issueTerm(issue)} · {issue.state === 'closed' ? 'Closed' : 'Open'}</small></button>
      {detail.editable && <button className="icon-button" type="button" aria-label={`Remove ${issue.title} from epic`} disabled={pending} onClick={() => void change(issue, true)}><Trash2 size={16} /></button>}
    </li>)}</ul> : <Empty icon={Layers3} title={query.trim() ? 'No matching linked issues' : 'No issues linked'} />}
    {choosing && <SearchDialog title="Add issue to epic" group={group} excluded={detail.issues} close={() => setChoosing(false)} onIssue={issue => void change(issue, false)} />}
  </div>;
}
