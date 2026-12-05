// Backtest CLI for prefledger.
//
// Replays a JSONL observation log in timestamp order, prequentially:
// for every explicit feedback event (source=feedback_button, outcome
// positive/negative) each model first PREDICTS the probability of a
// positive verdict from what it has learned so far, is scored
// (log loss / Brier), and only then learns from the event.
//
// Models compared:
//   prefledger      — the library (discounted Beta-Binomial, defaults
//                     or the parameters passed to runBacktest)
//   no-memory       — constant running base rate of explicit positives
//   plain-beta      — Beta-Binomial aggregation WITHOUT discounting
//   sliding-window  — per-attribute frequency over the last 20 credits
//
// The baselines use the same credit assignment as prefledger (strength
// defaults, 1/K or blamed splitting, injected multipliers); they differ
// only in the memory model.
//
// Also reported: early-retraction rate — the share of preferences that
// became official and then received an explicit negative (crediting
// them) within 10 subsequent observations in the same context. This is
// the false-official proxy.
//
// Usage: node cli/backtest.mjs <events.jsonl> [--dims <dims.json>]
// The dims file is a JSON array of {context, name, mode, gamma?} as
// produced by tools/make-fixture.mjs. Without it, dimensions are
// inferred as multi_label from the events (with a warning).
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { PrefLedger } from "../dist/index.js";

const EPS = 1e-6;
const clampP = (p) => Math.min(1 - EPS, Math.max(EPS, p));
const isPositiveOutcome = (o) => o === "positive" || o === "implicit_positive";
const isExplicit = (ev) =>
  ev.source === "feedback_button" && (ev.outcome === "positive" || ev.outcome === "negative");
const attrKey = (context, a) => `${context}\u0000${a.dimension}\u0000${a.value}`;

export function loadEvents(path) {
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l))
    .sort((a, b) => (a.observed_at < b.observed_at ? -1 : a.observed_at > b.observed_at ? 1 : 0));
}

export function loadDims(path, events) {
  if (path) return JSON.parse(readFileSync(path, "utf8"));
  console.error("warning: no --dims file; inferring all dimensions as multi_label");
  const seen = new Map();
  for (const ev of events) {
    for (const a of [...(ev.attributes ?? []), ...(ev.injected_prefs ?? []), ...(ev.blamed ?? [])]) {
      const k = `${ev.context}\u0000${a.dimension}`;
      if (!seen.has(k)) seen.set(k, { context: ev.context, name: a.dimension, mode: "multi_label" });
    }
  }
  return [...seen.values()];
}

function defaultStrength(ev, defaults = { implicit_positive: 0.5, implicit_negative: 0.4 }) {
  if (ev.strength !== undefined) return ev.strength;
  if (ev.source === "feedback_button") return 1.0;
  if (ev.outcome === "implicit_positive") return defaults.implicit_positive;
  if (ev.outcome === "implicit_negative") return defaults.implicit_negative;
  return 1.0;
}

function injectedMultiplier(ev, attr) {
  const injected = (ev.injected_prefs ?? []).some(
    (p) => p.dimension === attr.dimension && p.value === attr.value,
  );
  if (!injected) return 1;
  if (isPositiveOutcome(ev.outcome)) return 0.3;
  if (ev.outcome === "negative" && ev.source === "feedback_button") return 1.0;
  return 0.3;
}

/** The credited attribute set of an event, with weights (no discounting). */
export function eventCredits(ev) {
  const strength = defaultStrength(ev);
  const raw = ev.blamed && ev.blamed.length > 0 ? ev.blamed : ev.attributes;
  const distinct = [...new Map(raw.map((a) => [`${a.dimension}\u0000${a.value}`, a])).values()];
  return distinct.map((attr) => ({
    attr,
    key: attrKey(ev.context, attr),
    w: (strength / distinct.length) * injectedMultiplier(ev, attr),
  }));
}

class PlainBeta {
  constructor() {
    this.map = new Map();
  }
  predict(key) {
    const e = this.map.get(key);
    return e ? (e.a + 1) / (e.a + e.b + 2) : 0.5;
  }
  learn(ev) {
    const y = isPositiveOutcome(ev.outcome) ? 1 : 0;
    for (const { key, w } of eventCredits(ev)) {
      const e = this.map.get(key) ?? { a: 0, b: 0 };
      e.a += w * y;
      e.b += w * (1 - y);
      this.map.set(key, e);
    }
  }
}

class SlidingWindow {
  constructor(window = 20) {
    this.window = window;
    this.map = new Map();
  }
  predict(key) {
    const q = this.map.get(key);
    if (!q || q.length === 0) return 0.5;
    let sw = 0;
    let swy = 0;
    for (const { w, y } of q) {
      sw += w;
      swy += w * y;
    }
    return (swy + 1) / (sw + 2);
  }
  learn(ev) {
    const y = isPositiveOutcome(ev.outcome) ? 1 : 0;
    for (const { key, w } of eventCredits(ev)) {
      const q = this.map.get(key) ?? [];
      q.push({ w, y });
      while (q.length > this.window) q.shift();
      this.map.set(key, q);
    }
  }
}

function newScore() {
  return { n: 0, logLoss: 0, brier: 0 };
}
function addScore(s, p, y) {
  const q = clampP(p);
  s.n += 1;
  s.logLoss += -(y * Math.log(q) + (1 - y) * Math.log(1 - q));
  s.brier += (q - y) ** 2;
}
function finishScore(s) {
  return { logLoss: s.logLoss / s.n, brier: s.brier / s.n, n: s.n };
}

/**
 * Replay events against prefledger (with `params`) plus the baselines.
 * Returns per-model mean log loss / Brier over scored (explicit) events
 * and, when trackRetraction is set, the early-retraction statistics.
 */
export function runBacktest(events, dims, params = undefined, { trackRetraction = true } = {}) {
  const ledger = new PrefLedger(undefined, params);
  for (const d of dims) ledger.registerDimension(d);

  const plain = new PlainBeta();
  const sliding = new SlidingWindow(20);
  const scores = {
    prefledger: newScore(),
    noMemory: newScore(),
    plainBeta: newScore(),
    slidingWindow: newScore(),
  };
  let basePos = 0;
  let baseN = 0;

  const ctxCount = new Map();
  const pending = []; // {key, context, deadline}
  let officials = 0;
  let retracted = 0;

  const ledgerPredict = (ev, credits) => {
    const views = new Map(ledger.listPreferences(ev.context).map((v) => [attrKey(ev.context, v), v.mean]));
    const ps = credits.map(({ key }) => views.get(key) ?? 0.5);
    return ps.reduce((s, p) => s + p, 0) / ps.length;
  };
  const officialsNow = (context) =>
    new Set(
      ledger
        .listPreferences(context)
        .filter((v) => v.status === "official")
        .map((v) => attrKey(context, v)),
    );

  for (const ev of events) {
    if (ev.incognito) {
      ledger.observe(ev);
      continue;
    }
    const count = (ctxCount.get(ev.context) ?? 0) + 1;
    ctxCount.set(ev.context, count);
    const credits = eventCredits(ev);
    const y = isPositiveOutcome(ev.outcome) ? 1 : 0;

    // --- predict (explicit feedback events only) ---
    if (isExplicit(ev)) {
      addScore(scores.prefledger, ledgerPredict(ev, credits), y);
      addScore(scores.noMemory, (basePos + 1) / (baseN + 2), y);
      const avg = (fn) => credits.map(({ key }) => fn(key)).reduce((s, p) => s + p, 0) / credits.length;
      addScore(scores.plainBeta, avg((k) => plain.predict(k)), y);
      addScore(scores.slidingWindow, avg((k) => sliding.predict(k)), y);
      basePos += y;
      baseN += 1;
    }

    // --- early-retraction check (before learning from this event) ---
    if (trackRetraction) {
      if (isExplicit(ev) && ev.outcome === "negative") {
        const creditedKeys = new Set(credits.map((c) => c.key));
        for (let i = pending.length - 1; i >= 0; i--) {
          const rec = pending[i];
          if (rec.context === ev.context && count <= rec.deadline && creditedKeys.has(rec.key)) {
            retracted += 1;
            pending.splice(i, 1);
          }
        }
      }
      for (let i = pending.length - 1; i >= 0; i--) {
        if (pending[i].context === ev.context && count > pending[i].deadline) pending.splice(i, 1);
      }
    }

    // --- learn ---
    const before = trackRetraction ? officialsNow(ev.context) : null;
    ledger.observe(ev);
    if (ev.source !== "llm_extract") {
      plain.learn(ev);
      sliding.learn(ev);
    }
    if (trackRetraction) {
      const after = officialsNow(ev.context);
      for (const k of after) {
        if (!before.has(k)) {
          officials += 1;
          pending.push({ key: k, context: ev.context, deadline: count + 10 });
        }
      }
    }
  }

  return {
    scored: scores.prefledger.n,
    models: {
      prefledger: finishScore(scores.prefledger),
      noMemory: finishScore(scores.noMemory),
      plainBeta: finishScore(scores.plainBeta),
      slidingWindow: finishScore(scores.slidingWindow),
    },
    retraction: {
      officials,
      retracted,
      rate: officials > 0 ? retracted / officials : 0,
    },
  };
}

function fmt(x) {
  return x.toFixed(4);
}

export function formatReport(events, result) {
  const m = result.models;
  const r = result.retraction;
  return [
    `backtest: events=${events.length} scored=${result.scored}`,
    `prefledger logLoss=${fmt(m.prefledger.logLoss)} brier=${fmt(m.prefledger.brier)}`,
    `no-memory logLoss=${fmt(m.noMemory.logLoss)} brier=${fmt(m.noMemory.brier)}`,
    `plain-beta logLoss=${fmt(m.plainBeta.logLoss)} brier=${fmt(m.plainBeta.brier)}`,
    `sliding-window logLoss=${fmt(m.slidingWindow.logLoss)} brier=${fmt(m.slidingWindow.brier)}`,
    `early-retraction officials=${r.officials} retracted=${r.retracted} rate=${fmt(r.rate)}`,
  ].join("\n");
}

function main(argv) {
  const positional = argv.filter((a) => !a.startsWith("--"));
  const dimsIdx = argv.indexOf("--dims");
  const eventsPath = positional[0];
  if (!eventsPath) {
    console.error("usage: node cli/backtest.mjs <events.jsonl> [--dims <dims.json>]");
    process.exit(2);
  }
  const events = loadEvents(eventsPath);
  const dims = loadDims(dimsIdx >= 0 ? argv[dimsIdx + 1] : null, events);
  const result = runBacktest(events, dims);
  console.log(formatReport(events, result));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2));
}
