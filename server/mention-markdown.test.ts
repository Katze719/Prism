import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Root } from 'hast';
import { rehypeMentions, splitMentions } from '../src/mention-markdown.ts';

test('parsed mentions handle numeric usernames and sentence punctuation', () => {
  assert.deepEqual(splitMentions('(@17000358), @Alex.Morgan. Email qa@example.test and @group/team. @all'),
    ['(', { username: '17000358' }, '), ', { username: 'Alex.Morgan' }, '. Email qa@example.test and @group/team. @all']);
  assert.deepEqual(splitMentions('@plain and @visible', '\\@plain and @visible'), ['@plain and ', { username: 'visible' }]);
});

test('the Markdown transform leaves code and existing links and processes nested prose', () => {
  const text = { type: 'text', value: '@17000358' } as const;
  const root: Root = { type: 'root', children: [{ type: 'element', tagName: 'p', properties: {}, children: [
    { type: 'element', tagName: 'code', properties: {}, children: [text] },
    { type: 'element', tagName: 'a', properties: { href: 'https://gitlab.example' }, children: [text] },
    { type: 'element', tagName: 'em', properties: {}, children: [text] },
  ] }] };
  rehypeMentions()(root, { value: '' });
  const paragraph = root.children[0];
  assert.ok(paragraph.type === 'element');
  const [code, link, emphasis] = paragraph.children;
  assert.ok(code.type === 'element' && link.type === 'element' && emphasis.type === 'element');
  assert.equal(code.children[0], text);
  assert.equal(link.children[0], text);
  assert.deepEqual(emphasis.children[0], { type: 'element', tagName: 'span', properties: { dataGitlabMention: '17000358' }, children: [text] });
});
