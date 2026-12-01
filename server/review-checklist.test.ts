import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DirectReader } from '../src/standalone.ts';
import { readReviewChecklist, writeReviewChecklist } from '../src/review-checklist.ts';

test('NeedsReview uses a blank line before the numeric usernames', () => {
  const description = '# NeedsReview\n\n- [ ] @17000461\n- [ ] @17000468';
  const entries = [{ username: '17000461', completed: false }, { username: '17000468', completed: false }];
  assert.deepEqual(readReviewChecklist(description), entries);
  assert.equal(writeReviewChecklist('', entries), description);
  assert.equal(writeReviewChecklist('# NeedsReview', entries), description + '\n');
  assert.equal(writeReviewChecklist('# NeedsReview\n\n- [ ] @17000468', entries), description);
});

test('review tasks match exact usernames and ignore other sections, code and comments', () => {
  const description = [
    '```md', '# Needs Review', '- [ ] @example', '```',
    '> # Needs Review', '> - [ ] @quote',
    '<!--', '# Needs Review', '- [ ] @comment', '-->',
    '## NEEDS  REVIEW ##', '* [ ] @123456', '- [X] @Sam', '- [ ] @SAM', '- [ ] @group/team',
    '### Testing', '- [ ] @qa',
  ].join('\n');
  assert.deepEqual(readReviewChecklist(description), [
    { username: '123456', completed: false }, { username: 'SAM', completed: false },
  ]);
  const written = writeReviewChecklist(description, [...readReviewChecklist(description), { username: 'new', completed: false }]);
  assert.equal(written, description.replace('## NEEDS  REVIEW ##\n', '## NEEDS  REVIEW ##\n- [ ] @new\n'));
});

test('review edits reuse the existing heading and preserve adjacent Markdown and CRLF', () => {
  const description = 'Summary\r\n\r\n# Needs Review\r\n- [ ] @123456 — API\r\n- [X] @other\r\n\r\n# QA\r\n- [ ] @qa\r\n';
  const updated = writeReviewChecklist(description, [{ username: '123456', completed: true }, { username: 'new_user', completed: false }]);
  assert.equal(updated, 'Summary\r\n\r\n# Needs Review\r\n- [ ] @new_user\r\n- [x] @123456 — API\r\n\r\n# QA\r\n- [ ] @qa\r\n');
  assert.equal(writeReviewChecklist(updated, readReviewChecklist(updated)), updated);
  assert.equal(writeReviewChecklist('## Needs Review', [{ username: '123456', completed: false }]), '## Needs Review\n- [ ] @123456\n');
  assert.equal(writeReviewChecklist('# Needs Review\n- [ ] @123456\n', [{ username: '123456', completed: true }]),
    '# Needs Review\n- [x] @123456\n');
});

test('adding a reviewer removes empty template tasks only from the review section', () => {
  const description = '# Tracking\r\n- [ ]\r\n\r\n# NeedsReview\r\n\r\n- [ ] \t\r\n\r\nCloses #47';
  assert.equal(writeReviewChecklist(description, []), description);
  assert.equal(writeReviewChecklist(description, [{ username: '123456', completed: false }]),
    '# Tracking\r\n- [ ]\r\n\r\n# NeedsReview\r\n\r\n- [ ] @123456\r\n\r\nCloses #47');
});

test('standalone finds checklist review requests and saves the description and ready state together', async () => {
  const url = 'http://gitlab.example';
  const user = { id: 1, username: '123456', name: 'Current user' };
  const nativeReviewer = { id: 2, username: 'other', name: 'GitLab reviewer' };
  let description = 'Summary\n\n# NeedsReview\n\n- [ ]\n- [ ] @123456';
  let title = 'Draft: Backend update';
  let updatedAt = '2026-01-01T00:00:00Z';
  let updates = 0;
  const merge = () => ({ id: 10, iid: 5, project_id: 3, description, updated_at: updatedAt, state: 'opened',
    title, draft: title.startsWith('Draft:'), web_url: url + '/team/backend/-/merge_requests/5', reviewers: [nativeReviewer] });
  const reader = new DirectReader({ gitlabUrl: url, generation: 1, writable: true, persisted: false }, async (command, args) => {
    assert.equal(command, 'prism_direct_request');
    const { url: requestUrl, method, body: requestBody } = args as Record<string, unknown>;
    const target = new URL(String(requestUrl));
    let body: unknown;
    switch (target.pathname) {
      case '/api/v4/user': body = user; break;
      case '/api/v4/issues':
      case '/api/v4/todos': body = []; break;
      case '/api/v4/merge_requests':
        if (target.searchParams.get('scope') === 'all') {
          assert.equal(target.searchParams.get('in'), 'description');
          body = [merge(), { ...merge(), id: 11, iid: 6, description: '# QA\n- [ ] @123456' },
            { ...merge(), id: 12, iid: 7, description: '# NeedsReview\n\n- [ ] @1234567' }];
        } else body = [];
        break;
      case '/api/graphql': body = { data: { project: { item: { userPermissions: { updateMergeRequest: true } } } } }; break;
      case '/api/v4/projects/3/merge_requests/5':
        if (method === 'PUT') {
          const { title: updatedTitle, description: saved, reviewer_ids } = requestBody as { title: string; description: string; reviewer_ids?: number[] };
          assert.equal(reviewer_ids, undefined);
          title = updatedTitle;
          description = saved;
          updatedAt = '2026-01-01T00:01:00Z';
          updates++;
        }
        body = merge();
        break;
      default: assert.fail(`Unexpected GitLab request ${target.pathname}`);
    }
    return { status: 200, headers: [], body };
  });
  const personal = await reader.personal(false);
  assert.equal(personal.counts.reviews, 1);
  assert.deepEqual(personal.reviews[0].roles, ['Review requested']);
  const ref = { kind: 'merge_request', projectId: 3, iid: 5 } as const;
  const work = await reader.work(ref);
  assert.equal(work.branches?.draft, true);
  assert.deepEqual(work.reviewChecklist, [{ username: user.username, completed: false }]);
  const saved = await reader.saveWork(ref, { expectedUpdatedAt: work.updatedAt, draft: false,
    reviewChecklist: [{ username: user.username, completed: true }, { username: nativeReviewer.username, completed: false }] });
  assert.equal(updates, 1);
  assert.equal(saved.title, 'Backend update');
  assert.equal(saved.branches?.draft, false);
  assert.deepEqual(saved.reviewers, [nativeReviewer]);
  assert.equal(description, 'Summary\n\n# NeedsReview\n\n- [ ] @other\n- [x] @123456');
  assert.equal((await reader.personal(false)).counts.reviews, 0);
});
