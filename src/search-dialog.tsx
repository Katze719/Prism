import { AtSign, Bookmark, ChevronRight, CircleDot, GitPullRequest, Layers3, LoaderCircle, RefreshCw, Search } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { api, ApiError, desktopIndexEnabled, isDemo } from './api.ts';
import { Modal } from './modal.tsx';
import { Dropdown } from './dropdown.tsx';
import { mapLimit } from './concurrency.ts';
import type { Group, Project, SavedSearch, SearchFilters, SearchHit, SearchKind, SearchPage, WorkState } from './model.ts';
import { Empty, errorMessage, Notice, Pager } from './ui.tsx';
import { useResource } from './resource.ts';
import { usePreference } from './workspace-state.ts';

const types = { issue: 'Issue', merge_request: 'Merge request', comment: 'Comment', epic: 'Epic' };
const resultTypes = [{ value: '' as const, label: 'All types' }, ...(Object.keys(types) as SearchKind[]).map(value => ({ value, label: types[value] }))];
const icons = { issue: CircleDot, merge_request: GitPullRequest, comment: AtSign, epic: Layers3 };

type SearchSeed = Pick<SavedSearch, 'q' | 'kind' | 'filters'>;

export function GlobalSearchDialog({ close, onSelect, direct, preference, onAdvanced, onFailedReviews }: {
  close: () => void; onSelect: (hit: SearchHit) => void; direct?: boolean; preference: string;
  onAdvanced: (seed: SearchSeed) => void; onFailedReviews: () => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  return <Modal title="Search GitLab" width="wide-modal" close={close} initialFocus={input}>
    <SearchPanel input={input} onSelect={hit => { close(); onSelect(hit); }} direct={direct} preference={preference}
      onAdvanced={onAdvanced} onFailedReviews={onFailedReviews} />
  </Modal>;
}

export function SearchView({ seed, groups, onSelect, preference, onFailedReviews }: {
  seed: SearchSeed; groups: Group[]; onSelect: (hit: SearchHit) => void; preference: string; onFailedReviews: () => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  return <SearchPanel input={input} seed={seed} groups={groups} onSelect={onSelect} direct preference={preference} onFailedReviews={onFailedReviews} />;
}

function SearchPanel({ input, seed, groups, onSelect, direct, preference, onAdvanced, onFailedReviews }: {
  input: React.RefObject<HTMLInputElement | null>; seed?: SearchSeed; groups?: Group[];
  onSelect: (hit: SearchHit) => void; direct?: boolean; preference: string;
  onAdvanced?: (seed: SearchSeed) => void; onFailedReviews: () => void;
}) {
  const [query, setQuery] = useState(seed?.q ?? '');
  const [kind, setKind] = useState<SearchKind | undefined>(seed?.kind);
  const [filters, setFilters] = useState<SearchFilters>(seed?.filters ?? {});
  const [saved, setSaved] = usePreference<SavedSearch[]>(preference + ':searches', []);
  const [pins, setPins] = usePreference<number[]>(preference + ':project-pins', []);
  const [saveName, setSaveName] = useState('');
  const [personError, setPersonError] = useState('');
  const [people, setPeople] = useState<Partial<Record<'author' | 'assignee', { id: number; username: string }>>>({});
  const lookups = useRef<Partial<Record<'author' | 'assignee', AbortController>>>({});
  const stopLookups = () => {
    Object.values(lookups.current).forEach(controller => controller.abort());
    lookups.current = {};
  };
  useEffect(() => stopLookups, []);
  const projects = useResource<Project[]>(`search-projects:${filters.group}`, publish => api.directProjects(filters.group ?? 0, publish), Boolean(seed));
  const pinned = useResource<Project[]>(`pinned-projects:${pins.join(',')}`, async (_, signal) => {
    const checked = await mapLimit(pins, 3, async id => {
      try { return await api.directProject(id, signal); }
      catch (error) {
        if (error instanceof ApiError && [403, 404].includes(error.status)) return undefined;
        throw error;
      }
    });
    return checked.filter(project => project !== undefined);
  }, Boolean(direct && pins.length && desktopIndexEnabled()));
  const change = (patch: Partial<SearchFilters>) => { setFilters(current => ({...current, ...patch})); setPage(1); };
  const filterDescription = JSON.stringify(filters);
  const active = (q: string) => q.length >= 2 || Boolean(seed && (kind || Object.values(filters).some(value => value !== undefined)));
  const save = () => {
    const name = saveName.trim();
    if (!name) return;
    setSaved([...saved.filter(item => item.name !== name), { id: crypto.randomUUID(), name, q: query.trim(), kind, filters }]);
    setSaveName('');
  };
  const openSaved = (item: SearchSeed) => {
    if (onAdvanced) onAdvanced(item);
    else { stopLookups(); setPersonError(''); setQuery(item.q); setKind(item.kind); setFilters(item.filters); setPage(1); }
  };
  const resolvePerson = async (field: 'author' | 'assignee', value: string) => {
    lookups.current[field]?.abort();
    const controller = new AbortController();
    lookups.current[field] = controller;
    setPersonError('');
    const username = value.trim().replace(/^@/, '');
    if (!username) { change({ [field]: undefined }); return; }
    try {
      const person = await api.userProfile(username, controller.signal);
      if (controller.signal.aborted) return;
      if (person) {
        change({ [field]: person.id });
        setPeople(current => ({ ...current, [field]: { id: person.id, username: person.username } }));
      } else setPersonError('GitLab user not found.');
    } catch (error) { if (!controller.signal.aborted) setPersonError(errorMessage(error)); }
  };
  const [page, setPage] = useState(1);
  const [retry, setRetry] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState('');
  const [response, setResponse] = useState<{ key: string; data?: SearchPage; error?: string }>();
  const q = query.trim();
  const enabled = active(q);
  const key = JSON.stringify([q, kind, page, retry, filterDescription]);
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    const publish = (data: SearchPage) => { if (!controller.signal.aborted) setResponse({ key, data }); };
    let timer: ReturnType<typeof setTimeout>;
    const load = async () => {
      try {
        const data = await api.search(q, kind, page, { signal: controller.signal, publish }, seed ? JSON.parse(filterDescription) as SearchFilters : undefined);
        if (controller.signal.aborted) return;
        publish(data);
        if (data.state !== 'ready') timer = setTimeout(load, data.state === 'indexing' ? 3500 : 15000);
      } catch (value) {
        const denied = value instanceof ApiError && [401, 403, 404].includes(value.status);
        if (!controller.signal.aborted) setResponse(previous => ({ key,
          data: !denied && previous?.key === key ? previous.data : undefined, error: errorMessage(value) }));
      }
    };
    timer = setTimeout(load, direct ? 120 : 240);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [key, q, kind, page, direct, seed, enabled, filterDescription]);
  const result = response?.key === key ? response.data : undefined;
  const error = response?.key === key ? response.error : undefined;
  const refresh = async () => {
    setRefreshing(true); setRefreshError('');
    try { await api.refreshSearch(); setPage(1); setRetry(value => value + 1); }
    catch (value) { setRefreshError(errorMessage(value)); }
    finally { setRefreshing(false); }
  };

  return <div className={seed ? "card advanced-search" : "modal-body"}>
    <div className="search-controls">
      <label className="search-input"><Search size={17} /><input ref={input} placeholder="Search GitLab content" aria-label="Search GitLab content" maxLength={200}
        value={query} onChange={event => { setQuery(event.target.value); setPage(1); }} /></label>
      <Dropdown label="Result type" value={kind ?? ''} options={resultTypes}
        onChange={value => { setKind(value || undefined); setPage(1); }} />
      {!isDemo && <button className="icon-button border" type="button" aria-label="Refresh search index" title="Refresh search index"
        onClick={() => void refresh()} disabled={refreshing || result?.state === 'indexing'}><RefreshCw size={16} /></button>}
    </div>
    {onAdvanced && desktopIndexEnabled() && <button className="text-link" type="button" onClick={() => onAdvanced({ q, kind, filters })}>Show all results</button>}
    {seed && <div className="search-filters">
      <Dropdown searchable label="Group" value={filters.group ?? ''} options={[{ value: '', label: 'All groups' },
        ...(groups ?? []).filter(group => group.id !== 0).map(group => ({ value: group.id, label: group.name }))]}
        onChange={value => change({ group: value || undefined, project: undefined })} />
      <Dropdown searchable label="Project" value={filters.project ?? ''} options={[{ value: '', label: 'All projects' },
        ...(projects.data ?? []).map(project => ({ value: project.id, label: project.path }))]}
        onChange={value => change({ project: value || undefined })} />
      {filters.project && <button type="button" className="button" onClick={() =>
        setPins(pins.includes(filters.project!) ? pins.filter(id => id !== filters.project) : [...pins, filters.project!])}>
        <Bookmark size={15} />{pins.includes(filters.project) ? 'Unpin project' : 'Pin project'}
      </button>}
      <Dropdown label="Status" value={filters.state ?? ''} options={[{ value: '', label: 'All statuses' },
        ...(['opened', 'closed', 'merged', 'locked'] as const).map(value => ({ value, label: value }))]}
        onChange={value => change({ state: (value || undefined) as WorkState | undefined })} />
      <PersonFilter label="Author" id={filters.author} username={people.author?.id === filters.author ? people.author?.username : undefined} onResolve={value => void resolvePerson('author', value)} />
      <PersonFilter label="Assignee" id={filters.assignee} username={people.assignee?.id === filters.assignee ? people.assignee?.username : undefined} onResolve={value => void resolvePerson('assignee', value)} />
      <label>Label<input value={filters.label ?? ''} onChange={event => change({ label: event.target.value || undefined })} /></label>
      <label>Updated from<input type="date" value={filters.updatedFrom?.slice(0, 10) ?? ''} onChange={event =>
        change({ updatedFrom: event.target.value ? event.target.value + 'T00:00:00Z' : undefined })} /></label>
      <label>Updated through<input type="date" value={filters.updatedTo ? new Date(Date.parse(filters.updatedTo) - 86_400_000).toISOString().slice(0, 10) : ''}
        onChange={event => change({ updatedTo: event.target.value ? new Date(Date.parse(event.target.value + 'T00:00:00Z') + 86_400_000).toISOString() : undefined })} /></label>
      <button className="button" type="button" onClick={() => { stopLookups(); setPersonError(''); setFilters({}); setKind(undefined); setPage(1); }}>Clear filters</button>
    </div>}
    {personError && <Notice error>{personError}</Notice>}
    {projects.error && <Notice error>{projects.error}</Notice>}
    {desktopIndexEnabled() && <div className="search-saved">
      <button type="button" className="button small-button" onClick={onFailedReviews}>My reviews with failed CI</button>
      {pinned.error && <Notice error>{pinned.error}</Notice>}
      {pinned.data?.map(project =>
        <button key={project.id} type="button" className="button small-button" onClick={() => openSaved({ q: '', filters: { project: project.id } })}><Bookmark size={14} />{project.path}</button>)}
      {saved.map(item => <span className="search-shortcut" key={item.id}>
        <button type="button" className="button small-button" onClick={() => openSaved(item)}>{item.name}</button>
        {seed && <button type="button" className="icon-button" aria-label={'Remove ' + item.name} onClick={() => setSaved(saved.filter(entry => entry.id !== item.id))}>×</button>}
      </span>)}
      {seed && <form className="search-shortcut" onSubmit={event => { event.preventDefault(); save(); }}>
        <input aria-label="Saved search name" maxLength={70} value={saveName} onChange={event => setSaveName(event.target.value)} />
        <button className="button small-button" disabled={!saveName.trim() || !enabled}>Save search</button>
      </form>}
    </div>}
    {refreshError && <Notice error>{refreshError}</Notice>}
    {error && <Notice error action={<button className="button small-button" type="button" onClick={() => setRetry(value => value + 1)}>Retry</button>}>{error}</Notice>}
    {enabled && !result && !error && <p className="loading-inline" role="status"><LoaderCircle size={15} /> Searching…</p>}
    {result?.state === 'indexing' && <p className="loading-inline" role="status"><LoaderCircle size={15} />
      {result.indexStage === 'comments' ? 'Indexing GitLab comments…' : `Indexing GitLab projects · ${result.indexedProjects} / ${result.totalProjects}`}</p>}
    {result?.state === 'partial' && <Notice>Some GitLab projects are still missing from the index. Search will retry automatically.</Notice>}
    {result?.state === 'ready' && !result.items.length && <Empty icon={Search} title="No matches" />}
    {result && result.items.length > 0 && <ul className="search-results global-search-results">{result.items.map(hit => {
      const Icon = icons[hit.kind];
      const contents = <><Icon size={16} /><span><strong>{hit.title}</strong>
        <small>{types[hit.kind]} · {hit.project}{hit.parent === 'issue' ? '#' : '!'}{hit.iid}</small>
        {hit.snippet && <span className="search-snippet">{hit.snippet}</span>}</span><ChevronRight size={14} /></>;
      return <li key={`${hit.projectId}:${hit.parent}:${hit.iid}:${hit.noteId ?? 0}`}>
        <button type="button" onClick={() => onSelect(hit)}>{contents}</button>
      </li>;
    })}</ul>}
    {result && <Pager page={page} data={result} onPage={setPage} size={20} />}
  </div>;
}

function PersonFilter({ label, id, username, onResolve }: { label: string; id?: number; username?: string; onResolve: (value: string) => void }) {
  const [value, setValue] = useState('');
  return <label>{label}<span className="search-person"><input placeholder={username ? '@' + username : id ? 'GitLab user #' + id : '@username'} value={value}
    onChange={event => setValue(event.target.value)} onBlur={() => { if (value.trim()) { onResolve(value); setValue(''); } }}
    onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); event.currentTarget.blur(); } }} />{id && <button className="icon-button" type="button" aria-label={'Clear ' + label.toLowerCase()}
    onClick={() => { setValue(''); onResolve(''); }}>×</button>}</span></label>;
}
