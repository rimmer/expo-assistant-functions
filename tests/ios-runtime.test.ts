import { beforeAll, expect, mock, test } from "bun:test";
import type * as Bridge from "../src/index";
import type { FunctionCallEvent } from "../src/index";

const listeners = new Map<string, (event: Record<string, unknown>) => void>();
const valid = new Set<string>();
const completed: Array<{ id: string; value: unknown }> = [];
const failed: Array<{ id: string; value: unknown }> = [];
let ready = 0;
const native = {
  addListener: (name: string, listener: (event: Record<string, unknown>) => void) => listeners.set(name, listener),
  setBridgeReady: () => { ready++; },
  isIntentValid: (id: string) => valid.has(id),
  completeIntent: (id: string, value: unknown) => { if (valid.delete(id)) completed.push({ id, value }); },
  failIntent: (id: string, value: unknown) => { if (valid.delete(id)) failed.push({ id, value }); },
};
mock.module("react-native", () => ({ Platform: { OS: "ios" }, AppRegistry: {} }));
mock.module("expo-modules-core", () => ({ requireNativeModule: () => native }));
let bridge: typeof Bridge;
// The module installs native listeners during import, so mocks must exist first.
beforeAll(async () => { bridge = await import("../src/index"); });

function call(id: string, name: string) {
  valid.add(id);
  listeners.get("onIntent")!({ id, name, parameters: {} });
}
async function nextTurn() { for (let i = 0; i < 8; i++) await Promise.resolve(); }

test("iOS announces readiness after a handler is registered", () => {
  const previous = ready;
  bridge.on("ready", async () => null);
  expect(ready).toBeGreaterThan(previous);
});

test.each(["setFunctionHandler", "addFunctionListener"] as const)(
  "iOS announces readiness and handles calls registered through %s",
  async (register) => {
    bridge.clearFunctionHandler();
    const previous = ready;
    bridge[register](async (event) => `handled ${event.functionName}`);
    expect(ready).toBeGreaterThan(previous);
    call(register, "legacy");
    await nextTurn();
    expect(completed.find((result) => result.id === register)?.value).toEqual({ value: "handled legacy" });
  },
);

test("iOS forwards array results unchanged for native type validation", async () => {
  const results: Array<[string, unknown]> = [
    ["names", ["Alice", "Bob"]],
    ["empty", []],
    ["mixed", ["Alice", 1]],
    ["scalar", "Alice"],
  ];
  for (const [id, value] of results) {
    bridge.on(id, async () => value);
    call(id, id);
  }
  await nextTurn();
  for (const [id, value] of results) {
    expect(completed.find((result) => result.id === id)?.value).toEqual({ value });
  }
});

test("iOS reports the original error when details cannot be serialized", async () => {
  const circular: { self?: unknown } = {};
  circular.self = circular;
  for (const [id, details] of [["circular", circular], ["bigint", { count: 1n }]] as const) {
    bridge.on(id, async () => { throw Object.assign(new Error("Denied"), { code: "DENIED", details }); });
    call(id, id);
  }
  await nextTurn();
  for (const id of ["circular", "bigint"]) {
    const failure = failed.find((result) => result.id === id)?.value;
    expect(typeof failure).toBe("string");
    expect(JSON.parse(failure as string)).toEqual({ code: "DENIED", message: "Denied" });
  }
});

test("iOS cancellation invalidates the handler and suppresses late results", async () => {
  const { promise, resolve } = Promise.withResolvers<string>();
  let event!: FunctionCallEvent;
  bridge.on("slow", async (invocation) => {
    event = invocation;
    return promise;
  });
  call("cancel", "slow");
  await nextTurn();
  valid.delete("cancel");
  expect(event.isValid()).toBe(false);
  listeners.get("onIntentCancelled")!({ callId: "cancel" });
  expect(event.signal.aborted).toBe(true);
  resolve("late");
  await nextTurn();
  expect(completed.filter((result) => result.id === "cancel")).toEqual([]);
});

test("iOS preserves structured failures and successful error-shaped values", async () => {
  bridge.on("failure", async () => { throw Object.assign(new Error("Denied"), { code: "DENIED", details: { reason: "locked" } }); });
  bridge.on("success", async () => ({ error: "ordinary data" }));
  call("failure", "failure");
  call("success", "success");
  await nextTurn();
  const failure = failed.find((result) => result.id === "failure")?.value;
  expect(typeof failure).toBe("string");
  expect(JSON.parse(failure as string)).toEqual({ code: "DENIED", message: "Denied", details: { reason: "locked" } });
  expect(completed.find((result) => result.id === "success")?.value).toEqual({ value: { error: "ordinary data" } });
});
