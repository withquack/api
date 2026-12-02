/**
 * HetrixTools' v3 API, read with a key that may only read: the status page, the checks on it, their reports and their
 * outages. A check comes with its target, its address and the address's city; all three are dropped here, and what
 * leaves this file is the check's public name and, when its target is an address of ours, the name in that address.
 *
 * Spec: https://docs.hetrixtools.com/api/v3/api.yaml
 */

const base = 'https://api.hetrixtools.com/v3';

/** An address of ours: a machine's, as `teal.quack.host`, or a site's, as `vault.quack.host`. */
const ourAddress = /^([a-z0-9-]+)\.quack\.host$/;

export type State = 'up' | 'down' | 'maintenance' | 'paused';

export type Check = {
  id: string;
  /** The public name set in HetrixTools. */
  name: string;
  /** The name in its target's address, as `teal` for `teal.quack.host`, or null when the address is not ours. */
  label: string | null;
  state: State;
  /** When the check last went up or down, in seconds. */
  since: number | null;
};

export type Notice = {
  kind: 'positive' | 'info' | 'warning' | 'critical';
  title: string;
  body: string;
  /** The checks it is about. */
  affects: string[];
};

export type StatusPage = {
  /** The checks on the page, in its order. */
  checks: string[];
  notice: Notice | null;
};

export type Report = {
  /** Over the whole report, maintenance not counted. */
  uptime: number | null;
  /** Oldest first. */
  days: { date: string; uptime: number | null; outages: number; response: Record<string, number> }[];
  /** Oldest first, this month included. */
  months: { month: string; uptime: number | null }[];
};

export type Outage = { start: number; end: number | null; maintenance: boolean };

type RawPage = {
  id: string;
  name: string;
  type: string;
  monitors?: string[];
  announcement_type?: string;
  announcement_title?: string;
  announcement_body?: string;
  announcement_affected?: string[];
};

type RawMonitor = {
  id: string;
  name: string;
  target: string | null;
  uptime_status: 'up' | 'down';
  monitor_status: 'active' | 'paused' | 'disabled' | 'maint' | 'maint_dnd';
  last_status_change?: number;
};

type RawUptime = { percentage?: number; downtimes?: number };

type RawReport = {
  data?: Record<string, { uptime?: RawUptime; response_time?: Record<string, number> }>;
  summary?: { uptime?: RawUptime };
  history?: Record<string, { uptime?: RawUptime }>;
};

type RawDowntime = { start: number; end?: number | null; maintenance?: boolean };

type Paged = { meta?: { pagination?: { next?: number | null } } };

/** A refusal from HetrixTools. A 429 means every call is refused until `until`, so a round of calls stops there. */
export class HetrixToolsError extends Error {
  status: number;
  until: number | null;

  constructor(path: string, status: number, until: number | null) {
    const limited = status === 429 ? `, rate limited until ${until ? new Date(until * 1000).toISOString() : 'unknown'}` : '';
    super(`HetrixTools ${path}: ${status}${limited}`);
    this.status = status;
    this.until = until;
  }
}

export function hetrixtools(key: string, fetch: typeof globalThis.fetch = globalThis.fetch) {
  /** One GET. A 204 is HetrixTools saying there is nothing, as with a check that has had no outages. */
  async function get<T>(path: string, query: Record<string, string | number>): Promise<T | null> {
    const url = new URL(base + path);
    for (const [name, value] of Object.entries(query)) url.searchParams.set(name, String(value));
    const response = await fetch(url, {
      headers: { authorization: `Bearer ${key}`, accept: 'application/json' },
      signal: AbortSignal.timeout(20_000),
    });
    if (response.status === 204) return null;
    if (!response.ok) {
      const reset = response.headers.get('ratelimit-reset-user') ?? response.headers.get('ratelimit-reset-endpoint');
      throw new HetrixToolsError(path, response.status, reset ? Number(reset) : null);
    }
    return (await response.json()) as T;
  }

  /** Every page of a list. */
  async function all<T>(path: string, field: string, perPage: number, query: Record<string, string | number> = {}) {
    const items: T[] = [];
    for (let page = 1; ; page++) {
      const body = await get<Paged & Record<string, unknown>>(path, { ...query, per_page: perPage, page });
      if (!body) return items;
      items.push(...((body[field] as T[] | undefined) ?? []));
      if (!body.meta?.pagination?.next) return items;
    }
  }

  return {
    /**
     * The status page: which checks are on it, and the notice written there. With no ID, the account's only status
     * page of checks.
     */
    async statusPage(id?: string): Promise<StatusPage> {
      const pages = (await all<RawPage>('/status-pages', 'status_pages', 100)).filter((page) => page.type === 'uptime');
      const page = id ? pages.find((page) => page.id === id) : pages.length === 1 ? pages[0] : undefined;
      if (!page) {
        const found = pages.map((page) => `${page.id} (${page.name})`).join(', ') || 'none';
        throw new Error(
          id
            ? `HetrixTools has no status page ${id}; the account's are: ${found}`
            : `HetrixTools has ${pages.length} status pages of checks, so HETRIXTOOLS_STATUS_PAGE has to name one: ${found}`,
        );
      }
      const kind = page.announcement_type;
      const notice: Notice | null =
        kind === 'positive' || kind === 'info' || kind === 'warning' || kind === 'critical'
          ? {
              kind,
              title: page.announcement_title ?? '',
              body: page.announcement_body ?? '',
              affects: page.announcement_affected ?? [],
            }
          : null;
      return { checks: page.monitors ?? [], notice };
    },

    /** Every check in the account, each as it is now. */
    async checks(): Promise<Check[]> {
      const monitors = await all<RawMonitor>('/uptime-monitors', 'monitors', 200);
      return monitors.map((monitor) => ({
        id: monitor.id,
        name: monitor.name,
        label: labelOf(monitor.target),
        state: stateOf(monitor),
        since: monitor.last_status_change || null,
      }));
    },

    /** A check's last 30 days, day by day, and every month before. */
    async report(id: string): Promise<Report> {
      const report = (await get<RawReport>(`/uptime-monitors/${id}/report`, { days: 30 })) ?? {};
      const byKey = <T>(entries: Record<string, T>) =>
        Object.entries(entries).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      return {
        uptime: report.summary?.uptime?.percentage ?? null,
        days: byKey(report.data ?? {}).map(([date, day]) => ({
          date,
          uptime: day.uptime?.percentage ?? null,
          outages: day.uptime?.downtimes ?? 0,
          // A heartbeat check has no response time, and HetrixTools gives it one of 0 from a single place.
          response: Object.fromEntries(
            Object.entries(day.response_time ?? {})
              .filter(([, ms]) => ms > 0)
              .map(([where, ms]) => [where, Math.round(ms)]),
          ),
        })),
        months: byKey(report.history ?? {}).map(([month, entry]) => ({
          month,
          uptime: entry.uptime?.percentage ?? null,
        })),
      };
    },

    /** A check's outages that started after `since` (in seconds), newest first. */
    async outages(id: string, since: number): Promise<Outage[]> {
      const downtimes = await all<RawDowntime>(`/uptime-monitors/${id}/downtimes`, 'downtimes', 200, {
        start_after: since,
      });
      return downtimes
        .map((downtime) => ({
          start: downtime.start,
          end: downtime.end || null,
          maintenance: downtime.maintenance ?? false,
        }))
        .sort((a, b) => b.start - a.start);
    },
  };
}

export type HetrixTools = ReturnType<typeof hetrixtools>;

/** The name in a target's address: `teal` for `teal.quack.host`, `teal.quack.host:2022` or a URL to it. */
export function labelOf(target: string | null): string | null {
  if (!target) return null;
  let host = target.trim().toLowerCase();
  if (host.includes('://')) {
    try {
      host = new URL(host).hostname;
    } catch {
      return null;
    }
  }
  host = host.replace(/:\d+$/, '').replace(/\.$/, '');
  return ourAddress.exec(host)?.[1] ?? null;
}

function stateOf(monitor: RawMonitor): State {
  switch (monitor.monitor_status) {
    case 'maint':
    case 'maint_dnd':
      return 'maintenance';
    case 'paused':
    case 'disabled':
      return 'paused';
    default:
      return monitor.uptime_status === 'down' ? 'down' : 'up';
  }
}
