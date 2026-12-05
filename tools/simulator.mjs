// Synthetic simulator for prefledger (runs against dist/).
// Verifies: (A) preference reversal followed within 20 observations,
// (B) false-official rate on noisy (50/50) data, (C) 1/K attribution behaviour.
// Usage: npm run build && node tools/simulator.mjs
import { PrefLedger, seededRng } from "../dist/index.js";

const CTX = "image.generation";
let seq = 0;
function ev(partial) {
  seq += 1;
  return {
    event_id: `sim-${seq}`,
    observed_at: "2026-12-05T00:00:00Z",
    context: CTX,
    outcome: "positive",
    source: "feedback_button",
    injected_prefs: [],
    attributes: [{ dimension: "style", value: "anime" }],
    ...partial,
  };
}
function makeLedger() {
  const l = new PrefLedger();
  l.registerDimension({ context: CTX, name: "style", mode: "exclusive" });
  l.registerDimension({ context: CTX, name: "motif", mode: "multi_label" });
  return l;
}
function view(l, dim, value) {
  return l.listPreferences(CTX, dim).find((v) => v.value === value);
}

let failures = 0;

// --- A. Preference reversal ---
{
  const l = makeLedger();
  for (let i = 0; i < 20; i++) l.observe(ev({}));
  const established = view(l, "style", "anime");
  console.log(
    `[A] established after 20 positives: status=${established.status} alpha=${established.alpha.toFixed(3)} beta=${established.beta.toFixed(3)}`,
  );
  let reversalEvents = -1;
  for (let i = 1; i <= 30; i++) {
    l.observe(ev({ attributes: [{ dimension: "style", value: "photo" }] }));
    const a = view(l, "style", "anime");
    const b = view(l, "style", "photo");
    if (a.status === "retired" && b.status === "official") {
      reversalEvents = i;
      console.log(
        `[A] reversal complete after ${i} contrary observations: anime=${a.status} (alpha=${a.alpha.toFixed(3)}, beta=${a.beta.toFixed(3)}), photo=${b.status} (alpha=${b.alpha.toFixed(3)})`,
      );
      break;
    }
  }
  const pass = reversalEvents > 0 && reversalEvents <= 20;
  console.log(`[A] reversal-within-20: ${pass ? "PASS" : "FAIL"} (${reversalEvents} observations)`);
  if (!pass) failures++;
}

// --- B. False-official rate on noisy data ---
{
  const l = makeLedger();
  const rng = seededRng(1234);
  const values = Array.from({ length: 20 }, (_, i) => `tag${i}`);
  let officialEver = 0;
  const seenOfficial = new Set();
  const perValue = 200;
  for (let round = 0; round < perValue; round++) {
    for (const value of values) {
      const positive = rng() < 0.5;
      l.observe(
        ev({
          outcome: positive ? "positive" : "negative",
          attributes: [{ dimension: "motif", value }],
        }),
      );
      const v = view(l, "motif", value);
      if (v.status === "official" && !seenOfficial.has(value)) {
        seenOfficial.add(value);
        officialEver++;
      }
    }
  }
  const rate = officialEver / values.length;
  console.log(
    `[B] noisy 50/50 data: ${perValue} observations x ${values.length} values, false-official values=${officialEver} (rate=${(rate * 100).toFixed(1)}%)`,
  );
  const pass = rate <= 0.1;
  console.log(`[B] false-official <= 10%: ${pass ? "PASS" : "FAIL"}`);
  if (!pass) failures++;
}

// --- C. 1/K attribution ---
{
  const l = makeLedger();
  l.observe(
    ev({
      attributes: [
        { dimension: "style", value: "anime" },
        { dimension: "motif", value: "cat" },
        { dimension: "motif", value: "dog" },
        { dimension: "motif", value: "bird" },
      ],
    }),
  );
  const alphas = [
    view(l, "style", "anime").alpha,
    view(l, "motif", "cat").alpha,
    view(l, "motif", "dog").alpha,
    view(l, "motif", "bird").alpha,
  ];
  const pass = alphas.every((a) => Math.abs(a - 0.25) < 1e-9);
  console.log(`[C] 1/K attribution (K=4, strength=1): alphas=${alphas.join(", ")} -> ${pass ? "PASS" : "FAIL"}`);
  if (!pass) failures++;
}

console.log(failures === 0 ? "SIMULATOR: ALL PASS" : `SIMULATOR: ${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
