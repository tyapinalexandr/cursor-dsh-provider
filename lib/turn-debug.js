/**
 * One structured debug line per Cursor turn when `DSH_CURSOR_DEBUG` is set.
 * `agent.getUsage()` runs only when `DSH_CURSOR_COST` is exactly `"1"`.
 */
import { writeDebugLine } from "./debug-log.js";
export const TURN_DEBUG_GET_USAGE_TIMEOUT_MS = 2000;
export function turnDebugEnabled() {
    return Boolean(process.env.DSH_CURSOR_DEBUG);
}
/** Prefix for a DSH session id, matching informal debug lines in `session.ts`. */
export function safeSessionIdPrefix(sessionKey) {
    return sessionKey.slice(0, 12);
}
export function tokenSourcesForTurn(modelCalls) {
    const estimated = modelCalls > 1;
    const inputSource = estimated ? "estimated" : "exact";
    return {
        inputSource,
        outputSource: "exact",
        cacheReadSource: inputSource,
        cacheWriteSource: inputSource,
    };
}
export function turnSummaryTokens(usage, modelCalls) {
    if (!usage)
        return undefined;
    const sources = tokenSourcesForTurn(modelCalls);
    return {
        input: usage.inputTokens ?? 0,
        output: usage.outputTokens ?? 0,
        cacheRead: usage.cacheReadTokens ?? 0,
        cacheWrite: usage.cacheWriteTokens ?? 0,
        ...sources,
    };
}
/** Wins the race only from the timeout branch. Never match this by error text. */
const usageTimeoutSentinel = Symbol("usage-timeout");
const COST_ERROR_TOKEN = /^[A-Za-z0-9_.-]+$/;
const COST_ERROR_TOKEN_MAX = 64;
let getUsageTimeoutMsForTests;
/** Test hook. `undefined` restores `TURN_DEBUG_GET_USAGE_TIMEOUT_MS`. */
export function setTurnDebugGetUsageTimeoutMsForTests(ms) {
    getUsageTimeoutMsForTests = ms;
}
function getUsageTimeoutMs() {
    return getUsageTimeoutMsForTests ?? TURN_DEBUG_GET_USAGE_TIMEOUT_MS;
}
export function chargedCentsFromTotal(total, previousTotal) {
    const baseline = previousTotal ?? 0;
    return { chargedCentsAgentTotal: total, chargedCentsTurn: total - baseline };
}
/** Truncate to 64, then keep the whole value only if it matches the token pattern. Do not strip characters. */
function costErrorToken(value) {
    if (typeof value !== "string")
        return undefined;
    const clipped = value.slice(0, COST_ERROR_TOKEN_MAX);
    return COST_ERROR_TOKEN.test(clipped) ? clipped : undefined;
}
/** `code`, integer `status`, and `name` only. Message and stack are not read. A throwing accessor yields no fields. */
function costErrorFields(err) {
    try {
        if (typeof err !== "object" || err === null)
            return {};
        const record = err;
        const fields = {};
        const code = costErrorToken(record.code);
        if (code !== undefined)
            fields.errorCode = code;
        if (typeof record.status === "number" && Number.isInteger(record.status))
            fields.errorStatus = record.status;
        const name = costErrorToken(record.name);
        if (name !== undefined)
            fields.errorName = name;
        return fields;
    }
    catch {
        return {};
    }
}
export async function loadAgentChargedTotal(getUsage) {
    if (!getUsage)
        return { status: "no_method" };
    let timer;
    try {
        // `getUsage()` stays inside the try so a synchronous throw is `error`, not an unhandled exception.
        const result = await Promise.race([
            getUsage(),
            new Promise((resolve) => {
                timer = setTimeout(() => resolve(usageTimeoutSentinel), getUsageTimeoutMs());
                timer.unref?.();
            }),
        ]);
        if (result === usageTimeoutSentinel)
            return { status: "timeout" };
        const total = result?.cost?.chargedCents;
        if (!Number.isFinite(total))
            return { status: "empty" };
        return { status: "ok", total };
    }
    catch (err) {
        return { status: "error", ...costErrorFields(err) };
    }
    finally {
        if (timer)
            clearTimeout(timer);
    }
}
export function emitTurnSummary(summary) {
    if (!turnDebugEnabled())
        return;
    writeDebugLine(`turnSummary ${JSON.stringify(summary)}`);
}
export function emitTurnFinish(payload) {
    if (!turnDebugEnabled())
        return;
    writeDebugLine(`turnFinish ${JSON.stringify(payload)}`);
}
export function safeEmitTurnFinish(payload) {
    try {
        emitTurnFinish(payload);
    }
    catch {
        // Debug output must not affect the turn or scheduleTurnSummary.
    }
}
function safeEmit(summary) {
    try {
        emitTurnSummary(summary);
    }
    catch {
        // nowhere to write, stderr is the failing channel
    }
}
/** Does not block the caller. With cost enabled, may await up to `TURN_DEBUG_GET_USAGE_TIMEOUT_MS` before the debug line. */
export function scheduleTurnSummary(base, getUsage, previousChargedTotal, storeChargedTotal) {
    if (!turnDebugEnabled())
        return;
    // Exact "1" only, re-read every call (no trim, no module-load cache). Before the async thunk, so getUsage is not called and the timer does not start.
    if (process.env.DSH_CURSOR_COST !== "1") {
        safeEmit({ ...base, costStatus: "disabled" });
        return;
    }
    void (async () => {
        const loaded = await loadAgentChargedTotal(getUsage);
        const summary = { ...base, costStatus: loaded.status };
        if (loaded.status === "error") {
            if (loaded.errorCode !== undefined)
                summary.costErrorCode = loaded.errorCode;
            if (loaded.errorStatus !== undefined)
                summary.costErrorStatus = loaded.errorStatus;
            if (loaded.errorName !== undefined)
                summary.costErrorName = loaded.errorName;
        }
        if (loaded.total !== undefined) {
            storeChargedTotal(loaded.total);
            const charged = chargedCentsFromTotal(loaded.total, previousChargedTotal);
            summary.chargedCentsAgentTotal = charged.chargedCentsAgentTotal;
            summary.chargedCentsTurn = charged.chargedCentsTurn;
        }
        safeEmit(summary);
    })();
}
