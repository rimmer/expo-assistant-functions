import { beforeAll, expect, mock, test } from "bun:test";
import type * as Bridge from "../src/index";
import type { FunctionCallEvent } from "../src/index";

const listeners = new Map<string, (event: Record<string, unknown>) => void>();
const valid = new Set<string>();
const results: Array<{ id: string; value: unknown }> = [];
const native = {
  addListener: (name: string, listener: (event: Record<string, unknown>) => void) => listeners.set(name, listener),
  setBridgeReady: () => {},
  isFunctionCallValid: (id: string) => valid.has(id),
  hasActiveFunctionCalls: () => valid.size > 0,
  handleFunctionResult: (id: string, json: string) => {
    if (valid.delete(id)) results.push({ id, value: JSON.parse(json) });
  },
};
mock.module("react-native", () => ({
  Platform: { OS: "android" },
  AppRegistry: { registerHeadlessTask: () => {} },
}));
mock.module("expo-modules-core", () => ({ requireNativeModule: () => native }));

let bridge: typeof Bridge;
// Load after installing mocks because importing the bridge registers native listeners.
beforeAll(async () => { bridge = await import("../src/index"); });

function call(id: string, name: string) {
  valid.add(id);
  listeners.get("onFunctionCall")!({ callId: id, functionName: name, params: {} });
}

async function nextTurn() {
  for (let i = 0; i < 8; i++) await Promise.resolve();
}

test("cancelled calls expose invalidity immediately and ignore late results", async () => {
  let release!: (value: string) => void;
  let event!: FunctionCallEvent;
  bridge.on("slow", async (invocation) => {
    event = invocation;
    return new Promise<string>((resolve) => { release = resolve; });
  });
  call("cancelled", "slow");
  await nextTurn();
  valid.delete("cancelled");
  expect(event.isValid()).toBe(false);
  listeners.get("onFunctionCallCancelled")!({ callId: "cancelled" });
  expect(event.signal.aborted).toBe(true);
  release("late");
  await nextTurn();
  expect(results.filter((result) => result.id === "cancelled")).toEqual([]);
});

test("concurrent calls preserve structured errors and successful error-shaped values", async () => {
  bridge.on("failure", async () => {
    throw Object.assign(new Error("Denied"), { code: "DENIED", details: { reason: "locked" } });
  });
  bridge.on("success", async () => ({ error: "ordinary data" }));
  call("failure-id", "failure");
  call("success-id", "success");
  await nextTurn();
  expect(results.find((result) => result.id === "failure-id")?.value).toEqual({
    error: { code: "DENIED", message: "Denied", details: { reason: "locked" } },
  });
  expect(results.find((result) => result.id === "success-id")?.value).toEqual({
    result: { error: "ordinary data" },
  });
});
