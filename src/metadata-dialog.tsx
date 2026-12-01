import { CalendarDays, GitPullRequest, ListChecks, ListFilter, LoaderCircle, Tag, UserRound } from 'lucide-react';
import { useId, useMemo, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { api } from './api.ts';
import { Modal } from './modal.tsx';
import { Dropdown } from './dropdown.tsx';
import type { Person, ReviewChecklistEntry, WorkDetail, WorkEdit } from './model.ts';
import { useResource } from './resource.ts';
import { Avatar, dateLabel, errorMessage, Notice, TabSearch } from './ui.tsx';
import { useMarkReadyOnReview } from './workspace-state.ts';

type Filter = 'all' | 'selected' | 'unselected' | 'project' | 'group' | 'requested' | 'completed' | 'available';
type Choice<T> = { value: T; label: string; detail?: string; person?: Person; color?: string; scope?: 'project' | 'group' };
type PersonChoice = Choice<number> & { person: Person };
type View = { query: string; filter: Filter; limit: number };
type Section = 'labels' | 'assignees' | 'milestone' | 'reviewers' | 'checklist';

const pageSize = 60;
const defaultView: View = { query: '', filter: 'all', limit: pageSize };
const filterLabel: Record<Filter, string> = {
  all: 'All', selected: 'Selected', unselected: 'Unselected', project: 'Project', group: 'Group',
  requested: 'Requested', completed: 'Completed', available: 'Available',
};
const selectionFilters = ['all', 'selected', 'unselected'] as const;
const milestoneFilters = ['all', 'selected', 'project', 'group'] as const;
const checklistFilters = ['all', 'requested', 'completed', 'available'] as const;

function ChoiceText({ label, detail, person, color, status }: Omit<Choice<unknown>, 'value'> & { status?: ReactNode }) {
  return <>
    {person && <Avatar user={person} small />}
    {color && /^#[0-9a-f]{6}$/i.test(color) && <span className="label-swatch" style={{ backgroundColor: color }} aria-hidden="true" />}
    <span className="metadata-choice-text"><span>{label}</span>
      {(detail || status) && <small>{detail}{detail && status && ' · '}{status}</small>}
    </span>
  </>;
}

type ListView = { view: View; onView: (view: View) => void };
function ChoiceList<T extends string | number>({ title, searchLabel, choices, filters, match, render, action, view, onView }: ListView & {
  title: string; searchLabel: string; choices: Choice<T>[]; filters: readonly Filter[];
  match: (choice: Choice<T>, filter: Filter) => boolean; render: (choice: Choice<T>) => ReactNode; action?: ReactNode;
}) {
  const results = useRef<HTMLDivElement>(null);
  const terms = view.query.trim().toLowerCase().split(/\s+/).map(term => term.replace(/^@/, '')).filter(Boolean);
  const filtered = choices.filter(choice => {
    const text = `${choice.label} ${choice.detail ?? ''}`.toLowerCase();
    return terms.every(term => text.includes(term)) && (view.filter === 'all' || match(choice, view.filter));
  });
  const update = (changes: Partial<Pick<View, 'query' | 'filter'>>) => {
    results.current?.scrollTo(0, 0);
    onView({ ...view, ...changes, limit: pageSize });
  };
  return <>
    <div className="metadata-toolbar" onKeyDown={event => {
      if (event.key === 'Enter' && event.target instanceof HTMLInputElement && event.target.type === 'search') event.preventDefault();
    }}>
      <TabSearch label={searchLabel} value={view.query} onChange={query => update({ query })} />
      <Dropdown label={`Filter ${title.toLowerCase()}`} value={view.filter} onChange={filter => update({ filter })}
        icon={<ListFilter size={15} aria-hidden="true" />} options={filters.map(value => ({ value, label: filterLabel[value] }))} />
      {action}
    </div>
    <div className="metadata-results" ref={results}>
      {!filtered.length ? <p className="metadata-empty muted" role="status">{view.query.trim() || view.filter !== 'all' ? 'No matching options.' : 'No options available.'}</p> :
        <ul className="metadata-choices" aria-label={`${title} options`}>
          {filtered.slice(0, view.limit).map(choice => <li key={choice.value}>{render(choice)}</li>)}
        </ul>}
      {filtered.length > view.limit && <button type="button" className="button metadata-more"
        onClick={() => onView({ ...view, limit: view.limit + pageSize })}>Show more</button>}
    </div>
  </>;
}

function MetadataPicker<T extends string | number>({ title, searchLabel, choices, selected, onChange, clearLabel, milestone, ...list }: ListView & {
  title: string; searchLabel: string; choices: Choice<T>[]; selected: T[]; onChange: (value: T[]) => void; clearLabel?: string; milestone?: boolean;
}) {
  const name = useId();
  const selection = new Set(selected);
  return <ChoiceList {...list} title={title} searchLabel={searchLabel} choices={choices}
    filters={milestone ? milestoneFilters : selectionFilters} match={(choice, filter) =>
      filter === 'selected' ? selection.has(choice.value) : filter === 'unselected' ? !selection.has(choice.value) : choice.scope === filter}
    action={clearLabel && selected.length > 0 && <button type="button" className="text-link" onClick={() => onChange([])}>{clearLabel}</button>}
    render={choice => <label className="metadata-choice">
      <input name={clearLabel ? name : undefined} type={clearLabel ? 'radio' : 'checkbox'} checked={selection.has(choice.value)} onChange={event => {
        if (clearLabel) onChange([choice.value]);
        else onChange(event.target.checked ? [...selected, choice.value] : selected.filter(value => value !== choice.value));
      }} />
      <ChoiceText {...choice} />
    </label>} />;
}

function ReviewChecklist({ entries, people, onChange, ...list }: ListView & {
  entries: ReviewChecklistEntry[]; people: PersonChoice[]; onChange: (entries: ReviewChecklistEntry[]) => void;
}) {
  const byHandle = new Map(entries.map(entry => [entry.username.toLowerCase(), entry]));
  const choices = new Map<string, Choice<string>>();
  for (const choice of people) {
    const username = choice.person.username;
    choices.set(username.toLowerCase(), { ...choice, value: username });
  }
  for (const [handle, entry] of byHandle) {
    if (!choices.has(handle)) choices.set(handle, { value: entry.username, label: `@${entry.username}` });
  }
  const requested = (choice: Choice<string>) => byHandle.has(choice.value.toLowerCase());
  const sorted = [...choices.values()].sort((a, b) => Number(requested(b)) - Number(requested(a)) || a.label.localeCompare(b.label));
  return <ChoiceList {...list} title="Needs Review" searchLabel="Search review requests" choices={sorted} filters={checklistFilters}
    match={(choice, filter) => {
      const entry = byHandle.get(choice.value.toLowerCase());
      return filter === (entry ? entry.completed ? 'completed' : 'requested' : 'available');
    }} render={choice => {
      const entry = byHandle.get(choice.value.toLowerCase());
      const username = entry?.username ?? choice.value;
      return <div className="metadata-review-row">
        {entry ? <label className="metadata-choice">
          <input type="checkbox" checked={entry.completed} aria-label={`Review by @${username} completed`} onChange={event => {
            const completed = event.target.checked;
            onChange(entries.map(item => item === entry ? { ...item, completed } : item));
          }} />
          <ChoiceText {...choice} status={entry.completed ? <span className="success">Completed</span> : 'Requested'} />
        </label> : <div className="metadata-choice"><ChoiceText {...choice} /></div>}
        <button type="button" className="button small-button" aria-label={entry ? `Remove request for @${username}` : `Request review from @${username}`}
          onClick={() => onChange(entry ? entries.filter(item => item !== entry) : [...entries, { username, completed: false }])}>
          {entry ? 'Remove' : 'Request review'}
        </button>
      </div>;
    }} />;
}

const sameSelection = <T,>(a: T[], b: T[]) => a.length === b.length && a.every(item => b.includes(item));
const reviewKey = ({ username, completed }: ReviewChecklistEntry) => `${username.toLowerCase()}:${completed}`;

export function MetadataDialog({ work, preference, onSave, close }: {
  work: WorkDetail; preference: string; onSave: (patch: WorkEdit) => Promise<void>; close: () => void;
}) {
  const [original] = useState(work);
  const [markReadyOnReview] = useMarkReadyOnReview(preference);
  const { data: options, error: loadError, reload } = useResource('metadata-options', () => api.workEditOptions(original));
  const [labels, setLabels] = useState(original.labels);
  const [assignees, setAssignees] = useState(original.assignees.map(person => person.id));
  const [reviewers, setReviewers] = useState(original.reviewers.map(person => person.id));
  const originalChecklist = original.reviewChecklist ?? [];
  const [checklist, setChecklist] = useState(originalChecklist);
  const [milestone, setMilestone] = useState(original.milestone ? [original.milestone.id] : []);
  const [section, setSection] = useState<Section>('labels');
  const [views, setViews] = useState<Partial<Record<Section, View>>>({});
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const id = useId();
  const { labelChoices, people, milestones } = useMemo(() => {
    const labelOptions = new Map<string, Choice<string>>(original.labels.map(name => [name, { value: name, label: name }]));
    for (const { name, color } of options?.labels ?? []) labelOptions.set(name, { value: name, label: name, color });
    const members = new Map([...original.assignees, ...original.reviewers, ...(options?.people ?? [])].map(person => [person.id, person]));
    const milestoneOptions = new Map([...(options?.milestones ?? []).filter(item => item.state !== 'closed'), ...(original.milestone ? [original.milestone] : [])]
      .map(item => [item.id, item]));
    return {
      labelChoices: [...labelOptions.values()].sort((a, b) => a.label.localeCompare(b.label)),
      people: [...members.values()].sort((a, b) => a.name.localeCompare(b.name)).map(person => ({ value: person.id, label: person.name, detail: `@${person.username}`, person })),
      milestones: [...milestoneOptions.values()].sort((a, b) => a.title.localeCompare(b.title)).map(item => ({
        value: item.id, label: item.title, scope: item.scope?.namespace ?? 'project',
        detail: [item.scope?.namespace === 'group' ? 'Group' : 'Project', item.state === 'closed' ? 'Closed' : '', item.dueDate ? `Due ${dateLabel(item.dueDate)}` : ''].filter(Boolean).join(' · '),
      })),
    };
  }, [options, original]);
  const existingReviewers = new Set(originalChecklist.map(entry => entry.username.toLowerCase()));
  const markReady = markReadyOnReview && original.kind === 'merge_request' && original.state === 'opened' && original.branches?.draft &&
    checklist.some(entry => !entry.completed && !existingReviewers.has(entry.username.toLowerCase()));
  const changes = {
    labels: sameSelection(labels, original.labels) ? undefined : labels,
    assigneeIds: sameSelection(assignees, original.assignees.map(person => person.id)) ? undefined : assignees,
    reviewerIds: sameSelection(reviewers, original.reviewers.map(person => person.id)) ? undefined : reviewers,
    reviewChecklist: sameSelection(checklist.map(reviewKey), originalChecklist.map(reviewKey)) ? undefined : checklist,
    draft: markReady ? false : undefined,
    milestoneId: milestone[0] === original.milestone?.id ? undefined : milestone[0] ?? null,
  };
  const dirty = Object.values(changes).some(value => value !== undefined);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (pending || !options || !dirty) return;
    setPending(true); setError('');
    try { await onSave({ expectedUpdatedAt: original.updatedAt, ...changes }); }
    catch (value) { setError(errorMessage(value)); }
    finally { setPending(false); }
  };

  const singleAssignee = original.assignees.length <= 1;
  const assigneeTitle = singleAssignee ? 'Assignee' : 'Assignees';
  const list = { view: views[section] ?? defaultView, onView: (view: View) => setViews(previous => ({ ...previous, [section]: view })) };
  const selectedCount = (count: number) => count ? `${count} selected` : 'None';
  const sections = [
    { key: 'labels', title: 'Labels', icon: Tag, summary: selectedCount(labels.length) },
    { key: 'assignees', title: assigneeTitle, icon: UserRound, summary: singleAssignee ? people.find(person => person.value === assignees[0])?.label ?? 'Unassigned' : selectedCount(assignees.length) },
    { key: 'milestone', title: 'Milestone', icon: CalendarDays, summary: milestones.find(item => item.value === milestone[0])?.label ?? 'None' },
    ...(original.kind === 'merge_request' ? [
      { key: 'reviewers', title: 'GitLab reviewers', icon: GitPullRequest, summary: selectedCount(reviewers.length) },
      { key: 'checklist', title: 'Needs Review', icon: ListChecks, summary: checklist.length ? `${checklist.filter(entry => entry.completed).length} of ${checklist.length} completed` : 'None' },
    ] as const : []),
  ] as const;

  return <Modal title="Edit metadata" width="metadata-modal" close={close} closeDisabled={pending}>
    <form className="metadata-editor" onSubmit={submit}>
      <div className="metadata-context"><strong>{original.kind === 'issue' ? '#' : '!'}{original.iid} {original.title}</strong>
        <span className="muted">{original.projectPath || original.project}</span></div>
      {error && <div className="metadata-error"><Notice error>{error}</Notice></div>}
      {options ? <fieldset className="metadata-fields" disabled={pending}>
        <nav className="metadata-nav" aria-label="Metadata sections">
          {sections.map(({ key, title, icon: Icon, summary }) => <button key={key} type="button" id={`${id}-${key}`} aria-label={title}
            aria-pressed={section === key} aria-controls={`${id}-panel`} onClick={() => setSection(key)}>
            <Icon size={17} aria-hidden="true" /><span><strong>{title}</strong><small title={summary}>{summary}</small></span>
          </button>)}
        </nav>
        <section className="metadata-panel" aria-labelledby={`${id}-${section}`} key={section} id={`${id}-panel`}>
          {section === 'labels' && <MetadataPicker {...list} title="Labels" searchLabel="Search labels" choices={labelChoices} selected={labels} onChange={setLabels} />}
          {section === 'assignees' && <MetadataPicker {...list} title={assigneeTitle} searchLabel="Search people" choices={people} selected={assignees}
            onChange={setAssignees} clearLabel={singleAssignee ? 'Clear assignee' : undefined} />}
          {section === 'milestone' && <MetadataPicker {...list} title="Milestone" searchLabel="Search milestones" choices={milestones} selected={milestone}
            onChange={setMilestone} clearLabel="Remove milestone" milestone />}
          {section === 'reviewers' && <MetadataPicker {...list} title="GitLab reviewers" searchLabel="Search reviewers" choices={people} selected={reviewers} onChange={setReviewers} />}
          {section === 'checklist' && <ReviewChecklist {...list} entries={checklist} people={people} onChange={setChecklist} />}
        </section>
      </fieldset> : <div className="metadata-loading">
        {loadError ? <Notice error action={<button className="button small-button" type="button" onClick={reload}>Retry</button>}>{loadError}</Notice> :
          <p className="loading-inline" role="status"><LoaderCircle size={16} className="spin" />Loading metadata options…</p>}
      </div>}
      <footer className="form-actions metadata-actions">
        {markReady && <small className="muted metadata-ready-note" role="status">Saving will mark this merge request as ready.</small>}
        <button className="button" type="button" onClick={close} disabled={pending}>Cancel</button>
        <button className="button primary" type="submit" disabled={pending || !options || !dirty}>{pending ? 'Saving…' : 'Save metadata'}</button>
      </footer>
    </form>
  </Modal>;
}
