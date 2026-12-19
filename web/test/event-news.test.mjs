import test from "node:test";
import assert from "node:assert/strict";
import { relevant, terms } from "../api/_news.mjs";

const item = (title, summary = "") => ({ title, summary, url: `https://x.test/${encodeURIComponent(title)}`, source: "T", publishedAt: 1 });

test("an answer named in full is enough; a shared nickname is not", () => {
  const words = terms("NBA: 2027 Champion", ["San Antonio Spurs", "Boston Celtics"]);
  const out = relevant([item("San Antonio Spurs beat the Lakers"), item("Hull punish Spurs' early errors"), item("NBA power rankings")], words);
  assert.deepEqual(out.map((i) => i.title), ["San Antonio Spurs beat the Lakers", "NBA power rankings"]);
});

test("one ordinary title word alone doesn't match, a synonym of a strong one does", () => {
  const words = terms("Fed Decision in January?", ["No change"]);
  const out = relevant([item("A decision on the budget"), item("Federal Reserve holds interest rates")], words);
  assert.deepEqual(out.map((i) => i.title), ["Federal Reserve holds interest rates"]);
});
