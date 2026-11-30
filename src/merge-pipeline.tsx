import { useEffect, useRef, useState } from 'react';
import { api } from './api.ts';
import type { JobTrace, Page, PipelineJob, PipelineSummary, WorkRef } from './model.ts';
import { useResource } from './resource.ts';
import { Notice, Pager } from './ui.tsx';

const pipelineLabel = (status: string) => status === 'success' ? 'Passed' : status.replaceAll('_', ' ');
function Status({ status }: { status: string }) {
  const tone = status === 'success' ? 'success' : status === 'failed' ? 'error' : '';
  return <span className={`pipeline-status ${tone}`}>{pipelineLabel(status)}</span>;
}

export function PipelineBadge({ target }: { target: WorkRef }) {
  const element = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    if (!element.current) return;
    if (typeof IntersectionObserver === 'undefined') { setVisible(true); return; }
    const observer = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting));
    observer.observe(element.current);
    return () => observer.disconnect();
  }, []);
  const summary = useResource<PipelineSummary | null>('pipeline-badge', (_, signal) => api.pipeline(target, signal, true), visible, 45_000);
  return <span ref={element} className="pipeline-slot">{summary.data && <Status status={summary.data.status} />}</span>;
}

// GitLab traces may contain terminal colors and GitLab's fold control sequences.
function readableTrace(text: string) {
  return text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/\r\n?/g, '\n')
    .replace(/^section_(?:start|end):[^\n]*\n?/gm, '');
}

function Jobs({ project, pipeline, defaultFailed, revision }: {
  project: number; pipeline: number; defaultFailed: boolean; revision: number;
}) {
  const [failed, setFailed] = useState(defaultFailed);
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState<PipelineJob>();
  const jobs = useResource<Page<PipelineJob>>(`jobs:${page}:${failed}:${revision}`, (_, signal) => api.pipelineJobs(project, pipeline, page, failed, signal));
  const trace = useResource<JobTrace>(`trace:${selected?.id}`, (_, signal) => api.jobTrace(project, selected!.id, signal), Boolean(selected));
  const change = (next: boolean) => { setFailed(next); setPage(1); setSelected(undefined); };
  return <>
    <div className="segments" role="group" aria-label="Job status">
      <button type="button" aria-pressed={failed} onClick={() => change(true)}>Failed jobs</button>
      <button type="button" aria-pressed={!failed} onClick={() => change(false)}>All jobs</button>
    </div>
    {jobs.error && <Notice error action={<button className="text-link" type="button" onClick={jobs.reload}>Retry</button>}>{jobs.error}</Notice>}
    {!jobs.data && !jobs.error && <p role="status">Loading jobs…</p>}
    {jobs.data && <>
      {jobs.data.items.length === 0 && <p className="muted">{failed ? 'No failed jobs.' : 'No jobs found.'}</p>}
      <ul className="feed merge-jobs">{jobs.data.items.map(job => <li key={job.id}>
        <button type="button" className="feed-row" aria-pressed={selected?.id === job.id}
          onClick={() => setSelected(selected?.id === job.id ? undefined : job)}>
          <span className="feed-text"><strong>{job.name}</strong><small>{job.stage}</small></span><Status status={job.status} />
        </button>
        {job.url && <div className="repo-actions">
          <button className="text-link" type="button" onClick={() => void api.open(job.url)}>Full log in GitLab</button>
          {job.artifacts && <button className="text-link" type="button" onClick={() => void api.open(job.url + '/artifacts/browse')}>Artifacts in GitLab</button>}
        </div>}
      </li>)}</ul>
      <Pager page={page} data={jobs.data} onPage={next => { setPage(next); setSelected(undefined); }} />
    </>}
    {selected && <section className="record-card" aria-label={`Log for ${selected.name}`}>
      <h4>{selected.name}</h4>
      {trace.error && <Notice error action={<button className="text-link" type="button" onClick={trace.reload}>Retry</button>}>{trace.error}</Notice>}
      {!trace.data && !trace.error && <p role="status">Loading log…</p>}
      {trace.data?.truncated && <Notice>This preview shows the first 256 KiB. Open the job in GitLab for the full log.</Notice>}
      {trace.data && <pre className="job-trace" tabIndex={0}>{readableTrace(trace.data.text) || 'The job log is empty.'}</pre>}
    </section>}
  </>;
}

export function MergePipeline({ target, revision }: { target: WorkRef; revision: number }) {
  const summary = useResource<PipelineSummary | null>(`pipeline:${revision}`, (_, signal) => api.pipeline(target, signal), true, 45_000);
  return <section className="record-card merge-tools" aria-label="Pipeline">
    <div className="merge-tools-heading"><h4>Pipeline</h4>{summary.data && <>
      <Status status={summary.data.status} />
      {summary.data.url && <button className="text-link" type="button" onClick={() => void api.open(summary.data!.url)}>Pipeline in GitLab</button>}
    </>}</div>
    {summary.error && <Notice error action={<button className="text-link" type="button" onClick={summary.reload}>Retry</button>}>{summary.error}</Notice>}
    {summary.data === undefined && !summary.error && <p role="status">Loading pipeline…</p>}
    {summary.data === null && <p className="muted">No pipeline for this merge request.</p>}
    {summary.data && <Jobs key={`${summary.data.projectId}:${summary.data.id}:${summary.data.status}`}
      project={summary.data.projectId} pipeline={summary.data.id} defaultFailed={summary.data.status === 'failed'} revision={revision} />}
  </section>;
}
