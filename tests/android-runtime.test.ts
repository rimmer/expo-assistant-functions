import { beforeAll, expect, mock, test } from "bun:test";
import type * as Bridge from "../src/index";
import type { FunctionCallEvent } from "../src/index";

const listeners = new Map<string, (event: Record<string, unknown>) => void>();
const valid = new Set<string>();
const completed: Array<{ id: string; envelope: string }> = [];
const native = {
  addListener: (name: string, listener: (event: Record<string, unknown>) => void) => listeners.set(name, listener),
  setBridgeReady: () => {},
  isFunctionCallValid: (id: string) => valid.has(id),
  handleFunctionResult: (id: string, envelope: string) => { if (valid.delete(id)) completed.push({ id, envelope }); },
};
mock.module("react-native", () => ({ Platform: { OS: "android" }, AppRegistry: { registerHeadlessTask: () => {} } }));
mock.module("expo-modules-core", () => ({ requireNativeModule: () => native }));
let bridge: typeof Bridge;
// The module installs platform-specific listeners during import, after mocks are set up.
beforeAll(async () => { bridge = await import("../src/index"); });

function call(id: string) {
  valid.add(id);
  listeners.get("onFunctionCall")!({ callId: id, functionName: id, params: {} });
}
async function nextTurn() { for (let i = 0; i < 8; i++) await Promise.resolve(); }

test("Android sends string arrays and empty arrays as JSON array results", async () => {
  bridge.on("names", async () => ["one", "two"]);
  bridge.on("empty", async () => []);
  call("names");
  call("empty");
  await nextTurn();
  expect(JSON.parse(completed.find((result) => result.id === "names")!.envelope)).toEqual({ result: ["one", "two"] });
  expect(JSON.parse(completed.find((result) => result.id === "empty")!.envelope)).toEqual({ result: [] });
});

test("Android preserves structured errors instead of array results", async () => {
  bridge.on("failure", async () => { throw Object.assign(new Error("Denied"), { code: "DENIED", details: { reason: "locked" } }); });
  call("failure");
  await nextTurn();
  expect(JSON.parse(completed.find((result) => result.id === "failure")!.envelope)).toEqual({ error: { code: "DENIED", message: "Denied", details: { reason: "locked" } } });
});

test("Android cancellation suppresses late array results", async () => {
  const { promise, resolve } = Promise.withResolvers<string[]>();
  let event!: FunctionCallEvent;
  bridge.on("cancel", async (invocation) => { event = invocation; return promise; });
  call("cancel");
  await nextTurn();
  valid.delete("cancel");
  listeners.get("onFunctionCallCancelled")!({ callId: "cancel" });
  expect(event.signal.aborted).toBe(true);
  resolve(["late"]);
  await nextTurn();
  expect(completed.filter((result) => result.id === "cancel")).toEqual([]);
});
