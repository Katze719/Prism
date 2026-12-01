import type { Root } from 'hast';
import { raw } from 'hast-util-raw';
import { defaultSchema, sanitize } from 'hast-util-sanitize';

const schema = {
  ...defaultSchema,
  tagNames: defaultSchema.tagNames?.filter(tag => tag !== 'source'),
  strip: [...(defaultSchema.strip ?? []), 'style', 'iframe', 'object', 'embed', 'template', 'svg', 'math'],
};

export function rehypeCollapsibleSections() {
  return (tree: Root) => sanitize(raw(tree), schema) as Root;
}
