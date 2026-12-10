/**
 * On-disk resume records for Cursor agents (default off via `DSH_CURSOR_RESUME`).
 *
 * `resumeEnabled()` reads `DSH_CURSOR_RESUME === "1"` once at module load; tests reset via
 * `resetResumeModuleStateForTests()`.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { providerRoot, writeDebugLine } from "./debug-log.js";
import { hash } from "./prompt.js";
let resumeEnabledFlag = process.env.DSH_CURSOR_RESUME === "1";
export function resumeEnabled() {
    return resumeEnabledFlag;
}
const MAX_SESSION_FILES = 1024;
const DEFAULT_TTL_HOURS = 24;
const PURGE_INTERVAL_MS = 60 * 60_000;
let tmpCounter = 0;
let stateRoot;
let warnedRelativeStateDir = false;
let lazyInitialized = false;
let purgeTimer;
const queues = new Map();
let queueHoldArmedForTests = false;
let queueHoldWaiters = [];
let atomicWriteGate;
let releaseAtomicWriteGate;
/** Test hook: block `atomicWriteJson` after tmp write until released (simulates rename race). */
export function armAtomicWriteHoldForTests() {
    atomicWriteGate = new Promise((resolve) => {
        releaseAtomicWriteGate = resolve;
    });
}
/** Test hook. */
export function releaseAtomicWriteHoldForTests() {
    releaseAtomicWriteGate?.();
    atomicWriteGate = undefined;
    releaseAtomicWriteGate = undefined;
}
/** Test hook: block queued disk work until `releaseResumeQueueHoldForTests()`. */
export function armResumeQueueHoldForTests() {
    queueHoldArmedForTests = true;
}
/** Test hook: unblock queued disk work held by `armResumeQueueHoldForTests()`. */
export function releaseResumeQueueHoldForTests() {
    queueHoldArmedForTests = false;
    for (const wake of queueHoldWaiters)
        wake();
    queueHoldWaiters = [];
}
async function awaitResumeQueueHoldForTests() {
    if (!queueHoldArmedForTests)
        return;
    await new Promise((resolve) => {
        if (!queueHoldArmedForTests) {
            resolve();
            return;
        }
        queueHoldWaiters.push(resolve);
    });
}
/** One-way fingerprint of the API key; never the key or a prefix. */
export function apiKeyFingerprint(apiKey) {
    return createHash("sha256").update(apiKey, "utf8").digest("hex");
}
function basenameFor(sessionKey, requestedSignature) {
    return `${hash(`${sessionKey}\0${requestedSignature}`)}.json`;
}
function queueKey(sessionKey, requestedSignature) {
    return hash(`${sessionKey}\0${requestedSignature}`);
}
function ttlMs() {
    const raw = process.env.DSH_CURSOR_RESUME_TTL_HOURS;
    if (raw === undefined || raw === "")
        return DEFAULT_TTL_HOURS * 3_600_000;
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0)
        return DEFAULT_TTL_HOURS * 3_600_000;
    return n * 3_600_000;
}
function resolveStateRoot() {
    const configured = process.env.DSH_CURSOR_STATE_DIR;
    if (configured) {
        if (path.isAbsolute(configured))
            return configured;
        if (!warnedRelativeStateDir) {
            warnedRelativeStateDir = true;
            writeDebugLine(`DSH_CURSOR_STATE_DIR=${JSON.stringify(configured)} is not absolute; using default state directory`);
        }
    }
    return path.join(providerRoot(), "state");
}
function sessionsDir() {
    if (!stateRoot)
        stateRoot = resolveStateRoot();
    return path.join(stateRoot, "sessions");
}
function queueFor(key) {
    let q = queues.get(key);
    if (!q) {
        q = { chain: Promise.resolve(), generation: 0, inFlight: 0 };
        queues.set(key, q);
    }
    return q;
}
function chmodDir0700(dir) {
    try {
        fs.chmodSync(dir, 0o700);
    }
    catch {
        /* Windows: POSIX mode bits are ignored; user profile ACLs apply. */
    }
}
function ensureLazyInit() {
    if (lazyInitialized)
        return;
    lazyInitialized = true;
    const root = resolveStateRoot();
    stateRoot = root;
    const sessions = sessionsDir();
    fs.mkdirSync(sessions, { recursive: true, mode: 0o700 });
    chmodDir0700(root);
    chmodDir0700(sessions);
    purgeExpiredAndCap();
    purgeTimer = setInterval(() => purgeExpiredAndCap(), PURGE_INTERVAL_MS);
    purgeTimer.unref?.();
}
function sessionFilePath(sessionKey, requestedSignature) {
    return path.join(sessionsDir(), basenameFor(sessionKey, requestedSignature));
}
function readRecordFile(filePath) {
    let raw;
    try {
        raw = fs.readFileSync(filePath, "utf8");
    }
    catch (err) {
        if (errorCode(err) === "ENOENT")
            return undefined;
        return undefined;
    }
    try {
        return JSON.parse(raw);
    }
    catch {
        try {
            fs.unlinkSync(filePath);
        }
        catch {
            /* corrupt file removal best effort */
        }
        return undefined;
    }
}
function isExpired(record) {
    return Date.now() - record.updatedAt > ttlMs();
}
function listSessionFiles() {
    const dir = sessionsDir();
    let names;
    try {
        names = fs.readdirSync(dir);
    }
    catch {
        return [];
    }
    const out = [];
    for (const name of names) {
        if (!name.endsWith(".json"))
            continue;
        const filePath = path.join(dir, name);
        try {
            const record = readRecordFile(filePath);
            if (record && typeof record.updatedAt === "number") {
                out.push({ path: filePath, updatedAt: record.updatedAt });
            }
        }
        catch {
            /* skip */
        }
    }
    return out;
}
function purgeExpiredAndCap() {
    if (!resumeEnabled())
        return;
    try {
        ensureLazyInit();
    }
    catch {
        return;
    }
    const dir = sessionsDir();
    let names;
    try {
        names = fs.readdirSync(dir);
    }
    catch {
        return;
    }
    const ttl = ttlMs();
    const now = Date.now();
    const survivors = [];
    for (const name of names) {
        if (!name.endsWith(".json"))
            continue;
        const filePath = path.join(dir, name);
        const record = readRecordFile(filePath);
        if (!record)
            continue;
        if (now - record.updatedAt > ttl) {
            try {
                fs.unlinkSync(filePath);
            }
            catch {
                /* */
            }
            continue;
        }
        survivors.push({ path: filePath, updatedAt: record.updatedAt });
    }
    if (survivors.length <= MAX_SESSION_FILES)
        return;
    survivors.sort((a, b) => a.updatedAt - b.updatedAt);
    const drop = survivors.length - MAX_SESSION_FILES;
    for (let i = 0; i < drop; i++) {
        try {
            fs.unlinkSync(survivors[i].path);
        }
        catch {
            /* */
        }
    }
}
async function atomicWriteJson(filePath, data) {
    const dir = path.dirname(filePath);
    const base = path.basename(filePath);
    const tmp = path.join(dir, `${base}.${process.pid}.${++tmpCounter}.tmp`);
    const body = JSON.stringify(data);
    fs.writeFileSync(tmp, body, { mode: 0o600, encoding: "utf8" });
    try {
        fs.chmodSync(tmp, 0o600);
    }
    catch {
        /* Windows: POSIX mode bits are ignored. */
    }
    if (atomicWriteGate)
        await atomicWriteGate;
    fs.renameSync(tmp, filePath);
    try {
        fs.chmodSync(filePath, 0o600);
    }
    catch {
        /* */
    }
}
function enqueue(key, generationAtEnqueue, work) {
    const q = queueFor(key);
    q.inFlight += 1;
    q.chain = q.chain
        .then(async () => {
        if (generationAtEnqueue !== q.generation)
            return;
        await awaitResumeQueueHoldForTests();
        if (generationAtEnqueue !== q.generation)
            return;
        await work();
    })
        .catch((err) => {
        writeDebugLine(`resume I/O error: ${err instanceof Error ? err.message : String(err)}`);
    })
        .finally(() => {
        q.inFlight = Math.max(0, q.inFlight - 1);
    });
}
export function loadResumeRecord(sessionKey, requestedSignature) {
    if (!resumeEnabled())
        return undefined;
    const key = queueKey(sessionKey, requestedSignature);
    const q = queues.get(key);
    if (q && q.inFlight > 0)
        return undefined;
    try {
        ensureLazyInit();
    }
    catch (err) {
        writeDebugLine(`resume load init failed: ${err instanceof Error ? err.message : String(err)}`);
        return undefined;
    }
    const filePath = sessionFilePath(sessionKey, requestedSignature);
    const record = readRecordFile(filePath);
    if (!record)
        return undefined;
    if (isExpired(record)) {
        deleteResumeRecord(sessionKey, requestedSignature);
        return undefined;
    }
    return record;
}
export function saveResumeRecord(sessionKey, requestedSignature, record) {
    if (!resumeEnabled())
        return -1;
    if (!record.agentId)
        return -1;
    try {
        ensureLazyInit();
    }
    catch (err) {
        writeDebugLine(`resume save init failed: ${err instanceof Error ? err.message : String(err)}`);
        return -1;
    }
    const key = queueKey(sessionKey, requestedSignature);
    const q = queueFor(key);
    const gen = q.generation;
    enqueue(key, gen, async () => {
        purgeExpiredAndCap();
        const filePath = sessionFilePath(sessionKey, requestedSignature);
        await atomicWriteJson(filePath, record);
    });
    return gen;
}
/**
 * Invalidate the on-disk checkpoint before a new turn advances the agent.
 * Bumps generation, drains in-flight writes for this key, deletes the file, and
 * returns whether the checkpoint file is gone (after the drain, checks `fs.existsSync`
 * and `readRecordFile(filePath) === undefined`).
 */
export async function awaitClearResumeRecord(sessionKey, requestedSignature) {
    if (!resumeEnabled())
        return true;
    const key = queueKey(sessionKey, requestedSignature);
    const q = queueFor(key);
    try {
        ensureLazyInit();
    }
    catch (err) {
        writeDebugLine(`resume clear init failed: ${err instanceof Error ? err.message : String(err)}`);
        return false;
    }
    const filePath = sessionFilePath(sessionKey, requestedSignature);
    if (q.inFlight === 0 && !fs.existsSync(filePath) && readRecordFile(filePath) === undefined) {
        return true;
    }
    q.generation += 1;
    try {
        await q.chain;
    }
    catch {
        /* per-key chain already logs */
    }
    const gen = q.generation;
    enqueue(key, gen, async () => {
        const filePath = sessionFilePath(sessionKey, requestedSignature);
        try {
            fs.unlinkSync(filePath);
        }
        catch (err) {
            if (errorCode(err) !== "ENOENT") {
                writeDebugLine(`resume delete failed: ${err instanceof Error ? err.message : String(err)}`);
            }
        }
    });
    try {
        await q.chain;
    }
    catch {
        /* logged */
    }
    try {
        if (fs.existsSync(filePath))
            fs.unlinkSync(filePath);
    }
    catch (err) {
        if (errorCode(err) !== "ENOENT") {
            writeDebugLine(`resume sync unlink failed: ${err instanceof Error ? err.message : String(err)}`);
            return false;
        }
    }
    if (fs.existsSync(filePath))
        return false;
    return readRecordFile(filePath) === undefined;
}
export function deleteResumeRecord(sessionKey, requestedSignature) {
    if (!resumeEnabled())
        return;
    const key = queueKey(sessionKey, requestedSignature);
    const q = queueFor(key);
    q.generation += 1;
    enqueue(key, q.generation, async () => {
        try {
            ensureLazyInit();
        }
        catch {
            return;
        }
        const filePath = sessionFilePath(sessionKey, requestedSignature);
        try {
            fs.unlinkSync(filePath);
        }
        catch (err) {
            if (errorCode(err) !== "ENOENT") {
                writeDebugLine(`resume delete failed: ${err instanceof Error ? err.message : String(err)}`);
            }
        }
    });
}
export function queueResumeCostPatch(ctx, chargedTotal) {
    if (!resumeEnabled())
        return;
    if (ctx.generation < 0)
        return;
    const key = queueKey(ctx.sessionKey, ctx.requestedSignature);
    const gen = ctx.generation;
    enqueue(key, gen, async () => {
        try {
            ensureLazyInit();
        }
        catch {
            return;
        }
        const filePath = sessionFilePath(ctx.sessionKey, ctx.requestedSignature);
        const existing = readRecordFile(filePath);
        if (!existing)
            return;
        if (existing.agentId !== ctx.agentId || existing.updatedAt !== ctx.updatedAt)
            return;
        const q = queueFor(key);
        if (gen !== q.generation)
            return;
        const next = { ...existing, lastChargedCentsTotal: chargedTotal };
        await atomicWriteJson(filePath, next);
    });
}
export function flushResumeIO() {
    const tails = [...queues.values()].map((q) => q.chain);
    if (!tails.length)
        return Promise.resolve();
    return Promise.all(tails).then(() => undefined);
}
export function paramsEqual(a, b) {
    return JSON.stringify(a ?? []) === JSON.stringify(b ?? []);
}
function errorCode(err) {
    if (typeof err === "object" && err !== null && "code" in err) {
        const code = err.code;
        if (typeof code === "string")
            return code;
    }
    return undefined;
}
function stopPurgeTimer() {
    if (purgeTimer) {
        clearInterval(purgeTimer);
        purgeTimer = undefined;
    }
}
/** Test hook: simulate a new process (re-read flag, stop timer, clear in-memory queue state). */
export function resetResumeModuleStateForTests() {
    resumeEnabledFlag = process.env.DSH_CURSOR_RESUME === "1";
    stopPurgeTimer();
    queues.clear();
    lazyInitialized = false;
    stateRoot = undefined;
    warnedRelativeStateDir = false;
    queueHoldArmedForTests = false;
    queueHoldWaiters = [];
    releaseResumeQueueHoldForTests();
    releaseAtomicWriteHoldForTests();
}
/** Test hook. */
export function resumeStateDirInitializedForTests() {
    return lazyInitialized;
}
/** Test hook. */
export function resumePurgeTimerActiveForTests() {
    return purgeTimer !== undefined;
}
/** Test hook: path to a persisted session file when initialized. */
export function resumeSessionFilePathForTests(sessionKey, requestedSignature) {
    return sessionFilePath(sessionKey, requestedSignature);
}
/** Test hook: resolved state root (may mkdir on first save). */
export function resumeStateRootForTests() {
    return resolveStateRoot();
}
