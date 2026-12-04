import { expect, test } from "bun:test";
import { PanelBroker } from "./panel.ts";

test("a call waits for the driver and gets its answer", async () => {
  const b = new PanelBroker();
  await expect(b.call("t1", "read", {})).rejects.toThrow("desktop app is not open");
  const polled = b.next(5000);
  const answer = b.call("t1", "open", { url: "https://example.com" });
  const call = await polled;
  expect(call).toMatchObject({ sessionId: "t1", op: "open", args: { url: "https://example.com" } });
  b.result(call!.callId, true, "Page: Example");
  expect(await answer).toBe("Page: Example");
  const failed = b.call("t1", "click", { ref: 3 });
  const c2 = await b.next(1000);
  b.result(c2!.callId, false, "No element [3]");
  await expect(failed).rejects.toThrow("No element [3]");
  await expect(b.call("t1", "eval", {})).rejects.toThrow("Unknown action");
});
