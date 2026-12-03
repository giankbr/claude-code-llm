import { expect, test } from "bun:test";
import { parseLimits } from "./limits.ts";

test("limits are read from the /usage answer", () => {
  const md = ["## Usage", "", "> Claude team subscription usage", "", "### Limits", "", "**5-hour limit** — **66%** · Resets Dec 3, 6:29 PM GMT+7", "", "`█████░░░`", "", "**Weekly · all models** — **21%** · Resets Dec 9, 6:59 AM GMT+7", "", "**Weekly · Fable** — **15%**", "", "---", "### This session"].join("\n");
  expect(parseLimits(md)).toEqual({
    plan: "team",
    limits: [
      { label: "Current session", used: 66, resets: "Dec 3, 6:29 PM GMT+7" },
      { label: "Current week (all models)", used: 21, resets: "Dec 9, 6:59 AM GMT+7" },
      { label: "Current week (Fable)", used: 15 },
    ],
  });
  expect(parseLimits("Not signed in")).toEqual({ limits: [] });
});
