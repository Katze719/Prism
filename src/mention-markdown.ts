import type { Element, ElementContent, Root, Text } from 'hast';

type MentionPart = string | { username: string };

export function splitMentions(value: string, source = value): MentionPart[] {
  const escaped = new Set<number>();
  if (source !== value && source.includes('\\@')) {
    const raw = [...source.matchAll(/(\\*)@/g)];
    const parsed = [...value.matchAll(/@/g)];
    if (raw.length === parsed.length) {
      raw.forEach((entry, index) => { if (entry[1].length % 2) escaped.add(parsed[index].index); });
    }
  }

  const matches = value.matchAll(/(?<![\p{L}\p{N}_@./+\\-])@([a-z0-9_](?:[a-z0-9_.-]{0,253}[a-z0-9_])?)(?![\p{L}\p{N}_/-]|\.[a-z0-9_.-])/giu);
  const parts: MentionPart[] = [];
  let start = 0;
  for (const { index, 0: token, 1: username } of matches) {
    if (escaped.has(index) || username.toLowerCase() === 'all') continue;
    if (index > start) parts.push(value.slice(start, index));
    parts.push({ username });
    start = index + token.length;
  }
  if (start < value.length) parts.push(value.slice(start));
  return parts;
}

function mentionElement(username: string): Element {
  return { type: 'element', tagName: 'span', properties: { dataGitlabMention: username },
    children: [{ type: 'text', value: '@' + username }] };
}

export function rehypeMentions() {
  return (root: Root, file: { value: unknown }) => {
    const source = typeof file.value === 'string' ? file.value : '';
    const visit = (parent: Root | Element) => {
      const children = parent.children as ElementContent[];
      parent.children = children.flatMap((child): ElementContent[] => {
        if (child.type === 'element' && !['a', 'code', 'pre'].includes(child.tagName)) visit(child);
        if (child.type !== 'text' || !child.value.includes('@')) return [child];
        const range = child.position;
        const original = range && source.slice(range.start.offset, range.end.offset);
        return splitMentions(child.value, original).map((part): Text | Element =>
          typeof part === 'string' ? { type: 'text', value: part } : mentionElement(part.username));
      });
    };
    visit(root);
  };
}
