// Core types. No external dependencies.

export type DimensionMode = "exclusive" | "multi_label";

export interface DimensionDef {
  context: string;
  name: string;
  mode: DimensionMode;
  /** per-dimension discount override, 0.85–0.99 */
  gamma?: number;
}

export type Outcome = "positive" | "negative" | "implicit_positive" | "implicit_negative";
export type Source = "feedback_button" | "implicit_action" | "llm_extract";
export type Polarity = "positive" | "negative";

export interface AttributeRef {
  dimension: string;
  value: string;
}

export interface ObservationEvent {
  event_id: string;
  observed_at: string;
  context: string;
  outcome: Outcome;
  strength?: number;
  source: Source;
  injected_prefs: AttributeRef[];
  attributes: AttributeRef[];
  evidence_ref?: string;
  /** when present, credit/blame concentrates on these attributes instead of 1/K spreading */
  blamed?: AttributeRef[];
  /** tombstone: the referenced event is excluded on rebuild */
  voids?: string;
  /** never recorded, never learned from */
  incognito?: boolean;
}

export interface CandidateProposal {
  context: string;
  dimension: string;
  value: string;
  polarity: Polarity;
  evidence_ref?: string;
}

export type PreferenceStatus = "provisional" | "official" | "retired";

export interface Aggregate {
  context: string;
  dimension: string;
  value: string;
  alpha: number;
  beta: number;
  observations: number;
  lastObservedAt: string | null;
  /** stored projection of the log (hysteresis requires the previous status) */
  status: PreferenceStatus;
}

export interface PreferenceView extends Aggregate {
  mean: number;
  /** display-only bounds (inverse beta); decisions use forward ibeta */
  lower: number;
  upper: number;
  reasons: string[];
  muted: boolean;
  pinned: Polarity | null;
}

export interface Selection {
  pins: { positive: AttributeRef[]; negative: AttributeRef[] };
  active: PreferenceView[];
  exploration: PreferenceView[];
}

export interface PrefParams {
  gamma: number; // default 0.90
  injectedPositiveDiscount: number; // 0.3 — acceptance of an injected attribute
  injectedImplicitNegativeDiscount: number; // 0.3
  injectedExplicitNegativeDiscount: number; // 1.0 — explicit override is strong evidence
  officialThreshold: number; // 0.65, via ibeta(threshold, a, b) <= 0.05
  retireThreshold: number; // 0.45, via ibeta(threshold, a, b) >= 0.95
  minEvidenceOfficial: number; // alpha+beta >= 8
  competitionWeight: number; // multiplier of base strength for exclusive-dim competition updates
  explorationEpsilon: number; // 0.04 re-exploration chance for retired/provisional values
  candidateMatchThreshold: number; // 2
  candidateExpiryObservations: number; // 50
  candidateMergeWeight: number; // 0.5
  defaultStrength: { feedback_button: number; implicit_positive: number; implicit_negative: number };
}

export const DEFAULT_PARAMS: PrefParams = {
  gamma: 0.9,
  injectedPositiveDiscount: 0.3,
  injectedImplicitNegativeDiscount: 0.3,
  injectedExplicitNegativeDiscount: 1.0,
  officialThreshold: 0.65,
  retireThreshold: 0.45,
  minEvidenceOfficial: 8,
  competitionWeight: 1.0,
  explorationEpsilon: 0.04,
  candidateMatchThreshold: 2,
  candidateExpiryObservations: 50,
  candidateMergeWeight: 0.5,
  defaultStrength: { feedback_button: 1.0, implicit_positive: 0.5, implicit_negative: 0.4 },
};
