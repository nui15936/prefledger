// Deterministic synthetic fixture generator for the backtest / tune CLIs.
//
// Writes a JSONL observation log with KNOWN ground truth, plus a sidecar
// dimensions file (<out>.dims.json), so the CLIs can be demonstrated and
// tested without any real data:
//
//   - stable preferences: style "watercolor" liked, "3dcg" disliked,
//     motif "landscape" liked, "starship" disliked
//   - one preference reversal half-way: watercolor <-> 3dcg swap polarity
//   - noise: outcomes are sampled from the latent preference probabilities
//   - a co-occurring irrelevant attribute: motif "ribbon" is neutral but
//     appears in ~60% of events (attribution-dilution check)
//
// Usage: node tools/make-fixture.mjs [out.jsonl] [seed]
// Defaults: out = synthetic-fixture.jsonl, seed = 42.
// Same seed -> byte-identical output.
import { writeFileSync } from "node:fs";
import { seededRng } from "../dist/index.js";

const out = process.argv[2] ?? "synthetic-fixture.jsonl";
const seed = Number(process.argv[3] ?? 42);
const rng = seededRng(seed);

const CTX = "image.generation";
const DIMENSIONS = [
  { context: CTX, name: "style", mode: "exclusive" },
  { context: CTX, name: "motif", mode: "multi_label" },
];

const STYLES = ["watercolor", "pixelart", "3dcg"];
const MOTIFS = [
  { value: "landscape", p: 0.5 },
  { value: "portrait", p: 0.35 },
  { value: "starship", p: 0.3 },
  { value: "ribbon", p: 0.6 }, // irrelevant, frequent
];

// Latent preference contributions (log-odds). Phase 2 reverses the styles.
function contributions(phase) {
  const style =
    phase === 1
      ? { watercolor: 2.4, pixelart: 0.1, "3dcg": -2.2 }
      : { watercolor: -2.2, pixelart: 0.1, "3dcg": 2.4 };
  const motif = { landscape: 1.5, portrait: 0.2, starship: -1.2, ribbon: 0.0 };
  return { style, motif };
}

const TOTAL = 480;
const REVERSAL_AT = 240;
const WARMUP = 80; // events 1..80: a focused session on the user's favourites
const BASE_TIME = Date.parse("2027-02-01T00:00:00Z");
const lines = [];

for (let i = 1; i <= TOTAL; i++) {
  const phase = i <= REVERSAL_AT ? 1 : 2;
  const c = contributions(phase);
  let style;
  let motifs;
  if (i <= WARMUP) {
    // The user mostly generates what they already like: watercolor +
    // landscape, no disliked motifs. This gives some preferences enough
    // consistent evidence to become official early on.
    style = rng() < 0.8 ? "watercolor" : "pixelart";
    motifs = [];
    if (rng() < 0.7) motifs.push("landscape");
    if (rng() < 0.6) motifs.push("ribbon");
    if (rng() < 0.2) motifs.push("portrait");
    if (motifs.length === 0) motifs.push("landscape");
  } else {
    style = STYLES[Math.floor(rng() * STYLES.length)];
    motifs = MOTIFS.filter((m) => rng() < m.p).map((m) => m.value);
    if (motifs.length === 0) motifs.push("portrait");
  }

  let score = -0.1 + c.style[style] + motifs.reduce((s, m) => s + c.motif[m], 0);
  const pPositive = 1 / (1 + Math.exp(-score));
  const positive = rng() < pPositive;

  const implicit = rng() < 0.2;
  const outcome = implicit
    ? positive
      ? "implicit_positive"
      : "implicit_negative"
    : positive
      ? "positive"
      : "negative";

  // ~25% of renders had their style proposed (injected) by the app itself.
  const injected = rng() < 0.25 ? [{ dimension: "style", value: style }] : [];

  const ev = {
    event_id: `fx-${String(i).padStart(4, "0")}`,
    observed_at: new Date(BASE_TIME + i * 5 * 60_000).toISOString(),
    context: CTX,
    outcome,
    source: implicit ? "implicit_action" : "feedback_button",
    injected_prefs: injected,
    attributes: [
      { dimension: "style", value: style },
      ...motifs.map((m) => ({ dimension: "motif", value: m })),
    ],
    evidence_ref: `fixture:${i}`,
  };
  lines.push(JSON.stringify(ev));
}

writeFileSync(out, lines.join("\n") + "\n");
const dimsPath = out.endsWith(".jsonl") ? out.replace(/\.jsonl$/, ".dims.json") : `${out}.dims.json`;
writeFileSync(dimsPath, JSON.stringify(DIMENSIONS, null, 2) + "\n");
console.log(`wrote ${TOTAL} events to ${out} (seed=${seed})`);
console.log(`wrote dimensions to ${dimsPath}`);
console.log("ground truth: phase1 watercolor+/3dcg-, landscape+/starship-, ribbon neutral; phase2 (after event 240) styles reverse");
