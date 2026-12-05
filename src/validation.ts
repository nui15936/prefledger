// Hand-written validation (no zod — zero runtime dependencies).
import type { AttributeRef, CandidateProposal, DimensionDef, ObservationEvent } from "./types.js";

export class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ValidationError";
  }
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
function reqString(v: unknown, field: string): string {
  if (typeof v !== "string" || v.length === 0) throw new ValidationError(`${field} must be a non-empty string`);
  return v;
}
function optString(v: unknown, field: string): string | undefined {
  if (v === undefined) return undefined;
  return reqString(v, field);
}
function parseAttrs(v: unknown, field: string): AttributeRef[] {
  if (!Array.isArray(v)) throw new ValidationError(`${field} must be an array`);
  return v.map((a, i) => {
    if (!isObj(a)) throw new ValidationError(`${field}[${i}] must be an object`);
    return { dimension: reqString(a.dimension, `${field}[${i}].dimension`), value: reqString(a.value, `${field}[${i}].value`) };
  });
}

const OUTCOMES = ["positive", "negative", "implicit_positive", "implicit_negative"];
const SOURCES = ["feedback_button", "implicit_action", "llm_extract"];

export function validateDimension(input: unknown): DimensionDef {
  if (!isObj(input)) throw new ValidationError("dimension must be an object");
  const mode = input.mode;
  if (mode !== "exclusive" && mode !== "multi_label") {
    throw new ValidationError(`dimension.mode must be "exclusive" or "multi_label"`);
  }
  const dim: DimensionDef = {
    context: reqString(input.context, "dimension.context"),
    name: reqString(input.name, "dimension.name"),
    mode,
  };
  if (input.gamma !== undefined) {
    if (typeof input.gamma !== "number" || input.gamma < 0.85 || input.gamma > 0.99) {
      throw new ValidationError("dimension.gamma must be a number in [0.85, 0.99]");
    }
    dim.gamma = input.gamma;
  }
  return dim;
}

export function validateEvent(input: unknown): ObservationEvent {
  if (!isObj(input)) throw new ValidationError("event must be an object");
  if (!OUTCOMES.includes(input.outcome as string)) {
    throw new ValidationError(`event.outcome must be one of ${OUTCOMES.join(", ")}`);
  }
  if (!SOURCES.includes(input.source as string)) {
    throw new ValidationError(`event.source must be one of ${SOURCES.join(", ")}`);
  }
  const attributes = parseAttrs(input.attributes, "event.attributes");
  if (attributes.length === 0) throw new ValidationError("event.attributes must not be empty");
  const ev: ObservationEvent = {
    event_id: reqString(input.event_id, "event.event_id"),
    observed_at: reqString(input.observed_at, "event.observed_at"),
    context: reqString(input.context, "event.context"),
    outcome: input.outcome as ObservationEvent["outcome"],
    source: input.source as ObservationEvent["source"],
    injected_prefs: input.injected_prefs === undefined ? [] : parseAttrs(input.injected_prefs, "event.injected_prefs"),
    attributes,
  };
  if (input.strength !== undefined) {
    if (typeof input.strength !== "number" || !(input.strength > 0)) {
      throw new ValidationError("event.strength must be a positive number");
    }
    ev.strength = input.strength;
  }
  const er = optString(input.evidence_ref, "event.evidence_ref");
  if (er !== undefined) ev.evidence_ref = er;
  if (input.blamed !== undefined) ev.blamed = parseAttrs(input.blamed, "event.blamed");
  const voids = optString(input.voids, "event.voids");
  if (voids !== undefined) ev.voids = voids;
  if (input.incognito !== undefined) {
    if (typeof input.incognito !== "boolean") throw new ValidationError("event.incognito must be a boolean");
    ev.incognito = input.incognito;
  }
  return ev;
}

export function validateCandidate(input: unknown): CandidateProposal {
  if (!isObj(input)) throw new ValidationError("candidate must be an object");
  if (input.polarity !== "positive" && input.polarity !== "negative") {
    throw new ValidationError(`candidate.polarity must be "positive" or "negative"`);
  }
  const cand: CandidateProposal = {
    context: reqString(input.context, "candidate.context"),
    dimension: reqString(input.dimension, "candidate.dimension"),
    value: reqString(input.value, "candidate.value"),
    polarity: input.polarity,
  };
  const er = optString(input.evidence_ref, "candidate.evidence_ref");
  if (er !== undefined) cand.evidence_ref = er;
  return cand;
}
