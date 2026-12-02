import { Counter, Histogram, Registry, collectDefaultMetrics } from 'prom-client';

export interface Metrics {
  registry: Registry;
  httpDuration: Histogram<'method' | 'route' | 'status'>;
  deployments: Counter<'environment' | 'status'>;
  gateDecisions: Counter<'environment' | 'result'>;
  authFailures: Counter<'reason'>;
}

/** A fresh registry per app instance keeps tests isolated from each other. */
export function createMetrics(): Metrics {
  const registry = new Registry();
  collectDefaultMetrics({ register: registry, prefix: 'aegis_' });

  return {
    registry,
    httpDuration: new Histogram({
      name: 'aegis_http_request_duration_seconds',
      help: 'HTTP request latency',
      labelNames: ['method', 'route', 'status'],
      buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5],
      registers: [registry],
    }),
    deployments: new Counter({
      name: 'aegis_deployments_recorded_total',
      help: 'Deployments recorded in the ledger',
      labelNames: ['environment', 'status'],
      registers: [registry],
    }),
    gateDecisions: new Counter({
      name: 'aegis_gate_decisions_total',
      help: 'Deployment gate decisions',
      labelNames: ['environment', 'result'],
      registers: [registry],
    }),
    authFailures: new Counter({
      name: 'aegis_auth_failures_total',
      help: 'Rejected authentication attempts',
      labelNames: ['reason'],
      registers: [registry],
    }),
  };
}
