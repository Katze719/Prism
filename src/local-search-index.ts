import type { SearchKind, SearchParent } from './model.ts';
import { matchSearchTerms, normalizeSearchText, searchReference, searchTerms, similarTerm } from './search.ts';

export type IndexedDocument = {
  parent: SearchParent; iid: number; kind: SearchKind; noteId: number | null; thread?: string;
  title: string; content: string; terms: string[]; updated: string;
};

export type SearchCandidate = { projectId: number; doc: IndexedDocument; rank: number };
export type SearchQuery = { projects: number[]; query: string; kind?: SearchKind; offset: number; pageSize: number };
export type Candidates = { items: SearchCandidate[]; hasMore: boolean };
export type WorkerRequest = { type: 'replace'; project: number; docs: IndexedDocument[] } |
  { type: 'notes'; project: number; parent: SearchParent; iid: number; notes: IndexedDocument[] } |
  { type: 'find'; id: number; query: SearchQuery };

class ProjectWords {
  private readonly words = new Map<string, Set<IndexedDocument>>();
  private readonly lengths = new Map<number, Set<string>>();
  private readonly references = new Map<string, IndexedDocument>();
  private readonly notes = new Map<string, IndexedDocument[]>();
  private dictionary?: string[];

  constructor(docs: IndexedDocument[]) {
    for (const doc of docs) {
      const key = `${doc.parent}:${doc.iid}`;
      if (doc.noteId === null) this.references.set(key, doc);
      else {
        const notes = this.notes.get(key);
        if (notes) notes.push(doc);
        else this.notes.set(key, [doc]);
      }
      this.add(doc);
    }
  }

  replaceNotes(parent: SearchParent, iid: number, notes: IndexedDocument[]) {
    const key = `${parent}:${iid}`;
    for (const previous of this.notes.get(key) ?? []) for (const term of previous.terms) {
      const postings = this.words.get(term);
      postings?.delete(previous);
      if (postings?.size === 0) {
        this.words.delete(term);
        this.lengths.get(term.length)?.delete(term);
        this.dictionary = undefined;
      }
    }
    if (notes.length) this.notes.set(key, notes);
    else this.notes.delete(key);
    for (const doc of notes) this.add(doc);
  }

  private add(doc: IndexedDocument) {
    for (const term of doc.terms) {
      let postings = this.words.get(term);
      if (!postings) {
        postings = new Set();
        this.words.set(term, postings);
        const group = this.lengths.get(term.length) ?? new Set<string>();
        group.add(term);
        this.lengths.set(term.length, group);
        this.dictionary = undefined;
      }
      postings.add(doc);
    }
  }

  reference(parent: SearchParent, iid: number) { return this.references.get(`${parent}:${iid}`); }

  terms(terms: string[]) {
    const matches = terms.map(term => this.term(term)).sort((a, b) => a.size - b.size);
    return matches.length ? [...matches[0]].filter(doc => matches.every(set => set.has(doc))) : [];
  }

  private term(term: string) {
    const dictionary = this.dictionary ??= [...this.words.keys()].sort();
    const docs = new Set<IndexedDocument>();
    const add = (word: string) => {
      for (const doc of this.words.get(word) ?? []) docs.add(doc);
    };
    let first = 0;
    let last = dictionary.length;
    while (first < last) {
      const middle = Math.floor((first + last) / 2);
      if (dictionary[middle] < term) first = middle + 1;
      else last = middle;
    }
    for (let index = first; dictionary[index]?.startsWith(term); index++) add(dictionary[index]);
    if (term.length >= 3) {
      for (let length = term.length - 1; length <= term.length + 1; length++) {
        for (const word of this.lengths.get(length) ?? []) {
          if (!word.startsWith(term) && similarTerm(term, word)) add(word);
        }
      }
    }
    return docs;
  }
}

export class SearchCatalog {
  private readonly projects = new Map<number, ProjectWords>();

  replace(project: number, docs: IndexedDocument[]) {
    if (docs.length) this.projects.set(project, new ProjectWords(docs));
    else this.projects.delete(project);
  }

  replaceNotes(project: number, parent: SearchParent, iid: number, notes: IndexedDocument[]) {
    this.projects.get(project)?.replaceNotes(parent, iid, notes);
  }

  find({ projects, query, kind, offset, pageSize }: SearchQuery): Candidates {
    const reference = searchReference(query);
    const terms = searchTerms(query);
    const phrase = normalizeSearchText(query);
    const candidates: SearchCandidate[] = [];
    for (const projectId of projects) {
      const index = this.projects.get(projectId);
      if (!index) continue;
      const docs = reference ? [index.reference(reference.parent, reference.iid)] : index.terms(terms);
      for (const doc of docs) {
        if (!doc || kind && kind !== doc.kind) continue;
        const rank = doc.title.includes(phrase) ? 3 : doc.content.includes(phrase) ? 2 :
          matchSearchTerms(searchTerms(doc.title), terms) ? 1 : 0;
        candidates.push({ projectId, doc, rank });
      }
    }
    candidates.sort((a, b) => b.rank - a.rank || b.doc.updated.localeCompare(a.doc.updated) ||
      a.projectId - b.projectId || a.doc.iid - b.doc.iid || (a.doc.noteId ?? 0) - (b.doc.noteId ?? 0));
    return { items: candidates.slice(offset, offset + pageSize), hasMore: candidates.length > offset + pageSize };
  }
}
