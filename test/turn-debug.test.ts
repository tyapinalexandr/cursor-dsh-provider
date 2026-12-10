import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, before, beforeEach, test } from "node:test";

import { debugLogUsedRealRoot, resetDebugLogForTests, setProviderRootForTests } from "../src/debug-log.ts";
import {
  loadAgentChargedTotal,
  scheduleTurnSummary,
  setTurnDebugGetUsageTimeoutMsForTests,
  type TurnCreateReason,
} from "../src/turn-debug.ts";

const savedDebug = process.env.DSH_CURSOR_DEBUG;
const savedDebugFile = process.env.DSH_CURSOR_DEBUG_FILE;
const savedCost = process.env.DSH_CURSOR_COST;
const isolatedRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-dsh-turn-debug-root-"));

function clearDebugEnv(): void {
  delete process.env.DSH_CURSOR_DEBUG;
  delete process.env.DSH_CURSOR_DEBUG_FILE;
  delete process.env.DSH_CURSOR_COST;
}

function restoreDebugEnv(): void {
  if (savedDebug === undefined) delete process.env.DSH_CURSOR_DEBUG;
  else process.env.DSH_CURSOR_DEBUG = savedDebug;
  if (savedDebugFile === undefined) delete process.env.DSH_CURSOR_DEBUG_FILE;
  else process.env.DSH_CURSOR_DEBUG_FILE = savedDebugFile;
  if (savedCost === undefined) delete process.env.DSH_CURSOR_COST;
  else process.env.DSH_CURSOR_COST = savedCost;
}

before(() => {
  clearDebugEnv();
  setProviderRootForTests(isolatedRoot);
});

beforeEach(() => {
  resetDebugLogForTests();
  clearDebugEnv();
  setProviderRootForTests(isolatedRoot);
  setTurnDebugGetUsageTimeoutMsForTests(undefined);
});

afterEach(() => {
  restoreDebugEnv();
  setProviderRootForTests(isolatedRoot);
  setTurnDebugGetUsageTimeoutMsForTests(undefined);
});

after(() => {
  assert.equal(debugLogUsedRealRoot(), false);
  restoreDebugEnv();
  setProviderRootForTests(undefined);
  setTurnDebugGetUsageTimeoutMsForTests(undefined);
  fs.rmSync(isolatedRoot, { recursive: true, force: true });
});

const base = {
  sessionIdPrefix: "sid-prefix12",
  modelId: "m",
  agentReused: false,
  reason: "new_session" as TurnCreateReason,
  deltaMessages: 1,
  totalMessages: 1,
  durationMs: 3,
};

function parseTurnSummaries(chunks: string[]): any[] {
  return chunks
    .join("")
    .split("\n")
    .filter((line) => line.includes("turnSummary "))
    .map((line) => JSON.parse(line.slice(line.indexOf("turnSummary ") + "turnSummary ".length)));
}

async function captureTurnLine(
  getUsage: (() => Promise<{ cost?: { chargedCents?: number } }>) | undefined,
  previous?: number,
): Promise<{ line: any; raw: string; stored: number[] }> {
  const stderr: string[] = [];
  const stored: number[] = [];
  const orig = process.stderr.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }) as typeof process.stderr.write;
  process.env.DSH_CURSOR_DEBUG = "1";
  try {
    scheduleTurnSummary(base, getUsage, previous, (next) => {
      stored.push(next);
    });
    const deadline = Date.now() + 1000;
    while (parseTurnSummaries(stderr).length < 1 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  } finally {
    process.stderr.write = orig;
  }
  const raw = stderr.join("");
  const lines = parseTurnSummaries(stderr);
  assert.equal(lines.length, 1, raw);
  return { line: lines[0], raw, stored };
}

/** #28 statuses (ok, error, timeout, empty, no_method) opt into the cost query and restore the previous value. */
async function captureSummary(
  getUsage: (() => Promise<{ cost?: { chargedCents?: number } }>) | undefined,
  previous?: number,
): Promise<{ line: any; raw: string; stored: number[] }> {
  const prevCost = process.env.DSH_CURSOR_COST;
  process.env.DSH_CURSOR_COST = "1";
  try {
    return await captureTurnLine(getUsage, previous);
  } finally {
    if (prevCost === undefined) delete process.env.DSH_CURSOR_COST;
    else process.env.DSH_CURSOR_COST = prevCost;
  }
}

function assertNoCostError(line: any): void {
  assert.equal(line.costErrorCode, undefined);
  assert.equal(line.costErrorStatus, undefined);
  assert.equal(line.costErrorName, undefined);
}

test("turnSummary: without DSH_CURSOR_DEBUG there is no getUsage call, stderr, or log file", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-dsh-cost-off-"));
  setProviderRootForTests(root);
  clearDebugEnv();
  const prevCost = process.env.DSH_CURSOR_COST;
  process.env.DSH_CURSOR_COST = "1";
  let calls = 0;
  const stderr: string[] = [];
  const orig = process.stderr.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }) as typeof process.stderr.write;
  try {
    scheduleTurnSummary(
      base,
      async () => {
        calls += 1;
        return { cost: { chargedCents: 1 } };
      },
      undefined,
      () => {},
    );
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(calls, 0);
    assert.equal(stderr.join("").includes("turnSummary"), false);
    assert.equal(fs.existsSync(path.join(root, "debug.log")), false);
  } finally {
    process.stderr.write = orig;
    if (prevCost === undefined) delete process.env.DSH_CURSOR_COST;
    else process.env.DSH_CURSOR_COST = prevCost;
    setProviderRootForTests(isolatedRoot);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function assertCostOmitted(line: any, raw: string): void {
  assert.equal(line.costStatus, "disabled");
  assert.equal(line.chargedCentsAgentTotal, undefined);
  assert.equal(line.chargedCentsTurn, undefined);
  assert.equal(Object.hasOwn(line, "chargedCentsAgentTotal"), false);
  assert.equal(Object.hasOwn(line, "chargedCentsTurn"), false);
  assert.equal(Object.hasOwn(line, "costErrorCode"), false);
  assert.equal(Object.hasOwn(line, "costErrorStatus"), false);
  assert.equal(Object.hasOwn(line, "costErrorName"), false);
  assert.equal(raw.includes("chargedCents"), false);
  assert.equal(raw.includes("costError"), false);
}

test("turnSummary: without DSH_CURSOR_COST getUsage is not called and costStatus is disabled", async () => {
  delete process.env.DSH_CURSOR_COST;
  let calls = 0;
  const getUsage = async () => {
    calls += 1;
    return { cost: { chargedCents: 9 } };
  };
  const { line, raw, stored } = await captureTurnLine(getUsage);
  assert.equal(calls, 0);
  assertCostOmitted(line, raw);
  assert.deepEqual(stored, []);
  assert.equal(line.sessionIdPrefix, base.sessionIdPrefix);
  assert.equal(line.durationMs, base.durationMs);
});

test("turnSummary: DSH_CURSOR_COST other than exact 1 stays disabled and is read every call", async () => {
  let calls = 0;
  const getUsage = async () => {
    calls += 1;
    return { cost: { chargedCents: 2 } };
  };
  const prevCost = process.env.DSH_CURSOR_COST;
  try {
    for (const value of ["0", "true", "", " 1"]) {
      process.env.DSH_CURSOR_COST = value;
      const { line, raw, stored } = await captureTurnLine(getUsage);
      assert.equal(calls, 0, JSON.stringify(value));
      assertCostOmitted(line, raw);
      assert.deepEqual(stored, []);
    }
    process.env.DSH_CURSOR_COST = "1";
    const enabled = await captureTurnLine(getUsage);
    assert.equal(calls, 1);
    assert.equal(enabled.line.costStatus, "ok");
    assert.equal(enabled.line.chargedCentsAgentTotal, 2);
    assert.equal(enabled.line.chargedCentsTurn, 2);
    delete process.env.DSH_CURSOR_COST;
    const again = await captureTurnLine(getUsage);
    assert.equal(calls, 1);
    assertCostOmitted(again.line, again.raw);
    assert.deepEqual(again.stored, []);
  } finally {
    if (prevCost === undefined) delete process.env.DSH_CURSOR_COST;
    else process.env.DSH_CURSOR_COST = prevCost;
  }
});

test("turnSummary: costStatus no_method when getUsage is absent", async () => {
  assert.deepEqual(await loadAgentChargedTotal(undefined), { status: "no_method" });
  const { line, stored } = await captureSummary(undefined);
  assert.equal(line.costStatus, "no_method");
  assert.equal(line.chargedCentsAgentTotal, undefined);
  assert.equal(line.chargedCentsTurn, undefined);
  assertNoCostError(line);
  assert.deepEqual(stored, []);
});

test("turnSummary: costStatus timeout when the injected timer wins", async () => {
  setTurnDebugGetUsageTimeoutMsForTests(0);
  // The production timer is unref'd, so a hanging getUsage alone lets the event loop drain.
  const keepAlive = setInterval(() => {}, 1000);
  try {
    const hang = () => new Promise<{ cost?: { chargedCents?: number } }>(() => {});
    const loaded = await loadAgentChargedTotal(hang);
    assert.deepEqual(loaded, { status: "timeout" });
    const { line, raw, stored } = await captureSummary(hang);
    assert.equal(line.costStatus, "timeout");
    assert.equal(line.chargedCentsAgentTotal, undefined);
    assertNoCostError(line);
    assert.equal(raw.includes("Error"), false);
    assert.deepEqual(stored, []);
  } finally {
    clearInterval(keepAlive);
  }
});

test("turnSummary: an error whose text says timeout is still costStatus error", async () => {
  const secret = "timeout-text-secret-SHOULD_NOT_LEAK";
  const loaded = await loadAgentChargedTotal(async () => {
    throw new Error(`timeout ${secret}`);
  });
  assert.equal(loaded.status, "error");
  assert.equal(JSON.stringify(loaded).includes("timeout"), false);
  assert.equal(JSON.stringify(loaded).includes(secret), false);
  const { line, raw } = await captureSummary(async () => {
    throw new Error(`timeout ${secret}`);
  });
  assert.equal(line.costStatus, "error");
  assert.equal(raw.includes(secret), false);
  assert.equal(raw.includes("timeout"), false);
});

test("turnSummary: costStatus error keeps feature_unavailable and drops the message", async () => {
  const secret = "sk-live-SECRETLOOKING0001";
  const getUsage = async () => {
    const err = new Error(`bearer ${secret} in the message`);
    (err as Error & { code?: string }).code = "feature_unavailable";
    throw err;
  };
  const loaded = await loadAgentChargedTotal(getUsage);
  assert.equal(loaded.status, "error");
  assert.equal(loaded.errorCode, "feature_unavailable");
  assert.equal(loaded.errorName, "Error");
  assert.equal(JSON.stringify(loaded).includes(secret), false);
  const { line, raw } = await captureSummary(getUsage);
  assert.equal(line.costStatus, "error");
  assert.equal(line.costErrorCode, "feature_unavailable");
  assert.equal(line.costErrorName, "Error");
  assert.equal(line.costErrorStatus, undefined);
  assert.equal(line.chargedCentsAgentTotal, undefined);
  assert.equal(raw.includes(secret), false);
  assert.equal(raw.includes("bearer"), false);
  assert.equal(raw.includes("stack"), false);
  const file = path.join(isolatedRoot, "debug.log");
  assert.equal(fs.readFileSync(file, "utf8").includes(secret), false);
});

test("turnSummary: costStatus error with status 403 and no code", async () => {
  const secret = "status-secret-SHOULD_NOT_LEAK";
  const getUsage = async () => {
    const err = new Error(secret);
    (err as Error & { status?: number }).status = 403;
    throw err;
  };
  const { line, raw, stored } = await captureSummary(getUsage);
  assert.equal(line.costStatus, "error");
  assert.equal(line.costErrorStatus, 403);
  assert.equal(line.costErrorCode, undefined);
  assert.equal(line.costErrorName, "Error");
  assert.equal(raw.includes(secret), false);
  assert.deepEqual(stored, []);
  const fractional = await loadAgentChargedTotal(async () => {
    const err = new Error(secret);
    (err as Error & { status?: number }).status = 403.5;
    throw err;
  });
  assert.equal(fractional.status, "error");
  assert.equal(fractional.errorStatus, undefined);
  assert.equal(JSON.stringify(fractional).includes(secret), false);
});

test("turnSummary: a cost error code that fails the token filter is omitted", async () => {
  const secret = "filter-secret-SHOULD_NOT_LEAK";
  const failing = `!!! ${"A".repeat(80)}`;
  const getUsage = async () => {
    const err = new Error(secret);
    (err as Error & { code?: string }).code = failing;
    throw err;
  };
  const { line, raw } = await captureSummary(getUsage);
  assert.equal(line.costStatus, "error");
  assert.equal(line.costErrorCode, undefined);
  assert.equal(Object.hasOwn(line, "costErrorCode"), false);
  assert.equal(line.costErrorName, "Error");
  assert.equal(raw.includes(failing), false);
  assert.equal(raw.includes(secret), false);

  const longCode = `${"B".repeat(70)} tail`;
  const truncated = await loadAgentChargedTotal(async () => {
    const err = new Error(secret);
    (err as Error & { code?: string }).code = longCode;
    throw err;
  });
  assert.equal(truncated.errorCode, "B".repeat(64));
  const longName = "N".repeat(80);
  const named = await loadAgentChargedTotal(() => {
    const err = new Error(secret);
    err.name = longName;
    throw err;
  });
  assert.equal(named.status, "error");
  assert.equal(named.errorName, "N".repeat(64));
  assert.equal(JSON.stringify(named).includes(secret), false);
  const badName = await loadAgentChargedTotal(() => {
    const err = new Error(secret);
    err.name = "Not A Name";
    throw err;
  });
  assert.equal(badName.errorName, undefined);
  assert.equal(JSON.stringify(badName).includes("Not A Name"), false);
});

test("turnSummary: a synchronous getUsage throw is costStatus error and is not unhandled", async () => {
  const secret = "sync-throw-secret-SHOULD_NOT_LEAK";
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    const loaded = await loadAgentChargedTotal(() => {
      throw new Error(secret);
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(unhandled.length, 0);
    assert.equal(loaded.status, "error");
    assert.equal(loaded.errorName, "Error");
    assert.equal(JSON.stringify(loaded).includes(secret), false);
    const { line, raw } = await captureSummary(() => {
      throw new Error(secret);
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(unhandled.length, 0);
    assert.equal(line.costStatus, "error");
    assert.equal(raw.includes(secret), false);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("turnSummary: costStatus empty when chargedCents is not a number", async () => {
  assert.deepEqual(await loadAgentChargedTotal(async () => ({})), { status: "empty" });
  assert.deepEqual(await loadAgentChargedTotal(async () => ({ cost: {} })), { status: "empty" });
  assert.deepEqual(await loadAgentChargedTotal(async () => ({ cost: { chargedCents: "1" as unknown as number } })), { status: "empty" });
  const { line, stored } = await captureSummary(async () => ({ cost: {} }));
  assert.equal(line.costStatus, "empty");
  assert.equal(line.chargedCentsAgentTotal, undefined);
  assert.equal(line.chargedCentsTurn, undefined);
  assertNoCostError(line);
  assert.deepEqual(stored, []);
});

test("turnSummary: costErrorName is err.name, not the constructor name", async () => {
  class p extends Error {
    name = "UnknownAgentError";
  }
  const secret = "name-secret-SHOULD_NOT_LEAK";
  const { line, raw } = await captureSummary(() => {
    throw new p(secret);
  });
  assert.equal(p.name, "p");
  assert.equal(line.costStatus, "error");
  assert.equal(line.costErrorName, "UnknownAgentError");
  assert.equal(raw.includes(secret), false);
  assert.equal(raw.includes(`"costErrorName":"p"`), false);
});

test("turnSummary: a throwing cost error getter is costStatus error and is not unhandled", async () => {
  const secret = "getter-secret-SHOULD_NOT_LEAK";
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  process.on("uncaughtException", onUnhandled);
  try {
    const getUsage = () => {
      const err = new Error("plain");
      Object.defineProperty(err, "code", {
        get() {
          throw new Error(secret);
        },
      });
      throw err;
    };
    const loaded = await loadAgentChargedTotal(getUsage);
    assert.deepEqual(loaded, { status: "error" });
    const { line, raw } = await captureSummary(getUsage);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(unhandled.length, 0);
    assert.equal(line.costStatus, "error");
    assertNoCostError(line);
    assert.equal(raw.includes(secret), false);
  } finally {
    process.off("unhandledRejection", onUnhandled);
    process.off("uncaughtException", onUnhandled);
  }
});

test("turnSummary: NaN chargedCents is empty and does not store a total", async () => {
  const loaded = await loadAgentChargedTotal(async () => ({ cost: { chargedCents: Number.NaN } }));
  assert.deepEqual(loaded, { status: "empty" });
  const { line, stored } = await captureSummary(async () => ({ cost: { chargedCents: Number.NaN } }));
  assert.equal(line.costStatus, "empty");
  assert.equal(line.chargedCentsAgentTotal, undefined);
  assert.equal(line.chargedCentsTurn, undefined);
  assert.deepEqual(stored, []);
});

test("turnSummary: a throwing stderr.write on the disabled path does not escape scheduleTurnSummary", () => {
  process.env.DSH_CURSOR_DEBUG = "1";
  delete process.env.DSH_CURSOR_COST;
  let calls = 0;
  let stderrWrites = 0;
  const orig = process.stderr.write;
  process.stderr.write = (() => {
    stderrWrites += 1;
    throw new Error("stderr write failed");
  }) as typeof process.stderr.write;
  try {
    assert.doesNotThrow(() => {
      scheduleTurnSummary(
        base,
        async () => {
          calls += 1;
          return { cost: { chargedCents: 1 } };
        },
        undefined,
        () => {},
      );
    });
    assert.equal(calls, 0);
    assert.equal(stderrWrites, 1);
  } finally {
    process.stderr.write = orig;
  }
});

test("turnSummary: a throwing stderr.write with COST=1 does not become an unhandledRejection", async () => {
  process.env.DSH_CURSOR_DEBUG = "1";
  const prevCost = process.env.DSH_CURSOR_COST;
  process.env.DSH_CURSOR_COST = "1";
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  const orig = process.stderr.write;
  let stderrWrites = 0;
  process.stderr.write = (() => {
    stderrWrites += 1;
    throw new Error("stderr write failed");
  }) as typeof process.stderr.write;
  try {
    let calls = 0;
    scheduleTurnSummary(
      base,
      async () => {
        calls += 1;
        return { cost: { chargedCents: 4 } };
      },
      undefined,
      () => {},
    );
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls, 1);
    assert.equal(unhandled.length, 0);
    assert.equal(stderrWrites, 1);
  } finally {
    process.stderr.write = orig;
    process.off("unhandledRejection", onUnhandled);
    if (prevCost === undefined) delete process.env.DSH_CURSOR_COST;
    else process.env.DSH_CURSOR_COST = prevCost;
  }
});

test("turnSummary: re-enabling COST charges growth since the last COST=1 total", async () => {
  const prevCost = process.env.DSH_CURSOR_COST;
  const totals = [12, 30];
  let calls = 0;
  let previous: number | undefined;
  const getUsage = async () => {
    const total = totals[calls];
    calls += 1;
    return { cost: { chargedCents: total } };
  };
  try {
    process.env.DSH_CURSOR_COST = "1";
    const first = await captureTurnLine(getUsage, previous);
    assert.equal(previous, undefined);
    assert.equal(calls, 1);
    assert.equal(first.line.costStatus, "ok");
    assert.equal(first.line.chargedCentsAgentTotal, 12);
    assert.equal(first.line.chargedCentsTurn, first.line.chargedCentsAgentTotal);
    assert.deepEqual(first.stored, [12]);
    previous = first.stored[0];

    delete process.env.DSH_CURSOR_COST;
    const off = await captureTurnLine(getUsage, previous);
    assert.equal(calls, 1);
    assert.equal(off.line.costStatus, "disabled");
    assert.deepEqual(off.stored, []);
    assert.equal(previous, 12);

    process.env.DSH_CURSOR_COST = "1";
    const again = await captureTurnLine(getUsage, previous);
    assert.equal(calls, 2);
    assert.equal(again.line.costStatus, "ok");
    assert.equal(again.line.chargedCentsAgentTotal, 30);
    assert.equal(again.line.chargedCentsTurn, again.line.chargedCentsAgentTotal - first.line.chargedCentsAgentTotal);
    assert.deepEqual(again.stored, [30]);
  } finally {
    if (prevCost === undefined) delete process.env.DSH_CURSOR_COST;
    else process.env.DSH_CURSOR_COST = prevCost;
  }
});

test("turnSummary: costStatus ok when chargedCents is 0", async () => {
  const loaded = await loadAgentChargedTotal(async () => ({ cost: { chargedCents: 0 } }));
  assert.deepEqual(loaded, { status: "ok", total: 0 });
  const { line, stored } = await captureSummary(async () => ({ cost: { chargedCents: 0 } }));
  assert.equal(line.costStatus, "ok");
  assert.equal(line.chargedCentsAgentTotal, 0);
  assert.equal(line.chargedCentsTurn, 0);
  assertNoCostError(line);
  assert.deepEqual(stored, [0]);
});
