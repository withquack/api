import assert from 'node:assert/strict';
import { once } from 'node:events';
import { get, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { brotliDecompressSync } from 'node:zlib';
import { app } from '../src/app.ts';
import { hetrixtools, labelOf } from '../src/hetrixtools.ts';
import { loads, newrelic, step } from '../src/newrelic.ts';
import type { ServiceStatus } from '../src/status.ts';

const day = 24 * 60 * 60;
const now = Math.floor(Date.now() / 1000);

/** HetrixTools and New Relic as their docs say they answer, with addresses that must never reach a page. */
function upstream() {
  const calls: string[] = [];
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const page = (current: number, next: number | null) => ({
    total: 4,
    total_filtered: 4,
    returned: 2,
    pagination: { current, last: 2, previous: current > 1 ? current - 1 : null, next },
  });
  const monitor = (id: string, name: string, target: string | null, extra: object = {}) => ({
    id,
    name,
    type: 'service',
    target,
    resolve_address: '203.0.113.7',
    resolve_address_info: { ASN: 'AS24940', ISP: 'Hetzner', City: 'Helsinki', Region: 'Uusimaa', Country: 'FI' },
    uptime_status: 'up',
    monitor_status: 'active',
    last_status_change: now - 3 * day,
    uptime: '99.9876',
    ...extra,
  });

  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    calls.push(`${init?.method ?? 'GET'} ${url.host}${url.pathname}${url.search}`);

    if (url.host === 'api.hetrixtools.com') {
      assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer hetrix-key');
      const path = url.pathname.replace('/v3', '');
      const pageNumber = Number(url.searchParams.get('page'));
      if (path === '/status-pages') {
        return json({
          status_pages: [
            { id: 'b'.repeat(32), name: 'Blacklists', type: 'blacklist', monitors: [] },
            {
              id: 'e8b1f3172d6e054d8bf49a3e03ed5358',
              name: 'QuackHost Service Status',
              type: 'uptime',
              monitors: ['teal', 'wings', 'sftp', 'vault', 'landing'],
              announcement_type: 'warning',
              announcement_title: 'greylag is restarting',
              announcement_body: 'Back in five minutes.',
              announcement_affected: ['sftp'],
            },
          ],
          meta: { pagination: { current: 1, last: 1, previous: null, next: null } },
        });
      }
      if (path === '/uptime-monitors') {
        // Two pages, to be sure every page is read. teal is checked as it is today, by a heartbeat named after it;
        // greylag, a game node to come, by its two ports at its address.
        return pageNumber === 1
          ? json({
              monitors: [
                monitor('teal', 'teal', null, { type: 'heartbeat' }),
                monitor('wings', 'Wings', 'greylag.quack.host', { port: 8080 }),
                monitor('hidden', 'Not on the page', '198.51.100.9'),
              ],
              meta: page(1, 2),
            })
          : json({
              monitors: [
                monitor('sftp', 'SFTP', 'Greylag.quack.host', { port: 2022, uptime_status: 'down', monitor_status: 'maint' }),
                monitor('vault', 'vault.quack.host', 'https://vault.quack.host/', { type: 'website' }),
                monitor('landing', 'quack.host', 'https://quack.host', { type: 'website', uptime_status: 'down' }),
              ],
              meta: page(2, null),
            });
      }
      const report = /^\/uptime-monitors\/(\w+)\/report$/.exec(path);
      if (report) {
        assert.equal(url.searchParams.get('days'), '30');
        return json({
          timezone: 'UTC+00:00',
          data: {
            '2026-12-02': { uptime: { percentage: 100, downtimes: 0 }, response_time: { frankfurt: 21.6, warsaw: 30.2, new_york: 0 } },
            '2026-12-01': { uptime: { percentage: 99.3056, downtimes: 1 }, response_time: { frankfurt: 22.4 } },
          },
          summary: { uptime: { percentage: 99.9769, downtimes: 1 } },
          history: { '2026-12': { uptime: { percentage: 99.9 } }, '2026-11': { uptime: { percentage: 100 } } },
        });
      }
      const downtimes = /^\/uptime-monitors\/(\w+)\/downtimes$/.exec(path);
      if (downtimes) {
        assert.ok(Number(url.searchParams.get('start_after')) <= now - 30 * day + 5);
        if (downtimes[1] !== 'wings') return new Response(null, { status: 204 });
        return json({
          downtimes: [
            { id: 'd1', start: now - 2 * day, end: now - 2 * day + 600, maintenance: false },
            { id: 'd2', start: now - 60, end: 0, maintenance: true },
          ],
          meta: { pagination: { current: 1, last: 1, previous: null, next: null } },
        });
      }
    }

    if (url.host === 'api.newrelic.com') {
      assert.equal(new Headers(init?.headers).get('api-key'), 'relic-key');
      const { query, variables } = JSON.parse(String(init?.body));
      assert.equal(variables.account, 1234567);
      assert.match(variables.system, /FROM SystemSample FACET hostname SINCE \d+ UNTIL \d+ TIMESERIES 10 minutes/);
      assert.match(variables.systemHour, /FROM SystemSample FACET hostname SINCE \d+ UNTIL \d+ TIMESERIES 10 minutes/);
      const from = Number(/SINCE (\d+)/.exec(variables.system)![1]) / 1000;
      return json({
        data: {
          actor: {
            account: {
              system: {
                results: [
                  { beginTimeSeconds: from, endTimeSeconds: from + step, facet: 'greylag', hostname: 'greylag', cpu: 12.345, memory: 1_020_000_000.4, memoryTotal: 4_000_000_000 },
                  { beginTimeSeconds: from + 143 * step, endTimeSeconds: from + 144 * step, facet: 'greylag', hostname: 'greylag', cpu: 50, memory: 1_100_000_000, memoryTotal: 8_000_000_000 },
                  { beginTimeSeconds: from, endTimeSeconds: from + step, facet: 'teal', hostname: 'teal', cpu: 2, memory: 30 },
                  { beginTimeSeconds: from, endTimeSeconds: from + step, facet: 'owners-laptop', hostname: 'owners-laptop', cpu: 5, memory: 5 },
                ],
              },
              network: {
                results: [
                  { beginTimeSeconds: from, facet: ['greylag', 'enp5s0'], received: 125000.4, sent: 250000 },
                  { beginTimeSeconds: from, facet: ['greylag', 'pelican0'], received: 1000, sent: 1000 },
                  { beginTimeSeconds: from, facet: ['greylag', 'tailscale0'], received: 20, sent: 20 },
                ],
              },
              // As New Relic answers: the day's newest step is empty, and the last hour has it.
              systemHour: {
                results: [{ beginTimeSeconds: from + 143 * step, facet: 'greylag', hostname: 'greylag', cpu: null, memory: null, memoryTotal: null }],
              },
              networkHour: { results: [] },
              // Two disks, added up; the hour fills the day's empty newest step.
              storage: {
                results: [
                  { beginTimeSeconds: from, facet: ['greylag', '/dev/sda2'], diskRead: 3, diskWrite: 30.6 },
                  { beginTimeSeconds: from, facet: ['greylag', '/dev/sdb'], diskRead: 2, diskWrite: 4 },
                  { beginTimeSeconds: from + 143 * step, facet: ['greylag', '/dev/sda2'], diskRead: null, diskWrite: null },
                ],
              },
              storageHour: {
                results: [{ beginTimeSeconds: from + 143 * step, facet: ['greylag', '/dev/sda2'], diskRead: 7, diskWrite: 70 }],
              },
            },
          },
        },
      });
    }

    throw new Error(`unexpected call: ${url}`);
  };

  return { fetch, calls };
}

async function started() {
  const { fetch, calls } = upstream();
  const lines: string[] = [];
  const service = app({
    hetrixtools: hetrixtools('hetrix-key', fetch),
    newrelic: newrelic('relic-key', 'us', 1234567, fetch),
    origins: ['https://status.quack.host'],
    pause: 0,
    log: (line) => lines.push(line),
  });
  service.server.listen(0, '127.0.0.1');
  await once(service.server, 'listening');
  const base = `http://127.0.0.1:${(service.server.address() as AddressInfo).port}`;
  return { service, base, calls, lines };
}

/** Waits until every part has been fetched once. */
async function figures(base: string): Promise<ServiceStatus> {
  for (let tries = 0; tries < 200; tries++) {
    const response = await fetch(`${base}/service-status`);
    if (response.ok) {
      const status = (await response.json()) as ServiceStatus;
      if (status.updated.state && status.updated.history && status.updated.load) return status;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('the figures never arrived');
}

test('the name in an address of ours', () => {
  assert.equal(labelOf('teal.quack.host'), 'teal');
  assert.equal(labelOf('Teal.Quack.Host.'), 'teal');
  assert.equal(labelOf('teal.quack.host:2022'), 'teal');
  assert.equal(labelOf('https://vault.quack.host/'), 'vault');
  assert.equal(labelOf('https://quack.host'), null);
  assert.equal(labelOf('203.0.113.7'), null);
  assert.equal(labelOf('teal.example.com'), null);
  assert.equal(labelOf(null), null);
});

test('a machine’s network is its busiest interface, and its steps start where the window does', () => {
  const from = 1_000_000 * step;
  const machines = loads(
    [
      { beginTimeSeconds: from + step, facet: 'teal', cpu: 1.26, memory: 2, memoryTotal: 4096 },
      { beginTimeSeconds: from, facet: 'teal', cpu: 1, memory: 1, memoryTotal: 2048 },
    ],
    [
      { beginTimeSeconds: from, facet: ['teal', 'docker0'], received: 10, sent: 10 },
      { beginTimeSeconds: from, facet: ['teal', 'eth0'], received: 100, sent: 50 },
      { beginTimeSeconds: from + step, facet: ['teal', 'eth0'], received: null, sent: 70.6 },
      { beginTimeSeconds: from + 144 * step, facet: ['teal', 'eth0'], received: 999, sent: 999 },
    ],
    [],
    from,
  );
  const teal = machines.get('teal')!;
  assert.equal(teal.cpu.length, 144);
  assert.deepEqual(teal.cpu.slice(0, 3), [1, 1.3, null]);
  assert.equal(teal.memoryTotal, 4096, 'the newest step’s total, though an older row comes after it');
  assert.deepEqual(teal.received.slice(0, 3), [100, null, null]);
  assert.deepEqual(teal.sent.slice(0, 3), [50, 71, null]);
  assert.equal(teal.received[143], null, 'a step past the window is dropped');
});

test('a step the day and the hour both have counts once toward the busiest interface', () => {
  const from = 1_000_000 * step;
  const machines = loads(
    [],
    [
      { beginTimeSeconds: from, facet: ['teal', 'eth0'], received: 150, sent: 0 },
      { beginTimeSeconds: from + 143 * step, facet: ['teal', 'docker0'], received: 100, sent: 0 },
      { beginTimeSeconds: from + 143 * step, facet: ['teal', 'docker0'], received: 100, sent: 0 },
    ],
    [],
    from,
  );
  assert.equal(machines.get('teal')!.received[0], 150, 'eth0, at 150, outweighs docker0’s 100 counted once');
});

test('answers with every check on the status page, grouped by machine, with each machine’s load', async (t) => {
  const { service, base, calls, lines } = await started();
  t.after(() => service.stop());
  service.start();
  const status = await figures(base);

  assert.deepEqual(lines, []);
  assert.deepEqual(status.notice, {
    kind: 'warning',
    title: 'greylag is restarting',
    body: 'Back in five minutes.',
    affects: ['greylag'],
  });
  assert.deepEqual(
    status.machines.map((machine) => [machine.name, machine.state, machine.checks.map((check) => check.name)]),
    [
      ['teal', 'up', ['teal']],
      ['greylag', 'maintenance', ['Wings', 'SFTP']],
      ['vault.quack.host', 'up', ['vault.quack.host']],
      ['quack.host', 'down', ['quack.host']],
    ],
  );

  const [teal, greylag, vault, landing] = status.machines;
  assert.equal(teal!.load!.cpu[0], 2, 'teal’s check is named after it');
  const wings = greylag!.checks[0]!;
  assert.equal(wings.uptime, 99.9769);
  assert.equal(wings.since, new Date((now - 3 * day) * 1000).toISOString().replace('.000', ''));
  assert.deepEqual(wings.days, [
    { date: '2026-12-01', uptime: 99.3056, outages: 1, response: { frankfurt: 22 } },
    { date: '2026-12-02', uptime: 100, outages: 0, response: { frankfurt: 22, warsaw: 30 } },
  ]);
  assert.deepEqual(
    wings.outages.map((outage) => [outage.end === null, outage.maintenance]),
    [
      [true, true],
      [false, false],
    ],
    'newest first, and an outage still going has no end',
  );
  assert.deepEqual(greylag!.checks[1]!.outages, [], 'a 204 from HetrixTools is no outages');

  const load = greylag!.load!;
  assert.equal(load.step, 600);
  assert.equal(load.cpu[0], 12.3);
  assert.equal(load.cpu[143], 50);
  assert.equal(load.diskRead[143], 7, 'the hour fills the day’s empty newest step');
  assert.equal(load.diskRead[0], 5, 'every disk of a machine, added up');
  assert.equal(load.diskWrite[0], 35, 'disk in whole bytes a second');
  assert.equal(load.memory[0], 1_020_000_000, 'memory in whole bytes');
  assert.equal(load.memoryTotal, 8_000_000_000, 'the newest step’s total, even though the hour says nothing');
  assert.equal(load.received[0], 125000);
  assert.equal(load.sent[0], 250000);
  assert.equal(vault!.load, null, 'vault.quack.host is a site, and New Relic has no machine called vault');
  assert.equal(landing!.load, null);

  // Both pages of checks were read, and New Relic was asked once.
  assert.ok(calls.some((call) => call.includes('/uptime-monitors?per_page=200&page=2')));
  assert.equal(calls.filter((call) => call.startsWith('POST api.newrelic.com')).length, 1);
});

test('never hands on an address, a target, a city or a check not on the status page', async (t) => {
  const { service, base } = await started();
  t.after(() => service.stop());
  service.start();
  await figures(base);
  const body = await (await fetch(`${base}/service-status`)).text();
  for (const secret of ['203.0.113.7', '198.51.100.9', 'Helsinki', 'Hetzner', 'quack.host:', 'greylag.quack.host', 'https://', 'Not on the page', 'owners-laptop', 'enp5s0']) {
    assert.ok(!body.includes(secret), `the answer contains ${secret}`);
  }
});

test('speaks HTTP as a browser on status.quack.host needs', async (t) => {
  const { service, base } = await started();
  t.after(() => service.stop());

  assert.equal((await fetch(`${base}/up`)).status, 503, 'not up before it has figures');
  const early = await fetch(`${base}/service-status`);
  assert.equal(early.status, 503);
  assert.equal(early.headers.get('access-control-allow-origin'), 'https://status.quack.host');

  service.start();
  await figures(base);
  assert.equal((await fetch(`${base}/up`)).status, 200);

  // Read with node:http, as fetch would undo the compression before the test could see it.
  const raw = await new Promise<IncomingMessage>((resolve) =>
    get(`${base}/service-status`, { headers: { 'accept-encoding': 'gzip, deflate, br' } }, resolve),
  );
  const chunks: Buffer[] = [];
  for await (const chunk of raw) chunks.push(chunk as Buffer);
  assert.equal(raw.statusCode, 200);
  assert.equal(raw.headers['content-encoding'], 'br');
  assert.equal(raw.headers['access-control-allow-origin'], 'https://status.quack.host');
  assert.equal(raw.headers['content-type'], 'application/json; charset=utf-8');
  const etag = raw.headers.etag!;
  const decoded = JSON.parse(brotliDecompressSync(Buffer.concat(chunks)).toString()) as ServiceStatus;
  assert.equal(decoded.machines.length, 4);

  const again = await fetch(`${base}/service-status`, { headers: { 'if-none-match': etag } });
  assert.equal(again.status, 304);

  // Service Status is status.quack.host, so its pages may read the figures; any other site's may not, quack.host's included.
  const asking = (origin: string) =>
    new Promise<IncomingMessage>((resolve) => get(`${base}/service-status`, { headers: { origin } }, resolve));
  const status = await asking('https://status.quack.host');
  status.resume();
  assert.equal(status.headers['access-control-allow-origin'], 'https://status.quack.host');
  assert.match(String(status.headers.vary), /\borigin\b/);
  for (const origin of ['https://quack.host', 'https://example.com']) {
    const other = await asking(origin);
    other.resume();
    assert.equal(other.headers['access-control-allow-origin'], 'https://status.quack.host');
  }

  assert.equal((await fetch(`${base}/service-status`, { method: 'POST' })).status, 405);
  assert.equal((await fetch(`${base}/`)).status, 404);
});

test('keeps the last good figures when a part fails, and says when they are from', async (t) => {
  const { fetch: working } = upstream();
  let broken = false;
  const flaky: typeof globalThis.fetch = (input, init) =>
    broken ? Promise.resolve(new Response('{"status":"too_many_requests"}', { status: 429, headers: { 'ratelimit-reset-user': String(now + 60) } })) : working(input, init);
  const lines: string[] = [];
  const service = app({
    hetrixtools: hetrixtools('hetrix-key', flaky),
    newrelic: newrelic('relic-key', 'us', 1234567, flaky),
    origins: ['https://status.quack.host'],
    pause: 0,
    every: { state: 20, history: 20, load: 20 },
    log: (line) => lines.push(line),
  });
  service.server.listen(0, '127.0.0.1');
  await once(service.server, 'listening');
  t.after(() => service.stop());
  const base = `http://127.0.0.1:${(service.server.address() as AddressInfo).port}`;

  const failures = async (count: number) => {
    while (lines.length < count) await new Promise((resolve) => setTimeout(resolve, 10));
    return (await (await fetch(`${base}/service-status`)).json()) as ServiceStatus;
  };

  service.start();
  await figures(base);
  broken = true;
  const first = await failures(3);
  const later = await failures(12);

  assert.deepEqual(later, first, 'failed rounds change nothing');
  assert.equal(first.machines.length, 4);
  assert.ok(first.machines[0]!.load, 'teal keeps its load while New Relic refuses');
  assert.ok(first.updated.state && first.updated.history && first.updated.load);
  assert.ok(lines.some((line) => /^state: HetrixTools \/\S+: 429, rate limited until \d{4}-/.test(line)), lines.join('\n'));
  assert.ok(lines.some((line) => line === 'load: New Relic: 429'), lines.join('\n'));
});

test('asks for status.quack.host to be built again once its machines have held, and only when they change', async (t) => {
  const { fetch: working } = upstream();
  // While `dropped` is set, quack.host's check is off the status page, as when it is taken off in HetrixTools.
  let dropped = false;
  const changing: typeof globalThis.fetch = async (input, init) => {
    const response = await working(input, init);
    if (!dropped || !String(input).includes('/status-pages')) return response;
    const body = await response.json();
    for (const page of body.status_pages) page.monitors = page.monitors.filter((id: string) => id !== 'landing');
    return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
  };
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  // Cloudflare refuses the first time, as when it is down. Each call takes as long as three rounds of states, and the
  // states go on meanwhile, as they would while Cloudflare answers.
  let refusals = 1;
  const lines: string[] = [];
  const service = app({
    hetrixtools: hetrixtools('hetrix-key', changing),
    newrelic: newrelic('relic-key', 'us', 1234567, changing),
    origins: ['https://status.quack.host'],
    pause: 0,
    every: { state: 20, history: 60_000, load: 60_000 },
    settle: 200,
    rebuild: async () => {
      await wait(60);
      if (refusals-- > 0) throw new Error('Cloudflare Pages: 500');
    },
    log: (line) => lines.push(line),
  });
  t.after(() => service.stop());
  const builds = () => lines.filter((line) => line.startsWith('asked for status.quack.host'));
  const until = async (done: () => boolean) => {
    for (let tries = 0; tries < 300 && !done(); tries++) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(done(), lines.join('\n'));
  };

  service.start();
  await until(() => builds().length === 1);
  assert.equal(lines[0], 'rebuild: Cloudflare Pages: 500', 'a refused build is asked for again');
  assert.equal(builds()[0], 'asked for status.quack.host to be built again, with teal, greylag, vault.quack.host, quack.host');

  await wait(400);
  assert.equal(builds().length, 1, 'the same machines build nothing');

  dropped = true;
  await until(() => builds().length === 2);
  assert.equal(builds()[1], 'asked for status.quack.host to be built again, with teal, greylag, vault.quack.host');

  // Back for a moment, then gone again: shorter than `settle`, so nothing is built.
  dropped = false;
  await wait(40);
  dropped = true;
  await wait(400);
  assert.equal(builds().length, 2, lines.join('\n'));
});
