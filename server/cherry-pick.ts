import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { HttpError } from '../src/gitlab.ts';

const exec = promisify(execFile);

async function gitExecutable(dirs: string[]): Promise<string> {
  for (const dir of dirs) {
    const path = join(dir, process.platform === 'win32' ? 'git.exe' : 'git');
    try { await access(path, constants.X_OK); return path; }
    catch { /* Continue looking for Git on PATH. */ }
  }
  throw new HttpError(503, 'Git is required to cherry-pick across projects.');
}

export async function cherryPickCommit(input: {
  source: string; target: string; sha: string; branch: string; token: string; name: string; email: string;
}) {
  const dirs = (process.env.PATH ?? '').split(delimiter).filter(isAbsolute);
  const executable = await gitExecutable(dirs);
  const directory = await mkdtemp(join(tmpdir(), 'prism-cherry-pick-'));
  const deadline = Date.now() + 45_000;
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(systemroot|windir|tmp|temp|tmpdir|https?_proxy|all_proxy|no_proxy|ssl_cert_(file|dir))$/i.test(key)));
  const credential = Buffer.from(`oauth2:${input.token}`).toString('base64');
  const git = async (args: string[], remote = false) => {
    try {
      const { stdout } = await exec(executable, args, { cwd: directory, timeout: Math.max(1, deadline - Date.now()), windowsHide: true,
        env: { ...env, PATH: dirs.join(delimiter), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(directory, '.git', 'prism-global-config'), GIT_TERMINAL_PROMPT: '0',
          GIT_ALLOW_PROTOCOL: 'https:http', GIT_COMMITTER_NAME: input.name, GIT_COMMITTER_EMAIL: input.email,
          ...(remote && { GIT_CONFIG_COUNT: '4', GIT_CONFIG_KEY_0: 'http.extraHeader', GIT_CONFIG_VALUE_0: `Authorization: Basic ${credential}`,
            GIT_CONFIG_KEY_1: 'http.followRedirects', GIT_CONFIG_VALUE_1: 'false',
            GIT_CONFIG_KEY_2: 'http.lowSpeedLimit', GIT_CONFIG_VALUE_2: '1',
            GIT_CONFIG_KEY_3: 'http.lowSpeedTime', GIT_CONFIG_VALUE_3: '15' }),
        } });
      return { code: 0, stdout: stdout.trim() };
    } catch (error) {
      if (error instanceof Error && 'code' in error && typeof error.code === 'number') return { code: error.code, stdout: '' };
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') throw new HttpError(503, 'Git is required to cherry-pick across projects.');
      throw new HttpError(502, remote ? 'The Git operation was interrupted. Check the target branch before retrying.' : 'Git could not complete the cherry-pick.');
    }
  };
  const run = async (args: string[], message: string, remote = false, status = 502) => {
    const { code, stdout } = await git(args, remote);
    if (code !== 0) throw new HttpError(status, message);
    return stdout;
  };
  try {
    const branch = `refs/heads/${input.branch}`;
    const prepareError = 'Git could not prepare the cherry-pick.';
    const fetch = ['fetch', '--no-tags', '--no-recurse-submodules'];
    await run(['check-ref-format', branch], 'Choose a valid target branch.', false, 422);
    await run(['init', '--template=', `--object-format=${input.sha.length === 64 ? 'sha256' : 'sha1'}`], prepareError);
    await run([...fetch, '--depth=2', '--', input.source, input.sha], 'Git could not fetch the merge commit from the source project.', true);
    await run([...fetch, '--depth=1', '--', input.target, branch], 'Git could not fetch the target branch.', true);
    const previous = await run(['rev-parse', 'FETCH_HEAD'], prepareError);
    await run(['checkout', '--detach', '--no-recurse-submodules', previous], prepareError);
    if ((await git(['cherry-pick', '--no-commit', '-m', '1', input.sha])).code !== 0) {
      const conflicts = await run(['ls-files', '--unmerged'], prepareError);
      throw new HttpError(409, conflicts ? 'Cherry-pick conflict. Cherry-pick the commit manually.' : 'Git could not apply the merge commit.');
    }
    const changes = await git(['diff', '--cached', '--quiet']);
    if (changes.code === 0) throw new HttpError(409, 'There is nothing to cherry-pick into this branch.');
    if (changes.code !== 1) throw new HttpError(502, prepareError);
    await run(['commit', '--no-gpg-sign', '-C', input.sha], prepareError);
    const sha = await run(['rev-parse', 'HEAD'], prepareError);
    // The new commit descends from the fetched tip. The lease also guards against a deleted or reset branch.
    await run(['push', '--no-recurse-submodules', `--force-with-lease=${branch}:${previous}`, '--', input.target, `HEAD:${branch}`],
      'GitLab did not accept the push. Check the target branch and your write permissions.', true, 409);
    return sha;
  } finally {
    await rm(directory, { recursive: true, force: true }).catch(() => undefined);
  }
}
