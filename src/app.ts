/**
 * Fetches the figures on a schedule and answers with the last good ones. Never per visitor: an outage is when most
 * people look, and the two APIs would refuse us just then.
 *
 * - Each check's state, and the status page's notice, every minute.
 * - Each check's report and outages every ten minutes, one call at a time.
 * - Each machine's load every ten minutes.
 *
 * status.quack.host draws a row for each machine when it is built, so the page holds still when the figures arrive.
 * When the machines' names change, the API asks Cloudflare Pages to build it again.
 */
import { createHash } from 'node:crypto';
import { createServer, type ServerResponse } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import { HetrixToolsError, type HetrixTools } from './hetrixtools.ts';
import type { NewRelic } from './newrelic.ts';
import { build, type Figures, type ServiceStatus } from './status.ts';

export type Options = {
  hetrixtools: HetrixTools;
  /** HetrixTools' ID for the status page; needed only when the account has more than one. */
  statusPage?: string;
  newrelic: NewRelic;
  /** The sites whose pages may read the figures: status.quack.host, which is Service Status. */
  origins: string[];
  /**
   * Asks for status.quack.host to be built again, so its rows are the machines the figures fill. Called once the
   * first figures are in, and again whenever the machines' names change, each time once the names have held for
   * `settle`. Without it, the page is built only when its repository changes.
   */
  rebuild?: () => Promise<void>;
  /** How long the machines' names must hold before `rebuild` is called, in milliseconds: two rounds of states. */
  settle?: number;
  /** How often each part is fetched, in milliseconds. */
  every?: { state: number; history: number; load: number };
  /**
   * The pause between two calls to HetrixTools in one round, in milliseconds. HetrixTools allows our account 20 calls a
   * minute, and the states take 2 of them; at 5 seconds, a round of reports for its 15 checks at most takes 12.
   */
  pause?: number;
  log?: (line: string) => void;
};

type Answer = { body: Buffer; br: Buffer; gzip: Buffer; etag: string };

const minute = 60_000;

export function app(options: Options) {
  const { hetrixtools, newrelic, origins } = options;
  const every = options.every ?? { state: minute, history: 10 * minute, load: 10 * minute };
  const pause = options.pause ?? 5000;
  const log = options.log ?? ((line: string) => console.log(line));
  const now = () => Math.floor(Date.now() / 1000);

  const figures: Figures = { state: null, history: new Map(), load: null };
  let answer: Answer | null = null;
  const publish = () => {
    const status = build(figures);
    answer = encode(status);
    if (ready()) watchRows(status.machines.map((machine) => machine.name));
  };
  // New Relic's hosts say which checks are on a machine, so the first answer waits for New Relic's first, or its
  // failure: otherwise a page could see teal for a moment without its load.
  let loadTried = false;
  const ready = () => (figures.state && loadTried ? answer : null);

  const stopping = new AbortController();
  const timers = new Set<NodeJS.Timeout>();

  // The machines status.quack.host was last built with, by name in order, and the ones waiting to be, if any. A
  // list that changes again before it has held for `settle` waits again, so a moment's difference builds nothing.
  const settle = options.settle ?? 2 * minute;
  let built: string | null = null;
  let waiting: { rows: string; timer: NodeJS.Timeout } | null = null;

  function watchRows(names: string[]) {
    const { rebuild } = options;
    if (!rebuild || stopping.signal.aborted) return;
    const rows = JSON.stringify(names);
    if (waiting && waiting.rows === rows) return;
    if (waiting) {
      clearTimeout(waiting.timer);
      timers.delete(waiting.timer);
      waiting = null;
    }
    if (rows === built) return;
    const timer = setTimeout(async () => {
      timers.delete(timer);
      waiting = null;
      // Figures that came while the last call was out found nothing built yet, and waited too.
      if (rows === built) return;
      try {
        await rebuild();
        built = rows;
        log(`asked for status.quack.host to be built again, with ${names.join(', ')}`);
      } catch (error) {
        // Asked again with the next figures, within a minute and `settle`.
        log(`rebuild: ${error instanceof Error ? error.message : String(error)}`);
      }
    }, settle);
    timers.add(timer);
    waiting = { rows, timer };
  }

  /** Runs a task now and then every `ms` from when it last started, logging what goes wrong. */
  function repeat(name: string, ms: number, task: () => Promise<void>) {
    const run = async () => {
      if (stopping.signal.aborted) return;
      const started = Date.now();
      try {
        await task();
      } catch (error) {
        if (stopping.signal.aborted) return;
        log(`${name}: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (stopping.signal.aborted) return;
      const timer = setTimeout(() => {
        timers.delete(timer);
        void run();
      }, Math.max(0, ms - (Date.now() - started)));
      timers.add(timer);
    };
    void run();
  }

  async function refreshState() {
    const [page, checks] = await Promise.all([hetrixtools.statusPage(options.statusPage), hetrixtools.checks()]);
    const byId = new Map(checks.map((check) => [check.id, check]));
    const shown = page.checks.flatMap((id) => byId.get(id) ?? []);
    figures.state = { at: now(), checks: shown, notice: page.notice };
    for (const id of figures.history.keys()) if (!shown.some((check) => check.id === id)) figures.history.delete(id);
    publish();
  }

  async function refreshHistory() {
    const since = now() - 30 * 24 * 60 * 60;
    try {
      for (const check of figures.state?.checks ?? []) {
        try {
          const report = await hetrixtools.report(check.id);
          await sleep(pause, undefined, { signal: stopping.signal });
          const outages = await hetrixtools.outages(check.id, since);
          figures.history.set(check.id, { at: now(), report, outages });
        } catch (error) {
          // Rate limited: every call after this one would be refused too, so the rest wait for the next round.
          if (error instanceof HetrixToolsError && error.status === 429) throw error;
          if (stopping.signal.aborted) throw error;
          log(`history of ${check.name}: ${error instanceof Error ? error.message : String(error)}`);
        }
        await sleep(pause, undefined, { signal: stopping.signal });
      }
    } finally {
      publish();
    }
  }

  async function refreshLoad() {
    try {
      figures.load = { at: now(), machines: await newrelic.load() };
    } finally {
      loadTried = true;
      publish();
    }
  }

  const server = createServer((request, response) => {
    response.setHeader('x-content-type-options', 'nosniff');
    const path = new URL(request.url ?? '/', 'http://api').pathname;

    if (request.method !== 'GET' && request.method !== 'HEAD') {
      plain(response, 405, 'only GET and HEAD\n', { allow: 'GET, HEAD' });
    } else if (path === '/up') {
      // Fly's check, and what a blue-green deploy waits for: a new version takes requests once it has figures.
      plain(response, ready() ? 200 : 503, ready() ? 'up\n' : 'no figures yet\n');
    } else if (path === '/service-status') {
      serve(request.headers, response, ready(), origins);
    } else {
      plain(response, 404, 'not found\n');
    }
  });

  return {
    server,
    /** Starts fetching. The reports wait for the first states, which say which checks there are. */
    start() {
      let historyStarted = false;
      repeat('state', every.state, async () => {
        await refreshState();
        if (!historyStarted) {
          historyStarted = true;
          repeat('history', every.history, refreshHistory);
        }
      });
      repeat('load', every.load, refreshLoad);
    },
    stop() {
      stopping.abort();
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      server.close();
    },
  };
}

function serve(
  headers: Record<string, string | string[] | undefined>,
  response: ServerResponse,
  answer: Answer | null,
  origins: string[],
) {
  // A page on one of our sites is told its own site may read the figures; anyone else is told the first, and the
  // browser keeps the figures from them.
  const asking = String(headers.origin ?? '');
  const origin = origins.includes(asking) ? asking : (origins[0] ?? '');
  const common = { 'access-control-allow-origin': origin, 'cache-control': 'no-cache', vary: 'origin, accept-encoding' };
  if (!answer) {
    plain(response, 503, 'no figures yet\n', { ...common, 'retry-after': '60' });
    return;
  }
  const json = { ...common, 'content-type': 'application/json; charset=utf-8', etag: answer.etag };
  if (String(headers['if-none-match'] ?? '').includes(answer.etag)) {
    response.writeHead(304, json).end();
    return;
  }
  const accepts = encodings(String(headers['accept-encoding'] ?? ''));
  const [encoding, body] = accepts.has('br')
    ? ['br', answer.br]
    : accepts.has('gzip')
      ? ['gzip', answer.gzip]
      : [null, answer.body];
  response
    .writeHead(200, { ...json, ...(encoding && { 'content-encoding': encoding }), 'content-length': body.length })
    .end(body);
}

/** The encodings an Accept-Encoding header takes, leaving out any it refuses with q=0. */
function encodings(header: string): Set<string> {
  const names = new Set<string>();
  for (const part of header.split(',')) {
    const [name = '', ...params] = part.split(';').map((piece) => piece.trim().toLowerCase());
    const q = params.find((param) => param.startsWith('q='));
    if (name && !(q && Number(q.slice(2)) === 0)) names.add(name);
  }
  return names;
}

function plain(response: ServerResponse, status: number, text: string, headers: Record<string, string> = {}) {
  response
    .writeHead(status, { ...headers, 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
    .end(text);
}

/** Encoded once per fetch rather than once per request. */
function encode(status: ServiceStatus): Answer {
  const body = Buffer.from(JSON.stringify(status));
  return {
    body,
    br: brotliCompressSync(body),
    gzip: gzipSync(body, { level: 9 }),
    etag: `W/"${createHash('sha256').update(body).digest('base64url').slice(0, 22)}"`,
  };
}
