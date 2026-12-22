import { describe, expect, it } from "vite-plus/test";
import { explore, type Scenario } from "./explore";

// `known` lists limits of the current code, each described in SKILL.md; there are none now.
const SCENARIOS: Array<Scenario & { known: string[] }> = [
  {
    name: "下書きなし：2台とも保存して公開",
    startsWithDraft: false,
    devices: { A: ["save", "publish"], B: ["save", "publish"] },
    known: [],
  },
  {
    name: "下書きなし：保存して破棄、もう1台は保存して公開",
    startsWithDraft: false,
    devices: { A: ["save", "discard"], B: ["save", "publish"] },
    known: [],
  },
  {
    name: "下書きあり：公開、もう1台は保存して公開",
    startsWithDraft: true,
    devices: { A: ["publish"], B: ["save", "publish"] },
    known: [],
  },
  {
    name: "下書きあり：破棄、もう1台は保存して公開",
    startsWithDraft: true,
    devices: { A: ["discard"], B: ["save", "publish"] },
    known: [],
  },
  {
    name: "下書きなし：削除、もう1台は保存して公開",
    startsWithDraft: false,
    devices: { A: ["delete"], B: ["save", "publish"] },
    known: [],
  },
  {
    name: "下書きなし：保存、もう1台は開き直して破棄",
    startsWithDraft: false,
    devices: { A: ["save"], B: ["open", "discard"] },
    known: [],
  },
  {
    name: "下書きなし：保存、もう1台は開き直して保存・公開",
    startsWithDraft: false,
    devices: { A: ["save"], B: ["open", "save", "publish"] },
    known: [],
  },
  {
    name: "下書きなし：保存、もう1台は公開後に開き直して再び公開",
    startsWithDraft: false,
    devices: { A: ["save"], B: ["save", "publish", "open", "save", "publish"] },
    known: [],
  },
];

describe("下書きと公開の全インターリーブ", () => {
  for (const { known, ...scenario } of SCENARIOS) {
    it(scenario.name, async () => {
      const { states, violations } = await explore(scenario);

      const unexpected = [...violations.values()].filter(({ kind }) => !known.includes(kind));
      const gone = known.filter((kind) => !violations.has(kind));

      console.log(`${scenario.name}: ${states} 状態、既知の違反 ${known.length - gone.length} 件`);
      const report = unexpected.map(
        ({ kind, steps }) =>
          `新しい違反 ${kind}\n${steps.map((step, i) => `  ${i + 1}. ${step}`).join("\n")}`,
      );
      expect(report.join("\n\n"), report.join("\n\n")).toBe("");
      expect(gone, "既知の違反が起きなくなった。修正したのなら known と SKILL.md から外す").toEqual(
        [],
      );
    });
  }
});
