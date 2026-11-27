/**
 * File-backed GrowthOps store for local / single-node deployments.
 *
 * Extends the tenant-scoped InMemoryOtaRepository (same constraints as the
 * Postgres schema in db/migrations) and adds users + memberships. State is
 * written atomically (tmp file + rename) after every mutation, debounced.
 *
 * For multi-instance production, implement the same methods on Supabase /
 * Postgres using db/migrations/*.sql.
 */
import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { InMemoryOtaRepository } from '../../src/ota/repository/InMemoryOtaRepository.js';

const MAP_FIELDS = ['organizations', 'properties', 'integrations', 'guests', 'conversations', 'messages', 'reservations'];
const UQ_FIELDS = ['guest', 'conv', 'msg', 'res'];
const MUTATORS = /^(create|update|upsert|insert|record|seed|add|set|system(?!Find|List))/;

export class FileStore extends InMemoryOtaRepository {
  constructor({ file = null, now, debounceMs = 50 } = {}) {
    super({ now });
    this.file = file;
    this.users = new Map();
    this.debounceMs = debounceMs;
    this._timer = null;
    if (file && existsSync(file)) this._load(JSON.parse(readFileSync(file, 'utf8')));
    // Persist after any mutating method resolves.
    const proto = Object.getPrototypeOf(this);
    const names = new Set([...Object.getOwnPropertyNames(InMemoryOtaRepository.prototype), ...Object.getOwnPropertyNames(proto)]);
    for (const name of names) {
      if (!MUTATORS.test(name) || typeof this[name] !== 'function') continue;
      const orig = this[name].bind(this);
      this[name] = (...args) => {
        const out = orig(...args);
        if (out && typeof out.then === 'function') return out.then((v) => { this.markDirty(); return v; });
        this.markDirty();
        return out;
      };
    }
  }

  // ---------------------------------------------------------------- users
  addUser({ email, passwordHash, memberships }) {
    const e = String(email).trim().toLowerCase();
    if ([...this.users.values()].some((u) => u.email === e)) throw new Error('user already exists');
    const u = { id: randomUUID(), email: e, passwordHash, memberships, createdAt: this._ts() };
    this.users.set(u.id, u);
    return { ...u, passwordHash: undefined };
  }

  findUserByEmail(email) {
    const e = String(email ?? '').trim().toLowerCase();
    return [...this.users.values()].find((u) => u.email === e) ?? null;
  }

  getUser(id) { return this.users.get(id) ?? null; }

  /** Membership check used to build the tenant context – the ONLY source of organizationId. */
  getMembership(userId, organizationId) {
    const u = this.users.get(userId);
    return u?.memberships.find((m) => m.organizationId === organizationId) ?? null;
  }

  async listProperties(ctx) {
    if (!ctx?.organizationId) throw new Error('missing tenant context');
    return [...this.properties.values()].filter((p) => p.organizationId === ctx.organizationId).map((p) => ({ ...p }));
  }

  // ---------------------------------------------------------- persistence
  markDirty() {
    if (!this.file) return;
    clearTimeout(this._timer);
    this._timer = setTimeout(() => this.flush(), this.debounceMs);
    this._timer.unref?.();
  }

  flush() {
    if (!this.file) return;
    clearTimeout(this._timer);
    const snap = { version: 1, users: [...this.users.values()], syncRuns: this.syncRuns.slice(-1000) };
    for (const f of MAP_FIELDS) snap[f] = [...this[f].values()];
    snap.uq = Object.fromEntries(UQ_FIELDS.map((k) => [k, [...this._uq[k].entries()]]));
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(snap), { mode: 0o600 });
    renameSync(tmp, this.file);
  }

  _load(snap) {
    for (const f of MAP_FIELDS) this[f] = new Map((snap[f] ?? []).map((r) => [r.id, r]));
    for (const k of UQ_FIELDS) this._uq[k] = new Map(snap.uq?.[k] ?? []);
    this.users = new Map((snap.users ?? []).map((u) => [u.id, u]));
    this.syncRuns = snap.syncRuns ?? [];
  }
}
