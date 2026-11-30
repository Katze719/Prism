import type { Issue, Person } from './model.ts';
import { weekStart } from './metrics.ts';
import { hasLabel, milestoneTeam } from './workspace-tools.ts';

export type CapacityEntry = {
  team: string; username: string; allocation: number | null; factor: number | null; buffer: number; meetingHours: number;
};
export type TeamGroups = Record<string, string[]>;
export const capacitySheet = 'Teams_Resources_Allocation';
const dayMs = 86_400_000;
export const localDay = (value: Date) => {
  const part = (number: number) => String(number).padStart(2, '0');
  return `${value.getFullYear()}-${part(value.getMonth() + 1)}-${part(value.getDate())}`;
};

export async function readWorkspaceArchive(bytes: Uint8Array, include: (path: string) => boolean) {
  const { unzipSync } = await import('fflate');
  let size = 0;
  let count = 0;
  return unzipSync(bytes, { filter: entry => {
    const name = entry.name.replaceAll('\\', '/');
    if (name.startsWith('/') || name.split('/').includes('..')) throw new Error('The archive has an invalid file path.');
    if (!include(name)) return false;
    size += entry.originalSize;
    count++;
    if (count > 2500 || size > 60_000_000 || entry.originalSize > 16_000_000) throw new Error('The archive contains too much data.');
    return true;
  } });
}

function xml(xmlText: string) {
  if (/<!DOCTYPE|<!ENTITY/i.test(xmlText)) throw new Error('The workbook contains an unsupported XML declaration.');
  const document = new DOMParser().parseFromString(xmlText, 'application/xml');
  if (document.getElementsByTagName('parsererror').length) throw new Error('The workbook contains invalid XML.');
  return document;
}
const elements = (parent: Document | Element, tag: string) => [...parent.getElementsByTagNameNS('*', tag)];
const normalized = (value: string) => value.trim().replace(/\s+/g, ' ').toLowerCase();
const cellValue = (value: string) => {
  const text = value.trim().replace(',', '.');
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)%?$/.test(text)) return null;
  const numeric = Number(text.replace(/%$/, ''));
  return Number.isFinite(numeric) ? numeric / (text.endsWith('%') ? 100 : 1) : null;
};

export function capacityRows(cells: { row: number; column: string; value: string }[], usernames: string[]) {
  const header = cells.find(cell => normalized(cell.value) === 'team');
  if (!header) throw new Error('The Team column is missing from the allocation sheet.');
  const factorRow = cells.find(cell => normalized(cell.value).includes('estimate factor'))?.row ?? 6;
  const byAddress = new Map(cells.map(cell => [cell.column + cell.row, cell.value]));
  const known = new Set(usernames.map(name => name.toLowerCase()));
  const members = new Map<string, string>();
  const columns = new Set<string>();
  for (const cell of cells) {
    if (cell.row >= header.row || columns.has(cell.column) || cell.column === header.column) continue;
    const name = cell.value.trim().toLowerCase();
    if (known.has(name) || cell.row === 3 && cell.column.length >= header.column.length &&
      (cell.column.length > header.column.length || cell.column > header.column) && /^[a-z][a-z0-9_.-]{1,63}$/i.test(name)) {
      columns.add(cell.column);
      members.set(name, cell.column);
    }
  }
  return cells.filter(cell => cell.column === header.column && cell.row > header.row && cell.value.trim() &&
    cellValue(cell.value) === null && !['team', 'sum', 'total'].includes(normalized(cell.value))).flatMap(cell =>
    [...members].map(([username, column]) => ({
      team: cell.value.trim(), username, allocation: cellValue(byAddress.get(column + cell.row) ?? ''),
      factor: cellValue(byAddress.get(column + factorRow) ?? ''),
      meetingHours: cellValue(byAddress.get('C' + cell.row) ?? '') ?? 0, buffer: cellValue(byAddress.get('D' + cell.row) ?? '') ?? 0,
    })));
}

export async function readCapacity(file: File, usernames: string[]) {
  if (file.size > 15_000_000) throw new Error('Choose a workbook smaller than 15 MB.');
  const entries = await readWorkspaceArchive(new Uint8Array(await file.arrayBuffer()),
    path => /^xl\/(?:workbook\.xml|_rels\/workbook\.xml\.rels|sharedStrings\.xml|worksheets\/[^/]+\.xml)$/.test(path));
  const decoder = new TextDecoder();
  const text = (path: string) => {
    if (!entries[path]) throw new Error('The Excel workbook is missing a required file.');
    return decoder.decode(entries[path]);
  };
  const workbook = xml(text('xl/workbook.xml'));
  const sheet = elements(workbook, 'sheet').find(item => item.getAttribute('name') === capacitySheet);
  if (!sheet) throw new Error(`The workbook needs a ${capacitySheet} sheet.`);
  const id = [...sheet.attributes].find(attribute => attribute.localName === 'id')?.value;
  const target = elements(xml(text('xl/_rels/workbook.xml.rels')), 'Relationship').find(item => id && item.getAttribute('Id') === id)?.getAttribute('Target');
  const path = target?.startsWith('/') ? target.slice(1) : `xl/${target}`;
  const strings = entries['xl/sharedStrings.xml'] ? elements(xml(text('xl/sharedStrings.xml')), 'si')
    .map(item => elements(item, 't').map(node => node.textContent).join('')) : [];
  const cells = elements(xml(text(path)), 'c').flatMap(cell => {
    const address = /^(?<column>[A-Z]{1,3})(?<row>[1-9]\d*)$/.exec(cell.getAttribute('r') ?? '')?.groups;
    if (!address) return [];
    const type = cell.getAttribute('t');
    const raw = elements(cell, 'v')[0]?.textContent ?? '';
    const value = type === 's' ? strings[Number(raw)] : type === 'b' || type === 'e' ? undefined : type === 'inlineStr' ?
      elements(cell, 't').map(node => node.textContent).join('') : raw;
    return value ? [{ column: address.column, row: Number(address.row), value }] : [];
  });
  const rows = capacityRows(cells, usernames);
  if (!rows.length) throw new Error('No team allocations or usernames could be read from the workbook.');
  return rows;
}

export function totalProgress(issues: Issue[]) {
  let estimate = 0, spent = 0, done = 0, open = 0, unestimated = 0;
  for (const issue of issues) {
    const time = issue.time ?? { estimate: 0, spent: 0 };
    estimate += time.estimate;
    spent += time.spent;
    if (issue.state === 'opened') {
      open++;
      if (!time.estimate) unestimated++;
      done += Math.min(time.spent, time.estimate);
    } else done += time.estimate;
  }
  return { estimate, spent, open, closed: issues.length - open, unestimated, remaining: estimate - done,
    completion: estimate ? Math.round(100 * done / estimate) : null };
}

export function estimateFactor(issues: Issue[]) {
  const eligible = issues.filter(issue => issue.state === 'closed' && !hasLabel(issue, 'Duplicate') &&
    issue.milestone?.dueDate && issue.time?.estimate && issue.time.spent);
  const { estimate, spent } = totalProgress(eligible);
  return estimate ? spent / estimate : null;
}

export function teamProgress(issues: Issue[]) {
  const rows = new Map<string, { team: string; person: Person | null; issues: Issue[] }>();
  for (const issue of issues) {
    if (hasLabel(issue, 'Duplicate')) continue;
    const team = milestoneTeam(issue.milestone);
    for (const person of issue.assignees.length ? issue.assignees : [null]) {
      const key = `${team}:${person?.id ?? 0}`;
      const entry = rows.get(key) ?? { team, person, issues: [] };
      entry.issues.push(issue);
      rows.set(key, entry);
    }
  }
  return [...rows.values()].map(row => ({ ...row, ...totalProgress(row.issues), factor: estimateFactor(row.issues) }));
}

export function capacityForecast(issues: Issue[], username: string, team: string, rows: CapacityEntry[], today: string, allocationOverride?: number) {
  const data = rows.find(item => normalized(item.team) === normalized(team) && item.username === username.toLowerCase());
  const allocation = allocationOverride ?? data?.allocation ?? null;
  const availability = data && allocation !== null ? Math.max(0, allocation * .85 - data.meetingHours / 40) : 0;
  const remaining = totalProgress(issues).remaining;
  if (!data || data.factor === null || !availability || !remaining || issues.some(issue => issue.state === 'opened' && !issue.time?.estimate)) {
    return { allocation, availability, days: null, finish: null };
  }
  const days = remaining / 3600 * data.factor / 8 * (1 + data.buffer) / availability / (1 - 38 / 261) / (5 / 7);
  const start = issues.reduce((earliest, issue) => {
    const date = issue.milestone?.startDate;
    return date && (!earliest || date < earliest) ? date : earliest;
  }, '');
  const finish = new Date(Date.parse(`${start > today ? start : today}T00:00:00Z`) + Math.ceil(days) * dayMs);
  return { allocation, availability, days, finish: Number.isFinite(finish.getTime()) ? finish.toISOString().slice(0, 10) : null };
}

export function reportTrends(issues: Issue[], now: string) {
  const items = new Map(Array.from({ length: 104 }, (_, i) => {
    const week = weekStart(new Date(Date.parse(now) - (103 - i) * 7 * dayMs));
    return [week, { week, opened: 0, closed: 0, estimated: 0, spent: 0, reported: 0, completed: 0, backlog: 0 }];
  }));
  const firstWeek = items.keys().next().value!;
  let reported = 0, completed = 0;
  for (const issue of issues) {
    if (hasLabel(issue, 'Duplicate')) continue;
    const openedWeek = weekStart(issue.createdAt);
    if (openedWeek < firstWeek) reported++;
    const opened = items.get(openedWeek);
    if (opened) { opened.opened++; opened.estimated += issue.time?.estimate ?? 0; }
    if (issue.closedAt && issue.state === 'closed') {
      const closedWeek = weekStart(issue.closedAt);
      if (closedWeek < firstWeek) completed++;
      const closed = items.get(closedWeek);
      if (closed) { closed.closed++; closed.spent += issue.time?.spent ?? 0; }
    }
  }
  for (const item of items.values()) {
    reported += item.opened;
    completed += item.closed;
    item.reported = reported;
    item.completed = completed;
    item.backlog = Math.max(0, reported - completed);
  }
  return [...items.values()];
}
