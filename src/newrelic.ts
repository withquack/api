/**
 * New Relic's NerdGraph, read with the key of a user with the Read only role: each machine's processor, memory, disk
 * and network over the last 24 hours, in ten-minute steps, from what its infrastructure agent sends.
 *
 * Docs: https://docs.newrelic.com/docs/apis/nerdgraph/examples/nerdgraph-nrql-tutorial/
 */

const endpoints = {
  us: 'https://api.newrelic.com/graphql',
  eu: 'https://api.eu.newrelic.com/graphql',
};

export type Region = keyof typeof endpoints;

/** Each point of the day is ten minutes' average, as design's plan for Service Status has it. */
export const step = 600;
const steps = 144;

/**
 * One machine's last 24 hours: the average of each step, oldest first, null where the agent sent nothing. Processor,
 * memory and disk in percent, the disk's being how busy it was; network in bytes a second.
 */
export type Load = {
  /** When the first step starts, in seconds. */
  from: number;
  step: number;
  cpu: (number | null)[];
  memory: (number | null)[];
  disk: (number | null)[];
  received: (number | null)[];
  sent: (number | null)[];
};

type Row = { beginTimeSeconds: number; facet: string | string[] } & Record<string, unknown>;

const query = `query ($account: Int!, $system: Nrql!, $network: Nrql!) {
  actor {
    account(id: $account) {
      system: nrql(query: $system) { results }
      network: nrql(query: $network) { results }
    }
  }
}`;

export function newrelic(
  key: string,
  region: Region,
  account: number | undefined,
  fetch: typeof globalThis.fetch = globalThis.fetch,
) {
  async function ask<T>(graphql: string, variables: Record<string, unknown> = {}): Promise<T> {
    const response = await fetch(endpoints[region], {
      method: 'POST',
      headers: { 'api-key': key, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ query: graphql, variables }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`New Relic: ${response.status}`);
    const body = (await response.json()) as { data?: T; errors?: { message: string }[] };
    if (body.errors?.length || !body.data) {
      throw new Error(`New Relic: ${body.errors?.map((error) => error.message).join('; ') || 'no data'}`);
    }
    return body.data;
  }

  /** The account to read, found from the key when it reaches only one. */
  async function accountId(): Promise<number> {
    if (account) return account;
    const data = await ask<{ actor: { accounts: { id: number; name: string }[] } }>('{ actor { accounts { id name } } }');
    const accounts = data.actor.accounts;
    if (accounts.length !== 1) {
      const found = accounts.map((each) => `${each.id} (${each.name})`).join(', ') || 'none';
      throw new Error(`New Relic: the key reaches ${accounts.length} accounts, so NEW_RELIC_ACCOUNT_ID has to name one: ${found}`);
    }
    account = accounts[0]!.id;
    return account;
  }

  return {
    /** Every machine's last 24 hours, by hostname. */
    async load(now = Date.now()): Promise<Map<string, Load>> {
      // Whole steps only, ending a minute ago, so the last one has every sample the agents sent in it.
      const until = Math.floor((now / 1000 - 60) / step) * step;
      const from = until - steps * step;
      const window = `SINCE ${from * 1000} UNTIL ${until * 1000} TIMESERIES ${step / 60} minutes LIMIT 100`;
      const data = await ask<{ actor: { account: { system: { results: Row[] }; network: { results: Row[] } } } }>(
        query,
        {
          account: await accountId(),
          system: `SELECT average(cpuPercent) AS cpu, average(memoryUsedPercent) AS memory, average(diskUtilizationPercent) AS disk FROM SystemSample FACET hostname ${window}`,
          network: `SELECT average(receiveBytesPerSecond) AS received, average(transmitBytesPerSecond) AS sent FROM NetworkSample FACET hostname, interfaceName ${window}`,
        },
      );
      return loads(data.actor.account.system.results, data.actor.account.network.results, from);
    },
  };
}

export type NewRelic = ReturnType<typeof newrelic>;

/**
 * Rows from the two queries, one per machine (and network interface) and step, as each machine's series.
 *
 * A machine's network is that of its busiest interface over the day, which is the one to the internet: Docker's
 * bridges and Tailscale's interface carry traffic that also crosses it, so adding them up would count it twice.
 */
export function loads(system: Row[], network: Row[], from: number): Map<string, Load> {
  const machines = new Map<string, Load>();
  const empty = () => Array.from({ length: steps }, (): number | null => null);
  const machine = (host: string) => {
    let load = machines.get(host);
    if (!load) {
      load = { from, step, cpu: empty(), memory: empty(), disk: empty(), received: empty(), sent: empty() };
      machines.set(host, load);
    }
    return load;
  };
  const at = (row: Row) => Math.floor((row.beginTimeSeconds - from) / step);
  const value = (row: Row, field: string, places: number) => {
    const raw = row[field];
    if (typeof raw !== 'number' || !Number.isFinite(raw)) return null;
    const scale = 10 ** places;
    return Math.round(raw * scale) / scale;
  };
  const inRange = (index: number) => index >= 0 && index < steps;

  for (const row of system) {
    const index = at(row);
    if (!inRange(index)) continue;
    const load = machine(hostOf(row));
    load.cpu[index] = value(row, 'cpu', 1);
    load.memory[index] = value(row, 'memory', 1);
    load.disk[index] = value(row, 'disk', 1);
  }

  const interfaces = new Map<string, Map<string, { total: number; rows: Row[] }>>();
  for (const row of network) {
    const host = hostOf(row);
    const name = Array.isArray(row.facet) ? (row.facet[1] ?? '') : String(row.interfaceName ?? '');
    const byName = interfaces.get(host) ?? new Map<string, { total: number; rows: Row[] }>();
    interfaces.set(host, byName);
    const one = byName.get(name) ?? { total: 0, rows: [] };
    byName.set(name, one);
    one.total += (value(row, 'received', 0) ?? 0) + (value(row, 'sent', 0) ?? 0);
    one.rows.push(row);
  }
  for (const [host, byName] of interfaces) {
    const busiest = [...byName.values()].reduce((a, b) => (b.total > a.total ? b : a));
    const load = machine(host);
    for (const row of busiest.rows) {
      const index = at(row);
      if (!inRange(index)) continue;
      load.received[index] = value(row, 'received', 0);
      load.sent[index] = value(row, 'sent', 0);
    }
  }

  return machines;
}

function hostOf(row: Row): string {
  const host = Array.isArray(row.facet) ? row.facet[0] : row.facet;
  return String(host ?? row.hostname ?? '').toLowerCase();
}
