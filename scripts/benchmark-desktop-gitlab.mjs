import { createServer, request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { parseEnv } from 'node:util';
import { gunzipSync } from 'node:zlib';

const fixture = await readFile(new URL('../.env.gitlab-test.local', import.meta.url), 'utf8').then(parseEnv, () => ({}));
const base = new URL(process.env.PRISM_BENCH_GITLAB_URL ?? 'http://127.0.0.1:' + (fixture.GITLAB_TEST_PORT ?? '8929'));
const local = ['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname);
const token = process.env.PRISM_BENCH_GITLAB_TOKEN ?? (local ? fixture.PRISM_TEST_DESKTOP_TOKEN : undefined);
const trials = Number(process.env.PRISM_BENCH_RUNS ?? 5);
const baseline = process.env.PRISM_BENCH_BASELINE;
const requestedQuery = process.env.PRISM_BENCH_QUERY ?? 'audit';
if (!token || base.username || base.password || base.search || base.hash || (base.protocol !== 'https:' && !(local && base.protocol === 'http:'))) {
  throw new Error('Provide a GitLab benchmark URL and read token, or start the local GitLab fixture.');
}
if (!Number.isInteger(trials) || trials < 1 || trials > 100) throw new Error('Choose 1 to 100 benchmark runs.');
const pathRoot = base.pathname.replace(/\/$/, '');
const request = base.protocol === 'https:' ? httpsRequest : httpRequest;
const upstreamRead = async route => {
  const reply = await fetch(new URL(pathRoot + route, base), {
    headers: { 'private-token': token }, redirect: 'error', signal: AbortSignal.timeout(10000),
  });
  if (!reply.ok) throw new Error('The GitLab fixture returned HTTP ' + reply.status + ' while preparing the benchmark.');
  return reply.json();
};

const [version, groups] = await Promise.all([
  upstreamRead('/api/v4/version'), upstreamRead('/api/v4/groups?all_available=false&min_access_level=10'),
]);
const groupId = Number(process.env.PRISM_BENCH_GITLAB_GROUP ?? groups[0]?.id);
if (!Number.isSafeInteger(groupId) || groupId <= 0) throw new Error('Provide an accessible benchmark group.');
const roots = [['current', new URL('../src/standalone.ts', import.meta.url)]];
if (baseline) roots.unshift(['baseline', pathToFileURL(resolve(baseline, 'src/standalone.ts'))]);
const readers = await Promise.all(roots.map(async ([name, url]) => [name, (await import(url)).DirectReader]));
const profiles = [['local', 0, Infinity], ['wan', 150, 1024 * 1024], ['slow', 400, 128 * 1024]];
const selected = process.env.PRISM_BENCH_PROFILES?.split(',') ?? profiles.map(([name]) => name);
const selectedCases = process.env.PRISM_BENCH_CASES?.split(',');

function firstUseful(start, count) {
  return new Promise((resolve, reject) => {
    void start(value => { if (count(value) > 0) resolve(count(value)); }).then(value => resolve(count(value)), reject);
  });
}

const cases = {
  management: {
    run: client => firstUseful(publish => client.managementIssues(groupId, { state: 'opened' }, 1, publish), value => value.items.length),
  },
  search: {
    run: client => firstUseful(publish => client.search(requestedQuery, undefined, 1, { publish }), value => value.items.length),
  },
  assigned: { run: client => client.personalIssues({ page: 1 }).then(value => value.items.length) },
};

async function measure(Reader, run, latency, bytesPerSecond, compressed) {
  const observed = { requests: 0, bytes: 0, throttled: 0 };
  let availableAt = 0;
  const proxy = createServer(async (downstream, reply) => {
    if (downstream.method !== 'GET' || !downstream.url?.startsWith(pathRoot + '/api/v4/')) {
      reply.writeHead(405).end();
      return;
    }
    const target = new URL(downstream.url, base);
    if (target.origin !== base.origin) { reply.writeHead(403).end(); return; }
    observed.requests++;
    if (latency) await sleep(latency / 2);
    if (reply.destroyed) return;
    const upstream = request(target, {
      headers: { 'private-token': token, 'accept-encoding': compressed ? 'gzip' : 'identity' },
      timeout: 20000,
    }, async response => {
      try {
        if (response.statusCode === 429) observed.throttled++;
        if (latency) await sleep(latency / 2);
        if (reply.destroyed) return response.destroy();
        reply.writeHead(response.statusCode, response.headers);
        for await (const chunk of response) {
          for (let offset = 0; offset < chunk.length; offset += 4096) {
            if (reply.destroyed) return;
            const part = chunk.subarray(offset, offset + 4096);
            if (bytesPerSecond !== Infinity) {
              const now = performance.now();
              availableAt = Math.max(now, availableAt) + 1000 * part.length / bytesPerSecond;
              await sleep(Math.ceil(availableAt - now));
            }
            if (!reply.write(part)) await Promise.race([once(reply, 'drain'), once(reply, 'close')]);
            observed.bytes += part.length;
          }
        }
        reply.end();
      } catch { reply.destroy(); }
    });
    upstream.on('error', () => reply.destroy());
    upstream.on('timeout', () => upstream.destroy());
    reply.on('close', () => upstream.destroy());
    upstream.end();
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  const origin = 'http://127.0.0.1:' + proxy.address().port;
  const controller = new AbortController();
  const client = new Reader({ gitlabUrl: new URL(pathRoot + '/', base).href, persisted: false, writable: false, generation: 1 },
    async (command, { url, method }) => {
      const target = new URL(url);
      if (command !== 'prism_direct_request' || method !== 'GET' || target.origin !== base.origin) throw new Error('Expected a read on the benchmark host.');
      const response = await new Promise((resolve, reject) => {
        const request = httpRequest(origin + target.pathname + target.search, {
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(25000)]),
        }, async incoming => {
          try {
            const chunks = [];
            for await (const chunk of incoming) chunks.push(chunk);
            const packed = Buffer.concat(chunks);
            const bytes = incoming.headers['content-encoding'] === 'gzip' ? gunzipSync(packed) : packed;
            resolve({ status: incoming.statusCode, headers: Object.entries(incoming.headers).map(([key, value]) => [key, String(value)]),
              body: incoming.statusCode < 300 && bytes.length ? JSON.parse(bytes.toString()) : null });
          } catch (error) { reject(error); }
        });
        request.on('error', reject);
        request.end();
      });
      return response;
    });
  const started = performance.now();
  try { const rows = await run(client); return { ms: Math.round(performance.now() - started), rows, ...observed }; }
  catch (error) { return { status: error.status ?? 'transport', ...observed }; }
  finally { client.stop(); controller.abort(); proxy.closeAllConnections(); proxy.close(); }
}

const percentile = (sorted, rate) => sorted[Math.ceil(sorted.length * rate) - 1];
console.log(JSON.stringify({ gitlab: version.version, groupId, runsPerCase: trials }));
for (const [profile, latency, bytesPerSecond] of profiles) {
  if (!selected.includes(profile)) continue;
  for (const [scenario, { run }] of Object.entries(cases)) {
    if (selectedCases && !selectedCases.includes(scenario)) continue;
    const samples = new Map(readers.map(([name]) => [name, []]));
    for (let trial = 0; trial < trials; trial++) {
      for (const [name, Reader] of readers) {
        const result = await measure(Reader, run, latency, bytesPerSecond, name !== 'baseline');
        samples.get(name).push(result);
      }
    }
    for (const [name, data] of samples) {
      const timings = data.filter(value => value.ms !== undefined).sort((a, b) => a.ms - b.ms);
      console.log(JSON.stringify({
        name, scenario, profile, p50: percentile(timings, 0.5), p95: percentile(timings, 0.95),
        errors: data.filter(value => value.status !== undefined),
      }));
    }
  }
}
