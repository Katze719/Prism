import type { Element, ElementContent, Root, Text } from 'hast';

type MentionPart = string | { username: string };
type ReferenceContext = { base?: string; gitlabUrl?: string | null; projectPath?: string };

function escapedMarkers(value: string, source: string, marker: string) {
  const escaped = new Set<number>();
  if (source !== value && source.includes('\\' + marker)) {
    const raw = [...source.matchAll(new RegExp(`(\\\\*)${marker}`, 'g'))];
    const parsed = [...value.matchAll(new RegExp(marker, 'g'))];
    if (raw.length === parsed.length) {
      raw.forEach((entry, index) => { if (entry[1].length % 2) escaped.add(parsed[index].index); });
    }
  }
  return escaped;
}

function* mentionMatches(value: string, source: string) {
  const escaped = escapedMarkers(value, source, '@');
  for (const { index, 0: token, 1: username } of value.matchAll(/(?<![\p{L}\p{N}_@./+\\-])@([a-z0-9_](?:[a-z0-9_.-]{0,253}[a-z0-9_])?)(?![\p{L}\p{N}_/-]|\.[a-z0-9_.-])/giu)) {
    if (!escaped.has(index) && username.toLowerCase() !== 'all') yield { index, token, username };
  }
}

export function splitMentions(value: string, source = value): MentionPart[] {
  const parts: MentionPart[] = [];
  let start = 0;
  for (const { index, token, username } of mentionMatches(value, source)) {
    if (index > start) parts.push(value.slice(start, index));
    parts.push({ username });
    start = index + token.length;
  }
  if (start < value.length) parts.push(value.slice(start));
  return parts;
}

const text = (value: string): Text => ({ type: 'text', value });

function webUrl(value: string | null | undefined) {
  try {
    const url = new URL(value ?? '');
    if (['https:', 'http:'].includes(url.protocol) && !url.username && !url.password) return url;
  } catch { /* Markdown can be rendered without a GitLab URL. */ }
}

function referenceUrls({ base, gitlabUrl, projectPath }: ReferenceContext) {
  const location = webUrl(base);
  const recordPath = location?.pathname.match(/^(.+)\/-\/(?:issues|work_items|merge_requests|milestones)\/\d+(?:\/|$)/)?.[1];
  const instance = webUrl(gitlabUrl) ?? (recordPath && location ? new URL('/', location) : undefined);
  if (!instance) return;
  const root = instance.pathname.replace(/\/?$/, '/');
  const currentPath = recordPath?.startsWith(root) && location?.origin === instance.origin ? recordPath.slice(root.length) : '';
  const project = projectPath?.split('/').map(encodeURIComponent).join('/') ?? (currentPath.startsWith('groups/') ? '' : currentPath);
  const namespace = project.slice(0, project.lastIndexOf('/') + 1);
  return (prefix: string | undefined, symbol: string, iid: number) => {
    const path = prefix && !prefix.includes('/') ? namespace + prefix : prefix ?? project;
    if (!path.includes('/') || path.split('/').some(part => !part || part === '.' || part === '..')) return;
    const route = symbol === '#' ? 'issues' : 'merge_requests';
    return new URL(`${root}${path}/-/${route}/${iid}`, instance).href;
  };
}

function* workMatches(value: string, source: string, url: NonNullable<ReturnType<typeof referenceUrls>>) {
  const escaped = { '#': escapedMarkers(value, source, '#'), '!': escapedMarkers(value, source, '!') };
  const pattern = /(?<![\p{L}\p{N}\p{M}_./@&#%!\\-])((?:[a-z0-9_][a-z0-9_.-]*\/)*[a-z0-9_][a-z0-9_.-]*)?([#!])(\d+)(?![\p{L}\p{N}\p{M}_/-]|\.\d)/giu;
  for (const { index, 0: token, 1: prefix, 2: marker, 3: number } of value.matchAll(pattern)) {
    const iid = Number(number);
    const symbol = marker === '#' ? '#' : '!';
    if (iid < 1 || !Number.isSafeInteger(iid) || escaped[symbol].has(index + (prefix?.length ?? 0))) continue;
    const href = url(prefix, symbol, iid);
    if (href) yield { index, token, element: { type: 'element', tagName: 'a', properties: { href }, children: [text(token)] } satisfies Element };
  }
}

export function rehypeGitLabReferences(context: ReferenceContext = {}) {
  const url = referenceUrls(context);
  return (root: Root, file: { value: unknown }) => {
    const source = typeof file.value === 'string' ? file.value : '';
    const visit = (parent: Root | Element) => {
      const children = parent.children as ElementContent[];
      parent.children = children.flatMap((child): ElementContent[] => {
        if (child.type === 'element' && !['a', 'code', 'pre'].includes(child.tagName)) visit(child);
        if (child.type !== 'text' || !/[@#!]/.test(child.value)) return [child];
        const range = child.position;
        const original = range ? source.slice(range.start.offset, range.end.offset) : child.value;
        const mentions = [...mentionMatches(child.value, original)].map(({ index, token, username }) => ({ index, token,
          element: { type: 'element', tagName: 'span', properties: { dataGitlabMention: username }, children: [text(token)] } satisfies Element,
        }));
        const matches = url ? [...mentions, ...workMatches(child.value, original, url)].sort((a, b) => a.index - b.index) : mentions;
        if (!matches.length) return [child];
        const parts: (Text | Element)[] = [];
        let start = 0;
        for (const { index, token, element } of matches) {
          if (index < start) continue;
          if (index > start) parts.push(text(child.value.slice(start, index)));
          parts.push(element);
          start = index + token.length;
        }
        if (start < child.value.length) parts.push(text(child.value.slice(start)));
        return parts;
      });
    };
    visit(root);
  };
}
