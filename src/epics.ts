import type { Epic, EpicMetadata, Issue } from './model.ts';

export const epicMarker = 'prism-epic-v1';
const markerLine = /^<!-- prism-epic-v1 start=(none|\d{4}-\d{2}-\d{2}) -->(?:\r?\n|$)/;

export function epicDescription(description: string, startDate: string | null) {
  const marker = `<!-- ${epicMarker} start=${startDate ?? 'none'} -->`;
  return description ? `${marker}\n\n${description}` : marker;
}

export function epicMetadata(description: string | null | undefined): EpicMetadata | undefined {
  const start = description?.match(markerLine)?.[1];
  if (!start) return;
  if (start === 'none') return { startDate: null };
  const time = Date.parse(start);
  if (Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === start) return { startDate: start };
}

export function visibleEpicDescription(description: string) {
  return epicMetadata(description) ? description.replace(markerLine, '').replace(/^\r?\n/, '') : description;
}

export function summarizeEpic(issue: Issue, members: Issue[]): Epic {
  const { projectId, iid, project, title, url, state, dueDate } = issue;
  return { projectId, iid, project, title, url, state, dueDate, startDate: issue.epic?.startDate ?? null,
    total: members.length, closed: members.filter(member => member.state === 'closed').length };
}
