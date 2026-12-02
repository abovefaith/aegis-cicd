import { buildApp } from './app.ts';
import { createGitHubVerifier } from './auth/oidc.ts';
import { ConfigError, loadConfig } from './config.ts';
import { openDatabase } from './db.ts';

async function main(): Promise<void> {
  let config;
  try {
    config = loadConfig();
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(`configuration error: ${err.message}`);
      process.exit(78); // EX_CONFIG
    }
    throw err;
  }

  const db = openDatabase(config.databasePath);
  const app = await buildApp({ config, db, verifier: createGitHubVerifier(config.oidc) });

  if (config.oidc.trustedRepositories.length === 0) {
    app.log.warn('TRUSTED_REPOSITORIES is empty: every CI request will be rejected (fail closed)');
  }

  // Cloud Run / Kubernetes send SIGTERM and allow a grace period: stop accepting
  // connections, drain in-flight requests, then close the database cleanly.
  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    app.log.info({ signal }, 'shutting down');
    const timer = setTimeout(() => process.exit(1), 10_000).unref();
    try {
      await app.close();
      db.close();
      clearTimeout(timer);
      process.exit(0);
    } catch (err) {
      app.log.error({ err }, 'error during shutdown');
      process.exit(1);
    }
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));

  await app.listen({ port: config.port, host: config.host });
  app.log.info({ version: config.version, gitSha: config.gitSha }, 'aegis started');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
