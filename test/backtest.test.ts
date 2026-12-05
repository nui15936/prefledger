import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../", import.meta.url));
let dir: string;
let fixture: string;
let dims: string;

function runNode(args: string[]): string {
  return execFileSync("node", args, { cwd: root, encoding: "utf8" });
}

beforeAll(() => {
  execFileSync("npm", ["run", "build"], { cwd: root, stdio: "pipe" });
  dir = mkdtempSync(join(tmpdir(), "prefledger-backtest-"));
  fixture = join(dir, "fixture.jsonl");
  dims = join(dir, "fixture.dims.json");
  runNode(["tools/make-fixture.mjs", fixture, "42"]);
}, 120_000);

describe("synthetic fixture", () => {
  it("is deterministic: same seed produces the same file hash", () => {
    const again = join(dir, "fixture-again.jsonl");
    runNode(["tools/make-fixture.mjs", again, "42"]);
    const hash = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");
    expect(hash(again)).toBe(hash(fixture));
  });
});

describe("backtest CLI", () => {
  it(
    "runs on the fixture and prefledger beats the no-memory baseline on log loss",
    () => {
      const out = runNode(["cli/backtest.mjs", fixture, "--dims", dims]);
      const get = (name: string) => {
        const m = out.match(new RegExp(`^${name} logLoss=([0-9.]+)`, "m"));
        expect(m, `missing ${name} line in:\n${out}`).not.toBeNull();
        return Number(m![1]);
      };
      expect(get("prefledger")).toBeLessThan(get("no-memory"));
      // the early-retraction proxy is reported with a real denominator
      const officials = out.match(/early-retraction officials=(\d+)/);
      expect(officials).not.toBeNull();
      expect(Number(officials![1])).toBeGreaterThanOrEqual(1);
    },
    60_000,
  );
});

describe("tune CLI", () => {
  it(
    "either recommends a better parameter set or correctly says KEEP DEFAULTS",
    () => {
      const out = runNode(["cli/tune.mjs", fixture, "--dims", dims]);
      expect(out).toMatch(/RECOMMEND gamma=|KEEP DEFAULTS/);
      expect(out).toContain("defaults");
      expect(out).toContain("top parameter sets:");
    },
    120_000,
  );
});
