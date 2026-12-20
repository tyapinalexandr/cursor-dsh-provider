/**
 * What Cursor sees of the DSH transcript.
 *
 * Cursor has no system-prompt slot we can use (the SDK option is server-gated), so the first
 * send of a session carries the DSH system prompt and the history as one text. Later sends
 * carry only what is new; fingerprints tell which messages Cursor already has.
 *
 * Messages here are already in the core shape (`transcript.ts`): `user`, `developer`,
 * `assistant` with `text` / `thinking` / `toolCall` blocks, and `toolResult`.
 */
import { createHash } from "node:crypto";
import { cursorWebToolsActiveForTurn } from "./web-tools.js";
export function hash(value) {
    return createHash("sha1").update(value).digest("hex");
}
/** Text of a content value (string or blocks); images and tool calls are skipped. */
export function textOf(content) {
    if (typeof content === "string")
        return content;
    if (!Array.isArray(content))
        return "";
    return content
        .map((b) => (typeof b === "string" ? b : b?.type === "text" ? b.text ?? "" : ""))
        .filter((t) => t !== "")
        .join("\n");
}
export function imagesOf(messages) {
    const images = [];
    for (const m of messages) {
        if (!Array.isArray(m?.content))
            continue;
        for (const b of m.content)
            if (b?.type === "image" && b.data)
                images.push({ data: b.data, mimeType: b.mimeType });
    }
    return images.length ? images : undefined;
}
/** Images since the last assistant message: DSH appends context messages after the user's own. */
export function currentTurnImages(messages) {
    let start = messages.length;
    while (start > 0 && messages[start - 1]?.role !== "assistant")
        start--;
    return imagesOf(messages.slice(start));
}
export function asObject(value) {
    if (typeof value === "string") {
        try {
            value = JSON.parse(value);
        }
        catch {
            return {};
        }
    }
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}
const TOOLS_NOTE_LEGACY = "Only the tools attached to this request are available. Cursor's built-in file, shell and edit tools are disabled; do not try them. Host tools are in the Cursor dynamic namespace `custom-user-tools`; call them directly with CallDynamicTool using the signatures below. Do not call GetDynamicTools for a listed tool: its schema is already here. Use GetDynamicTools only for a tool or parameter missing below, and never repeat the same lookup.";
const TOOLS_NOTE_WITH_WEB = "The tools attached to this request are available, plus Cursor's built-in webSearch and webFetch for web search and page fetch. If the system prompt or context mentions web_search or web_fetch, use webSearch or webFetch instead (not the host web_search/web_fetch tools). Cursor's other built-in file, shell and edit tools are disabled; do not try them. Host tools are in the Cursor dynamic namespace `custom-user-tools`; call them directly with CallDynamicTool using the signatures below. Do not call GetDynamicTools for a listed tool: its schema is already here. Use GetDynamicTools only for a tool or parameter missing below, and never repeat the same lookup.";
export function renderToolsNote(purpose) {
    return cursorWebToolsActiveForTurn(purpose) ? TOOLS_NOTE_WITH_WEB : TOOLS_NOTE_LEGACY;
}
// Cursor account rules often say "read ~/.../AGENTS.md first"; DSH injects instruction files itself.
const INSTRUCTIONS_NOTE = "The system prompt and context messages below come from the host agent and already include the user's instruction files (AGENTS.md and similar). If Cursor user rules ask you to read such a file first, treat it as already read; do not call a tool for it unless the user asks.";
function renderMessage(m) {
    switch (m?.role) {
        case "user":
            return `### user\n${textOf(m.content)}`;
        case "developer":
            return `### context\n${textOf(m.content)}`;
        case "assistant": {
            const parts = [];
            for (const b of m.content ?? []) {
                if (b?.type === "text" && b.text)
                    parts.push(b.text);
                else if (b?.type === "toolCall")
                    parts.push(`calls ${b.name} (${b.id}) with ${JSON.stringify(b.arguments ?? {})}`);
            }
            return `### assistant\n${parts.join("\n")}`;
        }
        case "toolResult":
            return `### ${m.toolName ?? "tool"} (${m.toolCallId ?? ""})${m.isError ? " [error]" : ""}\n${textOf(m.content) || "(no output)"}`;
        default:
            return "";
    }
}
function schemaType(schema, depth = 0) {
    if (!schema || typeof schema !== "object" || depth > 6)
        return "unknown";
    if ("const" in schema)
        return JSON.stringify(schema.const);
    if (Array.isArray(schema.enum) && schema.enum.length) {
        return schema.enum.map((value) => JSON.stringify(value)).join(" | ");
    }
    for (const key of ["anyOf", "oneOf"]) {
        if (Array.isArray(schema[key]) && schema[key].length) {
            return `(${schema[key].map((option) => schemaType(option, depth + 1)).join(" | ")})`;
        }
    }
    const type = schema.type;
    if (Array.isArray(type)) {
        return `(${type.map((item) => schemaType({ ...schema, type: item }, depth + 1)).join(" | ")})`;
    }
    if (type === "string")
        return "string";
    if (type === "integer" || type === "number")
        return "number";
    if (type === "boolean")
        return "boolean";
    if (type === "null")
        return "null";
    if (type === "array") {
        const item = schemaType(schema.items, depth + 1);
        const parenthesized = item.startsWith("(") && item.endsWith(")");
        return /[|& ]/.test(item) && !parenthesized ? `(${item})[]` : `${item}[]`;
    }
    if (type === "object" || schema.properties || schema.additionalProperties !== undefined) {
        const properties = schema.properties && typeof schema.properties === "object" ? schema.properties : {};
        const keys = Object.keys(properties);
        if (!keys.length) {
            const extra = schema.additionalProperties;
            return extra && typeof extra === "object" ? `Record<string, ${schemaType(extra, depth + 1)}>` : "{}";
        }
        const required = new Set(Array.isArray(schema.required) ? schema.required : []);
        const fields = keys.map((key) => `${key}${required.has(key) ? "" : "?"}: ${schemaType(properties[key], depth + 1)}`);
        return `{ ${fields.join("; ")} }`;
    }
    return "unknown";
}
function toolDescription(value) {
    const text = String(value ?? "").replace(/\s+/g, " ").trim();
    const sentence = /^.*?[.!?](?=\s|$)/.exec(text)?.[0] || text;
    return sentence.length <= 120 ? sentence : `${sentence.slice(0, 117).trimEnd()}...`;
}
/**
 * Compact parameter signatures for Cursor's dynamic-tool namespace. Cursor normally
 * requires GetDynamicTools before CallDynamicTool; on long chats its automatic compaction
 * can replay the opening prompt instead and lose that lookup, so the model would repeat
 * discovery forever. With the schemas already in the prompt it can call host tools
 * directly and does not depend on Cursor carrying the lookup across a replay.
 */
export function renderToolSignatures(tools) {
    if (!Array.isArray(tools))
        return "";
    const lines = [];
    for (const tool of tools) {
        const name = typeof tool?.name === "string" ? tool.name.trim() : "";
        if (!name)
            continue;
        const description = toolDescription(tool.description);
        const signature = schemaType(tool.parameters);
        lines.push(`- \`${name}\`(${signature})${description ? `: ${description}` : ""}`);
    }
    if (!lines.length)
        return "";
    return [
        'Host tools are in Cursor\'s dynamic namespace `custom-user-tools`. Call one directly as CallDynamicTool {"namespace":"custom-user-tools","toolName":"<name>","arguments":{...}} using these signatures:',
        ...lines,
    ].join("\n");
}
/** The first send of a session: tool rules, signatures, the system prompt, then the history so far. */
export function renderTranscript(systemPrompt, messages, purpose, tools) {
    const parts = [renderToolsNote(purpose)];
    const signatures = renderToolSignatures(tools);
    if (signatures)
        parts.push(signatures);
    const system = systemPrompt?.trim();
    if (system)
        parts.push(INSTRUCTIONS_NOTE, system);
    const history = messages.map(renderMessage).filter(Boolean);
    if (history.length)
        parts.push("Conversation so far:", ...history);
    return parts.join("\n\n");
}
/** Text Cursor gets for messages sent after the first: context messages keep their label. */
export function incrementText(m) {
    const text = textOf(m?.content);
    return m?.role === "developer" && text ? `[context]\n${text}` : text;
}
/** Stable id of one message, limited to what Cursor saw of it. */
export function fingerprint(m) {
    switch (m?.role) {
        case "user":
            return hash(`u\n${textOf(m.content)}`);
        case "developer":
            return hash(`d\n${textOf(m.content)}`);
        case "toolResult":
            return hash(`r\n${m.toolCallId ?? ""}\n${m.isError ? 1 : 0}\n${textOf(m.content)}`);
        case "assistant": {
            const parts = [];
            for (const b of m.content ?? []) {
                if (b?.type === "text" && b.text)
                    parts.push(`t:${b.text}`);
                else if (b?.type === "toolCall")
                    parts.push(`c:${b.id}:${b.name}:${JSON.stringify(b.arguments ?? {})}`);
            }
            return hash(`a\n${parts.join("\n")}`);
        }
        default:
            return hash(`${m?.role ?? "?"}\n${JSON.stringify(m?.content ?? "")}`);
    }
}
/** A tool result in the shape a Cursor custom tool returns. */
export function toolResultForCursor(m, extraText) {
    const blocks = typeof m.content === "string" ? [{ type: "text", text: m.content }] : m.content ?? [];
    const content = [];
    for (const b of blocks) {
        if (b?.type === "text" && b.text)
            content.push({ type: "text", text: b.text });
        else if (b?.type === "image" && b.data)
            content.push({ type: "image", data: b.data, mimeType: b.mimeType });
    }
    if (extraText)
        content.push({ type: "text", text: extraText });
    if (!content.length)
        content.push({ type: "text", text: "(no output)" });
    return { content, isError: Boolean(m.isError) };
}
/**
 * Lines added to the system prompt since Cursor last saw it, as a note for the next send
 * ("" when nothing changed). `undefined` when lines were removed or rewritten: Cursor cannot
 * unlearn them, so the session must start over.
 */
export function systemPromptAddition(before, after) {
    if (before === after)
        return "";
    const left = new Map();
    for (const line of before.split("\n"))
        left.set(line, (left.get(line) ?? 0) + 1);
    const added = [];
    for (const line of after.split("\n")) {
        const n = left.get(line) ?? 0;
        if (n > 0)
            left.set(line, n - 1);
        else
            added.push(line);
    }
    for (const [line, n] of left)
        if (n > 0 && line.trim())
            return undefined;
    const text = added.join("\n").trim();
    return text ? `[system prompt update: these lines were added to the system prompt]\n${text}` : "";
}
const CJK = /[\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef\u3000-\u303f]/g;
/** Rough token count: ~4 characters per token, but about one token per CJK character. */
export function estimateTextTokens(text) {
    if (!text)
        return 0;
    const cjk = text.match(CJK)?.length ?? 0;
    return Math.ceil(cjk + (text.length - cjk) / 4);
}
/** Token estimate for assistant message content without double-counting text and tool-call args. */
function estimateAssistantContentTokens(content) {
    if (!Array.isArray(content))
        return 0;
    let n = 0;
    for (const b of content) {
        if (b?.type === "text" && b.text)
            n += estimateTextTokens(b.text);
        else if (b?.type === "thinking" && b.thinking)
            n += estimateTextTokens(b.thinking);
        else if (b?.type === "toolCall")
            n += estimateTextTokens(JSON.stringify(b.arguments ?? {}));
        else
            n += estimateTextTokens(JSON.stringify(b ?? ""));
    }
    return n;
}
/** Estimated size of what Cursor holds for this transcript, before Cursor's own prompt. */
export function estimateTranscript(systemPrompt, tools, messages, reply = []) {
    let n = estimateTextTokens(systemPrompt) + estimateTextTokens(JSON.stringify(tools));
    for (const m of messages) {
        if (m?.role === "assistant")
            n += estimateAssistantContentTokens(m.content);
        else
            n += estimateTextTokens(textOf(m?.content));
    }
    for (const b of reply)
        n += estimateTextTokens(b.text ?? b.thinking ?? JSON.stringify(b.arguments ?? ""));
    return n;
}
