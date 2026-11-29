import type { ActivityWeek, Issue, Milestone, Person, Workload } from './model.ts';
import { isOverdue } from './model.ts';

export function weekStart(value: string | Date): string {
  const date = new Date(value);
  date.setUTCDate(date.getUTCDate() - (date.getUTCDay() + 6) % 7);
  return date.toISOString().slice(0, 10);
}

export function recentWeeks(): ActivityWeek[] {
  return Array.from({ length: 8 }, (_, index) => {
    const date = new Date();
    date.setUTCDate(date.getUTCDate() - (7 - index) * 7);
    return { week: weekStart(date), opened: 0, closed: 0 };
  });
}

export function summarize(issues: Issue[], milestones: Milestone[]) {
  const workload = new Map<number, Workload>();
  const activity = recentWeeks();
  const recent = new Map(activity.map(item => [item.week, item]));
  const durations: number[] = [];
  const counts = { open: 0, overdue: 0, unassigned: 0, closed: 0 };

  for (const issue of issues) {
    const open = issue.state === 'opened';
    const overdue = isOverdue(issue);
    const openedWeek = recent.get(weekStart(issue.createdAt));
    if (openedWeek) openedWeek.opened++;
    if (issue.closedAt && !open) {
      const closedWeek = recent.get(weekStart(issue.closedAt));
      if (closedWeek) {
        closedWeek.closed++;
        durations.push((Date.parse(issue.closedAt) - Date.parse(issue.createdAt)) / 86_400_000);
      }
    }
    if (open) {
      counts.open++;
      if (overdue) counts.overdue++;
      if (!issue.assignees.length) counts.unassigned++;
      const owners: (Person | null)[] = issue.assignees.length ? issue.assignees : [null];
      for (const person of owners) {
        const id = person?.id ?? 0;
        const row = workload.get(id) ?? { person, open: 0, overdue: 0 };
        row.open++;
        if (overdue) row.overdue++;
        workload.set(id, row);
      }
    } else counts.closed++;
  }
  durations.sort((a, b) => a - b);
  const middle = Math.floor(durations.length / 2);
  return {
    workload: [...workload.values()].sort((a, b) => b.open - a.open || (a.person?.name ?? '').localeCompare(b.person?.name ?? '')),
    activity,
    medianDays: !durations.length ? null : durations.length % 2 ? durations[middle] : (durations[middle - 1] + durations[middle]) / 2,
    counts,
    milestones,
  };
}
