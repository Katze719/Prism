import type { GanttSource } from './workspace-integrations.ts';
import { ganttArchiveLimit } from './workspace-integrations.ts';
import { readWorkspaceArchive } from './workspace-reports.ts';

export type GanttLink = { label: string; text: string; url: string };
export type GanttProject = { id: number; name: string; headline: string; url: string; links: GanttLink[] };
export type GanttChart = {
  id: string; team: string; project: string; branch: string; kind: 'dependency' | 'consumer'; syntax: string;
  generated?: string; related?: GanttProject[]; legacy: GanttLink[]; notices: string[];
};
const decodeEntities = (text: string) => text.replace(/&(#x[0-9a-f]+|#\d+|quot|amp|lt|gt|apos);/gi, (original, entity: string) => {
  const known: Record<string, string> = { quot: '"', amp: '&', lt: '<', gt: '>', apos: "'" };
  if (Object.hasOwn(known, entity)) return known[entity];
  const point = entity.startsWith('#x') ? Number.parseInt(entity.slice(2), 16) : Number(entity.slice(1));
  return Number.isInteger(point) && point >= 0 && point <= 0x10ffff ? String.fromCodePoint(point) : original;
});

function safeGitLabLink(value: unknown, base: string) {
  if (typeof value !== 'string' || !base) return '';
  try {
    const host = new URL(base.endsWith('/') ? base : base + '/');
    const url = new URL(value, host);
    return url.origin === host.origin && url.pathname.startsWith(host.pathname) && !url.username && !url.password ? url.href : '';
  } catch { return ''; }
}

const object = (input: unknown): Record<string, unknown> => input !== null && typeof input === 'object' && !Array.isArray(input) ?
  input as Record<string, unknown> : {};
const asText = (input: unknown) => typeof input === 'string' ? input : '';
const asList = (input: unknown) => Array.isArray(input) ? input : [];
const linkText = (link: unknown, base: string): GanttLink => {
  const raw = object(link);
  return { label: asText(raw.label), text: asText(raw.text), url: safeGitLabLink(raw.web_url, base) };
};

export async function readGantt(archive: string, source: GanttSource, base: string) {
  if (archive.length > Math.ceil(ganttArchiveLimit / 3) * 4) throw new Error('The Gantt package is too large.');
  const data = Uint8Array.from(atob(archive), value => value.charCodeAt(0));
  const prefix = source.directory.replace(/^\/+|\/+$/g, '');
  const files = await readWorkspaceArchive(data, file => {
    const directory = file.split('/').slice(0, -1).join('/');
    return directory.toLowerCase() === prefix.toLowerCase() && /_(dependency|consumer)\.(html|json)$/i.test(file);
  });
  const read = (file: Uint8Array) => new TextDecoder().decode(file);
  const charts = Object.entries(files).filter(([file]) => file.endsWith('.html')).flatMap(([file, bytes]): GanttChart[] => {
    const name = file.split('/').at(-1) ?? '';
    const kind = name.endsWith('_consumer.html') ? 'consumer' : 'dependency';
    const [team = '', slug = '', , reference = ''] = name.replace(/\.html$/, '').split('__');
    const html = read(bytes);
    const src = /<pre\b[^>]*class=["'][^"']*\bmermaid\b[^"']*["'][^>]*>([\s\S]*?)<\/pre>/i.exec(html)?.[1];
    if (!src) return [];
    const syntax = decodeEntities(src.trim()).replace(/%%\{[\s\S]*?\}%%/g, '').trim();
    if (!/^gantt\b/i.test(syntax) || syntax.length > 150_000) return [];
    let payload: Record<string, unknown> = {};
    try {
      const json = files[file.replace(/\.html$/, '.json')];
      if (json) payload = object(JSON.parse(read(json)));
    } catch { /* Legacy charts can still show their diagram. */ }
    const chart = object(payload.chart);
    const valid = payload.schema_version === 1 && asText(payload.gitlab_url).replace(/\/$/, '') === base.replace(/\/$/, '') && chart.kind === kind;
    const related = valid ? asList(payload.related_projects).flatMap((entry): GanttProject[] => {
      const project = object(entry);
      const id = project.id;
      if (project.shown_in_related_projects !== true || typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) return [];
      return [{ id, name: asText(project.name), headline: asText(project.headline), url: safeGitLabLink(project.web_url, base),
        links: asList(project.links).map(link => linkText(link, base)).filter(link => link.text || link.label) }];
    }) : undefined;
    const legacy = !related ? [...html.matchAll(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)].flatMap(([, href, text]) => {
      const url = safeGitLabLink(decodeEntities(href), base);
      return url ? [{ label: '', text: decodeEntities(text.replace(/<[^>]*>/g, '')).trim(), url }] : [];
    }) : [];
    const generated = valid ? asText(payload.generated_at_utc) : '';
    return [{ id: file, team: team.split('_', 1)[0], project: valid && asText(chart.owner_project_path_with_namespace) || (slug || team),
      branch: valid && asText(chart.branch) || (reference || name), syntax, kind, related, legacy,
      generated: generated && Number.isFinite(Date.parse(generated)) ? generated : undefined,
      notices: valid ? asList(payload.notices).flatMap(notice => asList(object(notice).messages).map(asText).filter(Boolean)) : [] }];
  });
  if (!charts.length) throw new Error('No dependency or consumer diagrams were found in this package.');
  return charts.sort((a,b) => a.team.localeCompare(b.team) || a.project.localeCompare(b.project) || a.branch.localeCompare(b.branch));
}
