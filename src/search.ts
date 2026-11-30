import type { SearchParent } from './model.ts';

export const plainSearchText = (text: string) => text.replace(/<!--[\s\S]*?-->/g, ' ').replace(/[\s\u0000]+/g, ' ').trim();
export const normalizeSearchText = (text: string) => plainSearchText(text).normalize('NFKD').replace(/\p{M}+/gu, '').toLowerCase();
export const searchTerms = (text: string) => [...new Set(normalizeSearchText(text).match(/[\p{L}\p{N}]+/gu) ?? [])];

export function searchReference(query: string): { parent: SearchParent; iid: number } | undefined {
  const reference = /^([#!])(\d+)$/.exec(query.trim());
  if (reference && Number.isSafeInteger(Number(reference[2]))) {
    return { parent: reference[1] === '#' ? 'issue' : 'merge_request', iid: Number(reference[2]) };
  }
}

export function similarTerm(term: string, word: string) {
  if (word.startsWith(term)) return true;
  if (term.length < 3 || Math.abs(term.length - word.length) > 1) return false;
  let index = 0;
  while (index < term.length && term[index] === word[index]) index++;
  const left = term.slice(index);
  const right = word.slice(index);
  if (term.length !== word.length) return left.length > right.length ? left.slice(1) === right : left === right.slice(1);
  return left.slice(1) === right.slice(1) || left[0] === right[1] && left[1] === right[0] && left.slice(2) === right.slice(2);
}

export function isFuzzyMatch(text: string, query: string) {
  return matchSearchTerms(searchTerms(text), searchTerms(query));
}

export const matchSearchTerms = (words: string[], terms: string[]) =>
  terms.every(term => words.some(word => similarTerm(term, word)));

export function searchSnippet(source: string, query: string) {
  const text = plainSearchText(source);
  if (text.length <= 210) return text;
  const terms = searchTerms(query);
  let start = 0;
  for (const word of text.matchAll(/[\p{L}\p{N}]+/gu)) {
    const normalized = normalizeSearchText(word[0]);
    if (terms.some(term => similarTerm(term, normalized))) {
      start = Math.max(0, word.index - 55);
      break;
    }
  }
  return (start ? '…' : '') + text.slice(start, start + 210) + (start + 210 < text.length ? '…' : '');
}
