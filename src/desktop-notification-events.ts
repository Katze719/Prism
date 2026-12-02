import type { Todo } from './model.ts';

export const desktopEvents = {
  assignments: 'Assigned to me',
  mentions: 'Mentioned or directly addressed',
  reviewRequests: 'Review requested',
  comments: 'Comments on discussions I follow',
  replies: 'Replies in my discussions',
  approvals: 'Approval requested',
  reviews: 'Review submitted or decided',
  pipelines: 'Pipeline failed',
  mergeConflicts: 'Merge blocked by conflicts',
  mergeTrain: 'Removed from merge train',
  accessRequests: 'Membership requested',
  other: 'Other GitLab to-dos',
} as const;

export type DesktopEvent = keyof typeof desktopEvents;
export const desktopEventKeys = Object.keys(desktopEvents) as DesktopEvent[];

const categories = new Map<string, DesktopEvent>([
  ['assigned', 'assignments'], ['mentioned', 'mentions'], ['directly_addressed', 'mentions'],
  ['review_requested', 'reviewRequests'], ['approval_required', 'approvals'], ['added_approver', 'approvals'],
  ['review_submitted', 'reviews'], ['review_approved', 'reviews'], ['review_changes_requested', 'reviews'],
  ['build_failed', 'pipelines'], ['unmergeable', 'mergeConflicts'], ['merge_train_removed', 'mergeTrain'],
  ['member_access_requested', 'accessRequests'],
  ['commented', 'comments'], ['comment_reply', 'replies'],
]);

export const desktopEvent = (action: string): DesktopEvent => categories.get(action) ?? 'other';
export type DesktopChoices = Partial<Record<DesktopEvent, number>>;

export function subscribedEvent(item: Todo, choices: DesktopChoices, viewerId: number) {
  if (item.action === 'issue_created') return;
  const primary = desktopEvent(item.action);
  const fallback = item.commentAction && desktopEvent(item.commentAction);
  const created = Date.parse(item.createdAt);
  for (const event of [primary, fallback]) {
    if (!event || item.author?.id === viewerId && ['assignments', 'reviewRequests', 'mentions', 'comments', 'replies'].includes(event)) continue;
    const since = choices[event];
    if (since !== undefined && created >= since) return event;
  }
}

export function newDesktopTodos(items: Todo[], choices: DesktopChoices, seen: Readonly<Record<string, number>>, viewerId: number, key: (item: Todo) => string | number = item => item.id) {
  const fresh = new Map<string | number, Todo>();
  for (const item of items) {
    const id = key(item);
    if (seen[id] === undefined && seen[item.id] === undefined && subscribedEvent(item, choices, viewerId)) {
      fresh.set(id, item);
    }
  }
  return [...fresh.values()].sort((a, b) => a.id - b.id);
}
