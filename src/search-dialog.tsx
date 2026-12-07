import { AtSign, Bookmark, Check, ChevronRight, CircleDot, ExternalLink, FolderGit2, GitPullRequest, Layers3, LoaderCircle, RefreshCw, Search } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { api, ApiError, desktopIndexEnabled, isDemo } from './api.ts';
import { Modal } from './modal.tsx';
import { Dropdown, FilterDropdown } from './dropdown.tsx';
import { mapLimit } from './concurrency.ts';
import type { Group, Page, Project, SavedSearch, SearchFilters, SearchHit, SearchKind, SearchPage } from './model.ts';
import { Empty, errorMessage, Notice, Pager } from './ui.tsx';
import { useCachedResource, useResource } from './resource.ts';
import { usePreference } from './workspace-state.ts';
import { filterSelection, singleSelection } from './workspace-tools.ts';

const types = { issue: 'Issue', merge_request: 'Merge request', comment: 'Comment', epic: 'Epic' };
const resultTypes = [{ value: '' as const, label: 'All types' }, ...(Object.keys(types) as SearchKind[]).map(value => ({ value, label: types[value] }))];
const icons = { issue: CircleDot, merge_request: GitPullRequest, comment: AtSign, epic: Layers3 };
const searchTabs = [
  { id: 'projects', label: 'Projects', icon: FolderGit2 },
  { id: 'global', label: 'Global Search', icon: Search },
] as const;

type ContentSearch = Pick<SavedSearch, 'q' | 'kind' | 'filters'>;
type SearchScope = (typeof searchTabs)[number]['id'];
export type SearchSeed = ContentSearch & { scope?: SearchScope };
const emptySearch: ContentSearch = { q: '', filters: {} };

type SearchActions = {
  onSelect: (hit: SearchHit) => void; preference: string; onFailedReviews: () => void;
};

export function GlobalSearchDialog({ close, onSelect, ...props }: SearchActions & {
  close: () => void; direct?: boolean; onAdvanced: (seed: SearchSeed) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  return <Modal title="Search GitLab" width="wide-modal" close={close} initialFocus={input}>
    <SearchWorkspace {...props} input={input} onOpenProject={close} onSelect={hit => { close(); onSelect(hit); }} />
  </Modal>;
}

export function SearchView(props: SearchActions & { seed: SearchSeed; groups: Group[] }) {
  return <SearchWorkspace {...props} direct />;
}

function SearchWorkspace({ input, seed, groups, onOpenProject, onAdvanced, ...actions }: SearchActions & {
  input?: React.RefObject<HTMLInputElement | null>; seed?: SearchSeed; groups?: Group[]; direct?: boolean;
  onOpenProject?: () => void; onAdvanced?: (seed: SearchSeed) => void;
}) {
  const compact = !seed;
  const contentSeed = seed?.scope === 'projects' ? emptySearch : seed;
  const [tab, setTab] = useState<SearchScope>(seed?.scope ?? 'global');
  const [query, setQuery] = useState(contentSeed?.q ?? '');
  const [projectQuery, setProjectQuery] = useState(seed?.scope === 'projects' ? seed.q : '');
  const id = useId();
  const tabs = useRef<HTMLDivElement>(null);
  const previousKey = compact ? 'ArrowLeft' : 'ArrowUp';
  const nextKey = compact ? 'ArrowRight' : 'ArrowDown';
  return <div className={compact ? 'quick-search' : 'search-workspace'}>
    <div className={compact ? 'search-tabs' : 'card search-tabs'} ref={tabs} role="tablist" aria-label="Search scope"
      aria-orientation={compact ? 'horizontal' : 'vertical'}>
      {searchTabs.map(({ id: scope, label, icon: Icon }, index) => <button key={scope} id={id + '-' + scope} type="button" role="tab"
        aria-selected={tab === scope} aria-controls={id + '-' + scope + '-panel'} tabIndex={tab === scope ? 0 : -1}
        onClick={() => setTab(scope)} onKeyDown={event => {
          let next: number;
          switch (event.key) {
            case 'Home': next = 0; break;
            case 'End': next = searchTabs.length - 1; break;
            case previousKey: next = (index + searchTabs.length - 1) % searchTabs.length; break;
            case nextKey: next = (index + 1) % searchTabs.length; break;
            default: return;
          }
          event.preventDefault();
          setTab(searchTabs[next].id);
          tabs.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
        }}><Icon size={16} aria-hidden="true" />{label}</button>)}
    </div>
    <div role="tabpanel" id={id + '-projects-panel'} aria-labelledby={id + '-projects'} hidden={tab !== 'projects'}>
      <ProjectSearch visible={tab === 'projects'} compact={compact} draft={compact ? query : projectQuery}
        onChange={compact ? setQuery : setProjectQuery} onOpen={onOpenProject} onAdvanced={onAdvanced} />
    </div>
    <div role="tabpanel" id={id + '-global-panel'} aria-labelledby={id + '-global'} hidden={tab !== 'global'}>
      <SearchPanel {...actions} input={input} seed={contentSeed} groups={groups} visible={tab === 'global'} query={query}
        onChange={setQuery} onAdvanced={onAdvanced} />
    </div>
  </div>;
}

export function ProjectSearch({ visible, compact, draft, onChange, onOpen, onAdvanced, input, selection }: {
  visible: boolean; compact: boolean; draft: string; onChange: (value: string) => void;
  onOpen?: () => void; onAdvanced?: (seed: SearchSeed) => void;
  input?: React.RefObject<HTMLInputElement | null>; selection?: { id: number; onSelect: (project: Project) => void };
}) {
  const [{ q, page }, setQuery] = useState(() => ({ q: draft.trim(), page: 1 }));
  const text = draft.trim();
  const pending = text !== q;
  useEffect(() => {
    if (!visible || !pending) return;
    const timer = setTimeout(() => setQuery({ q: text, page: 1 }), 200);
    return () => clearTimeout(timer);
  }, [visible, text, pending]);
  const projects = useCachedResource<Page<Project & { url: string }>>(`project-search:${page}:${q}`, (_, signal) => api.findProjects(q, page, signal),
    { enabled: visible && !pending });
  const result = pending ? undefined : projects.data;
  const error = pending ? undefined : projects.error;
  return <div className={compact ? 'modal-body project-search' : 'card advanced-search project-search'}>
    <label className="search-input"><Search size={17} aria-hidden="true" />
      <input ref={input} type="search" aria-label="Search GitLab projects" placeholder="Search by project name, slug, or ID" maxLength={200}
        value={draft} onChange={event => onChange(event.target.value)} />
    </label>
    {onAdvanced && desktopIndexEnabled() && <button className="text-link" type="button"
      onClick={() => onAdvanced({ scope: 'projects', q: text, filters: {} })}>Show all results</button>}
    {error && <Notice error action={<button className="button small-button" type="button" onClick={projects.reload}>Retry</button>}>{error}</Notice>}
    {!result && !error && <p className="loading-inline" role="status"><LoaderCircle size={15} />{text ? 'Searching projects…' : 'Loading projects…'}</p>}
    {result && !result.items.length && <Empty icon={FolderGit2} title={text ? 'No matching projects' : 'No projects found'} />}
    {result && result.items.length > 0 && <ul className="search-results" key={page}>
      {result.items.map(project => {
        const label = <><FolderGit2 size={16} aria-hidden="true" /><span><strong>{project.name}</strong>
          <small>{project.path} · #{project.id}</small></span></>;
        if (selection) return <li key={project.id}>
          <button type="button" aria-pressed={selection.id === project.id} onClick={() => selection.onSelect(project)}>
            {label}{selection.id === project.id && <Check size={14} aria-hidden="true" />}
          </button>
        </li>;
        return <li key={project.id}>{project.url
          ? <button type="button" title="Open in GitLab" onClick={() => { onOpen?.(); void api.open(project.url); }}>
            {label}<ExternalLink size={14} aria-hidden="true" />
          </button>
          : <div className="search-project-entry">{label}</div>}</li>;
      })}
    </ul>}
    {result && <Pager page={page} data={result} onPage={next => setQuery({ q, page: next })} />}
  </div>;
}

function SearchPanel({ input, seed, groups, onSelect, direct, visible, query, onChange, preference, onAdvanced, onFailedReviews }: SearchActions & {
  input?: React.RefObject<HTMLInputElement | null>; seed?: ContentSearch; groups?: Group[];
  direct?: boolean; visible: boolean; query: string; onChange: (value: string) => void;
  onAdvanced?: (seed: SearchSeed) => void;
}) {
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
  const projects = useResource<Project[]>(`search-projects:${filters.group}`, publish => api.directProjects(filters.group ?? 0, publish), visible && Boolean(seed));
  const pinnedProject = singleSelection(filters.projects, filters.project);
  const pinned = useResource<Project[]>(`pinned-projects:${pins.join(',')}`, async (_, signal) => {
    const checked = await mapLimit(pins, 3, async id => {
      try { return await api.directProject(id, signal); }
      catch (error) {
        if (error instanceof ApiError && [403, 404].includes(error.status)) return undefined;
        throw error;
      }
    });
    return checked.filter(project => project !== undefined);
  }, Boolean(visible && direct && pins.length && desktopIndexEnabled()));
  const change = (patch: Partial<SearchFilters>) => { setFilters(current => ({...current, ...patch})); setPage(1); };
  const filterDescription = JSON.stringify(filters);
  const active = (q: string) => q.length >= 2 || Boolean(seed && (kind || Object.values(filters).some(value => value !== undefined)));
  const save = () => {
    const name = saveName.trim();
    if (!name) return;
    setSaved([...saved.filter(item => item.name !== name), { id: crypto.randomUUID(), name, q: query.trim(), kind, filters }]);
    setSaveName('');
  };
  const openSaved = (item: ContentSearch) => {
    if (onAdvanced) onAdvanced(item);
    else { stopLookups(); setPersonError(''); onChange(item.q); setKind(item.kind); setFilters(item.filters); setPage(1); }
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
  const [pagination, setPagination] = useState({ query, page: 1 });
  const page = pagination.query === query ? pagination.page : 1;
  const setPage = (next: number) => setPagination({ query, page: next });
  const [retry, setRetry] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState('');
  const [response, setResponse] = useState<{ key: string; data?: SearchPage; error?: string }>();
  const q = query.trim();
  const enabled = visible && active(q);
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
        value={query} onChange={event => { onChange(event.target.value); setPage(1); }} /></label>
      <Dropdown label="Result type" value={kind ?? ''} options={resultTypes}
        onChange={value => { setKind(value || undefined); setPage(1); }} />
      {!isDemo && <button className="icon-button border" type="button" aria-label="Refresh search index" title="Refresh search index"
        onClick={() => void refresh()} disabled={refreshing || result?.state === 'indexing'}><RefreshCw size={16} /></button>}
    </div>
    {onAdvanced && desktopIndexEnabled() && <button className="text-link" type="button" onClick={() => onAdvanced({ q, kind, filters })}>Show all results</button>}
    {seed && <div className="search-filters">
      <Dropdown label="Group" value={filters.group ?? ''} options={[{ value: '', label: 'All groups' },
        ...(groups ?? []).filter(group => group.id !== 0).map(group => ({ value: group.id, label: group.name }))]}
        onChange={value => change({ group: value || undefined, project: undefined, projects: undefined })} />
      <FilterDropdown label="Project" placeholder="All projects" selected={filterSelection(filters.projects, filters.project)}
        options={(projects.data ?? []).map(project => ({ value: project.id, label: project.path }))}
        onChange={projects => change({ project: undefined, projects: projects.length ? projects : undefined })} />
      {pinnedProject && <button type="button" className="button" onClick={() =>
        setPins(pins.includes(pinnedProject) ? pins.filter(id => id !== pinnedProject) : [...pins, pinnedProject])}>
        <Bookmark size={15} />{pins.includes(pinnedProject) ? 'Unpin project' : 'Pin project'}
      </button>}
      <FilterDropdown label="Status" placeholder="All statuses" selected={filterSelection(filters.states, filters.state)}
        options={[{ value: 'opened', label: 'Open' }, { value: 'closed', label: 'Closed' },
          { value: 'merged', label: 'Merged' }, { value: 'locked', label: 'Locked' }]}
        onChange={states => change({ state: undefined, states: states.length ? states : undefined })} />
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
