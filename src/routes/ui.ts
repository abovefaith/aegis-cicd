import type { FastifyInstance, FastifyReply } from 'fastify';
import { readFile } from 'node:fs/promises';

// `src/routes` and `dist/routes` are both two levels below the repo root, so this resolves in dev and prod.
const PUBLIC_DIR = new URL('../../public/', import.meta.url);

const ASSETS: Record<string, string> = {
  'index.html': 'text/html; charset=utf-8',
  'app.js': 'text/javascript; charset=utf-8',
  'styles.css': 'text/css; charset=utf-8',
};

/** Serves the read-only dashboard. Assets are loaded once into memory at boot. */
export async function registerUiRoutes(app: FastifyInstance): Promise<void> {
  const files = new Map<string, Buffer>();
  for (const name of Object.keys(ASSETS)) files.set(name, await readFile(new URL(name, PUBLIC_DIR)));

  const serve = (name: string) => async (_req: unknown, reply: FastifyReply) =>
    reply.type(ASSETS[name]!).header('cache-control', 'public, max-age=300').send(files.get(name));

  app.get('/', { logLevel: 'warn' }, serve('index.html'));
  app.get('/app.js', { logLevel: 'warn' }, serve('app.js'));
  app.get('/styles.css', { logLevel: 'warn' }, serve('styles.css'));
}
