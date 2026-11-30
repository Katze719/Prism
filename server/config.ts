import { z } from 'zod';

function url(value: string, name: string) {
  const parsed = new URL(value);
  if (!['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error(`${name} must be a bare HTTPS URL.`);
  }
  if (parsed.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)) {
    throw new Error(`${name} must use HTTPS outside localhost.`);
  }
  return parsed.href.replace(/\/$/, '');
}

const groups = z.array(z.object({
  id: z.number().int().positive().safe(),
})).superRefine((value, ctx) => {
  if (new Set(value.map(group => group.id)).size !== value.length) ctx.addIssue({ code: 'custom', message: 'GitLab group IDs must be unique.' });
});

export function configuration(env: NodeJS.ProcessEnv = process.env) {
  const appUrl = url(env.PRISM_APP_URL ?? 'http://localhost:5173', 'PRISM_APP_URL');
  if (new URL(appUrl).pathname !== '/') throw new Error('PRISM_APP_URL must have no path.');
  const gitlabUrl = url(z.string().min(1).parse(env.GITLAB_URL), 'GITLAB_URL');
  const key = Buffer.from(z.string().min(1).parse(env.PRISM_ENCRYPTION_KEY), 'base64');
  if (key.length !== 32) throw new Error('PRISM_ENCRYPTION_KEY must be a base64-encoded 32-byte key.');
  const workspaceAI = env.PRISM_AI_URL && env.PRISM_AI_API_KEY ? {
    url: url(env.PRISM_AI_URL, 'PRISM_AI_URL'), key: env.PRISM_AI_API_KEY, model: env.PRISM_AI_MODEL || 'fast-text-model',
  } : undefined;
  return {
    appUrl, gitlabUrl, key, secure: appUrl.startsWith('https:'),
    gitlabClientId: z.string().min(1).parse(env.GITLAB_CLIENT_ID),
    gitlabClientSecret: z.string().min(1).parse(env.GITLAB_CLIENT_SECRET),
    databaseUrl: z.string().min(1).parse(env.DATABASE_URL),
    groups: groups.parse(JSON.parse(env.PRISM_GROUPS ?? '[]')),
    port: z.coerce.number().int().min(1).max(65_535).parse(env.PORT ?? 3000),
    host: env.HOST ?? '127.0.0.1',
    glql: env.PRISM_GLQL_READS === 'true',
    syncConcurrency: z.coerce.number().int().min(1).max(16).parse(env.PRISM_SYNC_CONCURRENCY ?? 4),
    workspaceAI,
  };
}

export type Config = ReturnType<typeof configuration>;

export { HttpError } from '../src/gitlab.ts';
