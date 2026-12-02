import { CircleDot } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { api } from './api.ts';
import { Dropdown, FilterDropdown } from './dropdown.tsx';
import { pageOf } from './model.ts';
import type { Issue, IssueDateOrder, Person, Project } from './model.ts';
import { useCachedResource } from './resource.ts';
import { Card, IssueTable, Notice, Pager, SyncStatus } from './ui.tsx';
import { usePreference, useRefreshShortcut } from './workspace-state.ts';
import { filterPersonalIssues, filterSelection, initialWorkspaceFilters } from './workspace-tools.ts';
import type { PersonalIssueFilters } from './workspace-tools.ts';
import { WorkspaceFilterBar } from './workspace-views.tsx';

const initialFilters: PersonalIssueFilters = { ...initialWorkspaceFilters, state: 'opened' };
const issueSortOptions = [
  { value: 'created_at', label: 'Created date' },
  { value: 'updated_at', label: 'Updated date' },
] as const;
const dueDates = [
  { value: '', label: 'Any due date' },
  { value: 'overdue', label: 'Overdue' },
  { value: 'today', label: 'Due today' },
  { value: 'week', label: 'Due in the next 7 days' },
  { value: 'dated', label: 'Has a due date' },
  { value: 'undated', label: 'No due date' },
] as const;
const updateDates = [
  { value: '', label: 'Any update date' },
  { value: 7, label: 'Last 7 days' },
  { value: 30, label: 'Last 30 days' },
  { value: 90, label: 'Last 90 days' },
] as const;
const visibility = [
  { value: '', label: 'Any confidentiality' },
  { value: 'confidential', label: 'Confidential' },
  { value: 'standard', label: 'Standard' },
] as const;

export function MyIssues({ preference, revision, onIssue }: {
  preference: string; revision: number; onIssue: (issue: Issue) => void;
}) {
  const [filters, setFilters] = usePreference(preference + ':filters', initialFilters);
  const [sort, setSort] = usePreference<IssueDateOrder>(preference + ':sort', 'created_at');
  const [requestedPage, setPage] = useState(1);
  const typed = filters.q.trim();
  const [query, setQuery] = useState(typed);
  useEffect(() => {
    if (typed === query) return;
    const timer = setTimeout(() => setQuery(typed), 200);
    return () => clearTimeout(timer);
  }, [typed, query]);

  const states = filterSelection(filters.states, filters.state);
  const state = states.length === 1 ? states[0] : 'all';
  const assigned = useCachedResource<Issue[]>(`my-issues:${state}:${sort}`,
    (publish, signal) => api.personalIssueList(state, '', sort, publish, signal), { revision, keepComplete: true });
  const searching = Boolean(typed && query === typed);
  const results = useCachedResource<Issue[]>(`my-issues:${state}:${sort}:${query}`,
    (publish, signal) => api.personalIssueList(state, query, sort, publish, signal), { enabled: searching, revision, keepComplete: true });
  const source = searching ? results : assigned;
  const waitingForSearch = Boolean(typed && !searching);
  const pending = waitingForSearch || source.loading && !source.updatedAt;
  const issues = waitingForSearch ? undefined : source.data;
  const error = waitingForSearch ? undefined : source.error ?? assigned.error;
  const matches = useMemo(() => filterPersonalIssues(issues ?? [], { ...filters, q: '' }), [issues, filters]);
  const page = Math.min(requestedPage, Math.max(1, Math.ceil(matches.length / 25)));
  const data = pageOf(matches, page);
  const facetIssues = assigned.data ?? issues;
  const facets = useMemo(() => {
    const projects = new Map<number, Project>();
    const authors = new Map<number, Person>();
    for (const issue of facetIssues ?? []) {
      projects.set(issue.projectId, { id: issue.projectId, name: issue.project, path: issue.project });
      if (issue.author) authors.set(issue.author.id, issue.author);
    }
    return {
      issues: facetIssues ?? [],
      projects: [...projects.values()].sort((a, b) => a.name.localeCompare(b.name)),
      authors: [...authors.values()].sort((a, b) => a.name.localeCompare(b.name)),
    };
  }, [facetIssues]);

  const change = (patch: Partial<PersonalIssueFilters>) => { setFilters({ ...filters, ...patch }); setPage(1); };
  const reset = () => { setFilters(initialFilters); setPage(1); };
  const refresh = () => { assigned.reload(); if (searching) results.reload(); };
  useRefreshShortcut(refresh);
  const { labels, anyLabel, q, state: _state, states: _states, ...otherFilters } = filters;
  const filtered = Boolean(q || labels.length || anyLabel || state !== 'opened' ||
    Object.values(otherFilters).some(value => Array.isArray(value) ? value.length > 0 : value !== undefined && value !== false));

  return <div className="workspace-stack">
    <WorkspaceFilterBar data={facets} value={filters} onChange={change} assignedOnly searchLabel="Search my issues"
      extra={<>
        <FilterDropdown label="Author" placeholder="Any author" selected={filterSelection(filters.authors, filters.author)}
          options={facets.authors.map(author => ({ value: author.id, label: author.name, detail: '@' + author.username }))}
          onChange={authors => change({ author: undefined, authors })} />
        <Dropdown label="Due date" value={filters.due ?? ''} options={dueDates}
          onChange={due => change({ due: due || undefined })} />
        <Dropdown label="Last updated" value={filters.updatedDays ?? ''} options={updateDates}
          onChange={days => change({ updatedDays: days || undefined })} />
        <Dropdown label="Confidentiality" value={filters.visibility ?? ''} options={visibility}
          onChange={value => change({ visibility: value || undefined })} />
        {filtered && <button className="button small-button" type="button" onClick={reset}>Reset filters</button>}
      </>} />
    {error && <Notice error action={<button className="text-link" type="button" onClick={refresh}>Retry</button>}>{error}</Notice>}
    <Card title="Assigned to me" icon={CircleDot}
      action={<div className="table-actions">
        <Dropdown label="Sort by" caption="Sort" className="group-dropdown" value={sort} options={issueSortOptions}
          onChange={order => { setSort(order); setPage(1); }} />
        <SyncStatus loading={pending || source.loading} updatedAt={source.updatedAt} error={error} />
      </div>}>
      {data.items.length > 0 || !pending && !error ? <IssueTable issues={data.items} onIssue={onIssue} /> :
        pending && <p className="loading-inline" role="status">Loading issues…</p>}
      {source.updatedAt && !waitingForSearch && <Pager page={page} data={data} onPage={setPage} />}
    </Card>
  </div>;
}
