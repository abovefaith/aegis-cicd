/**
 * A tiny stand-in for https://token.actions.githubusercontent.com used by the
 * test suite and the local demo. It mints RS256 tokens with the same claim
 * shape GitHub Actions issues and serves a real JWKS endpoint over HTTP, so
 * the production code path (remote JWKS fetch + signature verification) is
 * exercised end to end. Never used in production.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  createLocalJWKSet,
  exportJWK,
  generateKeyPair,
  SignJWT,
  type CryptoKey,
  type JSONWebKeySet,
  type JWTVerifyGetKey,
} from 'jose';

export interface GitHubClaims {
  repository: string;
  repository_owner: string;
  ref: string;
  sha: string;
  actor: string;
  run_id: string;
  workflow: string;
  event_name: string;
  environment?: string;
  [claim: string]: unknown;
}

export interface MintOptions {
  audience?: string;
  issuer?: string;
  expiresIn?: string;
  /** Sign with a key that is NOT in the published JWKS (forgery test). */
  rogueKey?: boolean;
}

export class MockIssuer {
  issuer: string;
  readonly audience: string;
  readonly jwks: JSONWebKeySet;
  private readonly privateKey: CryptoKey;
  private readonly roguePrivateKey: CryptoKey;
  private readonly kid = 'mock-key-1';
  private server: Server | undefined;

  private constructor(issuer: string, audience: string, jwks: JSONWebKeySet, key: CryptoKey, rogue: CryptoKey) {
    this.issuer = issuer;
    this.audience = audience;
    this.jwks = jwks;
    this.privateKey = key;
    this.roguePrivateKey = rogue;
  }

  static async create(opts: { issuer?: string; audience?: string } = {}): Promise<MockIssuer> {
    const { publicKey, privateKey } = await generateKeyPair('RS256');
    const rogue = await generateKeyPair('RS256');
    const jwk = { ...(await exportJWK(publicKey)), kid: 'mock-key-1', alg: 'RS256', use: 'sig' };
    return new MockIssuer(
      opts.issuer ?? 'https://token.actions.githubusercontent.com',
      opts.audience ?? 'aegis',
      { keys: [jwk] },
      privateKey,
      rogue.privateKey,
    );
  }

  /** In-process key resolver (unit tests). */
  keys(): JWTVerifyGetKey {
    return createLocalJWKSet(this.jwks);
  }

  async mint(claims: Partial<GitHubClaims> = {}, opts: MintOptions = {}): Promise<string> {
    const full: GitHubClaims = {
      repository: 'octo-org/aegis-cicd',
      repository_owner: 'octo-org',
      ref: 'refs/heads/main',
      sha: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678',
      actor: 'octocat',
      run_id: String(Math.floor(Math.random() * 1e10)),
      workflow: 'CD',
      event_name: 'push',
      ...claims,
    };
    const subject = full.environment
      ? `repo:${full.repository}:environment:${full.environment}`
      : `repo:${full.repository}:ref:${full.ref}`;

    return new SignJWT(full)
      .setProtectedHeader({ alg: 'RS256', kid: this.kid, typ: 'JWT' })
      .setIssuer(opts.issuer ?? this.issuer)
      .setAudience(opts.audience ?? this.audience)
      .setSubject(subject)
      .setIssuedAt()
      .setNotBefore('0s')
      .setExpirationTime(opts.expiresIn ?? '5m')
      .sign(opts.rogueKey ? this.roguePrivateKey : this.privateKey);
  }

  /** Serve `/.well-known/jwks` over HTTP; the issuer becomes the local URL. */
  async listen(port = 0): Promise<string> {
    this.server = createServer((req, res) => {
      if (req.url === '/.well-known/jwks') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(this.jwks));
      } else if (req.url === '/.well-known/openid-configuration') {
        res
          .writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ issuer: this.issuer, jwks_uri: `${this.issuer}/.well-known/jwks` }));
      } else {
        res.writeHead(404).end();
      }
    });
    await new Promise<void>((resolve) => this.server!.listen(port, '127.0.0.1', resolve));
    const { port: bound } = this.server.address() as AddressInfo;
    this.issuer = `http://127.0.0.1:${bound}`;
    return this.issuer;
  }

  async close(): Promise<void> {
    if (!this.server) return;
    await new Promise<void>((resolve, reject) => this.server!.close((err) => (err ? reject(err) : resolve())));
  }
}
