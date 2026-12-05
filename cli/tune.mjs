// Tune CLI for prefledger.
//
// Grid search over (gamma, injected discount, implicit strength scale),
// scored by prequential log loss of prefledger on a JSONL observation
// log (same replay as cli/backtest.mjs). A parameter set is only
// RECOMMENDED when it beats the current defaults by at least 2%
// relative log loss; otherwise the tool reports KEEP DEFAULTS. This
// mirrors the design rule: offline tuning may move parameters only on
// a clear win.
//
// Usage: node cli/tune.mjs <events.jsonl> [--dims <dims.json>]
import { pathToFileURL } from "node:url";
import { DEFAULT_PARAMS } from "../dist/index.js";
import { loadDims, loadEvents, runBacktest } from "./backtest.mjs";

const GAMMAS = [0.85, 0.88, 0.9, 0.93, 0.95, 0.97, 0.99];
const INJECTED_DISCOUNTS = [0.2, 0.3, 0.5, 1.0];
const IMPLICIT_SCALES = [0.5, 1, 2];
const REQUIRED_RELATIVE_GAIN = 0.02;

export function paramsFor(gamma, injectedDiscount, implicitScale) {
  return {
    gamma,
    injectedPositiveDiscount: injectedDiscount,
    injectedImplicitNegativeDiscount: injectedDiscount,
    defaultStrength: {
      implicit_positive: DEFAULT_PARAMS.defaultStrength.implicit_positive * implicitScale,
      implicit_negative: DEFAULT_PARAMS.defaultStrength.implicit_negative * implicitScale,
    },
  };
}

export function runTune(events, dims) {
  const defaultsScore = runBacktest(events, dims, undefined, { trackRetraction: false }).models
    .prefledger.logLoss;
  const results = [];
  for (const gamma of GAMMAS) {
    for (const d of INJECTED_DISCOUNTS) {
      for (const s of IMPLICIT_SCALES) {
        const { models } = runBacktest(events, dims, paramsFor(gamma, d, s), {
          trackRetraction: false,
        });
        results.push({ gamma, injectedDiscount: d, implicitScale: s, logLoss: models.prefledger.logLoss });
      }
    }
  }
  results.sort((a, b) => a.logLoss - b.logLoss);
  const best = results[0];
  const relativeGain = (defaultsScore - best.logLoss) / defaultsScore;
  return { defaultsScore, results, best, relativeGain, recommend: relativeGain >= REQUIRED_RELATIVE_GAIN };
}

function fmt(x) {
  return x.toFixed(4);
}

function main(argv) {
  const positional = argv.filter((a) => !a.startsWith("--"));
  const dimsIdx = argv.indexOf("--dims");
  const eventsPath = positional[0];
  if (!eventsPath) {
    console.error("usage: node cli/tune.mjs <events.jsonl> [--dims <dims.json>]");
    process.exit(2);
  }
  const events = loadEvents(eventsPath);
  const dims = loadDims(dimsIdx >= 0 ? argv[dimsIdx + 1] : null, events);
  const { defaultsScore, results, best, relativeGain, recommend } = runTune(events, dims);

  console.log(`tune: events=${events.length} grid=${results.length} parameter sets`);
  console.log(
    `defaults gamma=${DEFAULT_PARAMS.gamma} injectedDiscount=${DEFAULT_PARAMS.injectedPositiveDiscount} implicitScale=1 ` +
      `logLoss=${fmt(defaultsScore)}`,
  );
  console.log("top parameter sets:");
  for (const r of results.slice(0, 5)) {
    console.log(
      `  gamma=${r.gamma} injectedDiscount=${r.injectedDiscount} implicitScale=${r.implicitScale} logLoss=${fmt(r.logLoss)}`,
    );
  }
  if (recommend) {
    console.log(
      `RECOMMEND gamma=${best.gamma} injectedDiscount=${best.injectedDiscount} implicitScale=${best.implicitScale} ` +
        `logLoss=${fmt(best.logLoss)} (relative gain ${(relativeGain * 100).toFixed(1)}% >= 2%)`,
    );
  } else {
    console.log(
      `KEEP DEFAULTS (best grid logLoss=${fmt(best.logLoss)} is only ${(relativeGain * 100).toFixed(1)}% better than defaults; 2% required)`,
    );
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2));
}
