import { ArrowLeft, ArrowRight, CircleCheck, CircleDot, ExternalLink, Layers3, Link2, LoaderCircle } from 'lucide-react';
import { useState } from 'react';
import { api } from './api.ts';
import type { EpicDetail, Issue } from './model.ts';
import { issueKey } from './model.ts';
import { useResource } from './resource.ts';
import { issueTerm, Notice } from './ui.tsx';

const relationLabel = { blocks: 'Blocks', blocked_by: 'Blocked by', related: 'Related' };

export function EpicGraph({ detail, groupId, onIssue }: { detail: EpicDetail; groupId: number; onIssue: (issue: Issue) => void }) {
  const [focused, setFocused] = useState<string>();
  const issue = detail.issues.find(item => issueKey(item) === focused);
  const { epic } = detail;
  const subject = issue ?? epic;
  const memberKeys = new Set(detail.issues.map(issueKey));
  const connections = useResource(`${groupId}:${issueKey(subject)}:${issue?.updatedAt ?? [...memberKeys].join(',')}`,
    () => api.dependencies(groupId, subject));
  const progress = epic.total ? Math.round(100 * epic.closed / epic.total) : 0;
  const linked = (connections.data ?? []).filter(edge => {
    const key = issueKey(edge.issue);
    return edge.kind !== 'related' || (issue ? key !== issueKey(epic) : !memberKeys.has(key));
  });
  const entries = [
    ...(issue ? [] : detail.issues.map(issue => ({ issue, kind: 'member' as const }))),
    ...new Map(linked.map(edge => [`${edge.kind}:${issueKey(edge.issue)}`, edge] as const)).values(),
  ];

  return <div className="epic-graph" role="region" aria-label="Epic connection graph">
    <div className="epic-graph-toolbar">
      {issue ? <button className="text-link" type="button" onClick={() => setFocused(undefined)}><ArrowLeft size={15} /> Epic graph</button> :
        <span><Link2 size={15} aria-hidden="true" /> Epic links</span>}
      <span>{issue ? 'Issue connections' : `${epic.closed} of ${epic.total} linked issues closed`}</span>
    </div>
    <div className="epic-graph-canvas">
      <div className="epic-graph-root">
        <span className="event-icon purple">{issue ? <CircleDot size={17} /> : <Layers3 size={17} />}</span>
        <div><strong title={subject.title}>{subject.title}</strong><small>{issue ? issueTerm(issue) : `Epic · #${epic.iid}`}</small></div>
        {issue ? <button className="icon-button" title="Open issue details" aria-label={`Open details for ${issue.title}`} type="button" onClick={() => onIssue(issue)}><ExternalLink size={15} /></button> :
          <div className="progress" role="progressbar" aria-label="Epic progress" aria-valuenow={progress}><span style={{ width: `${progress}%` }} /></div>}
      </div>
      <div className="epic-graph-connections" aria-live="polite">
        {connections.error && <Notice error action={<button className="button small-button" type="button" onClick={connections.reload}>Retry</button>}>{connections.error}</Notice>}
        {!connections.data && !connections.error && entries.length === 0 && <p className="loading-inline"><LoaderCircle className="spin" size={15} /> Loading connections…</p>}
        {connections.data && entries.length === 0 && <p className="muted">{issue ? 'No other links for this issue.' : 'No issues or dependencies linked.'}</p>}
        {entries.length > 0 && <ul className="epic-graph-branches">
          {entries.map(({ issue: linked, kind }) => {
            const Status = linked.state === 'closed' ? CircleCheck : CircleDot;
            const state = linked.state === 'closed' ? 'Closed' : 'Open';
            const relationship = kind === 'member' ? null : relationLabel[kind];
            return <li key={`${kind}:${issueKey(linked)}`}>
              <span className={`epic-graph-edge ${kind}`} aria-hidden="true">
                {(kind === 'blocks' || kind === 'blocked_by') && <ArrowRight size={16} />}
              </span>
              <div className="epic-graph-node">
                <button className="epic-graph-node-body" type="button" onClick={() => kind === 'member' ? setFocused(issueKey(linked)) : onIssue(linked)}
                  title={kind === 'member' ? `Show connections for ${linked.title}` : linked.title}>
                  <Status className={linked.state === 'closed' ? 'success' : 'epic-node-open'} size={16} aria-hidden="true" />
                  <span><strong>{linked.title}</strong><small>{issueTerm(linked)} · {state}</small></span>
                  {relationship && <span className={`epic-graph-relation ${kind}`}>{relationship}</span>}
                </button>
                {kind === 'member' && <button className="icon-button" title="Open issue details" aria-label={`Open details for ${linked.title}`} type="button" onClick={() => onIssue(linked)}><ExternalLink size={15} /></button>}
              </div>
            </li>;
          })}
        </ul>}
      </div>
    </div>
  </div>;
}
