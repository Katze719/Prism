import type { ReviewChecklistEntry } from './model.ts';

const username = '[a-z0-9_][a-z0-9_.-]{0,254}';
export const reviewUsername = new RegExp(`^${username}$`, 'i');
const task = new RegExp(`^( {0,3}[-*+][ \\t]+\\[)([ xX])(\\][ \\t]+@(${username})(?=[ \\t\\r\\n]|$))`, 'i');
const placeholder = /^ {0,3}[-*+][ \t]+\[ \][ \t]*$/;

function checklistLines(description: string) {
  const lines = description.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const tasks = new Map<number, ReviewChecklistEntry>();
  const placeholders: number[] = [];
  let heading: number | undefined;
  let inChecklist = false;
  let fence: string | undefined;
  let comment = false;
  for (const [index, raw] of lines.entries()) {
    const line = raw.replace(/\r?\n$/, '');
    if (comment) {
      if (line.includes('-->')) comment = false;
      continue;
    }
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (fence) {
      if (marker && marker[1].startsWith(fence) && !marker[2].trim()) fence = undefined;
      continue;
    }
    if (marker) { fence = marker[1]; continue; }
    const commentStart = line.indexOf('<!--');
    if (commentStart >= 0 && !line.includes('-->', commentStart + 4)) comment = true;
    const header = line.match(/^ {0,3}#{1,6}(?:[ \t]+(.*)|$)/);
    if (header) {
      inChecklist = /^needs[ \t]*review$/i.test((header[1] ?? '').replace(/[ \t]+#+[ \t]*$/, '').trim());
      if (inChecklist) heading ??= index;
      continue;
    }
    if (!inChecklist) continue;
    const entry = line.match(task);
    if (entry) tasks.set(index, { username: entry[4], completed: entry[2] !== ' ' });
    else if (placeholder.test(line)) placeholders.push(index);
  }
  return { lines, tasks, placeholders, heading, unterminated: Boolean(fence || comment) };
}

export function readReviewChecklist(description: string): ReviewChecklistEntry[] {
  const entries = new Map<string, ReviewChecklistEntry>();
  for (const entry of checklistLines(description).tasks.values()) {
    const key = entry.username.toLowerCase();
    const previous = entries.get(key);
    entries.set(key, previous?.completed === false ? previous : entry);
  }
  return [...entries.values()];
}

export function writeReviewChecklist(description: string, entries: ReviewChecklistEntry[]) {
  const { lines, tasks, placeholders, heading, unterminated } = checklistLines(description);
  const desired = new Map(entries.map(entry => [entry.username.toLowerCase(), entry]));
  if (desired.size) for (const index of placeholders) lines[index] = '';
  const pending = new Set([...tasks.values()].filter(entry => !entry.completed).map(entry => entry.username.toLowerCase()));
  const existing = new Set<string>();
  for (const [index, entry] of tasks) {
    const key = entry.username.toLowerCase();
    const replacement = desired.get(key);
    existing.add(key);
    if (!replacement) lines[index] = '';
    else if (pending.has(key) === replacement.completed && entry.completed !== replacement.completed) {
      lines[index] = lines[index].replace(task, (_, prefix, _mark, suffix) =>
        `${prefix}${replacement.completed ? 'x' : ' '}${suffix}`);
    }
  }
  const additions = [...desired].filter(([key]) => !existing.has(key)).map(([, entry]) =>
    `- [${entry.completed ? 'x' : ' '}] @${entry.username}`);
  if (!additions.length) return lines.join('');

  const eol = description.match(/\r?\n/)?.[0] ?? '\n';
  if (heading === undefined) {
    const block = ['# NeedsReview', '', ...additions].join(eol);
    if (!description) return block;
    if (unterminated) return block + eol + eol + description;
    const gap = /\r?\n[ \t]*\r?\n$/.test(description) ? '' : description.endsWith('\n') ? eol : eol + eol;
    return description + gap + block;
  }

  let insertAt = heading + 1;
  while (/^[ \t]*\r?\n$/.test(lines[insertAt] ?? '')) insertAt++;
  const gap = insertAt === heading + 1 && /needsreview/i.test(lines[heading]) ? eol : '';
  if (!lines[heading].endsWith('\n')) lines[heading] += eol;
  const next = lines.slice(insertAt).find(line => line !== '');
  const separator = next?.trim() && !task.test(next) ? eol : '';
  lines.splice(insertAt, 0, gap + additions.join(eol) + eol + separator);
  return lines.join('');
}
