import { AtSign, ChevronRight, CircleDot, ExternalLink, GitPullRequest, KeyRound, Link2, LoaderCircle, LogOut, Plus, Search, Settings, Timer, Trash2, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { api, ApiError, isDemo, sameIssue } from './api.ts';
import { Dropdown } from './dropdown.tsx';
import type { Dependency, Group, Issue, IssueDetail, IssueRef, MergeRequest, Todo, Viewer } from './model.ts';
import { issueKey } from './model.ts';
import { dependencyIcon, Empty, errorMessage, IssueMeta, issueTerm, Notice, relative } from './ui.tsx';

export function Modal({ title, close, children, width = '' }: { title: string; close: () => void; children: ReactNode; width?: string }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { ref.current?.showModal(); }, []);
  return <dialog ref={ref} className={`modal ${width}`} aria-label={title} onCancel={event => { event.preventDefault(); close(); }}
    onClick={event => { if (event.target === event.currentTarget) close(); }}>
    <div className="modal-inner">
      <header><h2>{title}</h2><button className="icon-button" aria-label="Close dialog" onClick={close} type="button"><X size={19} /></button></header>
      {children}
    </div>
  </dialog>;
}

export function IssueDialog({ issue, group, close, onChange }: { issue: Issue; group?: Group; close: () => void; onChange: () => void }) {
  const [detail, setDetail] = useState<IssueDetail>();
  const [assigneeId, setAssignee] = useState(issue.assignees[0]?.id ?? 0);
  const [milestoneId, setMilestone] = useState(issue.milestone?.id ?? 0);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const [pending, setPending] = useState(false);
  const [load, setLoad] = useState(0);
  useEffect(() => {
    let active = true;
    api.detail(issue, group?.id).then(value => {
      if (!active) return;
      setDetail(value);
      setAssignee(value.issue.assignees[0]?.id ?? 0);
      setMilestone(value.issue.milestone?.id ?? 0);
    }).catch(value => { if (active) setError(errorMessage(value)); });
    return () => { active = false; };
  }, [group, issue, load]);
  const current = detail?.issue ?? issue;
  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (!group || !detail) return;
    setError(''); setPending(true); setSaved(false);
    try {
      const updated = await api.plan(group.id, current, {
        assigneeId: assigneeId || null, milestoneId: milestoneId || null, expectedUpdatedAt: current.updatedAt,
      });
      setDetail({ ...detail, issue: updated }); setSaved(true); onChange();
    } catch (value) {
      setError(errorMessage(value));
      if (value instanceof ApiError && value.status === 409) { setDetail(undefined); setLoad(previous => previous + 1); }
    } finally { setPending(false); }
  };

  return <Modal title={issueTerm(current)} close={close}>
    <div className="modal-body">
      <div className="detail-title"><CircleDot size={21} /><h3>{current.title}</h3></div>
      <IssueMeta issue={current} />
      {error && <Notice error>{error}</Notice>}
      {!group && <p className="muted">Assigned to {current.assignees.map(person => person.name).join(', ') || 'no one'}</p>}
      {group && !detail && !error && <p className="loading-inline"><LoaderCircle size={16} /> Loading planning options…</p>}
      {detail?.editable && <form className="edit-form" onSubmit={save}>
        <div className="form-grid">
          <label>Assignee<select value={assigneeId} onChange={event => { setSaved(false); setAssignee(Number(event.target.value)); }}><option value={0}>Unassigned</option>
            {detail.assignees.map(person => <option value={person.id} key={person.id}>{person.name} (@{person.username})</option>)}</select></label>
          <label>Milestone<select value={milestoneId} onChange={event => { setSaved(false); setMilestone(Number(event.target.value)); }}><option value={0}>No milestone</option>
            {detail.milestones.map(item => <option value={item.id} key={item.id}>{item.title}{item.dueDate ? ` · ${item.dueDate}` : ''}</option>)}</select></label>
        </div>
        <div className="form-actions"><button className="button primary" disabled={pending || (assigneeId === (current.assignees[0]?.id ?? 0) && milestoneId === (current.milestone?.id ?? 0))}>{pending ? 'Saving…' : 'Save planning'}</button>{saved && <span className="success" role="status">Saved{isDemo ? ' in demo' : ' to GitLab'}</span>}</div>
      </form>}
      {detail && !detail.editable && <p className="muted">Your GitLab role allows viewing this issue.</p>}
      {current.url && <button className="button" type="button" onClick={() => void api.open(current.url)}>Open in GitLab <ExternalLink size={15} /></button>}
    </div>
  </Modal>;
}

export function ItemDialog({ item, close }: { item: Todo | MergeRequest; close: () => void }) {
  const isTodo = 'author' in item;
  const Icon = isTodo ? AtSign : GitPullRequest;
  return <Modal title={isTodo ? 'GitLab To-do' : 'Merge request'} close={close}><div className="modal-body">
    <div className="detail-title"><Icon size={21} /><h3>{item.title}</h3></div>
    <p className="muted">{isTodo ? `@${item.author.username} · ${item.project} · ${relative(item.createdAt)}` : `${item.project} · !${item.iid} · ${item.roles.join(', ')}`}</p>
    {item.url && <button className="button primary" type="button" onClick={() => void api.open(item.url)}>Open in GitLab <ExternalLink size={15} /></button>}
  </div></Modal>;
}

export function SearchDialog({ close, group, onIssue, title = 'Search issues', excluded }: {
  close: () => void; group?: Group; onIssue: (issue: Issue) => void; title?: string; excluded?: IssueRef[];
}) {
  const [query, setQuery] = useState('');
  const [items, setItems] = useState<Issue[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let active = true;
    if (!query.trim()) { setItems([]); setError(''); setBusy(false); return; }
    setBusy(true);
    const timer = window.setTimeout(() => {
      const operation = group ? api.managementIssues(group.id, { q: query }, 1) : api.personalIssues(1, query);
      operation.then(page => { if (active) { setItems(page.items.filter(issue => !excluded?.some(ref => issueKey(ref) === issueKey(issue))).slice(0, 8)); setError(''); } })
        .catch(value => { if (active) setError(errorMessage(value)); }).finally(() => { if (active) setBusy(false); });
    }, 200);
    return () => { active = false; clearTimeout(timer); };
  }, [query, group]);
  return <Modal title={title} close={close}><div className="modal-body">
    <label className="search-input"><Search size={17} /><input autoFocus placeholder="Search by title or issue number" aria-label="Search by title or issue number" value={query} onChange={event => setQuery(event.target.value)} /></label>
    {error && <Notice error>{error}</Notice>}
    {busy && <p className="loading-inline"><LoaderCircle size={15} /> Searching…</p>}
    {!busy && query.trim() && !error && !items.length && <Empty icon={Search} title="No matches" />}
    {!busy && items.length > 0 && <ul className="search-results">{items.map(issue => <li key={issueKey(issue)}>
      <button type="button" onClick={() => { close(); onIssue(issue); }}><CircleDot size={16} /><span><strong>{issue.title}</strong><small>{issueTerm(issue)}</small></span><ChevronRight size={15} /></button>
    </li>)}</ul>}
  </div></Modal>;
}

export function SettingsDialog({ close, viewer, activeGroup, onChange, onLogout, switchMode }: {
  close: () => void; viewer: Viewer; activeGroup?: Group; onChange: () => Promise<void>; onLogout: () => void; switchMode?: () => void;
}) {
  const owned = viewer.groups.filter(group => group.owner);
  const [selected, setSelected] = useState(activeGroup?.owner ? activeGroup.id : owned[0]?.id ?? 0);
  const [pat, setPat] = useState('');
  const [groupToken, setGroupToken] = useState('');
  const [tokenId, setTokenId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [check, setCheck] = useState('');
  const [kind, setKind] = useState<'Issue' | 'MergeRequest'>('Issue');
  const group = owned.find(item => item.id === selected);
  const queryGroup = activeGroup?.id ? activeGroup : viewer.groups.find(group => group.id > 0);
  const run = async (operation: () => Promise<unknown>, success: string) => {
    setBusy(true); setError(''); setMessage('');
    try { await operation(); await onChange(); setPat(''); setGroupToken(''); setTokenId(''); setMessage(success); }
    catch (value) { setError(errorMessage(value)); }
    finally { setBusy(false); }
  };
  const benchmark = async () => {
    if (!queryGroup) return;
    setBusy(true); setError(''); setCheck('');
    try {
      const result = await api.checkGlql(queryGroup.id, kind);
      const rows = result.count.toLocaleString('en');
      if (result.glqlMs === null) setCheck('GLQL is unavailable for this group. Prism uses the REST API.');
      else if (!result.matches) setCheck('The query returned different results. Prism uses the REST API.');
      else setCheck(`${rows} matching results · REST ${result.restMs} ms · GLQL ${result.glqlMs} ms`);
    } catch (value) { setError(errorMessage(value)); }
    finally { setBusy(false); }
  };
  return <Modal title="Workspace settings" close={close}><div className="modal-body settings-body">
    {viewer.direct ? <section><h3><KeyRound size={17} /> Direct GitLab connection</h3>
      <p>{viewer.gitlabUrl}</p>
      <p>{viewer.direct.oauth ? 'GitLab OAuth · ' : ''}{viewer.direct.writable ? 'Read and write access' : 'Read-only access'}</p>
      <p>{viewer.direct.persisted ? 'Your credentials are stored in your system keychain.' : 'Your credentials are kept for this session. Unlock your system keychain to save them next time.'}</p>
      <form onSubmit={event => { event.preventDefault(); if (viewer.gitlabUrl) void run(() => api.connectDirect(viewer.gitlabUrl!, pat), 'GitLab token updated.'); }}>
        <label>Replace personal access token<input type="password" autoComplete="off" value={pat} onChange={event => setPat(event.target.value)} placeholder="Paste an api or read_api token" /></label>
        <button className="button" disabled={!viewer.gitlabUrl || !pat.trim() || busy}>Update token</button>
      </form>
    </section> : <section><h3><KeyRound size={17} /> Personal GLQL token</h3><p>Optional. Use a GitLab personal access token with <code>read_api</code> for your account.</p>
      <form onSubmit={event => { event.preventDefault(); void run(() => api.personalToken(pat), 'Personal token saved.'); }}>
        <label>Personal access token<input type="password" autoComplete="off" value={pat} onChange={event => setPat(event.target.value)} placeholder={viewer.personalToken ? 'Token configured' : 'Paste a read_api token'} /></label>
        <div className="form-actions"><button className="button primary" disabled={!pat.trim() || busy}>Save token</button>
          {viewer.personalToken && <button type="button" className="button" disabled={busy} onClick={() => void run(() => api.personalToken(null), 'Personal token removed.')}>Remove</button>}</div>
      </form>
    </section>}
    {owned.length > 0 && <section><h3><Settings size={17} /> Group indexing</h3><p>Optional. Use a group token with the Planner role and <code>read_api</code>.</p>
      <form onSubmit={event => { event.preventDefault(); void run(() => api.groupToken(selected, groupToken, Number(tokenId)), 'Group token saved. Synchronization started.'); }}>
        <label>Group<Dropdown label="Group" value={selected} disabled={busy}
          options={owned.map(item => ({ value: item.id, label: item.name }))}
          onChange={value => { setSelected(value); setGroupToken(''); setTokenId(''); }} /></label>
        <div className="form-grid"><label>Token ID<input type="number" min={1} value={tokenId} onChange={event => setTokenId(event.target.value)} placeholder="ID from GitLab" /></label>
          <label>Group access token<input type="password" autoComplete="off" value={groupToken} onChange={event => setGroupToken(event.target.value)} placeholder={group?.indexed ? 'Token configured' : 'Paste group token'} /></label></div>
        <div className="form-actions"><button className="button primary" disabled={busy || !groupToken.trim() || !Number(tokenId)}>Save group token</button>
          {group?.indexed && <button type="button" className="button" disabled={busy} onClick={() => void run(() => api.groupToken(selected, null), 'Group token removed.')}>Remove</button>}</div>
      </form>
    </section>}
    {!isDemo && queryGroup && <section><h3><Timer size={17} /> GLQL benchmark</h3>
      <form onSubmit={event => { event.preventDefault(); void benchmark(); }}>
        <label>Open items in {queryGroup.name}<Dropdown label={`Open items in ${queryGroup.name}`} value={kind} disabled={busy}
          options={[{ value: 'Issue', label: 'Issues' }, { value: 'MergeRequest', label: 'Merge requests' }]}
          onChange={value => { setKind(value); setCheck(''); }} /></label>
        <button className="button" disabled={busy}>Compare with REST</button>
      </form>
      {check && <p role="status">{check}</p>}
    </section>}
    {error && <Notice error>{error}</Notice>}
    {message && <p className="success" role="status">{message}</p>}
    {!isDemo && <button className="button" type="button" onClick={onLogout}><LogOut size={16} /> {viewer.direct ? 'Disconnect GitLab' : 'Sign out'}</button>}
    {switchMode && <button className="text-link" type="button" onClick={switchMode}>{viewer.direct ? 'Connect through Prism server' : 'Connect directly to GitLab'}</button>}
  </div></Modal>;
}

export function DependencyPanel({ group, issue, onIssue, onDevice }: { group: Group; issue: Issue; onIssue: (issue: Issue) => void; onDevice?: boolean }) {
  const [links, setLinks] = useState<Dependency[]>();
  const [editable, setEditable] = useState(false);
  const [search, setSearch] = useState('');
  const [targets, setTargets] = useState<Issue[]>([]);
  const [target, setTarget] = useState<IssueRef>();
  const [direction, setDirection] = useState('blocks');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let active = true;
    Promise.all([api.dependencies(group.id, issue), api.detail(issue, group.id)]).then(([items, detail]) => {
      if (active) { setLinks(items); setEditable(detail.editable); }
    }).catch(value => { if (active) setError(errorMessage(value)); });
    return () => { active = false; };
  }, [group.id, issue]);
  useEffect(() => {
    let active = true;
    if (!search.trim()) { setTargets([]); return; }
    const timer = setTimeout(() => void api.managementIssues(group.id, { q: search }, 1)
      .then(page => { if (active) setTargets(page.items.filter(item => !sameIssue(issue, item)).slice(0, 6)); })
      .catch(value => { if (active) setError(errorMessage(value)); }), 200);
    return () => { active = false; clearTimeout(timer); };
  }, [group.id, issue, search]);

  const update = async (other: IssueRef, reverse: boolean, remove: boolean) => {
    setBusy(true); setError('');
    try {
      await api.setDependency(group.id, reverse ? other : issue, reverse ? issue : other, remove);
      setLinks(await api.dependencies(group.id, issue)); setSearch(''); setTarget(undefined);
    } catch (value) { setError(errorMessage(value)); }
    finally { setBusy(false); }
  };
  return <div className="dependency-panel">
    <div className="dependency-title"><Link2 size={17} /><h3>{issue.title}</h3></div>
    {onDevice && <p className="muted">Blockers added here are stored on this device.</p>}
    {error && <Notice error>{error}</Notice>}
    {!links && !error && <p className="loading-inline"><LoaderCircle size={15} /> Loading dependencies…</p>}
    {links?.length === 0 && <Empty icon={Link2} title="No dependencies for this issue" />}
    {links && links.length > 0 && <ul className="relations">{links.map(link => {
      const Icon = dependencyIcon[link.kind];
      const label = { related: 'Related to', blocks: 'Blocks', blocked_by: 'Blocked by' }[link.kind];
      return <li key={`${link.kind}:${issueKey(link.issue)}:${link.local}`}><Icon size={16} /><button type="button" onClick={() => onIssue(link.issue)}><b>{link.issue.title}</b><small>{label} · {issueTerm(link.issue)} · {link.issue.state === 'closed' ? 'Closed' : 'Open'} · {link.local ? 'Prism' : 'GitLab'}</small></button>
        {editable && link.local && <button className="icon-button" aria-label={`Remove link to ${link.issue.title}`} disabled={busy} onClick={() => void update(link.issue, link.kind === 'blocked_by', true)} type="button"><Trash2 size={16} /></button>}</li>;
    })}</ul>}
    {editable && <form className="dependency-form" onSubmit={event => { event.preventDefault(); if (target) void update(target, direction === 'blocked_by', false); }}>
      <h4>Add a blocker</h4>
      <div className="form-grid"><label>Relationship<Dropdown label="Relationship" value={direction} onChange={setDirection} disabled={busy}
        options={[{ value: 'blocks', label: 'This issue blocks…' }, { value: 'blocked_by', label: 'This issue is blocked by…' }]} /></label>
        <label>Find an issue<input value={search} placeholder="Title or issue number" onChange={event => { setTarget(undefined); setSearch(event.target.value); }} /></label></div>
      {targets.length > 0 && !target && <ul className="search-results">{targets.map(item => <li key={issueKey(item)}><button type="button" onClick={() => { setTarget(item); setSearch(`${item.title} · #${item.iid}`); }}><CircleDot size={15} /><span>{item.title}<small>{issueTerm(item)}</small></span></button></li>)}</ul>}
      <button type="submit" className="button primary" disabled={!target || busy}><Plus size={16} /> Add blocker</button>
    </form>}
  </div>;
}
