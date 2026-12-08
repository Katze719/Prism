import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Root } from 'hast';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { rehypeGitLabReferences, splitMentions } from '../src/gitlab-markdown.ts';

test('parsed mentions handle numeric usernames and sentence punctuation', () => {
  assert.deepEqual(splitMentions('(@17000358), @Alex.Morgan. Email qa@example.test and @group/team. @all'),
    ['(', { username: '17000358' }, '), ', { username: 'Alex.Morgan' }, '. Email qa@example.test and @group/team. @all']);
  assert.deepEqual(splitMentions('@plain and @visible', '\\@plain and @visible'), ['@plain and ', { username: 'visible' }]);
});

const gitlabUrl = 'https://gitlab.example.test/company';
const base = gitlabUrl + '/team/subgroup/project/-/merge_requests/8#note_6';
const render = (text: string, context: Parameters<typeof rehypeGitLabReferences>[0] = { gitlabUrl, base }) =>
  renderToStaticMarkup(createElement(Markdown, { remarkPlugins: [remarkGfm], rehypePlugins: [[rehypeGitLabReferences, context]] }, text));

test('Markdown links work references in the current project, its namespace and another namespace', () => {
  const html = render('Closes #2107, see **!2107**. Compare sibling!23 and other/team/project#42.');
  assert.ok(html.includes(`Closes <a href="${gitlabUrl}/team/subgroup/project/-/issues/2107">#2107</a>,`));
  assert.ok(html.includes(`<strong><a href="${gitlabUrl}/team/subgroup/project/-/merge_requests/2107">!2107</a></strong>.`));
  assert.ok(html.includes(`<a href="${gitlabUrl}/team/subgroup/sibling/-/merge_requests/23">sibling!23</a>`));
  assert.ok(html.includes(`<a href="${gitlabUrl}/other/team/project/-/issues/42">other/team/project#42</a>.`));
});

test('Markdown preserves literal references, existing links and mentions next to work links', () => {
  const raw = String.raw`\#32 and \!33 with \@skip, @alex and #34 or !35! [#36](https://elsewhere.test) \`!37\` #38abc.`;
  const html = render(raw.replaceAll('\\`', '`'));
  assert.equal((html.match(/<a href=/g) ?? []).length, 3);
  assert.ok(html.includes('#32 and !33 with @skip, <span data-gitlab-mention="alex">@alex</span>'));
  assert.ok(html.includes('/issues/34">#34</a>'));
  assert.ok(html.includes('/merge_requests/35">!35</a>!'));
  assert.ok(html.includes('<a href="https://elsewhere.test">#36</a> <code>!37</code> #38abc.'));
  assert.ok(render('```\nCloses #2107\n```').includes('<pre><code>Closes #2107'));
});

test('Markdown uses the selected draft project and needs a project context for bare references', () => {
  assert.ok(render('#42', { gitlabUrl, projectPath: 'team/draft' }).includes('/company/team/draft/-/issues/42'));
  assert.equal(render('#42 and !43', { gitlabUrl, base: gitlabUrl + '/groups/team/-/milestones/3' }), '<p>#42 and !43</p>');
  assert.equal(render('#42 and !43', { gitlabUrl, base: 'https://elsewhere.test/team/repo/-/issues/3' }), '<p>#42 and !43</p>');
});

test('the Markdown transform leaves code and existing links and processes nested prose', () => {
  const text = { type: 'text', value: '@17000358' } as const;
  const root: Root = { type: 'root', children: [{ type: 'element', tagName: 'p', properties: {}, children: [
    { type: 'element', tagName: 'code', properties: {}, children: [text] },
    { type: 'element', tagName: 'a', properties: { href: 'https://gitlab.example' }, children: [text] },
    { type: 'element', tagName: 'em', properties: {}, children: [text] },
  ] }] };
  rehypeGitLabReferences()(root, { value: '' });
  const paragraph = root.children[0];
  assert.ok(paragraph.type === 'element');
  const [code, link, emphasis] = paragraph.children;
  assert.ok(code.type === 'element' && link.type === 'element' && emphasis.type === 'element');
  assert.equal(code.children[0], text);
  assert.equal(link.children[0], text);
  assert.deepEqual(emphasis.children[0], { type: 'element', tagName: 'span', properties: { dataGitlabMention: '17000358' }, children: [text] });
});
