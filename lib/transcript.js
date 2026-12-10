/**
 * Translation of one DSH request into the transcript the session core reads.
 *
 * The adapter declares `systemPromptUpdate: 'in-history'`, so DSH resends the full derived
 * history on every call. What arrives is DSH's own vocabulary: `system` messages whose last
 * occurrence is the effective system prompt, `developer` context, `user`, `assistant` with
 * `tool-call` blocks carrying raw JSON arguments, and `tool` results. The core instead wants
 * `user` / `developer` / `assistant` / `toolResult` with parsed arguments - the same shape a
 * `Reply.message` has - so that fingerprints and token estimates describe one shared history.
 *
 * Images travel as attachment references. The adapter loads their bytes up front and passes
 * them in by attachment id; any it cannot load degrade to a short text note so the model still
 * learns that an image existed.
 */
import { asObject } from "./prompt.js";
const MISSING_IMAGE = "[image attachment not forwarded to Cursor]";
/** Distinct, loadable image attachments across the whole request, in first-seen order. */
export function imageRefs(options) {
    const byId = new Map();
    for (const message of options?.messages ?? []) {
        if (!Array.isArray(message?.content))
            continue;
        for (const block of message.content) {
            if (block?.type !== "image" || block.offloaded === true)
                continue;
            const id = block.attachment?.attachmentId;
            if (id)
                byId.set(String(id), block.attachment);
        }
    }
    return [...byId.values()];
}
/** Resolve one DSH content block into the block the core understands. */
function convertBlock(block, images) {
    if (block?.type === "text")
        return block.text ? { type: "text", text: block.text } : undefined;
    if (block?.type === "image") {
        const loaded = block.offloaded === true ? undefined : images?.get(String(block.attachment?.attachmentId));
        return loaded
            ? { type: "image", data: loaded.data, mimeType: loaded.mimeType }
            : { type: "text", text: MISSING_IMAGE };
    }
    if (block?.type === "file") {
        const name = block.attachment?.name ?? block.attachment?.path ?? "file";
        return { type: "text", text: `[file attachment: ${name}]` };
    }
    return undefined;
}
/** DSH message content -> core content blocks. A bare string is one text block. */
function contentBlocks(content, images) {
    if (typeof content === "string")
        return content ? [{ type: "text", text: content }] : [];
    if (!Array.isArray(content))
        return [];
    const blocks = [];
    for (const block of content) {
        const converted = convertBlock(block, images);
        if (converted)
            blocks.push(converted);
    }
    return blocks;
}
/** Text-only view, used for the system prompt where blocks are meaningless. */
function flattenText(content) {
    return contentBlocks(content)
        .map((block) => block.text ?? "")
        .join("\n");
}
/** Assistant content keeps reasoning and turns tool calls into the parsed core form. */
function assistantContent(content) {
    const blocks = [];
    for (const block of Array.isArray(content) ? content : []) {
        if (block?.type === "text" && block.text)
            blocks.push({ type: "text", text: block.text });
        else if (block?.type === "reasoning" && block.text)
            blocks.push({ type: "thinking", thinking: block.text });
        else if (block?.type === "tool-call") {
            blocks.push({ type: "toolCall", id: String(block.id), name: block.name, arguments: asObject(block.arguments) });
        }
    }
    return blocks;
}
/** Tool descriptions DSH attached to this request, dropping entries without a name. */
function toolDeclarations(tools) {
    if (!Array.isArray(tools))
        return [];
    return tools
        .filter((tool) => tool?.name)
        .map((tool) => ({
        name: tool.name,
        description: tool.description ?? "",
        parameters: tool.parameters ?? { type: "object", properties: {} },
    }));
}
export function readRequest(options, images) {
    let systemPrompt = typeof options?.system === "string" ? options.system : "";
    const messages = [];
    // Tool results carry no name of their own; take it from the call that produced them.
    const callNames = new Map();
    for (const message of options?.messages ?? []) {
        switch (message?.role) {
            case "system":
                // The latest system message replaces the one-shot `system` string.
                systemPrompt = flattenText(message.content);
                break;
            case "developer": {
                const content = contentBlocks(message.content, images);
                // DSH puts tool-addition notices here; drop developer turns with nothing renderable.
                if (content.length > 0)
                    messages.push({ role: "developer", content });
                break;
            }
            case "user":
                messages.push({ role: "user", content: contentBlocks(message.content, images) });
                break;
            case "assistant": {
                const content = assistantContent(message.content);
                for (const block of content) {
                    if (block.type === "toolCall")
                        callNames.set(block.id, block.name);
                }
                messages.push({ role: "assistant", content });
                break;
            }
            case "tool": {
                const callId = String(message.toolCallId ?? message.source?.callId ?? "");
                messages.push({
                    role: "toolResult",
                    toolCallId: callId,
                    toolName: callNames.get(callId),
                    isError: Boolean(message.isError),
                    content: contentBlocks(message.content, images),
                });
                break;
            }
        }
    }
    return { systemPrompt, tools: toolDeclarations(options?.tools), messages };
}
