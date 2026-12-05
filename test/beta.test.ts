import { describe, expect, it } from "vitest";
import { betaQuantile, betaSample, incompleteBeta, seededRng } from "../src/beta.js";

describe("incompleteBeta known values", () => {
  it("Beta(1,1) is uniform: CDF(x) = x", () => {
    expect(incompleteBeta(0.3, 1, 1)).toBeCloseTo(0.3, 10);
    expect(incompleteBeta(0.5, 1, 1)).toBeCloseTo(0.5, 10);
    expect(incompleteBeta(0.9, 1, 1)).toBeCloseTo(0.9, 10);
  });
  it("Beta(4,1): CDF(x) = x^4", () => {
    expect(incompleteBeta(0.5, 4, 1)).toBeCloseTo(0.0625, 10);
    expect(incompleteBeta(0.8, 4, 1)).toBeCloseTo(0.4096, 10);
  });
  it("Beta(1,4): CDF(x) = 1 - (1-x)^4", () => {
    expect(incompleteBeta(0.5, 1, 4)).toBeCloseTo(0.9375, 10);
  });
  it("Beta(2,2) is symmetric around 0.5", () => {
    expect(incompleteBeta(0.5, 2, 2)).toBeCloseTo(0.5, 10);
    expect(incompleteBeta(0.25, 2, 2) + incompleteBeta(0.75, 2, 2)).toBeCloseTo(1, 10);
  });
  it("endpoints", () => {
    expect(incompleteBeta(0, 2, 3)).toBe(0);
    expect(incompleteBeta(1, 2, 3)).toBe(1);
  });
});

describe("betaQuantile known values", () => {
  it("uniform quantiles are identity", () => {
    expect(betaQuantile(0.05, 1, 1)).toBeCloseTo(0.05, 8);
    expect(betaQuantile(0.5, 1, 1)).toBeCloseTo(0.5, 8);
    expect(betaQuantile(0.95, 1, 1)).toBeCloseTo(0.95, 8);
  });
  it("Beta(4,1) quantile: p^(1/4)", () => {
    expect(betaQuantile(0.0625, 4, 1)).toBeCloseTo(0.5, 8);
  });
  it("Beta(1,4) 95% quantile: 1 - 0.05^(1/4)", () => {
    expect(betaQuantile(0.95, 1, 4)).toBeCloseTo(1 - Math.pow(0.05, 0.25), 8);
  });
  it("quantile inverts the CDF", () => {
    for (const [a, b] of [[2, 5], [7.7, 1], [1, 7.7], [3, 3]] as const) {
      const q = betaQuantile(0.05, a, b);
      expect(incompleteBeta(q, a, b)).toBeCloseTo(0.05, 6);
    }
  });
});

describe("betaSample", () => {
  it("stays in [0,1] and its mean tracks the theoretical mean", () => {
    const rng = seededRng(42);
    const n = 4000;
    let sum = 0;
    for (let i = 0; i < n; i++) {
      const v = betaSample(7.7, 1, rng);
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThanOrEqual(1);
      sum += v;
    }
    expect(sum / n).toBeCloseTo(7.7 / 8.7, 1);
  });
  it("is reproducible with a seeded rng", () => {
    const a = betaSample(2, 2, seededRng(7));
    const b = betaSample(2, 2, seededRng(7));
    expect(a).toBe(b);
  });
});
