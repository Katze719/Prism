import type { Todo } from './model.ts';

export const desktopEvents = {
  assignments: 'Assigned to me',
  mentions: 'Mentioned or directly addressed',
  reviewRequests: 'Review requested',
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
]);

export const desktopEvent = (action: string): DesktopEvent => categories.get(action) ?? 'other';
export type DesktopChoices = Partial<Record<DesktopEvent, number>>;

export function newDesktopTodos(items: Todo[], choices: DesktopChoices, seen: Readonly<Record<number, number>>, viewerId: number) {
  const fresh = new Map<number, Todo>();
  for (const item of items) {
    const since = choices[desktopEvent(item.action)];
    if (since !== undefined && Date.parse(item.createdAt) >= since && seen[item.id] === undefined &&
        !(item.author?.id === viewerId && ['assigned', 'review_requested', 'mentioned', 'directly_addressed'].includes(item.action))) {
      fresh.set(item.id, item);
    }
  }
  return [...fresh.values()].sort((a, b) => a.id - b.id);
}
