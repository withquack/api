/**
 * The figures as last fetched, and what /service-status answers with: every check on HetrixTools' status page,
 * grouped by the machine it is on, each machine with its load from New Relic.
 */
import type { Check, Notice, Outage, Report, State } from './hetrixtools.ts';
import type { Load } from './newrelic.ts';

/** Each part keeps its last good figures and when they were fetched (in seconds), so a failed fetch loses nothing. */
export type Figures = {
  state: { at: number; checks: Check[]; notice: Notice | null } | null;
  history: Map<string, { at: number; report: Report; outages: Outage[] }>;
  load: { at: number; machines: Map<string, Load> } | null;
};

/** What /service-status answers with. Times are ISO 8601, in UTC. */
export type ServiceStatus = {
  /** When each part was fetched, so a page can say how old its figures are; null if never. */
  updated: {
    /** Each check's state. */
    state: string | null;
    /** The oldest of the checks' reports and outages. */
    history: string | null;
    load: string | null;
  };
  notice: {
    kind: Notice['kind'];
    title: string;
    body: string;
    /** The names of the machines it is about. */
    affects: string[];
  } | null;
  machines: {
    /** The machine's own name, as `mallard`, or a check's public name when it is not on one of our machines. */
    name: string;
    /** Down if any of its checks is, otherwise in maintenance if any is, otherwise up if any is. */
    state: State;
    checks: {
      name: string;
      state: State;
      /** When it last went up or down. */
      since: string | null;
      /** Over the last 30 days, maintenance not counted. */
      uptime: number | null;
      days: Report['days'];
      months: Report['months'];
      /** The last 30 days', newest first. */
      outages: { start: string; end: string | null; maintenance: boolean }[];
    }[];
    /** Null for a check on no machine of ours, or a machine New Relic has nothing on. */
    load: (Omit<Load, 'from'> & { from: string }) | null;
  }[];
};

export function build(figures: Figures): ServiceStatus {
  const groups = new Map<string, { name: string; machine: boolean; checks: Check[] }>();
  for (const check of figures.state?.checks ?? []) {
    const key = check.machine ? `machine ${check.machine}` : `check ${check.id}`;
    let group = groups.get(key);
    if (!group) {
      group = { name: check.machine ?? check.name, machine: check.machine !== null, checks: [] };
      groups.set(key, group);
    }
    group.checks.push(check);
  }

  const histories = [...groups.values()].flatMap((group) => group.checks.map((check) => figures.history.get(check.id)));
  const oldest = histories.reduce<number | null>(
    (at, history) => (history && (at === null || history.at < at) ? history.at : at),
    null,
  );

  const notice = figures.state?.notice ?? null;

  return {
    updated: {
      state: iso(figures.state?.at ?? null),
      history: iso(oldest),
      load: iso(figures.load?.at ?? null),
    },
    notice: notice && {
      kind: notice.kind,
      title: notice.title,
      body: notice.body,
      affects: [...groups.values()]
        .filter((group) => group.checks.some((check) => notice.affects.includes(check.id)))
        .map((group) => group.name),
    },
    machines: [...groups.values()].map((group) => {
      const load = group.machine ? figures.load?.machines.get(group.name) : undefined;
      return {
        name: group.name,
        state: worst(group.checks.map((check) => check.state)),
        checks: group.checks.map((check) => {
          const history = figures.history.get(check.id);
          return {
            name: check.name,
            state: check.state,
            since: iso(check.since),
            uptime: history?.report.uptime ?? null,
            days: history?.report.days ?? [],
            months: history?.report.months ?? [],
            outages: (history?.outages ?? []).map((outage) => ({
              start: iso(outage.start)!,
              end: iso(outage.end),
              maintenance: outage.maintenance,
            })),
          };
        }),
        load: load ? { ...load, from: iso(load.from)! } : null,
      };
    }),
  };
}

function worst(states: State[]): State {
  for (const state of ['down', 'maintenance', 'up'] as const) if (states.includes(state)) return state;
  return 'paused';
}

function iso(seconds: number | null): string | null {
  return seconds === null ? null : new Date(seconds * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
}
