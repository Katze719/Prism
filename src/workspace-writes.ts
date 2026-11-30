import { GitLabError, HttpError, type GitLabReader } from './gitlab.ts';
import type { IssueDraft, IssueChange, IssueChangeResult, ChangeField } from './workspace-tools.ts';
import { gitlabDuration, hasLabel } from './workspace-tools.ts';
import type { Issue, IssueRef } from './model.ts';

const message = (error: unknown) => error instanceof HttpError ? error.message : 'GitLab did not confirm the change. Reload before trying again.';

async function subscription(client: GitLabReader, ref: IssueRef, value: boolean | undefined) {
  if (value === undefined) return;
  if ((await client.issueRecord(ref)).subscribed === value) return;
  try { await client.setIssueSubscription(ref, value); }
  catch (error) {
    if (!(error instanceof GitLabError) || ![304, 400, 409].includes(error.status) ||
      (await client.issueRecord(ref)).subscribed !== value) throw error;
  }
}

export async function changeIssue(client: GitLabReader, ref: IssueRef, patch: IssueChange, viewerId: number): Promise<IssueChangeResult> {
  const result: IssueChangeResult = { ref, applied: [], errors: [] };
  const record = await client.issueRecord(ref);
  result.issue = record.issue;
  if (Date.parse(record.issue.updatedAt) !== Date.parse(patch.expectedUpdatedAt)) {
    result.errors.push({ message: 'This issue changed in GitLab. Review the latest values before saving.' });
    return result;
  }

  const attempt = async (field: ChangeField, action: () => Promise<void>) => {
    try { await action(); result.applied.push(field); }
    catch (error) { result.errors.push({ field, message: message(error) }); }
  };
  const plan = patch.assigneeId !== undefined || patch.milestoneId !== undefined || patch.completed;
  const permission = plan ? await client.workPermissions(await client.workDetail({ ...ref, kind: 'issue' })) : undefined;
  const requirePlan = () => {
    if (!permission?.editable || !permission.canPlan) throw new HttpError(403, 'Your GitLab role cannot edit this issue metadata.');
  };
  let desiredSubscription = record.subscribed;
  if (patch.assigneeId !== undefined) await attempt('assignee', async () => {
    requirePlan();
    const assigneeId = patch.assigneeId!;
    const ids = assigneeId === null ? [] : [assigneeId];
    if (record.issue.assignees.length === ids.length && record.issue.assignees.every(person => ids.includes(person.id))) return;
    if (assigneeId !== null && !(await client.assignees(ref.projectId)).some(person => person.id === assigneeId)) {
      throw new HttpError(422, 'Choose an assignee with access to this project.');
    }
    const changed = await client.updateIssue(ref, { assignee_ids: ids });
    if (changed.assignees.length !== ids.length || !changed.assignees.every(person => ids.includes(person.id))) {
      throw new HttpError(422, 'GitLab did not set this assignee.');
    }
    if (assigneeId === viewerId && !record.issue.assignees.some(person => person.id === viewerId)) desiredSubscription = true;
  });
  if (patch.milestoneId !== undefined) await attempt('milestone', async () => {
    requirePlan();
    const milestoneId = patch.milestoneId!;
    if ((record.issue.milestone?.id ?? null) === milestoneId) return;
    if (milestoneId !== null && !(await client.milestones(ref.projectId)).some(item => item.id === milestoneId)) {
      throw new HttpError(422, 'Choose a milestone available in this project.');
    }
    const changed = await client.updateIssue(ref, { milestone_id: milestoneId ?? 0 });
    if ((changed.milestone?.id ?? null) !== milestoneId) throw new HttpError(422, 'GitLab did not set this milestone.');
  });
  if (patch.completed) await attempt('completed', async () => {
    requirePlan();
    if (record.issue.state !== 'closed') throw new HttpError(422, 'Close the issue before marking follow-up complete.');
    if (!hasLabel(record.issue, 'Completed')) await client.updateIssue(ref, { add_labels: 'Completed' });
  });
  if (patch.estimate !== undefined) await attempt('estimate', async () => {
    const estimate = patch.estimate!;
    const existing = await client.issueTime(ref);
    if (existing.estimate === estimate) return;
    const result = estimate ? await client.setIssueTime(ref, 'time_estimate', gitlabDuration(estimate)) :
      await client.setIssueTime(ref, 'reset_time_estimate');
    if (result.estimate !== estimate) throw new HttpError(409, 'GitLab returned a different estimate. Review the issue.');
  });
  if (patch.spent !== undefined) await attempt('spent', async () => {
    const spent = patch.spent!;
    const existing = await client.issueTime(ref);
    if (existing.spent === spent) return;
    if (existing.spent !== patch.expectedSpent) throw new HttpError(409, 'Time was logged after this selection. Review the new total.');
    const correction = spent - existing.spent;
    try {
      const confirmed = await client.setIssueTime(ref, 'add_spent_time', gitlabDuration(correction));
      if (confirmed.spent !== spent) throw new HttpError(409, 'GitLab returned a different spent total. Review the time entries.');
    } catch (error) {
      // A successful POST can lose its response. Re-read the total before allowing a retry.
      if ((await client.issueTime(ref)).spent !== spent) throw error;
    }
  });
  if (desiredSubscription !== undefined && result.applied.length) await attempt('subscription', () => subscription(client, ref, desiredSubscription));
  try { result.issue = await client.issue(ref); }
  catch (error) { result.errors.push({ message: message(error) }); }
  return result;
}

export async function createDraftIssue(client: GitLabReader, draft: IssueDraft, viewerId: number, recoverOnly: boolean):
Promise<{ issue: Issue; warning?: string }> {
  const marker = `prism-draft-${draft.id}`;
  let issue = await client.findDraftIssue(draft.projectId, marker);
  if (!issue && recoverOnly) throw new HttpError(409, 'GitLab has not confirmed this creation. Check for the issue before starting a new submission.');
  if (!issue) {
    if (draft.startDate && draft.dueDate && draft.startDate > draft.dueDate) {
      throw new HttpError(422, 'The due date must be on or after the start date.');
    }
    if (draft.assigneeIds?.length) {
      const available = new Set((await client.assignees(draft.projectId)).map(person => person.id));
      if (draft.assigneeIds.some(id => !available.has(id))) throw new HttpError(422, 'Choose assignees from this project.');
    }
    if (draft.milestoneId && !(await client.milestones(draft.projectId)).some(item => item.id === draft.milestoneId)) {
      throw new HttpError(422, 'Choose a milestone available in this project.');
    }
    if (draft.labels?.length) {
      const available = new Set((await client.workOptions(draft.projectId)).labels.map(item => item.name));
      if (draft.labels.some(label => label.includes(',') || !available.has(label))) {
        throw new HttpError(422, 'Choose labels available in this project.');
      }
    }
    issue = await client.createIssue({ ...draft, description: draft.description + `\n\n<!-- ${marker} -->` });
  }
  try { await subscription(client, issue, issue.assignees.some(person => person.id === viewerId)); }
  catch { return { issue, warning: 'The issue was saved. Review its notification subscription in GitLab.' }; }
  return { issue };
}
