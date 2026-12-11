import { ArrowLeft, ArrowRight, CalendarDays, ChevronRight, CircleDot, Copy, ExternalLink, GitBranch, GitCommitHorizontal, GitMerge, GitPullRequest, Layers3, LoaderCircle, MessageSquare, Pencil, RefreshCw, Reply } from 'lucide-react';
import { lazy, Suspense, useEffect, useId, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { api } from './api.ts';
import { Modal } from './modal.tsx';
import { Dropdown } from './dropdown.tsx';
import type { AutoMergeEdit, AutoMergeResult, CherryPickResult, Dependency, DetailRef, Discussion, DiscussionNote, Group, MergeRebaseStatus, MergeRequest, MilestoneRef, Person, Project, WorkDetail, WorkRef } from './model.ts';
import { canEditMetadata, milestoneRef } from './model.ts';
import { MarkdownEditor, RichText } from './markdown-editor.tsx';
import { InlineMentions } from './mentions.tsx';
import { MetadataDialog } from './metadata-dialog.tsx';
import { useResource } from './resource.ts';
import { EpicMembers } from './roadmap.tsx';
import { ProjectSearch } from './search-dialog.tsx';
import { Avatar, dateLabel, dependencyIcon, Empty, errorMessage, IssueTable, MRList, Notice, relative, Tags } from './ui.tsx';

const MergePipeline = lazy(() => import('./merge-pipeline.tsx').then(module => ({ default: module.MergePipeline })));
const MergeChanges = lazy(() => import('./merge-changes.tsx').then(module => ({ default: module.MergeChanges })));
const relationshipLabel = { related: 'Related', blocks: 'Blocks', blocked_by: 'Blocked by' };

type Navigation = { close: () => void; back?: () => void; onNavigate: (ref: DetailRef) => void; onChange: () => void };

function RequestError({ message, retry }: { message?: string; retry: () => void }) {
  return message ? <Notice error action={<button className="button small-button" type="button" onClick={retry}>Retry</button>}>{message}</Notice> : null;
}

function Loading({ children }: { children: ReactNode }) {
  return <p className="loading-inline" role="status"><LoaderCircle size={16} className="spin" />{children}</p>;
}

function State({ state, draft }: { state: string; draft?: boolean }) {
  const label = draft && state === 'opened' ? 'Draft' : ({ opened: 'Open', active: 'Active', closed: 'Closed', merged: 'Merged', locked: 'Locked' })[state] ?? state;
  return <span className={`record-state ${draft && state === 'opened' ? 'draft' : state}`}><CircleDot size={14} />{label}</span>;
}

type DialogAction = { open: () => void; blockedReason: string | null };

function RecordDialogAction({ open, blockedReason, children }: DialogAction & { children: ReactNode }) {
  const hint = useId();
  return <span className="record-dialog-action">
    <button className="button small-button" type="button" aria-haspopup={blockedReason ? undefined : 'dialog'}
      aria-disabled={blockedReason ? true : undefined} aria-describedby={blockedReason ? hint : undefined}
      onClick={blockedReason ? undefined : open}>{children}</button>
    {blockedReason && <span className="record-action-hint" id={hint} role="tooltip">{blockedReason}</span>}
  </span>;
}

function RecordActions({ url, editable, onEdit, onRefresh, onClone, onCherryPick, rebase, autoMerge }: {
  url?: string; editable: boolean; onEdit: () => void; onRefresh: () => void; onClone?: () => void; onCherryPick?: () => void;
  rebase?: DialogAction; autoMerge?: DialogAction & { label: string };
}) {
  return <div className="record-actions">
    {editable && <button className="button small-button" type="button" onClick={onEdit}><Pencil size={14} /> Edit</button>}
    {onClone && <button className="button small-button" type="button" aria-haspopup="dialog" onClick={onClone}><Copy size={14} /> Clone</button>}
    {rebase && <RecordDialogAction {...rebase}><GitBranch size={14} /> Rebase branch</RecordDialogAction>}
    {autoMerge && <RecordDialogAction {...autoMerge}><GitMerge size={14} /> {autoMerge.label}</RecordDialogAction>}
    {onCherryPick && <button className="button small-button" type="button" aria-haspopup="dialog" onClick={onCherryPick}><GitCommitHorizontal size={14} /> Cherry-pick</button>}
    <button className="icon-button border" type="button" aria-label="Refresh details" onClick={onRefresh}><RefreshCw size={15} /></button>
    {url && <button className="button small-button" type="button" onClick={() => void api.open(url)}>Open in GitLab <ExternalLink size={14} /></button>}
  </div>;
}

type DocumentValue = { title: string; description: string; url: string; state: string; start?: string | null; due?: string | null; milestone?: boolean };
function DocumentEditor({ value, onSave, cancel }: { value: DocumentValue; onSave: (data: FormData) => Promise<void>; cancel: () => void }) {
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const [start, setStart] = useState(value.start ?? '');
  const [description, setDescription] = useState(value.description);
  const [state, setState] = useState(value.state);
  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    if (!String(data.get('title')).trim()) { setError('Enter a title.'); return; }
    setError(''); setPending(true);
    try { await onSave(data); }
    catch (value) { setError(errorMessage(value)); }
    finally { setPending(false); }
  };
  return <form className="record-editor" onSubmit={save} aria-label="Edit details">
    {error && <Notice error>{error}</Notice>}
    <label>Title<input name="title" defaultValue={value.title} required maxLength={255} autoFocus /></label>
    <div className="record-description-field"><span>Description</span>
      <MarkdownEditor label="Description" name="description" rows={7} value={description} onChange={setDescription} base={value.url} disabled={pending} />
    </div>
    <div className="form-grid">
      {value.start !== undefined && <label>Start date<input name="start" type="date" value={start} onChange={event => setStart(event.target.value)} /></label>}
      {value.due !== undefined && <label>Due date<input name="due" type="date" min={start || undefined} defaultValue={value.due ?? ''} /></label>}
      {['opened', 'closed', 'active'].includes(value.state) && <label>Status
        <Dropdown label="Status" name="state" value={state} onChange={setState} disabled={pending}
          options={[value.milestone ? { value: 'active', label: 'Active' } : { value: 'opened', label: 'Open' }, { value: 'closed', label: 'Closed' }]} />
      </label>}
    </div>
    <div className="form-actions"><button className="button" type="button" onClick={cancel} disabled={pending}>Cancel</button>
      <button className="button primary" type="submit" disabled={pending}>{pending ? 'Saving…' : 'Save changes'}</button></div>
  </form>;
}

const textField = (data: FormData, name: string) => String(data.get(name) ?? '');
const dateField = (data: FormData, name: string) => textField(data, name) || null;

function Composer({ work, thread, note, onPost, cancel }: {
  work: WorkDetail; thread?: string; note?: DiscussionNote; onPost: () => void; cancel?: () => void;
}) {
  const [draft, setDraft] = useState(note?.body ?? '');
  const [revision, setRevision] = useState(0);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const label = note ? 'Edit comment' : thread ? 'Write a reply' : 'Write a comment';
  const action = note ? 'Save comment' : thread ? 'Reply' : 'Comment';
  const canSubmit = Boolean(draft.trim() && draft !== note?.body);
  const post = async (event: FormEvent) => {
    event.preventDefault();
    if (pending || !canSubmit) return;
    setPending(true); setError('');
    try {
      if (note && thread) await api.editComment(work, thread, note.id, draft);
      else await api.postComment(work, draft, thread);
      setDraft(''); setRevision(value => value + 1); onPost();
    } catch (value) { setError(errorMessage(value)); }
    finally { setPending(false); }
  };
  return <form className="record-composer" aria-label={label} onSubmit={post}>
    <MarkdownEditor key={revision} label={note ? 'Comment' : action} placeholder={thread ? 'Write a reply…' : 'Write a comment…'} rows={thread ? 3 : 5}
      value={draft} onChange={setDraft} base={work.url} disabled={pending} />
    {error && <Notice error>{error}</Notice>}
    <div className="form-actions">
      {cancel && <button className="button" type="button" onClick={cancel} disabled={pending}>Cancel</button>}
      <button className="button primary" type="submit" disabled={pending || !canSubmit}>{pending ? note ? 'Saving…' : 'Posting…' : action}</button>
    </div>
  </form>;
}

function Conversation({ work, noteId, revision, viewerId }: { work: WorkDetail; noteId?: number; revision: number; viewerId: number }) {
  const [activity, setActivity] = useState(false);
  const [reply, setReply] = useState<string>();
  const [editingNote, setEditingNote] = useState<number>();
  const notes = useResource('discussion', () => api.discussions(work));
  useEffect(() => { if (revision) notes.reload(); }, [revision]);
  const activeNote = noteId === undefined ? undefined : notes.data?.flatMap(thread => thread.notes).find(note => note.id === noteId);
  useEffect(() => {
    if (activeNote) setActivity(activeNote.system);
  }, [activeNote?.id]);
  useEffect(() => {
    if (activeNote) document.getElementById(`prism-note-${activeNote.id}`)?.scrollIntoView({ block: 'nearest' });
  }, [activeNote?.id, activity]);
  const rows = notes.data?.flatMap((thread): Discussion[] => {
    const visible = thread.notes.filter(note => note.system === activity);
    return visible.length ? [{ ...thread, notes: visible }] : [];
  });
  return <section className="record-conversation" aria-label="Discussion">
    <div className="record-tabs">
      <button type="button" aria-pressed={!activity} onClick={() => setActivity(false)}><MessageSquare size={15} /> Conversation</button>
      <button type="button" aria-pressed={activity} onClick={() => setActivity(true)}>Activity</button>
    </div>
    <RequestError message={notes.error} retry={notes.reload} />
    {!notes.data && !notes.error && <Loading>Loading discussion…</Loading>}
    {rows?.length === 0 && <p className="record-empty">{activity ? 'No activity yet.' : 'No comments yet.'}</p>}
    {rows?.map(thread => <article className={activity ? 'system-thread' : 'record-thread'} key={thread.id}>
      {thread.notes.map((note, index) => <div className={`record-note ${note.id === noteId ? 'anchored-note' : ''}`} id={`prism-note-${note.id}`} key={note.id}>
        <header>
          {note.author && <Avatar user={note.author} small />}
          <strong>{note.author?.name ?? 'GitLab'}</strong>
          <time dateTime={note.createdAt} title={note.createdAt}>{relative(note.createdAt)}</time>
          {note.internal && <span className="note-badge">Internal</span>}
          {note.resolvable && note.resolved && <span className="note-badge">Resolved</span>}
          {work.canComment && !note.system && note.author?.id === viewerId && editingNote !== note.id &&
            <button className="icon-button note-edit" type="button" title="Edit comment" aria-label="Edit comment"
              onClick={() => setEditingNote(note.id)}><Pencil size={14} /></button>}
        </header>
        {note.position && <div className="note-path"><code>{note.position.path}{note.position.line ? `:${note.position.line}` : ''}</code></div>}
        {editingNote === note.id ? <Composer work={work} thread={thread.id} note={note}
          cancel={() => setEditingNote(undefined)} onPost={() => { setEditingNote(undefined); notes.reload(); }} /> :
          <RichText text={note.body} base={work.url} />}
        {index === thread.notes.length - 1 && work.canComment && !activity && reply !== thread.id &&
          <button className="text-link record-reply" type="button" onClick={() => setReply(thread.id)}><Reply size={14} /> Reply</button>}
      </div>)}
      {reply === thread.id && !activity && <Composer work={work} thread={thread.id} cancel={() => setReply(undefined)}
        onPost={() => { setReply(undefined); notes.reload(); }} />}
    </article>)}
    {work.canComment && !activity && <Composer work={work} onPost={notes.reload} />}
  </section>;
}

function People({ values }: { values: Person[] }) {
  if (!values.length) return <p className="muted">None</p>;
  return <ul className="record-people">{values.map(person =>
    <li key={person.id}><Avatar user={person} small /><span>{person.name}</span></li>)}</ul>;
}

function Back({ onBack }: { onBack?: () => void }) {
  return onBack && <button className="text-link record-back" type="button" onClick={onBack}><ArrowLeft size={15} /> Back</button>;
}

function CloneIssueDialog({ work, group, close, onCloned }: {
  work: WorkDetail; group?: Group; close: () => void; onCloned: (ref: WorkRef) => void;
}) {
  const [project, setProject] = useState<Project>({ id: work.projectId, name: work.project, path: work.projectPath });
  const [query, setQuery] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const clone = async () => {
    if (pending) return;
    setPending(true);
    setError('');
    try {
      const groupId = group && project.path.startsWith(group.path + '/') ? group.id : undefined;
      const { projectId, iid } = await api.cloneIssue(work, project.id, groupId);
      onCloned({ kind: 'issue', projectId, iid });
    } catch (value) {
      setError(errorMessage(value));
      setPending(false);
    }
  };
  return <Modal title="Clone issue" close={close} closeDisabled={pending} initialFocus={input}>
    <div className="quick-search" inert={pending}>
      <ProjectSearch visible compact draft={query} onChange={setQuery} input={input}
        selection={{ id: project.id, onSelect: item => { setProject(item); setError(''); } }} />
    </div>
    <div className="modal-body record-editor">
      <p className="record-context" aria-live="polite">Destination project <strong>{project.path || project.name}</strong></p>
      {error && <Notice error>{error}</Notice>}
      <div className="form-actions">
        <button className="button" type="button" disabled={pending} onClick={close}>Cancel</button>
        <button className="button primary" type="button" disabled={pending} onClick={() => void clone()}>
          {pending ? 'Cloning…' : 'Clone issue'}
        </button>
      </div>
    </div>
  </Modal>;
}

function CherryPickDialog({ work, close }: { work: WorkDetail; close: () => void }) {
  const [project, setProject] = useState<Project>();
  const [branch, setBranch] = useState<string>();
  const [query, setQuery] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<CherryPickResult>();
  const input = useRef<HTMLInputElement>(null);
  const branches = useResource<string[]>(`cherry-pick-branches:${project?.id}`, (_, signal) => api.cherryPickBranches(project!.id, signal), Boolean(project));
  const options = branches.data?.map(name => ({ value: name, label: name }));
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!project || !branch || !branches.data?.includes(branch) || pending) return;
    setPending(true);
    setError('');
    try { setResult(await api.cherryPickMerge(work, { projectId: project.id, branch })); }
    catch (value) { setError(errorMessage(value)); }
    finally { setPending(false); }
  };
  return <Modal title="Cherry-pick merge commit" close={close} closeDisabled={pending} initialFocus={input}>
    {result ? <div className="modal-body record-editor">
      <Notice>Cherry-picked <code>{result.sha.slice(0, 8)}</code> into <strong>{project?.path}</strong> on <strong>{branch}</strong>.</Notice>
      <div className="form-actions">
        {result.url && <button className="button" type="button" onClick={() => void api.open(result.url)}>Open commit in GitLab <ExternalLink size={14} /></button>}
        <button className="button primary" type="button" onClick={close}>Done</button>
      </div>
    </div> : <>
      <div className="quick-search" inert={pending}>
        <ProjectSearch visible compact draft={query} onChange={setQuery} input={input}
          selection={{ id: project?.id ?? 0, onSelect: item => {
            setBranch(undefined);
            setProject(item.id === work.projectId ? undefined : item);
            setError(item.id === work.projectId ? 'Choose a different target project.' : '');
          } }} />
      </div>
      <form className="modal-body record-editor" onSubmit={submit}>
        <p className="record-context" aria-live="polite">Target project <strong>{project?.path ?? 'Choose a project'}</strong></p>
        {branches.error && <RequestError message={branches.error} retry={branches.reload} />}
        {project && !branches.data && !branches.error && <Loading>Loading branches…</Loading>}
        {branches.data?.length === 0 && <p className="record-empty">No branches you can push to.</p>}
        {options && options.length > 0 && <Dropdown label="Target branch" caption="Target branch" value={branch} options={options}
          disabled={pending} onChange={name => { setBranch(name); setError(''); }} />}
        {error && <Notice error>{error}</Notice>}
        <div className="form-actions">
          <button className="button" type="button" disabled={pending} onClick={close}>Cancel</button>
          <button className="button primary" type="submit" disabled={pending || !branch || !branches.data?.includes(branch)}>
            {pending ? 'Cherry-picking…' : 'Cherry-pick'}
          </button>
        </div>
      </form>
    </>}
  </Modal>;
}

function ConfirmWorkAction<T>({ title, children, pendingLabel, cancelLabel = 'Cancel', close, action, onSuccess, onFailure }: {
  title: string; children: ReactNode; pendingLabel: string; cancelLabel?: string; close: () => void;
  action: () => Promise<T>; onSuccess: (result: T) => void; onFailure?: () => void;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const cancel = useRef<HTMLButtonElement>(null);
  const submit = async () => {
    if (pending) return;
    setPending(true);
    setError('');
    try { onSuccess(await action()); }
    catch (value) { setError(errorMessage(value)); setPending(false); onFailure?.(); }
  };
  return <Modal title={title} close={close} closeDisabled={pending} initialFocus={cancel}>
    <div className="modal-body record-editor">
      {children}
      {error && <Notice error>{error}</Notice>}
      <div className="form-actions">
        <button ref={cancel} className="button" type="button" onClick={close} disabled={pending}>{cancelLabel}</button>
        <button className="button primary" type="button" onClick={() => void submit()} disabled={pending}>
          {pending ? pendingLabel : title}
        </button>
      </div>
    </div>
  </Modal>;
}

function autoMergeBlocker(work: WorkDetail, viewerId: number, writable: boolean, busy: boolean) {
  if (!writable) return 'Connect with GitLab API write access to change auto-merge.';
  if (busy) return 'Wait for the current merge request action to finish.';
  if (!work.autoMerge) return 'GitLab did not report the auto-merge status.';
  if (work.autoMerge.enabled) {
    return work.autoMerge.canMerge || work.author?.id === viewerId ? null : 'You do not have permission to cancel auto-merge.';
  }
  if (!work.autoMerge.canMerge) return 'You do not have permission to merge into the target branch.';
  if (work.branches?.draft) return 'Mark the merge request as ready before enabling auto-merge.';
  if (!work.autoMerge.head || !work.branches?.target) return 'GitLab has not reported the source commit or target branch.';
  return null;
}

export function WorkDialog({ target, group, noteId, viewerId, direct, writable, preference, ...nav }: Navigation & {
  target: WorkRef; group?: Group; noteId?: number; viewerId: number; direct: boolean; writable: boolean; preference: string;
}) {
  const resource = useResource('work', () => api.work(target));
  const [editing, setEditing] = useState<string>();
  const [metadata, setMetadata] = useState(false);
  const [cloning, setCloning] = useState(false);
  const [cherryPicking, setCherryPicking] = useState(false);
  const [autoMergeEdit, setAutoMergeEdit] = useState<AutoMergeEdit>();
  const [autoMergeResult, setAutoMergeResult] = useState<AutoMergeResult>();
  const [rebaseConfirm, setRebaseConfirm] = useState(false);
  const [rebaseRun, setRebaseRun] = useState(0);
  const [rebasing, setRebasing] = useState(false);
  const rebase = useResource<MergeRebaseStatus>(`rebase:${rebaseRun}`, (_, signal) => api.mergeRebaseStatus(target, signal), rebasing, 2000);
  const [draftPending, setDraftPending] = useState(false);
  const [draftError, setDraftError] = useState('');
  const [threadRefresh, setThreadRefresh] = useState(0);
  const [tab, setTab] = useState<'Overview' | 'Pipeline' | 'Changes'>('Overview');
  const [reviewOpened, setReviewOpened] = useState(false);
  const work = resource.data;
  const scope = work && group && (group.id === 0 || work.projectPath.startsWith(group.path + '/')) ? group : undefined;
  const epic = useResource(`epic-members:${work?.updatedAt}`, () => api.epic(scope!.id, target), Boolean(work?.epic && scope));
  const isIssue = work?.kind === 'issue';
  const issueLinks = useResource<Dependency[]>('issue-links', (_, signal) => api.issueLinks(target, signal), isIssue);
  const mergeLinks = useResource<MergeRequest[]>('related-merge-requests', (_, signal) => api.relatedMergeRequests(target, signal), isIssue);
  const linkedMilestone = milestoneRef(work?.milestone);
  const TypeIcon = work?.epic ? Layers3 : target.kind === 'issue' ? CircleDot : GitPullRequest;
  const type = work?.epic ? 'Epic' : target.kind === 'issue' ? 'Issue' : 'Merge request';
  const refreshed = () => {
    resource.reload();
    setThreadRefresh(value => value + 1);
    if (isIssue) { issueLinks.reload(); mergeLinks.reload(); }
  };
  const saved = () => { resource.reload(); nav.onChange(); };
  const autoMerge = work?.kind === 'merge_request' && work.state === 'opened' ? {
    label: work.autoMerge?.enabled ? 'Cancel auto-merge' : 'Set to auto-merge',
    blockedReason: autoMergeBlocker(work, viewerId, writable, Boolean(resource.loading || resource.error || rebasing || editing !== undefined || metadata || draftPending)),
    open: () => {
      setAutoMergeResult(undefined);
      if (work.autoMerge?.enabled) setAutoMergeEdit({ enabled: false });
      else if (work.autoMerge?.head && work.branches?.target) setAutoMergeEdit({
        enabled: true, expectedHead: work.autoMerge.head, expectedTarget: work.branches.target,
      });
    },
  } : undefined;
  const rebaseFinished = rebase.data?.inProgress === false;
  const rebaseBlockedReason = !writable ? 'Connect with GitLab API write access to rebase branches.' :
    rebasing ? 'A rebase is already in progress.' :
    resource.loading ? 'Checking whether this branch can be rebased…' :
    editing !== undefined || metadata || draftPending ? 'Finish editing before rebasing this branch.' :
    work?.rebaseBlockedReason === undefined ? 'GitLab could not confirm that this branch can be rebased.' : work.rebaseBlockedReason;
  useEffect(() => {
    if (!rebasing || !rebaseFinished) return;
    setRebasing(false);
    resource.reload();
    setThreadRefresh(value => value + 1);
    nav.onChange();
  }, [rebasing, rebaseFinished, resource.reload, nav.onChange]);
  const toggleDraft = async () => {
    if (!work?.branches || draftPending) return;
    setDraftError(''); setDraftPending(true);
    try {
      await api.editWork(work, { draft: !work.branches.draft, expectedUpdatedAt: work.updatedAt });
      saved();
    } catch (value) { setDraftError(errorMessage(value)); }
    finally { setDraftPending(false); }
  };
  return <Modal title={type + ' details'} close={nav.close} width="record-modal"><div className="record-content">
    <Back onBack={nav.back} />
    <RequestError message={resource.error} retry={resource.reload} />
    {draftError && <Notice error>{draftError}</Notice>}
    {rebasing && (rebase.error ? <RequestError message={rebase.error} retry={rebase.reload} /> : <Loading>Rebasing branch…</Loading>)}
    {rebaseFinished && (rebase.data?.error ? <Notice error>{rebase.data.error}</Notice> : <Notice>Branch rebased.</Notice>)}
    {autoMergeResult === 'canceled' && <Notice>Auto-merge canceled.</Notice>}
    {autoMergeResult === 'merged' && <Notice>GitLab merged this request.</Notice>}
    {!work && !resource.error && <Loading>Loading details…</Loading>}
    {work && <>
      <header className="record-heading">
        <div className="record-heading-main">
          <div className="record-context"><TypeIcon size={16} />{work.projectPath || work.project} <span>·</span> {type}</div>
          <h3><InlineMentions text={work.title} link /> <span className="record-iid">{work.kind === 'issue' ? '#' : '!'}{work.iid}</span></h3>
          <div className="record-subtitle"><State state={work.state} draft={work.branches?.draft} />
            {work.state === 'opened' && work.autoMerge?.enabled && <span className="record-state opened" role="status">Auto-merge enabled</span>}
            {work.author && <span><strong>{work.author.name}</strong> opened {relative(work.createdAt)}</span>}
            {work.editable && work.branches && work.state === 'opened' && editing === undefined && !metadata &&
              <button className="button small-button" type="button" onClick={() => void toggleDraft()} disabled={draftPending}>
                {draftPending ? 'Saving…' : work.branches.draft ? 'Mark as ready' : 'Mark as draft'}
              </button>}
          </div>
          {work.branches?.source && <div className="record-branches"><code>{work.branches.source}</code><ArrowRight size={14} /><code>{work.branches.target}</code></div>}
        </div>
        <RecordActions url={work.url} editable={work.editable && editing === undefined && !metadata && !draftPending} autoMerge={autoMerge}
          onClone={writable && work.kind === 'issue' && !work.epic && editing === undefined ? () => setCloning(true) : undefined}
          onCherryPick={writable && work.state === 'merged' && work.mergeCommit && editing === undefined ? () => setCherryPicking(true) : undefined}
          rebase={work.kind === 'merge_request' ? { blockedReason: rebaseBlockedReason,
            open: () => { setRebaseRun(value => value + 1); setRebaseConfirm(true); } } : undefined}
          onEdit={() => { setTab('Overview'); setEditing(work.updatedAt); }} onRefresh={refreshed} />
      </header>
      {direct && work.kind === 'merge_request' && <div className="segments" role="group" aria-label="Merge request view">
        {(['Overview', 'Pipeline', 'Changes'] as const).map(value => <button key={value} type="button" aria-pressed={tab === value}
          onClick={() => { setTab(value); if (value === 'Changes') setReviewOpened(true); }}>{value}</button>)}
      </div>}
      <Suspense fallback={<Loading>Loading merge request view…</Loading>}>
        {tab === 'Pipeline' && <MergePipeline target={work} revision={threadRefresh} />}
        {reviewOpened && <div hidden={tab !== 'Changes'}><MergeChanges work={work} preference={preference} active={tab === 'Changes'}
          revision={threadRefresh} onComment={() => setThreadRefresh(value => value + 1)} /></div>}
      </Suspense>
      <div className="record-layout" hidden={tab !== 'Overview'}>
        <div className="record-main">
          <section className="record-card" aria-label="Description">
            <h4>Description</h4>
            {editing !== undefined ? <DocumentEditor value={{ title: work.title, description: work.description, url: work.url, state: work.state,
              start: work.epic?.startDate, due: work.kind === 'issue' ? work.dueDate : undefined }} cancel={() => setEditing(undefined)}
              onSave={async fields => {
                const state = fields.get('state') as 'opened' | 'closed' | null;
                await api.editWork(work, { title: textField(fields, 'title'), description: textField(fields, 'description'),
                  expectedUpdatedAt: editing, state: state ?? undefined,
                  ...(work.kind === 'issue' && { dueDate: dateField(fields, 'due') }),
                  ...(work.epic && { startDate: dateField(fields, 'start') }),
                }, scope?.id || undefined);
                setEditing(undefined); saved();
              }} /> : work.description ? <RichText text={work.description} base={work.url} /> : <p className="muted">No description.</p>}
          </section>
          {isIssue && <>
            <section className="record-card" aria-label="Related issues">
              <h4>Related issues</h4>
              <RequestError message={issueLinks.error} retry={issueLinks.reload} />
              {!issueLinks.data && !issueLinks.error && <Loading>Loading related issues…</Loading>}
              {issueLinks.data && (issueLinks.data.length ? <ul className="feed">
                {issueLinks.data.map(({ issue, kind }) => {
                  const Icon = dependencyIcon[kind];
                  return <li key={`${issue.projectId}:${issue.iid}:${kind}`}><button className="feed-row" type="button"
                    onClick={() => nav.onNavigate({ kind: 'issue', projectId: issue.projectId, iid: issue.iid })}>
                    <span className="event-icon blue"><Icon size={16} aria-hidden="true" /></span>
                    <span className="feed-text"><strong><InlineMentions text={issue.title} /></strong>
                      <small>{issue.project} · #{issue.iid} · {relationshipLabel[kind]}</small></span>
                    <State state={issue.state} /><ChevronRight className="row-chevron" size={15} aria-hidden="true" />
                  </button></li>;
                })}
              </ul> : <p className="record-empty">No related issues.</p>)}
            </section>
            <section className="record-card" aria-label="Related merge requests">
              <h4>Related merge requests</h4>
              <RequestError message={mergeLinks.error} retry={mergeLinks.reload} />
              {!mergeLinks.data && !mergeLinks.error && <Loading>Loading related merge requests…</Loading>}
              {mergeLinks.data && (mergeLinks.data.length ? <MRList items={mergeLinks.data} onMerge={merge => {
                if (merge.projectId) nav.onNavigate({ kind: 'merge_request', projectId: merge.projectId, iid: merge.iid });
                else void api.open(merge.url);
              }} /> : <p className="record-empty">No related merge requests.</p>)}
            </section>
          </>}
          {work.epic && scope && <section className="record-card" aria-label="Epic issues">
            <h4>Epic issues</h4><RequestError message={epic.error} retry={epic.reload} />
            {epic.data && <EpicMembers group={scope} detail={epic.data}
              onIssue={issue => nav.onNavigate({ kind: 'issue', projectId: issue.projectId, iid: issue.iid })}
              onChange={() => { epic.reload(); nav.onChange(); }} />}
          </section>}
          <Conversation work={work} noteId={noteId} revision={threadRefresh} viewerId={viewerId} />
        </div>
        <aside className="record-sidebar" aria-label="Metadata">
          {canEditMetadata(work) && editing === undefined && !draftPending && <section>
            <button className="text-link" type="button" aria-haspopup="dialog" onClick={() => setMetadata(true)}><Pencil size={14} /> Edit metadata</button>
          </section>}
          <section><h4>Assignees</h4><People values={work.assignees} /></section>
          {work.kind === 'merge_request' && <>
            <section><h4>Needs Review</h4>{work.reviewChecklist?.length ? <ul className="review-checklist">
              {work.reviewChecklist.map(entry => <li key={entry.username}>
                <span>@{entry.username}</span><span className={entry.completed ? 'success' : 'muted'}>{entry.completed ? 'Completed' : 'Requested'}</span>
              </li>)}
            </ul> : <p className="muted">None</p>}</section>
            <section><h4>GitLab reviewers</h4><People values={work.reviewers} /></section>
          </>}
          <section><h4>Labels</h4>{work.labels.length ? <Tags values={work.labels} /> : <p className="muted">None</p>}</section>
          <section><h4>Milestone</h4>{linkedMilestone ?
            <button className="text-link" onClick={() => nav.onNavigate(linkedMilestone)} type="button"><CalendarDays size={14} />{work.milestone?.title}</button> :
            <p className="muted">{work.milestone?.title ?? 'None'}</p>}</section>
          {work.kind === 'issue' && <section><h4>Dates</h4>
            {work.epic?.startDate && <p>Starts {dateLabel(work.epic.startDate)}</p>}<p className="muted">{work.dueDate ? `Due ${dateLabel(work.dueDate)}` : 'No due date'}</p></section>}
        </aside>
      </div>
    </>}
  </div>
    {cloning && work && <CloneIssueDialog work={work} group={group} close={() => setCloning(false)} onCloned={ref => {
      setCloning(false); nav.onChange(); nav.onNavigate(ref);
    }} />}
    {cherryPicking && work && <CherryPickDialog work={work} close={() => setCherryPicking(false)} />}
    {rebaseConfirm && work?.branches && <ConfirmWorkAction title="Rebase branch" pendingLabel="Starting rebase…" close={() => setRebaseConfirm(false)}
      action={() => api.rebaseMerge(work)} onSuccess={() => { setRebaseConfirm(false); setRebasing(true); }}>
      <p>Rebase <code>{work.branches.source}</code> onto <code>{work.branches.target}</code>? GitLab may rewrite the source branch’s commit history.</p>
    </ConfirmWorkAction>}
    {autoMergeEdit && <ConfirmWorkAction title={autoMergeEdit.enabled ? 'Set to auto-merge' : 'Cancel auto-merge'}
      pendingLabel={autoMergeEdit.enabled ? 'Enabling auto-merge…' : 'Canceling auto-merge…'} cancelLabel={autoMergeEdit.enabled ? 'Cancel' : 'Keep auto-merge'}
      close={() => setAutoMergeEdit(undefined)} action={() => api.editAutoMerge(target, autoMergeEdit)} onFailure={resource.reload}
      onSuccess={result => { setAutoMergeEdit(undefined); setAutoMergeResult(result); refreshed(); nav.onChange(); }}>
      {autoMergeEdit.enabled ? <p>GitLab will merge this request into <code>{autoMergeEdit.expectedTarget}</code> once all required checks pass. If they have already passed, GitLab may merge it immediately.</p> :
        <p>Stop GitLab from automatically merging this request?</p>}
    </ConfirmWorkAction>}
    {metadata && work && canEditMetadata(work) && <MetadataDialog work={work} preference={preference} close={() => setMetadata(false)}
      onSave={async patch => { await api.editWork(work, patch, scope?.id || undefined); setMetadata(false); saved(); }} />}
  </Modal>;
}

export function MilestoneDialog({ target, ...nav }: Navigation & { target: MilestoneRef }) {
  const resource = useResource('milestone', () => api.milestone(target));
  const detail = resource.data;
  const milestone = detail?.milestone;
  const items = useResource(`milestone-items:${detail?.updatedAt}`, () => api.milestoneItems(target, milestone!.title), Boolean(milestone));
  const [tab, setTab] = useState<'issues' | 'merges'>('issues');
  const [editing, setEditing] = useState<string>();
  const allIssues = items.data?.issues ?? [];
  const closed = allIssues.filter(issue => issue.state === 'closed').length;
  const percent = allIssues.length ? Math.round(closed / allIssues.length * 100) : 0;
  return <Modal title="Milestone details" close={nav.close} width="record-modal"><div className="record-content">
    <Back onBack={nav.back} />
    <RequestError message={resource.error} retry={resource.reload} />
    {!detail && !resource.error && <Loading>Loading milestone…</Loading>}
    {detail && milestone && <>
      <header className="record-heading">
        <div className="record-heading-main">
          <div className="record-context"><CalendarDays size={17} />{target.namespace === 'group' ? 'Group milestone' : 'Project milestone'}</div>
          <h3><InlineMentions text={milestone.title} link /></h3><div className="record-subtitle"><State state={milestone.state ?? 'active'} /></div>
        </div>
        <RecordActions url={milestone.url} editable={detail.editable && editing === undefined} onEdit={() => setEditing(detail.updatedAt)}
          onRefresh={() => { resource.reload(); items.reload(); }} />
      </header>
      <div className="record-layout">
        <div className="record-main">
          <section className="record-card" aria-label="Description"><h4>Description</h4>
            {editing !== undefined ? <DocumentEditor value={{ title: milestone.title, description: detail.description, url: milestone.url ?? '',
              state: milestone.state ?? 'active', start: milestone.startDate, due: milestone.dueDate, milestone: true }} cancel={() => setEditing(undefined)}
              onSave={async fields => {
                await api.editMilestone(target, { title: textField(fields, 'title'), description: textField(fields, 'description'),
                  state: fields.get('state') === 'closed' ? 'closed' : 'active', startDate: dateField(fields, 'start'), dueDate: dateField(fields, 'due'),
                  expectedUpdatedAt: editing });
                setEditing(undefined); resource.reload(); nav.onChange();
              }} /> : detail.description ? <RichText text={detail.description} base={milestone.url ?? ''} /> : <p className="muted">No description.</p>}
          </section>
          <section aria-label="Milestone work">
            <div className="record-tabs">
              <button type="button" aria-pressed={tab === 'issues'} onClick={() => setTab('issues')}>Issues {items.data && allIssues.length}</button>
              <button type="button" aria-pressed={tab === 'merges'} onClick={() => setTab('merges')}>Merge requests {items.data && items.data.merges.length}</button>
            </div>
            <RequestError message={items.error} retry={items.reload} />
            {!items.data && !items.error && <Loading>Loading work…</Loading>}
            {items.data && (tab === 'issues' ?
              <IssueTable issues={allIssues} onIssue={issue => nav.onNavigate({ kind: 'issue', projectId: issue.projectId, iid: issue.iid })} compact /> :
              items.data.merges.length > 0 ? <MRList items={items.data.merges} onMerge={merge => merge.projectId &&
                nav.onNavigate({ kind: 'merge_request', projectId: merge.projectId, iid: merge.iid })} /> :
                <Empty icon={GitPullRequest} title="No merge requests linked" />)}
          </section>
        </div>
        <aside className="record-sidebar" aria-label="Milestone metadata">
          <section><h4>Dates</h4><p className="muted">Starts {dateLabel(milestone.startDate)}</p><p className="muted">Due {dateLabel(milestone.dueDate)}</p></section>
          {items.data && <section><h4>Issue progress</h4>
            <div className="progress" role="progressbar" aria-label="Issue progress" aria-valuenow={percent}><span style={{ width: percent + '%' }} /></div>
            <p className="muted">{closed} of {allIssues.length} issues closed</p>
          </section>}
        </aside>
      </div>
    </>}
  </div></Modal>;
}
