import { ArrowLeft, ArrowRight, CalendarDays, CircleDot, ExternalLink, GitPullRequest, Layers3, LoaderCircle, MessageSquare, Pencil, RefreshCw, Reply, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { api } from './api.ts';
import { Modal } from './dialogs.tsx';
import { Dropdown } from './dropdown.tsx';
import type { DetailRef, Discussion, DiscussionNote, Group, MilestoneRef, Person, ReviewChecklistEntry, WorkDetail, WorkEdit, WorkOptions, WorkRef } from './model.ts';
import { canEditMetadata, milestoneRef } from './model.ts';
import { MarkdownEditor, RichText } from './markdown-editor.tsx';
import { InlineMentions, PersonMention } from './mentions.tsx';
import { useResource } from './resource.ts';
import { EpicMembers } from './roadmap.tsx';
import { Avatar, dateLabel, Empty, errorMessage, IssueTable, MRList, Notice, relative, Tags } from './ui.tsx';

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

function RecordActions({ url, editable, onEdit, onRefresh }: { url?: string; editable: boolean; onEdit: () => void; onRefresh: () => void }) {
  return <div className="record-actions">
    {editable && <button className="button small-button" type="button" onClick={onEdit}><Pencil size={14} /> Edit</button>}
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

function MetadataPicker<T extends string | number>({ label, options, selected, onChange }: {
  label: string; options: { value: T; text: string; color?: string }[]; selected: T[]; onChange: (value: T[]) => void;
}) {
  const [query, setQuery] = useState('');
  const visible = options.filter(option => option.text.toLowerCase().includes(query.trim().toLowerCase()));
  return <fieldset className="metadata-picker">
    <legend>{label}</legend>
    <input type="search" aria-label={`Filter ${label.toLowerCase()}`} placeholder="Filter…" value={query} onChange={event => setQuery(event.target.value)} />
    <div className="metadata-choices">
      {visible.map(({ value, text, color }) => <label key={value}>
        <input type="checkbox" checked={selected.includes(value)} onChange={event =>
          onChange(event.target.checked ? [...selected, value] : selected.filter(item => item !== value))} />
        {color && /^#[0-9a-f]{6}$/i.test(color) && <span className="label-swatch" style={{ backgroundColor: color }} />}
        <span>{text}</span>
      </label>)}
      {!visible.length && <p className="muted">{query ? 'No matches.' : 'No options available.'}</p>}
    </div>
  </fieldset>;
}

function ReviewChecklistEditor({ entries, people, onChange }: {
  entries: ReviewChecklistEntry[]; people: Person[]; onChange: (entries: ReviewChecklistEntry[]) => void;
}) {
  const handles = new Set(entries.map(entry => entry.username.toLowerCase()));
  const available = people.filter(person => !handles.has(person.username.toLowerCase()));
  return <fieldset className="metadata-picker">
    <legend>Needs Review</legend>
    {entries.length > 0 && <ul className="review-checklist">
      {entries.map(entry => <li key={entry.username}>
        <label><input type="checkbox" checked={entry.completed} aria-label={`Review by @${entry.username} completed`}
          onChange={event => {
            const completed = event.target.checked;
            onChange(entries.map(item => item === entry ? { ...item, completed } : item));
          }} /> <PersonMention username={entry.username} link={false} /></label>
        <button className="icon-button" type="button" aria-label={`Remove @${entry.username} from Needs Review`}
          onClick={() => onChange(entries.filter(item => item !== entry))}><X size={14} aria-hidden="true" /></button>
      </li>)}
    </ul>}
    <Dropdown label="Add reviewer to Needs Review" value="" disabled={!available.length}
      options={[{ value: '', label: 'Add reviewer…' }, ...available.map(person => ({
        value: person.username, label: `${person.name} (@${person.username})`,
      }))]} onChange={username => { if (username) onChange([...entries, { username, completed: false }]); }} />
  </fieldset>;
}

function MetadataEditor({ work, options, onSave, cancel }: {
  work: WorkDetail; options: WorkOptions; onSave: (patch: WorkEdit) => Promise<void>; cancel: () => void;
}) {
  const [original] = useState(work);
  const [labels, setLabels] = useState(original.labels);
  const [assignees, setAssignees] = useState(original.assignees.map(person => person.id));
  const [reviewers, setReviewers] = useState(original.reviewers.map(person => person.id));
  const originalChecklist = original.reviewChecklist ?? [];
  const [checklist, setChecklist] = useState(originalChecklist);
  const [milestone, setMilestone] = useState(original.milestone?.id ?? 0);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const same = <T,>(a: T[], b: T[]) => a.length === b.length && a.every(item => b.includes(item));
  const changes = {
    labels: same(labels, original.labels) ? undefined : labels,
    assigneeIds: same(assignees, original.assignees.map(person => person.id)) ? undefined : assignees,
    reviewerIds: same(reviewers, original.reviewers.map(person => person.id)) ? undefined : reviewers,
    reviewChecklist: same(checklist, originalChecklist) ? undefined : checklist,
    milestoneId: milestone === (original.milestone?.id ?? 0) ? undefined : milestone || null,
  };
  const labelOptions = new Map(original.labels.map(name => [name, { value: name, text: name, color: '' }]));
  for (const { name, color } of options.labels) labelOptions.set(name, { value: name, text: name, color });
  const members = [...new Map([...options.people, ...original.assignees, ...original.reviewers].map(person => [person.id, person])).values()]
    .sort((a, b) => a.name.localeCompare(b.name));
  const people = members.map(person => ({ value: person.id, text: `${person.name} (@${person.username})` }));
  const milestones = [...new Map([...options.milestones.filter(item => item.state !== 'closed'), ...(original.milestone ? [original.milestone] : [])]
    .map(item => [item.id, item])).values()].sort((a, b) => a.title.localeCompare(b.title));
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (pending) return;
    setPending(true); setError('');
    try { await onSave({ expectedUpdatedAt: original.updatedAt, ...changes }); }
    catch (value) { setError(errorMessage(value)); }
    finally { setPending(false); }
  };
  return <form className="record-editor" aria-label="Edit metadata" onSubmit={submit}>
    {error && <Notice error>{error}</Notice>}
    <fieldset className="metadata-fields" disabled={pending}>
      <MetadataPicker label="Labels" options={[...labelOptions.values()].sort((a, b) => a.text.localeCompare(b.text))} selected={labels} onChange={setLabels} />
      {original.assignees.length > 1 ?
        <MetadataPicker label="Assignees" options={people} selected={assignees} onChange={setAssignees} /> :
        <label>Assignee<Dropdown label="Assignee" value={assignees[0] ?? 0} disabled={pending}
          onChange={assignee => setAssignees(assignee ? [assignee] : [])}
          options={[{ value: 0, label: 'Unassigned' }, ...people.map(person => ({ value: person.value, label: person.text }))]} /></label>}
      {work.kind === 'merge_request' && <>
        <ReviewChecklistEditor entries={checklist} people={members} onChange={setChecklist} />
        <MetadataPicker label="GitLab reviewers" options={people} selected={reviewers} onChange={setReviewers} />
      </>}
      <label>Milestone<Dropdown label="Milestone" value={milestone} onChange={setMilestone} disabled={pending}
        options={[{ value: 0, label: 'No milestone' }, ...milestones.map(item => ({
          value: item.id, label: item.title + (item.scope?.namespace === 'group' ? ' (group)' : ''),
        }))]} /></label>
    </fieldset>
    <div className="form-actions">
      <button className="button small-button" type="button" disabled={pending} onClick={cancel}>Cancel</button>
      <button className="button primary small-button" type="submit" disabled={pending || Object.values(changes).every(value => value === undefined)}>
        {pending ? 'Saving…' : 'Save metadata'}
      </button>
    </div>
  </form>;
}

function Back({ onBack }: { onBack?: () => void }) {
  return onBack && <button className="text-link record-back" type="button" onClick={onBack}><ArrowLeft size={15} /> Back</button>;
}

export function WorkDialog({ target, group, noteId, viewerId, ...nav }: Navigation & { target: WorkRef; group?: Group; noteId?: number; viewerId: number }) {
  const resource = useResource('work', () => api.work(target));
  const [editing, setEditing] = useState<string>();
  const [metadata, setMetadata] = useState(false);
  const [draftPending, setDraftPending] = useState(false);
  const [draftError, setDraftError] = useState('');
  const [threadRefresh, setThreadRefresh] = useState(0);
  const work = resource.data;
  const options = useResource('metadata', () => api.workEditOptions(target), Boolean(metadata && work && canEditMetadata(work)));
  const scope = work && group && (group.id === 0 || work.projectPath.startsWith(group.path + '/')) ? group : undefined;
  const epic = useResource(`epic-members:${work?.updatedAt}`, () => api.epic(scope!.id, target), Boolean(work?.epic && scope));
  const linkedMilestone = milestoneRef(work?.milestone);
  const TypeIcon = work?.epic ? Layers3 : target.kind === 'issue' ? CircleDot : GitPullRequest;
  const type = work?.epic ? 'Epic' : target.kind === 'issue' ? 'Issue' : 'Merge request';
  const refreshed = () => { resource.reload(); setThreadRefresh(value => value + 1); };
  const saved = () => { resource.reload(); nav.onChange(); };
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
    {!work && !resource.error && <Loading>Loading details…</Loading>}
    {work && <>
      <header className="record-heading">
        <div className="record-heading-main">
          <div className="record-context"><TypeIcon size={16} />{work.projectPath || work.project} <span>·</span> {type}</div>
          <h3><InlineMentions text={work.title} link /> <span className="record-iid">{work.kind === 'issue' ? '#' : '!'}{work.iid}</span></h3>
          <div className="record-subtitle"><State state={work.state} draft={work.branches?.draft} />
            {work.author && <span><strong>{work.author.name}</strong> opened {relative(work.createdAt)}</span>}
            {work.editable && work.branches && work.state === 'opened' && editing === undefined && !metadata &&
              <button className="button small-button" type="button" onClick={() => void toggleDraft()} disabled={draftPending}>
                {draftPending ? 'Saving…' : work.branches.draft ? 'Mark as ready' : 'Mark as draft'}
              </button>}
          </div>
          {work.branches?.source && <div className="record-branches"><code>{work.branches.source}</code><ArrowRight size={14} /><code>{work.branches.target}</code></div>}
        </div>
        <RecordActions url={work.url} editable={work.editable && editing === undefined && !metadata && !draftPending}
          onEdit={() => setEditing(work.updatedAt)} onRefresh={refreshed} />
      </header>
      <div className="record-layout">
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
            {!metadata && <button className="text-link" type="button" onClick={() => setMetadata(true)}><Pencil size={14} /> Edit metadata</button>}
            {metadata && <>
              <RequestError message={options.error} retry={options.reload} />
              {!options.data && <>
                {!options.error && <Loading>Loading metadata options…</Loading>}
                <button className="button small-button" type="button" onClick={() => setMetadata(false)}>Cancel</button>
              </>}
              {options.data && <MetadataEditor work={work} options={options.data} cancel={() => setMetadata(false)}
                onSave={async patch => { await api.editWork(work, patch, scope?.id || undefined); setMetadata(false); saved(); }} />}
            </>}
          </section>}
          {!metadata && <>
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
          </>}
        </aside>
      </div>
    </>}
  </div></Modal>;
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
