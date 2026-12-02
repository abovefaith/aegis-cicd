import type { DatabaseSync, SQLInputValue } from 'node:sqlite';

export type DeploymentStatus = 'in_progress' | 'success' | 'failure' | 'rolled_back';

/** Who/what performed an action — always taken from verified OIDC claims, never the request body. */
export interface Provenance {
  repository: string;
  ref: string;
  sha: string;
  actor: string;
  runId: string | null;
  workflow: string | null;
}

export interface Deployment extends Provenance {
  id: number;
  service: string;
  environment: string;
  version: string;
  status: DeploymentStatus;
  url: string | null;
  createdAt: string;
}

export interface Freeze {
  id: number;
  environment: string;
  reason: string;
  startsAt: string;
  endsAt: string;
  createdAt: string;
}

export interface Violation {
  rule: string;
  message: string;
}

export interface GateDecision {
  id: number;
  service: string;
  environment: string;
  version: string;
  allowed: boolean;
  violations: Violation[];
  repository: string;
  ref: string;
  sha: string;
  actor: string;
  runId: string | null;
  createdAt: string;
}

type Row = Record<string, SQLInputValue>;

const toDeployment = (r: Row): Deployment => ({
  id: Number(r.id),
  service: String(r.service),
  environment: String(r.environment),
  version: String(r.version),
  status: r.status as DeploymentStatus,
  url: (r.url as string | null) ?? null,
  repository: String(r.repository),
  ref: String(r.ref),
  sha: String(r.sha),
  actor: String(r.actor),
  runId: (r.run_id as string | null) ?? null,
  workflow: (r.workflow as string | null) ?? null,
  createdAt: String(r.created_at),
});

const toFreeze = (r: Row): Freeze => ({
  id: Number(r.id),
  environment: String(r.environment),
  reason: String(r.reason),
  startsAt: String(r.starts_at),
  endsAt: String(r.ends_at),
  createdAt: String(r.created_at),
});

const toDecision = (r: Row): GateDecision => ({
  id: Number(r.id),
  service: String(r.service),
  environment: String(r.environment),
  version: String(r.version),
  allowed: Number(r.allowed) === 1,
  violations: JSON.parse(String(r.violations)) as Violation[],
  repository: String(r.repository),
  ref: String(r.ref),
  sha: String(r.sha),
  actor: String(r.actor),
  runId: (r.run_id as string | null) ?? null,
  createdAt: String(r.created_at),
});

/**
 * Thin data-access layer. All SQL uses bound parameters (no string
 * interpolation of user input), so it is not injectable. Swapping SQLite for
 * Postgres only requires re-implementing this class.
 */
export class Repository {
  private readonly db: DatabaseSync;
  private readonly now: () => Date;

  constructor(db: DatabaseSync, now: () => Date = () => new Date()) {
    this.db = db;
    this.now = now;
  }

  ping(): boolean {
    return (this.db.prepare('SELECT 1 AS ok').get() as Row | undefined)?.ok === 1;
  }

  insertDeployment(
    input: { service: string; environment: string; version: string; status: DeploymentStatus; url: string | null },
    who: Provenance,
  ): Deployment {
    const row = this.db
      .prepare(
        `INSERT INTO deployments (service, environment, version, status, url, repository, ref, sha, actor, run_id, workflow, created_at)
         VALUES (:service, :environment, :version, :status, :url, :repository, :ref, :sha, :actor, :runId, :workflow, :createdAt)
         RETURNING *`,
      )
      .get({
        service: input.service,
        environment: input.environment,
        version: input.version,
        status: input.status,
        url: input.url,
        repository: who.repository,
        ref: who.ref,
        sha: who.sha,
        actor: who.actor,
        runId: who.runId,
        workflow: who.workflow,
        createdAt: this.now().toISOString(),
      }) as Row;
    return toDeployment(row);
  }

  listDeployments(filter: { service?: string; environment?: string; limit: number }): Deployment[] {
    return (
      this.db
        .prepare(
          `SELECT * FROM deployments
           WHERE (:service IS NULL OR service = :service)
             AND (:environment IS NULL OR environment = :environment)
           ORDER BY id DESC LIMIT :limit`,
        )
        .all({ service: filter.service ?? null, environment: filter.environment ?? null, limit: filter.limit }) as Row[]
    ).map(toDeployment);
  }

  /** Latest successful deployment for every (service, environment) pair: "what is running where". */
  currentState(): Deployment[] {
    return (
      this.db
        .prepare(
          `SELECT d.* FROM deployments d
           JOIN (SELECT MAX(id) AS id FROM deployments WHERE status = 'success' GROUP BY service, environment) latest
             ON latest.id = d.id
           ORDER BY d.service, d.environment`,
        )
        .all() as Row[]
    ).map(toDeployment);
  }

  hasSuccessfulDeployment(service: string, environment: string, version: string): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 AS found FROM deployments
         WHERE service = :service AND environment = :environment AND version = :version AND status = 'success'
         LIMIT 1`,
      )
      .get({ service, environment, version });
    return row !== undefined;
  }

  insertFreeze(input: { environment: string; reason: string; startsAt: string; endsAt: string }): Freeze {
    const row = this.db
      .prepare(
        `INSERT INTO freezes (environment, reason, starts_at, ends_at, created_at)
         VALUES (:environment, :reason, :startsAt, :endsAt, :createdAt) RETURNING *`,
      )
      .get({ ...input, createdAt: this.now().toISOString() }) as Row;
    return toFreeze(row);
  }

  /** Freezes that have not yet ended (active and upcoming). */
  listFreezes(): Freeze[] {
    return (
      this.db
        .prepare('SELECT * FROM freezes WHERE ends_at > :now ORDER BY starts_at')
        .all({ now: this.now().toISOString() }) as Row[]
    ).map(toFreeze);
  }

  /** Freezes in effect right now for an environment (`*` freezes every environment). */
  activeFreezes(environment: string): Freeze[] {
    return (
      this.db
        .prepare(
          `SELECT * FROM freezes
           WHERE environment IN (:environment, '*') AND starts_at <= :now AND ends_at > :now
           ORDER BY starts_at`,
        )
        .all({ environment, now: this.now().toISOString() }) as Row[]
    ).map(toFreeze);
  }

  deleteFreeze(id: number): boolean {
    return Number(this.db.prepare('DELETE FROM freezes WHERE id = :id').run({ id }).changes) > 0;
  }

  insertGateDecision(
    input: { service: string; environment: string; version: string; allowed: boolean; violations: Violation[] },
    who: Provenance,
  ): GateDecision {
    const row = this.db
      .prepare(
        `INSERT INTO gate_decisions (service, environment, version, allowed, violations, repository, ref, sha, actor, run_id, created_at)
         VALUES (:service, :environment, :version, :allowed, :violations, :repository, :ref, :sha, :actor, :runId, :createdAt)
         RETURNING *`,
      )
      .get({
        service: input.service,
        environment: input.environment,
        version: input.version,
        allowed: input.allowed ? 1 : 0,
        violations: JSON.stringify(input.violations),
        repository: who.repository,
        ref: who.ref,
        sha: who.sha,
        actor: who.actor,
        runId: who.runId,
        createdAt: this.now().toISOString(),
      }) as Row;
    return toDecision(row);
  }

  listGateDecisions(limit: number): GateDecision[] {
    return (
      this.db.prepare('SELECT * FROM gate_decisions ORDER BY id DESC LIMIT :limit').all({ limit }) as Row[]
    ).map(toDecision);
  }
}
