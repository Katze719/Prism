import { AtSign, ChevronRight, CircleDot, GitPullRequest, Layers3, LoaderCircle, RefreshCw, Search } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { api, ApiError, isDemo } from './api.ts';
import { Modal } from './modal.tsx';
import { Dropdown } from './dropdown.tsx';
import type { SearchHit, SearchKind, SearchPage } from './model.ts';
import { Empty, errorMessage, Notice, Pager } from './ui.tsx';

const types = { issue: 'Issue', merge_request: 'Merge request', comment: 'Comment', epic: 'Epic' };
const resultTypes = [{ value: '' as const, label: 'All types' }, ...(Object.keys(types) as SearchKind[]).map(value => ({ value, label: types[value] }))];
const icons = { issue: CircleDot, merge_request: GitPullRequest, comment: AtSign, epic: Layers3 };

export function GlobalSearchDialog({ close, onSelect, direct }: { close: () => void; onSelect: (hit: SearchHit) => void; direct?: boolean }) {
  const input = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const [kind, setKind] = useState<SearchKind | undefined>();
  const [page, setPage] = useState(1);
  const [retry, setRetry] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState('');
  const [response, setResponse] = useState<{ key: string; data?: SearchPage; error?: string }>();
  const q = query.trim();
  const key = JSON.stringify([q, kind, page, retry]);
  useEffect(() => {
    if (q.length < 2) return;
    const controller = new AbortController();
    const publish = (data: SearchPage) => { if (!controller.signal.aborted) setResponse({ key, data }); };
    let timer: ReturnType<typeof setTimeout>;
    const load = async () => {
      try {
        const data = await api.search(q, kind, page, { signal: controller.signal, publish });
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
  }, [key, q, kind, page, direct]);
  const result = response?.key === key ? response.data : undefined;
  const error = response?.key === key ? response.error : undefined;
  const refresh = async () => {
    setRefreshing(true); setRefreshError('');
    try { await api.refreshSearch(); setPage(1); setRetry(value => value + 1); }
    catch (value) { setRefreshError(errorMessage(value)); }
    finally { setRefreshing(false); }
  };

  return <Modal title="Search GitLab" width="wide-modal" close={close} initialFocus={input}><div className="modal-body">
    <div className="search-controls">
      <label className="search-input"><Search size={17} /><input ref={input} placeholder="Search GitLab content" aria-label="Search GitLab content" maxLength={200}
        value={query} onChange={event => { setQuery(event.target.value); setPage(1); }} /></label>
      <Dropdown label="Result type" value={kind ?? ''} options={resultTypes}
        onChange={value => { setKind(value || undefined); setPage(1); }} />
      {!isDemo && <button className="icon-button border" type="button" aria-label="Refresh search index" title="Refresh search index"
        onClick={() => void refresh()} disabled={refreshing || result?.state === 'indexing'}><RefreshCw size={16} /></button>}
    </div>
    {refreshError && <Notice error>{refreshError}</Notice>}
    {error && <Notice error action={<button className="button small-button" type="button" onClick={() => setRetry(value => value + 1)}>Retry</button>}>{error}</Notice>}
    {q.length >= 2 && !result && !error && <p className="loading-inline" role="status"><LoaderCircle size={15} /> Searching…</p>}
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
        <button type="button" onClick={() => { close(); onSelect(hit); }}>{contents}</button>
      </li>;
    })}</ul>}
    {result && <Pager page={page} data={result} onPage={setPage} size={20} />}
  </div></Modal>;
}
