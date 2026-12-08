import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Element, Root } from 'hast';
import { rehypeCollapsibleSections } from '../src/collapsible-markdown.ts';
import { rehypeGitLabReferences } from '../src/gitlab-markdown.ts';

function element(parent: Root | Element, tag: string) {
  const children: Root['children'] = parent.children;
  return children.find((child): child is Element => child.type === 'element' && child.tagName === tag);
}

test('collapsible sections contain Markdown and support nested, initially open sections', () => {
  const tree = rehypeCollapsibleSections()({
    type: 'root',
    children: [
      { type: 'raw', value: '<details><summary>' },
      { type: 'element', tagName: 'p', properties: {}, children: [
        { type: 'element', tagName: 'em', properties: {}, children: [{ type: 'text', value: 'Build output' }] },
      ] },
      { type: 'raw', value: '</summary>' },
      { type: 'element', tagName: 'p', properties: {}, children: [{ type: 'text', value: 'Thanks @reviewer' }] },
      { type: 'raw', value: '<details open><summary>Logs</summary><pre><code>output</code></pre></details></details>' },
      { type: 'element', tagName: 'p', properties: {}, children: [{ type: 'text', value: 'After the section' }] },
    ],
  });
  rehypeGitLabReferences()(tree, { value: '' });
  const details = element(tree, 'details')!;
  const summary = element(details, 'summary')!;
  const content = element(details, 'p')!;
  const nested = element(details, 'details')!;
  assert.equal(details.properties.open, undefined);
  assert.ok(element(element(summary, 'p')!, 'em'));
  assert.equal(element(content, 'span')?.properties.dataGitlabMention, 'reviewer');
  assert.equal(nested.properties.open, true);
  assert.deepEqual(element(element(nested, 'pre')!, 'code')?.children.map(child => child.type === 'text' && child.value), ['output']);
  assert.ok(element(tree, 'p'));
});

test('HTML in a collapsible section is sanitized before rendering', () => {
  const tree = rehypeCollapsibleSections()({
    type: 'root',
    children: [{ type: 'raw', value: [
      '<details open onclick="ignored"><summary style="display:none">Logs</summary>',
      '<script>ignored</script><iframe src="/frame"></iframe><source srcset="/image">',
      '<a href="javascript:ignored">link</a><a href="/safe">safe link</a></details>',
    ].join('') }],
  });
  const details = element(tree, 'details')!;
  assert.deepEqual(details.properties, { open: true });
  assert.deepEqual(element(details, 'summary')?.properties, {});
  assert.equal(element(details, 'script'), undefined);
  assert.equal(element(details, 'iframe'), undefined);
  assert.equal(element(details, 'source'), undefined);
  const links = details.children.filter(child => child.type === 'element' && child.tagName === 'a');
  assert.deepEqual(links.map(link => link.type === 'element' && link.properties.href), [undefined, '/safe']);
});
