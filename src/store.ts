import type { Aggregate, DimensionDef, ObservationEvent, Polarity } from "./types.js";

export interface CandidateRecord {
  id: number;
  context: string;
  dimension: string;
  value: string;
  polarity: Polarity;
  evidenceRef: string | null;
  matchCount: number;
  createdContextCount: number;
  status: "pending" | "merged" | "expired";
}

export interface PinRecord {
  context: string;
  dimension: string;
  value: string;
  polarity: Polarity | null;
  muted: boolean;
}

export interface CandidateMergeEntry {
  kind: "candidate_merge";
  context: string;
  dimension: string;
  value: string;
  polarity: Polarity;
  weight: number;
  at: string;
}

export type LogEntry =
  | { kind: "observation"; event: ObservationEvent }
  | CandidateMergeEntry;

/**
 * Storage adapter interface. The append-only log is the source of truth;
 * aggregates (including their stored status) are a projection of the log
 * and can be recomputed with rebuild().
 */
export interface StorageAdapter {
  close(): void;

  upsertDimension(dim: DimensionDef): void;
  getDimension(context: string, name: string): DimensionDef | null;
  listDimensions(context?: string): DimensionDef[];

  hasObservation(eventId: string): boolean;
  appendLog(entry: LogEntry): void;
  listLog(): LogEntry[];

  getAggregate(context: string, dimension: string, value: string): Aggregate | null;
  listAggregates(context: string, dimension?: string): Aggregate[];
  putAggregate(agg: Aggregate): void;
  clearAggregates(): void;

  incrementContextCount(context: string): number;
  getContextCount(context: string): number;
  setContextCount(context: string, count: number): void;

  addCandidate(c: Omit<CandidateRecord, "id" | "matchCount" | "status">): CandidateRecord;
  listCandidates(context: string, status?: CandidateRecord["status"]): CandidateRecord[];
  updateCandidate(c: CandidateRecord): void;

  getPin(context: string, dimension: string, value: string): PinRecord | null;
  listPins(context: string): PinRecord[];
  putPin(p: PinRecord): void;
  deletePin(context: string, dimension: string, value: string): void;

  getParamsJson(): string | null;
  addParamsVersion(json: string): number;
  getParamsVersion(): number;
}
