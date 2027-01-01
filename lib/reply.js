/**
 * One DSH model call as `StreamChunk` values.
 *
 * DSH expects every `block-start` closed by a `block-end` carrying the full block, usage before
 * the terminal `finish`, and nothing after it. Tool arguments are raw JSON strings.
 *
 * `message` mirrors the reply in the transcript shape the session core reads (`text`,
 * `thinking`, `toolCall` blocks), so fingerprints and token estimates match what DSH sends back.
 */
import { cursorFailureCode } from "./overflow.js";
/** Error codes outside DSH's default retry list: a half-finished Cursor run must not be replayed. */
export const ERROR_CODES = {
    error: "CURSOR_RUN_FAILED",
    aborted: "ABORTED",
    missingKey: "MISSING_CREDENTIAL",
    rateLimited: "CURSOR_RATE_LIMITED",
};
/** Push-to-pull bridge: the turn pushes chunks, the adapter's generator pulls them. */
export class ChunkQueue {
    items = [];
    done = false;
    waker;
    push(chunk) {
        if (this.done)
            return;
        this.items.push(chunk);
        this.wake();
    }
    end() {
        this.done = true;
        this.wake();
    }
    wake() {
        const w = this.waker;
        this.waker = undefined;
        w?.();
    }
    async *[Symbol.asyncIterator]() {
        for (;;) {
            while (this.items.length)
                yield this.items.shift();
            if (this.done)
                return;
            await new Promise((r) => (this.waker = r));
        }
    }
}
export class Reply {
    message = { role: "assistant", content: [] };
    usage;
    stopReason;
    errorMessage;
    open;
    nextIndex = 0;
    ended = false;
    sink;
    constructor(sink) {
        this.sink = sink;
    }
    get content() {
        return this.message.content;
    }
    thinking(chunk) {
        this.append("thinking", chunk);
    }
    text(chunk) {
        this.append("text", chunk);
    }
    toolCalls(calls) {
        this.close();
        const seen = new Set();
        for (const call of calls) {
            if (seen.has(call.id))
                continue;
            seen.add(call.id);
            const args = call.arguments ?? {};
            this.content.push({ type: "toolCall", id: call.id, name: call.name, arguments: args });
            const index = this.nextIndex++;
            const raw = JSON.stringify(args);
            this.sink.push({ type: "block-start", index, blockType: "tool-call" });
            this.sink.push({ type: "tool-call-delta", index, id: call.id, name: call.name, argumentsDelta: raw });
            this.sink.push({ type: "block-end", index, block: { type: "tool-call", id: call.id, name: call.name, arguments: raw } });
        }
    }
    /** Terminal chunks. Safe to call more than once; only the first takes effect. */
    finish(reason, errorMessage, code) {
        if (this.ended)
            return;
        this.ended = true;
        this.close();
        this.stopReason = reason;
        if (this.usage)
            this.sink.push({ type: "usage", usage: this.usage });
        if (reason === "error" || reason === "aborted") {
            this.errorMessage = errorMessage || (reason === "aborted" ? "Cursor run cancelled" : "Cursor run failed");
            const failure = { message: this.errorMessage, code: cursorFailureCode(reason, this.errorMessage, code) };
            this.sink.push({ type: "finish", reason: { kind: reason, failure } });
        }
        else {
            this.sink.push({ type: "finish", reason: { kind: reason === "toolUse" ? "tool-calls" : "stop" } });
        }
        this.sink.end();
    }
    append(kind, chunk) {
        if (!chunk)
            return;
        if (this.open?.kind !== kind) {
            this.close();
            const block = kind === "text" ? { type: "text", text: "" } : { type: "thinking", thinking: "" };
            this.content.push(block);
            this.open = { kind, index: this.nextIndex++, block };
            this.sink.push({ type: "block-start", index: this.open.index, blockType: kind === "text" ? "text" : "reasoning" });
        }
        this.open.block[kind] += chunk;
        this.sink.push({ type: kind === "text" ? "text-delta" : "reasoning-delta", index: this.open.index, text: chunk });
    }
    close() {
        if (!this.open)
            return;
        const { kind, index, block } = this.open;
        this.open = undefined;
        this.sink.push({ type: "block-end", index, block: kind === "text" ? { type: "text", text: block.text } : { type: "reasoning", text: block.thinking } });
    }
}
