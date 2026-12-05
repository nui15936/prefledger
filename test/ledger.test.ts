import { describe, expect, it } from "vitest";
import { PrefLedger, UnregisteredDimensionError, ValidationError, seededRng } from "../src/index.js";
import type { ObservationEvent } from "../src/index.js";

const CTX = "image.generation";
let seq = 0;

function ledger(): PrefLedger {
  const l = new PrefLedger();
  l.registerDimension({ context: CTX, name: "style", mode: "exclusive" });
  l.registerDimension({ context: CTX, name: "motif", mode: "multi_label" });
  return l;
}

function ev(partial: Partial<ObservationEvent>): ObservationEvent {
  seq += 1;
  return {
    event_id: `ev-${seq}`,
    observed_at: "2026-12-05T00:00:00Z",
    context: CTX,
    outcome: "positive",
    source: "feedback_button",
    injected_prefs: [],
    attributes: [{ dimension: "style", value: "anime" }],
    ...partial,
  };
}

function feed(l: PrefLedger, n: number, partial: Partial<ObservationEvent>): void {
  for (let i = 0; i < n; i++) l.observe(ev(partial));
}

function view(l: PrefLedger, dimension: string, value: string) {
  return l.listPreferences(CTX, dimension).find((v) => v.value === value);
}

describe("official / retired thresholds (gamma=0.90, evidence>=8, forward ibeta)", () => {
  it("16 straight positives make a value official", () => {
    const l = ledger();
    feed(l, 16, {});
    const v = view(l, "style", "anime")!;
    expect(v.status).toBe("official");
    expect(v.alpha).toBeCloseTo((1 - Math.pow(0.9, 16)) / 0.1, 6); // ≈ 8.147
  });
  it("8 positives are not enough (evidence cap with gamma=0.90 is ~5.7)", () => {
    const l = ledger();
    feed(l, 8, {});
    expect(view(l, "style", "anime")!.status).toBe("provisional");
  });
  it("16 straight negatives retire a value", () => {
    const l = ledger();
    feed(l, 16, { outcome: "negative" });
    const v = view(l, "style", "anime")!;
    expect(v.status).toBe("retired");
    expect(v.beta).toBeCloseTo((1 - Math.pow(0.9, 16)) / 0.1, 6);
  });
  it("status is stored on the aggregate", () => {
    const l = ledger();
    feed(l, 16, {});
    expect(l.store.getAggregate(CTX, "style", "anime")!.status).toBe("official");
  });
});

describe("fractional discounting (gamma^w)", () => {
  it("a weight-0.5 observation discounts by gamma^0.5", () => {
    const l = ledger();
    l.observe(ev({ strength: 0.5 }));
    expect(view(l, "style", "anime")!.alpha).toBeCloseTo(0.5, 10);
    l.observe(ev({ strength: 0.5 }));
    expect(view(l, "style", "anime")!.alpha).toBeCloseTo(0.5 * Math.pow(0.9, 0.5) + 0.5, 10);
  });
  it("aggregates not credited by an event are not discounted", () => {
    const l = ledger();
    feed(l, 1, { attributes: [{ dimension: "motif", value: "cat" }] });
    feed(l, 3, {});
    expect(view(l, "motif", "cat")!.alpha).toBeCloseTo(1, 10);
  });
  it("1/K credit assignment splits strength across attributes", () => {
    const l = ledger();
    l.observe(
      ev({
        attributes: [
          { dimension: "style", value: "anime" },
          { dimension: "motif", value: "cat" },
        ],
      }),
    );
    expect(view(l, "style", "anime")!.alpha).toBeCloseTo(0.5, 10);
    expect(view(l, "motif", "cat")!.alpha).toBeCloseTo(0.5, 10);
  });
});

describe("injected discount asymmetry", () => {
  it("injected positive acceptance is discounted to 0.3x", () => {
    const l = ledger();
    l.observe(ev({ injected_prefs: [{ dimension: "style", value: "anime" }] }));
    expect(view(l, "style", "anime")!.alpha).toBeCloseTo(0.3, 10);
  });
  it("injected implicit_positive: default strength 0.5 x 0.3 = 0.15", () => {
    const l = ledger();
    l.observe(
      ev({ outcome: "implicit_positive", source: "implicit_action", injected_prefs: [{ dimension: "style", value: "anime" }] }),
    );
    expect(view(l, "style", "anime")!.alpha).toBeCloseTo(0.15, 10);
  });
  it("injected explicit negative (feedback_button) is NOT discounted (1.0x override)", () => {
    const l = ledger();
    l.observe(ev({ outcome: "negative", injected_prefs: [{ dimension: "style", value: "anime" }] }));
    expect(view(l, "style", "anime")!.beta).toBeCloseTo(1.0, 10);
  });
  it("injected implicit_negative: default strength 0.4 x 0.3 = 0.12", () => {
    const l = ledger();
    l.observe(
      ev({ outcome: "implicit_negative", source: "implicit_action", injected_prefs: [{ dimension: "style", value: "anime" }] }),
    );
    expect(view(l, "style", "anime")!.beta).toBeCloseTo(0.12, 10);
  });
  it("non-injected attributes are unchanged", () => {
    const l = ledger();
    l.observe(ev({ outcome: "negative" }));
    expect(view(l, "style", "anime")!.beta).toBeCloseTo(1.0, 10);
  });
});

describe("blamed concentration", () => {
  it("blame concentrates on blamed attributes only, at full strength / |blamed|", () => {
    const l = ledger();
    l.observe(
      ev({
        outcome: "negative",
        attributes: [
          { dimension: "style", value: "anime" },
          { dimension: "motif", value: "cat" },
          { dimension: "motif", value: "dog" },
        ],
        blamed: [{ dimension: "motif", value: "cat" }],
      }),
    );
    expect(view(l, "motif", "cat")!.beta).toBeCloseTo(1.0, 10);
    expect(view(l, "style", "anime")).toBeUndefined();
    expect(view(l, "motif", "dog")).toBeUndefined();
  });
});

describe("exclusive competition", () => {
  it("a positive for a competing value implicit-negatives the official value", () => {
    const l = ledger();
    feed(l, 16, {});
    const before = view(l, "style", "anime")!;
    expect(before.status).toBe("official");
    feed(l, 1, { attributes: [{ dimension: "style", value: "photo" }] });
    const after = view(l, "style", "anime")!;
    expect(after.beta).toBeCloseTo(1.0, 10); // competition weight = base strength 1.0
    expect(after.alpha).toBeCloseTo(before.alpha * 0.9, 8); // gamma^1 discount
  });
  it("no competition update against merely provisional values", () => {
    const l = ledger();
    feed(l, 2, {});
    feed(l, 1, { attributes: [{ dimension: "style", value: "photo" }] });
    expect(view(l, "style", "anime")!.beta).toBeCloseTo(0, 10);
  });
});

describe("idempotency, validation, incognito, voids", () => {
  it("duplicate event_id is not counted twice", () => {
    const l = ledger();
    const e = ev({});
    expect(l.observe(e).status).toBe("applied");
    expect(l.observe(e).status).toBe("duplicate");
    expect(view(l, "style", "anime")!.alpha).toBeCloseTo(1, 10);
  });
  it("rejects unregistered dimensions and invalid events", () => {
    const l = ledger();
    expect(() => l.observe(ev({ attributes: [{ dimension: "unknown", value: "x" }] }))).toThrow(
      UnregisteredDimensionError,
    );
    expect(() => l.observe({ ...ev({}), outcome: "bogus" } as any)).toThrow(ValidationError);
    expect(() => l.registerDimension({ context: CTX, name: "bad", mode: "exclusive", gamma: 0.5 })).toThrow(
      ValidationError,
    );
  });
  it("incognito events are never recorded or learned from", () => {
    const l = ledger();
    const r = l.observe(ev({ incognito: true }));
    expect(r.status).toBe("incognito");
    expect(view(l, "style", "anime")).toBeUndefined();
    expect(l.store.listLog()).toHaveLength(0);
  });
  it("a voids tombstone removes the voided event's effect via rebuild", () => {
    const l = ledger();
    const target = ev({});
    l.observe(target);
    expect(view(l, "style", "anime")!.alpha).toBeCloseTo(1, 10);
    const r = l.observe(ev({ voids: target.event_id, attributes: [{ dimension: "motif", value: "cat" }] }));
    expect(r.status).toBe("voided");
    expect(view(l, "style", "anime")).toBeUndefined();
  });
});

describe("rebuild", () => {
  it("recomputes aggregates from the log with current params", () => {
    const l = ledger();
    feed(l, 3, {});
    expect(view(l, "style", "anime")!.alpha).toBeCloseTo(2.71, 8); // gamma 0.90
    l.setParams({ ...l.getParams(), gamma: 0.99 });
    l.rebuild();
    // recurrence a' = 0.99*a + 1, three times: 1, 1.99, 2.9701
    expect(view(l, "style", "anime")!.alpha).toBeCloseTo(2.9701, 8);
  });
});

describe("candidate pool", () => {
  it("llm_extract observations go to the candidate pool, not aggregates", () => {
    const l = ledger();
    expect(l.observe(ev({ source: "llm_extract" })).status).toBe("candidate");
    expect(view(l, "style", "anime")).toBeUndefined();
    expect(l.store.listCandidates(CTX, "pending")).toHaveLength(1);
  });
  it("merges after 2 matching real observations (merge weight via gamma^w credit)", () => {
    const l = ledger();
    l.proposeCandidate({ context: CTX, dimension: "motif", value: "cat", polarity: "positive" });
    feed(l, 1, { attributes: [{ dimension: "motif", value: "cat" }] });
    expect(l.store.listCandidates(CTX, "pending")).toHaveLength(1);
    feed(l, 1, { attributes: [{ dimension: "motif", value: "cat" }] });
    expect(l.store.listCandidates(CTX, "merged")).toHaveLength(1);
    // real: 1 -> 0.9+1 = 1.9; merge: 1.9 * 0.9^0.5 + 0.5 ≈ 2.3025
    expect(view(l, "motif", "cat")!.alpha).toBeCloseTo(1.9 * Math.pow(0.9, 0.5) + 0.5, 8);
  });
  it("expires after 50 observations in the same context", () => {
    const l = ledger();
    l.proposeCandidate({ context: CTX, dimension: "motif", value: "cat", polarity: "positive" });
    feed(l, 50, { attributes: [{ dimension: "motif", value: "dog" }] });
    expect(l.store.listCandidates(CTX, "expired")).toHaveLength(1);
  });
});

describe("pins, mute, selection", () => {
  it("pins are returned separately; unpin removes", () => {
    const l = ledger();
    l.pin(CTX, "style", "anime", "positive");
    l.pin(CTX, "motif", "dog", "negative");
    const sel = l.select(CTX);
    expect(sel.pins.positive).toEqual([{ dimension: "style", value: "anime" }]);
    expect(sel.pins.negative).toEqual([{ dimension: "motif", value: "dog" }]);
    l.unpin(CTX, "style", "anime");
    expect(l.select(CTX).pins.positive).toHaveLength(0);
  });
  it("muted values are excluded from active selection", () => {
    const l = ledger();
    feed(l, 16, {});
    expect(l.select(CTX).active.map((v) => v.value)).toContain("anime");
    l.mute(CTX, "style", "anime");
    expect(l.select(CTX).active.map((v) => v.value)).not.toContain("anime");
    l.unmute(CTX, "style", "anime");
    expect(l.select(CTX).active.map((v) => v.value)).toContain("anime");
  });
  it("exclusive returns at most 1 active; multi_label returns several", () => {
    const l = ledger();
    feed(l, 8, { strength: 5, attributes: [{ dimension: "style", value: "anime" }] });
    feed(l, 8, { strength: 5, attributes: [{ dimension: "style", value: "photo" }] });
    feed(l, 8, { strength: 5, attributes: [{ dimension: "motif", value: "cat" }] });
    feed(l, 8, { strength: 5, attributes: [{ dimension: "motif", value: "dog" }] });
    const sel = l.select(CTX);
    expect(sel.active.filter((v) => v.dimension === "style")).toHaveLength(1);
    expect(sel.active.filter((v) => v.dimension === "motif")).toHaveLength(2);
  });
});

describe("exploration and re-exploration", () => {
  it("exploration contains provisional values, at most 1 per exclusive dimension", () => {
    const l = ledger();
    feed(l, 2, { attributes: [{ dimension: "style", value: "anime" }] });
    feed(l, 2, { attributes: [{ dimension: "style", value: "photo" }] });
    const sel = l.select(CTX, { rng: seededRng(1), explorationEpsilon: 0 });
    const explored = sel.exploration.filter((v) => v.dimension === "style");
    expect(explored).toHaveLength(1);
    expect(explored[0].status).toBe("provisional");
  });
  it("retired values re-enter exploration only via the epsilon roll", () => {
    const l = ledger();
    feed(l, 16, { outcome: "negative" }); // anime retired
    const off = l.select(CTX, { rng: seededRng(5), explorationEpsilon: 0 });
    expect(off.exploration.filter((v) => v.value === "anime")).toHaveLength(0);
    const on = l.select(CTX, { rng: seededRng(5), explorationEpsilon: 1 });
    expect(on.exploration.filter((v) => v.value === "anime")).toHaveLength(1);
  });
  it("negative pins are never re-explored, even with epsilon=1", () => {
    const l = ledger();
    feed(l, 16, { outcome: "negative" });
    l.pin(CTX, "style", "anime", "negative");
    const sel = l.select(CTX, { rng: seededRng(5), explorationEpsilon: 1 });
    expect(sel.exploration.filter((v) => v.value === "anime")).toHaveLength(0);
  });
});

describe("params", () => {
  it("defaults: gamma 0.90, epsilon 0.04", () => {
    const l = ledger();
    expect(l.getParams().gamma).toBe(0.9);
    expect(l.getParams().explorationEpsilon).toBe(0.04);
  });
  it("setParams records a new version", () => {
    const l = ledger();
    const v1 = l.setParams({ ...l.getParams(), gamma: 0.92 });
    expect(v1).toBeGreaterThan(0);
    expect(l.getParams().gamma).toBe(0.92);
  });
});
