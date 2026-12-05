# prefledger

> Note: The primary documentation is maintained in Japanese ([README.md](README.md)).

A lightweight library for learning a single user's **preferences** from structured
feedback and metadata, designed for local LLM applications (chat + image generation).
It is **not** a factual / episodic memory system.

Preferences are learned with a **discounted Beta-Binomial** model over an
append-only observation log stored in SQLite (or in memory). No LLM calls are
made by the core: the primary signal is explicit OK/NG-style feedback and
implicit actions, aggregated deterministically with confidence, hysteresis and
provenance for every learned preference.

## Why not a general memory framework?

General agent-memory frameworks extract facts from conversation text with an
LLM on every input. Measured extraction quality is low (extraction recall
below 60% and correct updates below 50% in the HaluMem evaluation; frontier
LLMs reach only 37–48% on implicit personalization in PersonaMem-v2), and
stated preferences correlate only weakly (ρ ≈ 0.22) with revealed preferences.
prefledger instead learns from **behavioural signals that need no LLM to
interpret**, and keeps every conclusion recomputable from the log.

## Design highlights

- **Two layers**: explicit *Pins* (user-registered rules; never decay, never
  explored away, never written by LLM extraction) and a *learned* layer.
- **Discounted Beta-Binomial**: each `(context, dimension, value)` keeps
  α/β. An observation with weight `w` discounts by `γ^w` before adding, so
  the effective window is independent of the weight scale. γ defaults to 0.90.
- **Stored status with hysteresis**: `provisional | official | retired` is a
  persisted projection of the log. Decisions use the forward regularized
  incomplete beta: official iff `ibeta(0.65, α+1, β+1) ≤ 0.05` and
  `α+β ≥ 8`; retired iff `ibeta(0.45, α+1, β+1) ≥ 0.95`.
- **Credit assignment**: an event's strength is split 1/K across involved
  attributes, or concentrated on an optional `blamed` list. Attributes that
  were injected by the system are discounted asymmetrically (acceptance
  0.3×; explicit negative override 1.0×).
- **Exclusive-dimension competition**: a positive observation in an
  `exclusive` dimension simultaneously implicit-negatives other official
  values in that dimension, so stale winners cannot become immortal.
- **Exploration**: Thompson Sampling over provisional values, plus an
  ε (default 0.04) chance to re-include retired values. Pins and explicit
  strong dislikes are never explored.
- **LLM extractions are candidates only**: they merge into the aggregates
  after 2 corroborating real observations, and expire after 50 observations
  in the same context.
- **Corrections**: events may carry `voids: <event_id>` (tombstone) or
  `incognito: true` (never recorded). `rebuild()` recomputes all aggregates
  and statuses from the log under the current parameters.
- **Zero runtime dependencies**: pure TypeScript. Storage sits behind an
  interface; an in-memory adapter and a `node:sqlite` adapter (Node ≥ 24)
  are included.

## Quick start

```ts
import { PrefLedger } from "prefledger";

const ledger = PrefLedger.open("./prefs.db"); // node:sqlite-backed
// or: new PrefLedger() for in-memory

ledger.registerDimension({ context: "image.generation", name: "style", mode: "exclusive" });
ledger.registerDimension({ context: "image.generation", name: "motif", mode: "multi_label" });

ledger.observe({
  event_id: "evt-1",
  observed_at: new Date().toISOString(),
  context: "image.generation",
  outcome: "positive",           // or negative / implicit_positive / implicit_negative
  source: "feedback_button",     // or implicit_action / llm_extract
  injected_prefs: [],            // attributes the system had injected
  attributes: [{ dimension: "style", value: "anime" }],
});

const sel = ledger.select("image.generation");
// sel.pins / sel.active / sel.exploration
console.log(ledger.listPreferences("image.generation")); // with reasons
```

Host applications ("bridges") translate their feedback and metadata into
observation events, register dimension schemas, and inject the returned
preferences. Vocabulary normalization (mapping surface forms to `value`
keys) is the bridge's job, since the words worth merging differ per product.

## Example: reference bridge

`examples/reference-bridge/` is a small, fully fictional host application
(a dummy drawing app) showing the whole integration: registering dimension
schemas (exclusive and multi_label, across two contexts), converting host
feedback — explicit ratings, implicit signals, injected proposals and one
`blamed` rating — into observations, `pin()` rules, `select()` rendered
into a sample prompt text, and `listPreferences()` with reasons.

```sh
npm run build && node examples/reference-bridge/main.mjs
```

## Backtest & tuning CLIs

Two dependency-free CLIs (Node standard library + this library) work on a
JSONL observation log, plus a deterministic synthetic fixture generator:

```sh
npm run make-fixture -- fixture.jsonl 42     # writes fixture.jsonl + fixture.dims.json
npm run backtest -- fixture.jsonl --dims fixture.dims.json
npm run tune -- fixture.jsonl --dims fixture.dims.json
```

- **backtest** replays the log in timestamp order, prequentially (predict
  before learning each explicit feedback event), and reports log loss /
  Brier for prefledger against three baselines — no-memory base rate,
  plain Beta-Binomial without discounting, and a sliding-window (20)
  frequency model — plus the early-retraction rate (officials that receive
  an explicit negative within 10 subsequent observations in the same
  context), the false-official proxy.
- **tune** grid-searches γ, the injected discount and the implicit
  strength scale by prequential log loss. It only *recommends* a parameter
  set when it beats the defaults by at least 2% relative log loss;
  otherwise it reports `KEEP DEFAULTS`.
- **make-fixture** generates a log with known ground truth (stable
  preferences, a mid-way reversal, noise, a co-occurring irrelevant
  attribute) so both CLIs can be exercised without real data. Same seed →
  byte-identical output.

## What prefledger does *not* claim

- It is not a fully automatic personalization system: a Pin/mute escape
  hatch exists for the cases automation gets wrong.
- It does not extract preferences from conversation text with high
  accuracy; LLM-derived signals are treated as untrusted candidates.
- It is not a replacement for factual memory / episodic recall.

## Development

```sh
npm test          # vitest unit tests (incl. backtest/tune CLI tests)
npm run build     # tsc
npm run sim       # synthetic simulator (reversal / false-official / 1-K checks)
npm run backtest -- <events.jsonl> [--dims <dims.json>]
npm run tune -- <events.jsonl> [--dims <dims.json>]
```

See `docs/SPEC.md` for the language-agnostic specification (event schema and
formulas), intended as the basis for ports to other languages.

## License

MIT
