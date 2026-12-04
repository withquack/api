/**
 * New Relic's NerdGraph, read with the key of quack-api, a basic user in the User group (the free plan has no Read only
 * role): each machine's processor, memory, disk and network over the last 24 hours, in ten-minute steps, from what its
 * infrastructure agent sends.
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
 * One machine's last 24 hours: the average of each step, oldest first, null where the agent sent nothing. Processor
 * in percent; memory in bytes, as QuackPlane shows it; disk and network in bytes a second.
 */
export type Load = {
  /** When the first step starts, in seconds. */
  from: number;
  step: number;
  cpu: (number | null)[];
  /** In use, in bytes. */
  memory: (number | null)[];
  /** How much the machine has, in bytes, as of the newest step that says; null if none does. */
  memoryTotal: number | null;
  /** Read from its disks, in bytes a second. */
  diskRead: (number | null)[];
  /** Written to its disks, in bytes a second. */
  diskWrite: (number | null)[];
  received: (number | null)[];
  sent: (number | null)[];
};

type Row = { beginTimeSeconds: number; facet: string | string[] } & Record<string, unknown>;

type Results = { results: Row[] };

/**
 * Asked for a whole day, New Relic leaves the newest step empty for some minutes after it ends; asked for the last
 * hour, it has it. So the last hour is asked for again, in the same request, and fills in what the day lacks.
 */
const query = `query ($account: Int!, $system: Nrql!, $network: Nrql!, $storage: Nrql!, $systemHour: Nrql!, $networkHour: Nrql!, $storageHour: Nrql!) {
  actor {
    account(id: $account) {
      system: nrql(query: $system) { results }
      network: nrql(query: $network) { results }
      storage: nrql(query: $storage) { results }
      systemHour: nrql(query: $systemHour) { results }
      networkHour: nrql(query: $networkHour) { results }
      storageHour: nrql(query: $storageHour) { results }
    }
  }
}`;

export function newrelic(key: string, region: Region, account: number, fetch: typeof globalThis.fetch = globalThis.fetch) {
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

  return {
    /** Every machine's last 24 hours, by hostname. */
    async load(now = Date.now()): Promise<Map<string, Load>> {
      // Whole steps only, ending a minute ago, so the last one has every sample the agents sent in it.
      const until = Math.floor((now / 1000 - 60) / step) * step;
      const from = until - steps * step;
      const since = (start: number) => `SINCE ${start * 1000} UNTIL ${until * 1000} TIMESERIES ${step / 60} minutes LIMIT 100`;
      const system = `SELECT average(cpuPercent) AS cpu, average(memoryUsedBytes) AS memory, average(memoryTotalBytes) AS memoryTotal FROM SystemSample FACET hostname`;
      const network = `SELECT average(receiveBytesPerSecond) AS received, average(transmitBytesPerSecond) AS sent FROM NetworkSample FACET hostname, interfaceName`;
      // SystemSample counts a disk's reads and writes, not their bytes; StorageSample has the bytes, for each disk.
      const storage = `SELECT average(readBytesPerSecond) AS diskRead, average(writeBytesPerSecond) AS diskWrite FROM StorageSample FACET hostname, device`;
      const hour = until - 60 * 60;
      const data = await ask<{
        actor: {
          account: {
            system: Results;
            network: Results;
            storage: Results;
            systemHour: Results;
            networkHour: Results;
            storageHour: Results;
          };
        };
      }>(query, {
        account,
        system: `${system} ${since(from)}`,
        network: `${network} ${since(from)}`,
        systemHour: `${system} ${since(hour)}`,
        networkHour: `${network} ${since(hour)}`,
        storage: `${storage} ${since(from)}`,
        storageHour: `${storage} ${since(hour)}`,
      });
      const answer = data.actor.account;
      return loads(
        [...answer.system.results, ...answer.systemHour.results],
        [...answer.network.results, ...answer.networkHour.results],
        [...answer.storage.results, ...answer.storageHour.results],
        from,
      );
    },
  };
}

export type NewRelic = ReturnType<typeof newrelic>;

/**
 * Rows from the queries, one per machine (and network interface or disk) and step, as each machine's series. A step
 * that comes twice takes the later figure when it has one, so the hour's rows fill the day's empty steps.
 *
 * A machine's network is that of its busiest interface over the day, which is the one to the internet: Docker's
 * bridges and Tailscale's interface carry traffic that also crosses it, so adding them up would count it twice. Its
 * disk is all of its disks added up: each is a device of its own, so nothing is counted twice.
 */
export function loads(system: Row[], network: Row[], storage: Row[], from: number): Map<string, Load> {
  const machines = new Map<string, Load>();
  const empty = () => Array.from({ length: steps }, (): number | null => null);
  const machine = (host: string) => {
    let load = machines.get(host);
    if (!load) {
      load = { from, step, cpu: empty(), memory: empty(), memoryTotal: null, diskRead: empty(), diskWrite: empty(), received: empty(), sent: empty() };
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
  /** The step each machine's memoryTotal is from, so the newest one wins whatever order the rows come in. */
  const totalAt = new Map<Load, number>();

  for (const row of system) {
    const index = at(row);
    if (!inRange(index)) continue;
    const load = machine(hostOf(row));
    load.cpu[index] = value(row, 'cpu', 1) ?? load.cpu[index] ?? null;
    load.memory[index] = value(row, 'memory', 0) ?? load.memory[index] ?? null;
    const total = value(row, 'memoryTotal', 0);
    if (total !== null && index >= (totalAt.get(load) ?? -1)) {
      load.memoryTotal = total;
      totalAt.set(load, index);
    }
  }

  const interfaces = new Map<string, Map<string, { total: number; rows: Row[]; counted: Set<number> }>>();
  for (const row of network) {
    const host = hostOf(row);
    const name = Array.isArray(row.facet) ? (row.facet[1] ?? '') : String(row.interfaceName ?? '');
    const byName = interfaces.get(host) ?? new Map<string, { total: number; rows: Row[]; counted: Set<number> }>();
    interfaces.set(host, byName);
    const one = byName.get(name) ?? { total: 0, rows: [], counted: new Set<number>() };
    byName.set(name, one);
    // A step the day and the hour both have counts once toward the total, or a burst in the last hour on a bridge
    // could outweigh the interface to the internet.
    if (!one.counted.has(at(row))) {
      one.counted.add(at(row));
      one.total += (value(row, 'received', 0) ?? 0) + (value(row, 'sent', 0) ?? 0);
    }
    one.rows.push(row);
  }
  for (const [host, byName] of interfaces) {
    const busiest = [...byName.values()].reduce((a, b) => (b.total > a.total ? b : a));
    const load = machine(host);
    for (const row of busiest.rows) {
      const index = at(row);
      if (!inRange(index)) continue;
      load.received[index] = value(row, 'received', 0) ?? load.received[index] ?? null;
      load.sent[index] = value(row, 'sent', 0) ?? load.sent[index] ?? null;
    }
  }

  const disks = new Map<string, Map<string, { read: (number | null)[]; write: (number | null)[] }>>();
  for (const row of storage) {
    const index = at(row);
    if (!inRange(index)) continue;
    const host = hostOf(row);
    const name = Array.isArray(row.facet) ? (row.facet[1] ?? '') : String(row.device ?? '');
    const byName = disks.get(host) ?? new Map<string, { read: (number | null)[]; write: (number | null)[] }>();
    disks.set(host, byName);
    const disk = byName.get(name) ?? { read: empty(), write: empty() };
    byName.set(name, disk);
    disk.read[index] = value(row, 'diskRead', 0) ?? disk.read[index] ?? null;
    disk.write[index] = value(row, 'diskWrite', 0) ?? disk.write[index] ?? null;
  }
  const sum = (series: (number | null)[][], index: number) => {
    const known = series.map((values) => values[index]).filter((value): value is number => value !== null);
    return known.length ? known.reduce((total, value) => total + value, 0) : null;
  };
  for (const [host, byName] of disks) {
    const load = machine(host);
    const all = [...byName.values()];
    for (let index = 0; index < steps; index++) {
      load.diskRead[index] = sum(all.map((disk) => disk.read), index);
      load.diskWrite[index] = sum(all.map((disk) => disk.write), index);
    }
  }

  return machines;
}

function hostOf(row: Row): string {
  const host = Array.isArray(row.facet) ? row.facet[0] : row.facet;
  return String(host ?? row.hostname ?? '').toLowerCase();
}
