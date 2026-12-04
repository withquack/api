/**
 * Starts the API with the keys and settings from the environment: on Fly.io, from fly secrets and fly.toml; on your
 * own computer, from a .env file beside package.json (see `npm run dev`).
 */
import { app } from './app.ts';
import { hetrixtools } from './hetrixtools.ts';
import { newrelic } from './newrelic.ts';

const env = process.env;

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

const missing = ['HETRIXTOOLS_API_KEY', 'NEW_RELIC_API_KEY'].filter((name) => !env[name]?.trim());
if (missing.length) fail(`${missing.join(' and ')} not set: on Fly.io they go in with fly secrets, see setup.sh`);

const region = (env.NEW_RELIC_REGION ?? 'us').trim().toLowerCase();
if (region !== 'us' && region !== 'eu') fail(`NEW_RELIC_REGION is ${region}; it is us or eu`);

const account = Number(env.NEW_RELIC_ACCOUNT_ID);
if (!Number.isInteger(account) || account <= 0) fail('NEW_RELIC_ACCOUNT_ID is not an account ID; it is in fly.toml');

// Cloudflare Pages' deploy hook for status.quack.host, from its project's settings (Builds > Deploy hooks).
const hook = env.STATUS_DEPLOY_HOOK?.trim();
if (!hook) console.log('STATUS_DEPLOY_HOOK not set: status.quack.host will not be built again when the machines change');

/** Starts a build of status.quack.host's main branch. */
async function deploy(url: string) {
  const response = await fetch(url, { method: 'POST', signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error(`Cloudflare Pages: ${response.status}`);
}

const service = app({
  hetrixtools: hetrixtools(env.HETRIXTOOLS_API_KEY!.trim()),
  statusPage: env.HETRIXTOOLS_STATUS_PAGE?.trim() || undefined,
  newrelic: newrelic(env.NEW_RELIC_API_KEY!.trim(), region, account),
  origins: (env.ORIGINS ?? 'https://status.quack.host').split(/[\s,]+/).filter(Boolean),
  rebuild: hook ? () => deploy(hook) : undefined,
});

const port = Number(env.PORT ?? 8080);
service.server.listen(port, () => console.log(`listening on ${port}`));
service.start();

// Fly.io stops a machine with SIGTERM (see fly.toml), and Ctrl+C sends SIGINT.
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    service.stop();
    setTimeout(() => process.exit(0), 5000).unref();
    service.server.on('close', () => process.exit(0));
  });
}
