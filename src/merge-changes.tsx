import { Fragment, useMemo, useState } from 'react';
import { api, ApiError } from './api.ts';
import { LocalRepositoryActions } from './local-repositories.tsx';
import { MarkdownEditor, RichText } from './markdown-editor.tsx';
import { issueKey } from './model.ts';
import type { DiffPosition, DiffVersion, DiscussionNote, MergeDiff, Page, WorkDetail } from './model.ts';
import { useResource } from './resource.ts';
import { errorMessage, Notice, Pager } from './ui.tsx';
import { usePreference } from './workspace-state.ts';

type DiffLine = { text: string; tone?: 'added' | 'removed'; oldLine?: number; newLine?: number };
function diffLines(diff: string): DiffLine[] {
  let old = 0;
  let next = 0;
  let inHunk = false;
  return diff.split('\n').map(text => {
    const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text);
    if (header) { old = Number(header[1]); next = Number(header[2]); inHunk = true; return { text }; }
    if (!inHunk) return { text };
    if (text.startsWith('+')) return { text, tone: 'added', newLine: next++ };
    if (text.startsWith('-')) return { text, tone: 'removed', oldLine: old++ };
    if (text.startsWith(' ')) return { text, oldLine: old++, newLine: next++ };
    return { text };
  });
}

const lineKey = (line: { oldLine?: number; newLine?: number }) => `${line.oldLine ?? ''}:${line.newLine ?? ''}`;
function FileDiff({ file, select, canComment, inline, base }: {
  file: MergeDiff; select: (line: DiffLine) => void; canComment: boolean;
  inline: Map<string, DiscussionNote[]>; base: string;
}) {
  const lines = useMemo(() => diffLines(file.diff), [file.diff]);
  return <div className="file-diff" tabIndex={0} aria-label={`Diff for ${file.newPath}`}>
    {lines.map((line, index) => {
      const numbers = <><span>{line.oldLine}</span><span>{line.newLine}</span></>;
      return <Fragment key={index}><div className={`diff-line ${line.tone ?? ''}`}>
        {(line.newLine || canComment && line.oldLine) ?
          <button type="button" className="diff-numbers"
            aria-label={`${canComment ? 'Comment on' : 'Select'} ${line.newLine ? 'new line ' + line.newLine : 'old line ' + line.oldLine}`} onClick={() => select(line)}>{numbers}</button>
          : <span className="diff-numbers">{numbers}</span>}
        <code>{line.text}</code>
      </div>{inline.get(lineKey(line))?.map(note => <div className="inline-review-note" key={note.id}>
        <strong>{note.author?.name ?? 'GitLab user'} · Line {line.newLine ?? line.oldLine}</strong>
        <RichText text={note.body} base={base} />
      </div>)}</Fragment>;
    })}
  </div>;
}

export function MergeChanges({ work, preference, revision, active, onComment }: {
  work: WorkDetail; preference: string; revision: number; active: boolean; onComment: () => void;
}) {
  const [seen, setSeen] = usePreference<{ id: number; head: string } | null>(preference + ':review:' + issueKey(work), null);
  const [page, setPage] = useState(1);
  const [path, setPath] = useState('');
  const [draft, setDraft] = useState('');
  const [position, setPosition] = useState<DiffPosition>();
  const [editorLine, setEditorLine] = useState<{ path: string; head: string; line?: number }>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0);
  const versions = useResource<DiffVersion[]>(`versions:${revision}:${refresh}`, (_, signal) => api.mergeVersions(work, signal), active, 45_000);
  const latest = versions.data?.[0];
  const changed = Boolean(latest && seen && latest.head !== seen.head);
  const files = useResource<Page<MergeDiff>>(`changes:${latest?.id}:${page}:${revision}:${refresh}`, async (_, signal) => {
    const result = await api.mergeDiffs(work, page, signal);
    const [current] = await api.mergeVersions(work, signal);
    if (current?.id !== latest?.id) throw new ApiError('GitLab received new commits. Reload changes to review them.', 409);
    return result;
  }, active && Boolean(latest));
  const baseline = useResource<{ path: string; previousPath: string; diff: string }[]>(`baseline:${seen?.id}`, (_, signal) => api.mergeVersionFiles(work, seen!.id, signal), active && changed);
  const oldFiles = useMemo(() => new Map(baseline.data?.map(file => [file.path, file])), [baseline.data]);
  const file = files.data?.items.find(entry => entry.newPath === path) ?? files.data?.items[0];
  const discussions = useResource(`inline:${revision}:${latest?.id}`, () => api.discussions(work), active && Boolean(file));
  const inline = useMemo(() => {
    const notes = new Map<string, DiscussionNote[]>();
    for (const thread of discussions.data ?? []) {
      const match = thread.notes.find(note => note.position && note.position.path === file?.newPath && note.position.head === latest?.head);
      if (!match?.position) continue;
      const key = lineKey(match.position);
      notes.set(key, [...(notes.get(key) ?? []), ...thread.notes.filter(note => !note.system)]);
    }
    return notes;
  }, [discussions.data, file?.newPath, latest?.head]);
  const reload = () => setRefresh(value => value + 1);
  const stale = position && latest && position.head !== latest.head;
  const submit = async () => {
    if (!work.canComment || !position || !draft.trim() || pending || stale) return;
    setError(''); setPending(true);
    try {
      await api.postDiffComment(work, draft.trim(), position);
      setDraft(''); setPosition(undefined); discussions.reload(); onComment();
    } catch (failure) {
      setError(errorMessage(failure));
      if (failure instanceof ApiError && [400, 409].includes(failure.status)) { setPosition(undefined); reload(); }
    } finally { setPending(false); }
  };
  return <section className="record-card merge-tools" aria-label="Changes">
    <div className="merge-tools-heading">
      <h4>Changed files</h4>
      {latest && <code>{latest.head.slice(0, 10)}</code>}
      {latest && seen?.head !== latest.head && <button className="button small-button" type="button" onClick={() => setSeen(latest)}>Mark version reviewed</button>}
      {changed && <span className="pipeline-status">Updated since your review</span>}
    </div>
    {versions.error || files.error ? <Notice error action={<button className="text-link" type="button" onClick={reload}>Reload changes</button>}>{versions.error || files.error}</Notice> : null}
    {!files.data && !files.error && !versions.error && <p role="status">{versions.data?.length === 0 ? 'GitLab has no diff version for this merge request.' : 'Loading changes…'}</p>}
    {latest && <LocalRepositoryActions work={work} version={latest} file={file} line={editorLine?.path === file?.newPath && editorLine?.head === latest.head ? editorLine?.line : undefined} preference={preference} />}
    {baseline.error && changed && <Notice>The previous diff could not be loaded. <button className="text-link" type="button" onClick={baseline.reload}>Retry comparison</button></Notice>}
    {files.data && <>
      {!file && <p className="muted">No changed files on this page.</p>}
      <div className="merge-diff-layout">
        <ul className="merge-files" aria-label="Changed files">{files.data.items.map(entry => {
          const old = oldFiles.get(entry.newPath);
          const different = changed && baseline.data && (!old || old.previousPath !== entry.oldPath || old.diff !== entry.diff);
          return <li key={entry.newPath}><button type="button" className="button" aria-pressed={file?.newPath === entry.newPath}
            onClick={() => setPath(entry.newPath)}><span>{entry.newPath}</span>{different && <small>Updated</small>}</button></li>;
        })}</ul>
        {file && latest && <div className="merge-file-content">
          {file.limited ? <Notice>GitLab did not include this diff. <button type="button" className="text-link"
            onClick={() => void api.open(work.url + '/diffs')}>View changes in GitLab</button></Notice> :
            <FileDiff file={file} canComment={work.canComment} inline={inline} base={work.url} select={line => {
              setEditorLine({ path: file.newPath, head: latest.head, line: line.newLine });
              setError('');
              if (work.canComment) setPosition({ ...latest, oldPath: file.oldPath, newPath: file.newPath, oldLine: line.oldLine, newLine: line.newLine });
            }} />}
          {discussions.error && <Notice error action={<button type="button" className="text-link" onClick={discussions.reload}>Retry</button>}>{discussions.error}</Notice>}
        </div>}
      </div>
      <Pager page={page} data={files.data} onPage={setPage} size={10} />
    </>}
    {work.canComment && (position || draft) && <form className="record-editor diff-comment" onSubmit={event => { event.preventDefault(); void submit(); }}>
      {error && <Notice error>{error}</Notice>}
      {stale && <Notice>New commits arrived. Your draft is still here. Choose a line in the current diff.</Notice>}
      <strong>{position && !stale ? `${position.newPath} · Line ${position.newLine ?? position.oldLine}` : 'Choose a line to post your draft'}</strong>
      <MarkdownEditor label="Inline review comment" value={draft} onChange={setDraft} base={work.url} rows={4} disabled={pending} />
      <button className="button primary" type="submit" disabled={pending || !position || !draft.trim() || Boolean(stale)}>Post comment</button>
    </form>}
  </section>;
}
