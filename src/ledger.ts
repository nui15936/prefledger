import { betaQuantile, betaSample, incompleteBeta } from "./beta.js";
import { InMemoryStorage } from "./memory-store.js";
import type { StorageAdapter } from "./store.js";
import { NodeSqliteStorage } from "./sqlite-store.js";
import {
  DEFAULT_PARAMS,
  type Aggregate,
  type AttributeRef,
  type DimensionDef,
  type ObservationEvent,
  type Polarity,
  type PrefParams,
  type PreferenceView,
  type Selection,
} from "./types.js";
import { validateCandidate, validateDimension, validateEvent } from "./validation.js";

export class UnregisteredDimensionError extends Error {
  constructor(context: string, dimension: string) {
    super(`dimension not registered: context="${context}" dimension="${dimension}"`);
    this.name = "UnregisteredDimensionError";
  }
}

export interface ObserveResult {
  status: "applied" | "duplicate" | "candidate" | "voided" | "incognito";
  event_id: string;
}

export interface SelectOptions {
  maxActivePerDimension?: number;
  maxExplorationPerDimension?: number;
  /** override params.explorationEpsilon for this call */
  explorationEpsilon?: number;
  rng?: () => number;
}

const key = (a: AttributeRef) => `${a.dimension}\u0000${a.value}`;
const isPositive = (o: string) => o === "positive" || o === "implicit_positive";

export class PrefLedger {
  readonly store: StorageAdapter;
  private params: PrefParams;

  constructor(store?: StorageAdapter, params?: Partial<PrefParams>) {
    this.store = store ?? new InMemoryStorage();
    const stored = this.store.getParamsJson();
    const base: PrefParams = stored ? { ...DEFAULT_PARAMS, ...JSON.parse(stored) } : DEFAULT_PARAMS;
    this.params = {
      ...base,
      ...params,
      defaultStrength: { ...base.defaultStrength, ...(params?.defaultStrength ?? {}) },
    };
    if (!stored && params) this.store.addParamsVersion(JSON.stringify(this.params));
  }

  static open(path: string, params?: Partial<PrefParams>): PrefLedger {
    return new PrefLedger(new NodeSqliteStorage(path), params);
  }

  close(): void {
    this.store.close();
  }

  getParams(): PrefParams {
    return this.params;
  }

  setParams(params: PrefParams): number {
    this.params = params;
    return this.store.addParamsVersion(JSON.stringify(params));
  }

  paramsVersion(): number {
    return this.store.getParamsVersion();
  }

  registerDimension(dim: DimensionDef): void {
    this.store.upsertDimension(validateDimension(dim));
  }

  // ---- status derivation (stored, hysteresis) ----

  /**
   * Decisions use the FORWARD regularized incomplete beta (design review):
   *   lower 5% bound >= T  <=>  ibeta(T, a, b) <= 0.05
   *   upper 95% bound <  T  <=>  ibeta(T, a, b) >= 0.95
   * Transitions keep the previous status inside the hysteresis band.
   */
  private transition(agg: Aggregate): Aggregate["status"] {
    const a = agg.alpha + 1;
    const b = agg.beta + 1;
    const evidence = agg.alpha + agg.beta;
    if (
      evidence >= this.params.minEvidenceOfficial &&
      incompleteBeta(this.params.officialThreshold, a, b) <= 0.05
    ) {
      return "official";
    }
    if (incompleteBeta(this.params.retireThreshold, a, b) >= 0.95) {
      return "retired";
    }
    return agg.status;
  }

  /** Fractional discounting: alpha' = gamma^w * alpha + w*y (design review). */
  private credit(
    context: string,
    dim: DimensionDef,
    value: string,
    w: number,
    positive: boolean,
    at: string,
  ): void {
    const agg: Aggregate = this.store.getAggregate(context, dim.name, value) ?? {
      context,
      dimension: dim.name,
      value,
      alpha: 0,
      beta: 0,
      observations: 0,
      lastObservedAt: null,
      status: "provisional",
    };
    const gamma = dim.gamma ?? this.params.gamma;
    const factor = Math.pow(gamma, w);
    agg.alpha *= factor;
    agg.beta *= factor;
    if (positive) agg.alpha += w;
    else agg.beta += w;
    agg.observations += 1;
    agg.lastObservedAt = at;
    agg.status = this.transition(agg);
    this.store.putAggregate(agg);
  }

  private injectedMultiplier(ev: ObservationEvent, attr: AttributeRef): number {
    const injected = ev.injected_prefs.some((p) => p.dimension === attr.dimension && p.value === attr.value);
    if (!injected) return 1;
    if (isPositive(ev.outcome)) return this.params.injectedPositiveDiscount;
    // negative outcomes on injected attributes:
    if (ev.outcome === "negative" && ev.source === "feedback_button") {
      return this.params.injectedExplicitNegativeDiscount; // explicit override: full weight
    }
    return this.params.injectedImplicitNegativeDiscount;
  }

  private baseStrength(ev: ObservationEvent): number {
    if (ev.strength !== undefined) return ev.strength;
    if (ev.source === "feedback_button") return this.params.defaultStrength.feedback_button;
    if (ev.outcome === "implicit_positive") return this.params.defaultStrength.implicit_positive;
    if (ev.outcome === "implicit_negative") return this.params.defaultStrength.implicit_negative;
    return this.params.defaultStrength.feedback_button;
  }

  private applyEvent(ev: ObservationEvent): void {
    const strength = this.baseStrength(ev);
    const positive = isPositive(ev.outcome);

    // Credit assignment: blamed concentrates; otherwise 1/K spreading.
    let credited: { attr: AttributeRef; w: number }[];
    if (ev.blamed && ev.blamed.length > 0) {
      const distinct = [...new Map(ev.blamed.map((a) => [key(a), a])).values()];
      credited = distinct.map((attr) => ({ attr, w: strength / distinct.length }));
    } else {
      const distinct = [...new Map(ev.attributes.map((a) => [key(a), a])).values()];
      credited = distinct.map((attr) => ({ attr, w: strength / distinct.length }));
    }
    for (const { attr, w } of credited) {
      const dim = this.store.getDimension(ev.context, attr.dimension)!;
      this.credit(ev.context, dim, attr.value, w * this.injectedMultiplier(ev, attr), positive, ev.observed_at);
    }

    // Exclusive-dimension competition: a positive observation simultaneously
    // implicit-negatives other currently-official values in the same dimension.
    if (positive && this.params.competitionWeight > 0) {
      const exclusiveDims = new Map<string, Set<string>>();
      for (const { attr } of credited) {
        const dim = this.store.getDimension(ev.context, attr.dimension)!;
        if (dim.mode !== "exclusive") continue;
        if (!exclusiveDims.has(dim.name)) exclusiveDims.set(dim.name, new Set());
        exclusiveDims.get(dim.name)!.add(attr.value);
      }
      for (const [dimName, creditedValues] of exclusiveDims) {
        const dim = this.store.getDimension(ev.context, dimName)!;
        const w = this.params.competitionWeight * strength;
        for (const other of this.store.listAggregates(ev.context, dimName)) {
          if (creditedValues.has(other.value)) continue;
          if (other.status !== "official") continue;
          this.credit(ev.context, dim, other.value, w, false, ev.observed_at);
        }
      }
    }
  }

  // ---- observations ----

  observe(input: ObservationEvent): ObserveResult {
    const ev = validateEvent(input);
    if (ev.incognito) return { status: "incognito", event_id: ev.event_id };
    if (this.store.hasObservation(ev.event_id)) {
      return { status: "duplicate", event_id: ev.event_id };
    }
    for (const attr of [...ev.attributes, ...ev.injected_prefs, ...(ev.blamed ?? [])]) {
      if (!this.store.getDimension(ev.context, attr.dimension)) {
        throw new UnregisteredDimensionError(ev.context, attr.dimension);
      }
    }
    this.store.appendLog({ kind: "observation", event: ev });

    if (ev.voids) {
      // Tombstone: this event itself is not learned from; rebuild drops the voided event.
      this.rebuild();
      return { status: "voided", event_id: ev.event_id };
    }

    if (ev.source === "llm_extract") {
      for (const attr of ev.attributes) {
        this.store.addCandidate({
          context: ev.context,
          dimension: attr.dimension,
          value: attr.value,
          polarity: isPositive(ev.outcome) ? "positive" : "negative",
          evidenceRef: ev.evidence_ref ?? null,
          createdContextCount: this.store.getContextCount(ev.context),
        });
      }
      return { status: "candidate", event_id: ev.event_id };
    }

    const contextCount = this.store.incrementContextCount(ev.context);
    this.applyEvent(ev);
    this.updateCandidates(ev, contextCount);
    return { status: "applied", event_id: ev.event_id };
  }

  private updateCandidates(ev: ObservationEvent, contextCount: number): void {
    const p = this.params;
    const outcomePolarity: Polarity = isPositive(ev.outcome) ? "positive" : "negative";
    for (const cand of this.store.listCandidates(ev.context, "pending")) {
      if (contextCount - cand.createdContextCount >= p.candidateExpiryObservations) {
        cand.status = "expired";
        this.store.updateCandidate(cand);
        continue;
      }
      const matches = ev.attributes.some((a) => a.dimension === cand.dimension && a.value === cand.value);
      if (matches && outcomePolarity === cand.polarity) {
        cand.matchCount += 1;
        if (cand.matchCount >= p.candidateMatchThreshold) {
          cand.status = "merged";
          this.store.appendLog({
            kind: "candidate_merge",
            context: cand.context,
            dimension: cand.dimension,
            value: cand.value,
            polarity: cand.polarity,
            weight: p.candidateMergeWeight,
            at: ev.observed_at,
          });
          const dim = this.store.getDimension(cand.context, cand.dimension)!;
          this.credit(cand.context, dim, cand.value, p.candidateMergeWeight, cand.polarity === "positive", ev.observed_at);
        }
        this.store.updateCandidate(cand);
      }
    }
  }

  proposeCandidate(input: unknown): { id: number } {
    const cand = validateCandidate(input);
    if (!this.store.getDimension(cand.context, cand.dimension)) {
      throw new UnregisteredDimensionError(cand.context, cand.dimension);
    }
    const rec = this.store.addCandidate({
      context: cand.context,
      dimension: cand.dimension,
      value: cand.value,
      polarity: cand.polarity,
      evidenceRef: cand.evidence_ref ?? null,
      createdContextCount: this.store.getContextCount(cand.context),
    });
    return { id: rec.id };
  }

  // ---- rebuild ----

  /**
   * Recompute aggregates + statuses (and context counts) from the append-only log,
   * using the CURRENT parameters. Voided events are excluded; tombstone and
   * llm_extract events have no aggregate effect; candidate merges replay from
   * their log entries. Candidate records themselves are stored state and are
   * not recomputed.
   */
  rebuild(): void {
    const log = this.store.listLog();
    const voided = new Set<string>();
    for (const entry of log) {
      if (entry.kind === "observation" && entry.event.voids) voided.add(entry.event.voids);
    }
    this.store.clearAggregates();
    const contexts = new Set<string>(log.map((e) => (e.kind === "observation" ? e.event.context : e.context)));
    for (const d of this.store.listDimensions()) contexts.add(d.context);
    for (const c of contexts) this.store.setContextCount(c, 0);

    for (const entry of log) {
      if (entry.kind === "candidate_merge") {
        const dim = this.store.getDimension(entry.context, entry.dimension);
        if (dim) this.credit(entry.context, dim, entry.value, entry.weight, entry.polarity === "positive", entry.at);
        continue;
      }
      const ev = entry.event;
      if (voided.has(ev.event_id) || ev.voids) continue;
      if (ev.source === "llm_extract") continue;
      this.store.incrementContextCount(ev.context);
      this.applyEvent(ev);
    }
  }

  // ---- pins ----

  pin(context: string, dimension: string, value: string, polarity: Polarity): void {
    if (!this.store.getDimension(context, dimension)) {
      throw new UnregisteredDimensionError(context, dimension);
    }
    const existing = this.store.getPin(context, dimension, value);
    this.store.putPin({ context, dimension, value, polarity, muted: existing?.muted ?? false });
  }

  unpin(context: string, dimension: string, value: string): void {
    const existing = this.store.getPin(context, dimension, value);
    if (!existing) return;
    if (existing.muted) this.store.putPin({ ...existing, polarity: null });
    else this.store.deletePin(context, dimension, value);
  }

  mute(context: string, dimension: string, value: string): void {
    const existing = this.store.getPin(context, dimension, value);
    this.store.putPin({ context, dimension, value, polarity: existing?.polarity ?? null, muted: true });
  }

  unmute(context: string, dimension: string, value: string): void {
    const existing = this.store.getPin(context, dimension, value);
    if (!existing) return;
    if (existing.polarity) this.store.putPin({ ...existing, muted: false });
    else this.store.deletePin(context, dimension, value);
  }

  // ---- views & selection ----

  private toView(agg: Aggregate): PreferenceView {
    const a = agg.alpha + 1;
    const b = agg.beta + 1;
    const lower = betaQuantile(0.05, a, b); // display only
    const upper = betaQuantile(0.95, a, b); // display only
    const reasons: string[] = [
      `status=${agg.status} (stored, hysteresis)`,
      `ibeta(0.65, a, b)=${incompleteBeta(this.params.officialThreshold, a, b).toFixed(4)} (official if <=0.05 and alpha+beta>=${this.params.minEvidenceOfficial})`,
      `ibeta(0.45, a, b)=${incompleteBeta(this.params.retireThreshold, a, b).toFixed(4)} (retired if >=0.95)`,
      `alpha=${agg.alpha.toFixed(3)} beta=${agg.beta.toFixed(3)} observations=${agg.observations}`,
    ];
    const pin = this.store.getPin(agg.context, agg.dimension, agg.value);
    return {
      ...agg,
      mean: a / (a + b),
      lower,
      upper,
      reasons,
      muted: pin?.muted ?? false,
      pinned: pin?.polarity ?? null,
    };
  }

  listPreferences(context: string, dimension?: string): PreferenceView[] {
    return this.store
      .listAggregates(context, dimension)
      .map((agg) => this.toView(agg))
      .sort((x, y) => y.mean - x.mean);
  }

  select(context: string, options: SelectOptions = {}): Selection {
    const maxActive = options.maxActivePerDimension ?? 3;
    const maxExploration = options.maxExplorationPerDimension ?? 1;
    const epsilon = options.explorationEpsilon ?? this.params.explorationEpsilon;
    const rng = options.rng ?? Math.random;

    const pins = this.store.listPins(context);
    const pinPositive: AttributeRef[] = [];
    const pinNegative: AttributeRef[] = [];
    for (const p of pins) {
      if (p.polarity === "positive") pinPositive.push({ dimension: p.dimension, value: p.value });
      if (p.polarity === "negative") pinNegative.push({ dimension: p.dimension, value: p.value });
    }
    const pinnedKeys = new Set(pins.filter((p) => p.polarity).map((p) => key(p)));
    const mutedKeys = new Set(pins.filter((p) => p.muted).map((p) => key(p)));
    const bannedKeys = new Set(pinNegative.map((p) => key(p))); // explicit strong dislikes

    const active: PreferenceView[] = [];
    const exploration: PreferenceView[] = [];

    for (const dim of this.store.listDimensions(context)) {
      const views = this.store
        .listAggregates(context, dim.name)
        .map((agg) => this.toView(agg))
        .filter((v) => !mutedKeys.has(key(v)));

      const actives = views.filter((v) => v.status === "official").sort((x, y) => y.mean - x.mean);
      active.push(...(dim.mode === "exclusive" ? actives.slice(0, 1) : actives.slice(0, maxActive)));

      if (maxExploration <= 0) continue;
      const eligible = (v: PreferenceView) =>
        !pinnedKeys.has(key(v)) && !bannedKeys.has(key(v));
      let pool = views.filter((v) => v.status === "provisional" && eligible(v));
      // Re-exploration: with probability epsilon, retired values re-enter the pool
      // (pins and explicit strong dislikes are already excluded above).
      if (rng() < epsilon) {
        pool = pool.concat(views.filter((v) => v.status === "retired" && eligible(v)));
      }
      if (pool.length === 0) continue;
      const sampled = pool
        .map((v) => ({ v, draw: betaSample(v.alpha + 1, v.beta + 1, rng) }))
        .sort((x, y) => y.draw - x.draw);
      exploration.push(...sampled.slice(0, maxExploration).map((s) => s.v));
    }

    return { pins: { positive: pinPositive, negative: pinNegative }, active, exploration };
  }
}
