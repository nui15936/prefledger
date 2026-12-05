// node:sqlite storage adapter (Node >= 24 standard library — no runtime dependencies).
import { DatabaseSync } from "node:sqlite";
import type { CandidateRecord, LogEntry, PinRecord, StorageAdapter } from "./store.js";
import type { Aggregate, DimensionDef } from "./types.js";

const DDL = `
CREATE TABLE IF NOT EXISTS dimensions (
  context TEXT NOT NULL, name TEXT NOT NULL, mode TEXT NOT NULL, gamma REAL,
  PRIMARY KEY (context, name)
);
CREATE TABLE IF NOT EXISTS log (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL,
  event_id TEXT, payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_log_event ON log(event_id);
CREATE TABLE IF NOT EXISTS aggregates (
  context TEXT NOT NULL, dimension TEXT NOT NULL, value TEXT NOT NULL,
  alpha REAL NOT NULL DEFAULT 0, beta REAL NOT NULL DEFAULT 0,
  observations INTEGER NOT NULL DEFAULT 0, last_observed_at TEXT,
  status TEXT NOT NULL DEFAULT 'provisional',
  PRIMARY KEY (context, dimension, value)
);
CREATE TABLE IF NOT EXISTS context_counts (
  context TEXT PRIMARY KEY, count INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS candidates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  context TEXT NOT NULL, dimension TEXT NOT NULL, value TEXT NOT NULL,
  polarity TEXT NOT NULL, evidence_ref TEXT, match_count INTEGER NOT NULL DEFAULT 0,
  created_context_count INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'pending'
);
CREATE TABLE IF NOT EXISTS pins (
  context TEXT NOT NULL, dimension TEXT NOT NULL, value TEXT NOT NULL,
  polarity TEXT, muted INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (context, dimension, value)
);
CREATE TABLE IF NOT EXISTS params_versions (
  version INTEGER PRIMARY KEY AUTOINCREMENT, params TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`;

export class NodeSqliteStorage implements StorageAdapter {
  private db: DatabaseSync;

  constructor(path: string = ":memory:") {
    this.db = new DatabaseSync(path);
    this.db.exec(DDL);
  }

  close(): void {
    this.db.close();
  }

  upsertDimension(dim: DimensionDef): void {
    this.db
      .prepare(
        `INSERT INTO dimensions (context, name, mode, gamma) VALUES (?, ?, ?, ?)
         ON CONFLICT(context, name) DO UPDATE SET mode = excluded.mode, gamma = excluded.gamma`,
      )
      .run(dim.context, dim.name, dim.mode, dim.gamma ?? null);
  }

  getDimension(context: string, name: string): DimensionDef | null {
    const row = this.db
      .prepare(`SELECT * FROM dimensions WHERE context = ? AND name = ?`)
      .get(context, name) as any;
    if (!row) return null;
    return { context: row.context, name: row.name, mode: row.mode, ...(row.gamma != null ? { gamma: row.gamma } : {}) };
  }

  listDimensions(context?: string): DimensionDef[] {
    const rows = (
      context
        ? this.db.prepare(`SELECT * FROM dimensions WHERE context = ?`).all(context)
        : this.db.prepare(`SELECT * FROM dimensions`).all()
    ) as any[];
    return rows.map((r) => ({
      context: r.context, name: r.name, mode: r.mode,
      ...(r.gamma != null ? { gamma: r.gamma } : {}),
    }));
  }

  hasObservation(eventId: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM log WHERE kind = 'observation' AND event_id = ?`).get(eventId);
  }

  appendLog(entry: LogEntry): void {
    const eventId = entry.kind === "observation" ? entry.event.event_id : null;
    this.db
      .prepare(`INSERT INTO log (kind, event_id, payload) VALUES (?, ?, ?)`)
      .run(entry.kind, eventId, JSON.stringify(entry));
  }

  listLog(): LogEntry[] {
    const rows = this.db.prepare(`SELECT payload FROM log ORDER BY seq`).all() as any[];
    return rows.map((r) => JSON.parse(r.payload));
  }

  getAggregate(context: string, dimension: string, value: string): Aggregate | null {
    const row = this.db
      .prepare(`SELECT * FROM aggregates WHERE context = ? AND dimension = ? AND value = ?`)
      .get(context, dimension, value) as any;
    return row ? rowToAggregate(row) : null;
  }

  listAggregates(context: string, dimension?: string): Aggregate[] {
    const rows = (
      dimension
        ? this.db.prepare(`SELECT * FROM aggregates WHERE context = ? AND dimension = ?`).all(context, dimension)
        : this.db.prepare(`SELECT * FROM aggregates WHERE context = ?`).all(context)
    ) as any[];
    return rows.map(rowToAggregate);
  }

  putAggregate(agg: Aggregate): void {
    this.db
      .prepare(
        `INSERT INTO aggregates (context, dimension, value, alpha, beta, observations, last_observed_at, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(context, dimension, value) DO UPDATE SET
           alpha = excluded.alpha, beta = excluded.beta, observations = excluded.observations,
           last_observed_at = excluded.last_observed_at, status = excluded.status`,
      )
      .run(agg.context, agg.dimension, agg.value, agg.alpha, agg.beta, agg.observations, agg.lastObservedAt, agg.status);
  }

  clearAggregates(): void {
    this.db.exec(`DELETE FROM aggregates`);
  }

  incrementContextCount(context: string): number {
    this.db
      .prepare(
        `INSERT INTO context_counts (context, count) VALUES (?, 1)
         ON CONFLICT(context) DO UPDATE SET count = count + 1`,
      )
      .run(context);
    return this.getContextCount(context);
  }

  getContextCount(context: string): number {
    const row = this.db.prepare(`SELECT count FROM context_counts WHERE context = ?`).get(context) as any;
    return row ? row.count : 0;
  }

  setContextCount(context: string, count: number): void {
    this.db
      .prepare(
        `INSERT INTO context_counts (context, count) VALUES (?, ?)
         ON CONFLICT(context) DO UPDATE SET count = excluded.count`,
      )
      .run(context, count);
  }

  addCandidate(c: Omit<CandidateRecord, "id" | "matchCount" | "status">): CandidateRecord {
    const info = this.db
      .prepare(
        `INSERT INTO candidates (context, dimension, value, polarity, evidence_ref, created_context_count)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(c.context, c.dimension, c.value, c.polarity, c.evidenceRef, c.createdContextCount);
    return { ...c, id: Number(info.lastInsertRowid), matchCount: 0, status: "pending" };
  }

  listCandidates(context: string, status?: CandidateRecord["status"]): CandidateRecord[] {
    const rows = (
      status
        ? this.db.prepare(`SELECT * FROM candidates WHERE context = ? AND status = ?`).all(context, status)
        : this.db.prepare(`SELECT * FROM candidates WHERE context = ?`).all(context)
    ) as any[];
    return rows.map(rowToCandidate);
  }

  updateCandidate(c: CandidateRecord): void {
    this.db.prepare(`UPDATE candidates SET match_count = ?, status = ? WHERE id = ?`).run(c.matchCount, c.status, c.id);
  }

  getPin(context: string, dimension: string, value: string): PinRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM pins WHERE context = ? AND dimension = ? AND value = ?`)
      .get(context, dimension, value) as any;
    return row ? rowToPin(row) : null;
  }

  listPins(context: string): PinRecord[] {
    return (this.db.prepare(`SELECT * FROM pins WHERE context = ?`).all(context) as any[]).map(rowToPin);
  }

  putPin(p: PinRecord): void {
    this.db
      .prepare(
        `INSERT INTO pins (context, dimension, value, polarity, muted) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(context, dimension, value) DO UPDATE SET polarity = excluded.polarity, muted = excluded.muted`,
      )
      .run(p.context, p.dimension, p.value, p.polarity, p.muted ? 1 : 0);
  }

  deletePin(context: string, dimension: string, value: string): void {
    this.db.prepare(`DELETE FROM pins WHERE context = ? AND dimension = ? AND value = ?`).run(context, dimension, value);
  }

  getParamsJson(): string | null {
    const row = this.db.prepare(`SELECT params FROM params_versions ORDER BY version DESC LIMIT 1`).get() as any;
    return row ? row.params : null;
  }

  addParamsVersion(json: string): number {
    const info = this.db.prepare(`INSERT INTO params_versions (params) VALUES (?)`).run(json);
    return Number(info.lastInsertRowid);
  }

  getParamsVersion(): number {
    const row = this.db.prepare(`SELECT MAX(version) AS v FROM params_versions`).get() as any;
    return row?.v ?? 0;
  }
}

function rowToAggregate(r: any): Aggregate {
  return {
    context: r.context, dimension: r.dimension, value: r.value,
    alpha: r.alpha, beta: r.beta, observations: r.observations,
    lastObservedAt: r.last_observed_at ?? null, status: r.status,
  };
}
function rowToCandidate(r: any): CandidateRecord {
  return {
    id: r.id, context: r.context, dimension: r.dimension, value: r.value,
    polarity: r.polarity, evidenceRef: r.evidence_ref ?? null,
    matchCount: r.match_count, createdContextCount: r.created_context_count, status: r.status,
  };
}
function rowToPin(r: any): PinRecord {
  return { context: r.context, dimension: r.dimension, value: r.value, polarity: r.polarity ?? null, muted: !!r.muted };
}
