import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { NodeSqliteStorage, PrefLedger } from "../src/index.js";
import type { ObservationEvent } from "../src/index.js";

const CTX = "chat.default";
let seq = 0;
function ev(partial: Partial<ObservationEvent>): ObservationEvent {
  seq += 1;
  return {
    event_id: `sql-${seq}`,
    observed_at: "2026-12-05T00:00:00Z",
    context: CTX,
    outcome: "positive",
    source: "feedback_button",
    injected_prefs: [],
    attributes: [{ dimension: "tone", value: "casual" }],
    ...partial,
  };
}

describe("NodeSqliteStorage adapter", () => {
  it("persists aggregates, stored status and the log across reopen, and rebuild matches", () => {
    const dir = mkdtempSync(join(tmpdir(), "prefledger-"));
    const path = join(dir, "test.db");
    try {
      const l1 = new PrefLedger(new NodeSqliteStorage(path));
      l1.registerDimension({ context: CTX, name: "tone", mode: "exclusive" });
      for (let i = 0; i < 16; i++) l1.observe(ev({}));
      const alphaBefore = l1.listPreferences(CTX)[0].alpha;
      expect(l1.listPreferences(CTX)[0].status).toBe("official");
      l1.close();

      const l2 = new PrefLedger(new NodeSqliteStorage(path));
      const v = l2.listPreferences(CTX)[0];
      expect(v.alpha).toBeCloseTo(alphaBefore, 10);
      expect(v.status).toBe("official");
      l2.rebuild();
      expect(l2.listPreferences(CTX)[0].alpha).toBeCloseTo(alphaBefore, 10);
      expect(l2.listPreferences(CTX)[0].status).toBe("official");
      l2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
