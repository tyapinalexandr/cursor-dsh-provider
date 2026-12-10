/**
 * Split Cursor's inclusive `inputTokens` into disjoint buckets.
 *
 * Cursor counts cache reads and writes inside the prompt, DSH adds the three buckets up, so
 * subtracting the cache parts here is what keeps the context total from being double-counted.
 * Negative prompts are clamped: a provider reporting more cache than prompt is a bug on their
 * side, and the run still has to render something sane.
 */
export function buckets(usage) {
    const cacheRead = usage.cacheReadTokens ?? 0;
    const cacheWrite = usage.cacheWriteTokens ?? 0;
    const input = Math.max(0, (usage.inputTokens ?? 0) - cacheRead - cacheWrite);
    const output = usage.outputTokens ?? 0;
    return { input, output, cacheRead, cacheWrite, total: input + cacheRead + cacheWrite + output };
}
/** Tokens Cursor adds on top of the transcript (its own prompt and rules), per model id. */
const overheadByModel = new Map();
/** Cursor's own prompt size for a model, or `0` before the first calibrating run. */
export function cursorOverhead(modelId) {
    return overheadByModel.get(modelId) ?? 0;
}
/** Test hook: forget every calibration. */
export function resetCursorOverhead() {
    overheadByModel.clear();
}
/**
 * Record Cursor's overhead for a model from a single-call run.
 *
 * One model call means the whole run is one exact request, so its distance from the transcript
 * estimate is Cursor's own share. Multi-call runs are useless here: they sum several requests
 * and would inflate the estimate for later turns.
 */
export function calibrateOverhead(modelId, usage, transcriptTokens) {
    if (!usage)
        return;
    const actual = buckets(usage).total;
    overheadByModel.set(modelId, Math.max(0, actual - transcriptTokens));
}
/**
 * DSH usage for a finished run.
 *
 * A single-call run is one exact request, so its buckets are reported as they are. A multi-call
 * run includes requests DSH never sees (hidden tool steps), so its cumulative input is not a
 * context size at all: keep each bucket's share of the prompt but rescale the prompt to
 * `estimatedContext`, while output stays the run's real output.
 */
export function runUsage(usage, calls, estimatedContext) {
    if (!usage)
        return undefined;
    const { input, output, cacheRead, cacheWrite } = buckets(usage);
    const prompt = input + cacheRead + cacheWrite;
    if (calls <= 1 || estimatedContext <= 0 || prompt <= 0) {
        return { inputTokens: input, outputTokens: output, cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite };
    }
    const scale = estimatedContext / prompt;
    const scaledRead = Math.round(cacheRead * scale);
    const scaledWrite = Math.round(cacheWrite * scale);
    return {
        inputTokens: Math.max(0, estimatedContext - scaledRead - scaledWrite),
        outputTokens: output,
        cacheReadTokens: scaledRead,
        cacheWriteTokens: scaledWrite,
    };
}
