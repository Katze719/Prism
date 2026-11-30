import { useState } from 'react';
import { api } from './api.ts';
import { Dropdown } from './dropdown.tsx';
import type { DiffVersion, MergeDiff, Project, WorkDetail } from './model.ts';
import { useResource } from './resource.ts';
import { errorMessage, Notice } from './ui.tsx';
import { usePreference } from './workspace-state.ts';

type Editor = 'default' | 'vscode';
type Action = { kind: 'checkout' } | { kind: 'open'; editor: Editor; file?: string; line?: number };
async function native<T>(command: string, args: Record<string, unknown>) {
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke<T>(command, args);
}

function useRepository(project: Project | undefined) {
  const [notice, setNotice] = useState<{ project?: number; text: string; error: boolean }>();
  const [busy, setBusy] = useState(false);
  const repo = useResource(`local-repo:${project?.id}`, () => native<string | null>('prism_repository', { project: project!.id }), Boolean(project));
  const run = async (execute: () => Promise<string | undefined>) => {
    setNotice(undefined); setBusy(true);
    try {
      const text = await execute();
      if (text) setNotice({ project: project?.id, text, error: false });
    } catch (error) { setNotice({ project: project?.id, text: errorMessage(error), error: true }); }
    finally { setBusy(false); }
  };
  return {
    repo, notice: notice?.project === project?.id ? notice : undefined, busy, run,
    pick: () => run(async () => {
      const path = await native<string | null>('prism_pick_repository', { project: project!.id, projectPath: project!.path });
      if (path) repo.reload();
      return undefined;
    }),
    remove: () => run(async () => {
      await native('prism_remove_repository', { project: project!.id });
      repo.reload();
      return undefined;
    }),
  };
}

export function LocalRepositorySettings({ preference }: { preference: string }) {
  const [showProjects, setShowProjects] = useState(false);
  const [selected, setSelected] = useState<number>();
  const [editor, setEditor] = usePreference<Editor>(preference + ':editor', 'default');
  const projects = useResource<Project[]>('repository-projects', publish => api.directProjects(0, publish), showProjects);
  const project = projects.data?.find(entry => entry.id === selected);
  const { repo, notice, busy, pick, remove } = useRepository(project);
  return <section>
    <h3>Local repositories</h3>
    <Dropdown label="Editor" value={editor} options={[{ value: 'default', label: 'System default' }, { value: 'vscode', label: 'Visual Studio Code' }]}
      onChange={setEditor} />
    {!showProjects ? <button className="button" type="button" onClick={() => setShowProjects(true)}>Manage project mappings</button> : <>
      {projects.error && <Notice error action={<button className="text-link" type="button" onClick={projects.reload}>Retry</button>}>{projects.error}</Notice>}
      {!projects.data && !projects.error && <p role="status">Loading GitLab projects…</p>}
      {projects.data && <Dropdown searchable label="GitLab project" value={selected ?? 0} disabled={busy}
        options={[{ value: 0, label: 'Choose a project' }, ...projects.data.map(entry => ({ value: entry.id, label: entry.path }))]}
        onChange={setSelected} />}
      {project && <>
        {repo.data && <p className="repo-path">{repo.data}</p>}
        {repo.error && <Notice error>{repo.error}</Notice>}
        {notice && <Notice error={notice.error}>{notice.text}</Notice>}
        <div className="repo-actions">
          <button type="button" className="button" disabled={busy} onClick={() => void pick()}>{repo.data ? 'Change linked folder' : 'Link a local clone'}</button>
          {repo.data && <button type="button" className="button" disabled={busy} onClick={() => void remove()}>Remove mapping</button>}
        </div>
      </>}
    </>}
  </section>;
}

export function LocalRepositoryActions({ work, version, file, line, preference }: {
  work: WorkDetail; version: DiffVersion; file?: MergeDiff; line?: number; preference: string;
}) {
  const [editor] = usePreference<Editor>(preference + ':editor', 'default');
  const { repo, notice, busy, run, pick } = useRepository(work.projectPath ? { id: work.projectId, path: work.projectPath, name: work.project } : undefined);
  const execute = (action: Action) => run(async () => {
    const path = await native<string>('prism_local_merge', { input: {
      project: work.projectId, projectPath: work.projectPath, iid: work.iid, head: version.head, action,
    } });
    return action.kind === 'checkout' ? `Worktree ready at ${path}` : undefined;
  });
  if (!work.projectPath) return null;
  return <div>
    {repo.error && <Notice error>{repo.error}</Notice>}
    {notice && <Notice error={notice.error}>{notice.text}</Notice>}
    <div className="repo-actions">
      {repo.data ? <>
        <button className="button small-button" type="button" disabled={busy} onClick={() => void execute({ kind: 'checkout' })}>Check out in worktree</button>
        <button className="button small-button" type="button" disabled={busy} onClick={() => void execute({ kind: 'open', editor })}>Open folder</button>
        {file && !file.removed && <button className="button small-button" type="button" disabled={busy}
          onClick={() => void execute({ kind: 'open', editor, file: file.newPath, line })}>{editor === 'vscode' && line ? `Open line ${line} in VS Code` : 'Open file in editor'}</button>}
      </> : repo.data === null || repo.error ? <button className="button small-button" type="button" disabled={busy} onClick={() => void pick()}>Link a local clone</button> : null}
      {busy && <span className="muted" role="status">Working…</span>}
    </div>
  </div>;
}
