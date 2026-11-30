import { SearchCatalog, type WorkerRequest } from './local-search-index.ts';

const catalog = new SearchCatalog();

self.addEventListener('message', ({ data }: MessageEvent<WorkerRequest>) => {
  if (data.type === 'replace') catalog.replace(data.project, data.docs);
  else self.postMessage({ id: data.id, result: catalog.find(data.query) });
});
