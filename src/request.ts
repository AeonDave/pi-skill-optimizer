/** Provider-neutral conversation context used by ranking and usage tracking. */

import { parseSkillBlock } from "@earendil-works/pi-coding-agent";

export interface NormalizedMessage {
	role: string;
	text: string;
	sourceId?: string;
}

export interface NormalizedRequest {
	messages: NormalizedMessage[];
	usedToolNames: Set<string>;
}

interface RequestEnvelope {
	messages?: unknown;
	input?: unknown;
	contents?: unknown;
	context?: unknown;
}

export const PREFETCH_MARKER = "<!--skill-optimizer:prefetch:v2-->";
const PREFETCH_SEPARATOR = `\n${PREFETCH_MARKER}\n`;

// Only a complete renderSkillPrefetch suffix belongs to the optimizer. Quoted
// markers, partial XML and any following human text remain part of the task.
const PREFETCH_FRAME = /^<skill_prefetch catalog_sha256="[a-f0-9]{64}">\n  <skill_resolver>[^<]+<\/skill_resolver>\n(?:  <skill>\n    <name>[^<]+<\/name>\n(?:    <description>[^<]*<\/description>\n)?  <\/skill>\n)+<\/skill_prefetch>$/;

function withoutPrefetch(value: string): string {
	if (!value.endsWith("\n</skill_prefetch>")) return value;
	const start = value.lastIndexOf(PREFETCH_SEPARATOR);
	return start > 0 && PREFETCH_FRAME.test(value.slice(start + PREFETCH_SEPARATOR.length)) ? value.slice(0, start) : value;
}

/** Pi expands `/skill:name request` to the whole skill. The human wrote only its name and the request. */
function humanText(value: string): string {
	const text = withoutPrefetch(value);
	const skill = text.startsWith("<skill ") ? parseSkillBlock(text) : null;
	return skill ? [skill.name, skill.userMessage].filter(Boolean).join("\n") : text;
}

const TEXT_MESSAGE_ROLES = new Set(["user", "assistant"]);
const TEXT_BLOCK_TYPES = new Set(["text", "input_text", "output_text", "message"]);
const NON_HUMAN_BLOCK_TYPES = new Set([
	"tool_result",
	"tool_output",
	"function_call",
	"function_call_output",
	"function_response",
	"function_result",
	"computer_call_output",
	"item_reference",
	"context",
	"context_reference",
]);

/**
 * One authoritative list of synthetic-extension prefixes. Ranking, usage
 * evidence, and any other consumer must reject exactly these texts; a second
 * divergent copy silently turns injected context into user intent.
 */
export const INJECTED_CONTEXT_PREFIXES = [
	"context-mode active.",
	"[pi-persona] identity data",
	"[pi-persona] first action:",
	"[pi-persona] session clock",
	"current clock:",
] as const;

/** Synthetic extension messages are transport context, not user intent. */
export function isInjectedContextText(value: string): boolean {
	const normalized = value.trimStart().toLowerCase();
	return INJECTED_CONTEXT_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" ? value as Record<string, unknown> : undefined;
}

function addToolName(used: Set<string>, value: unknown): void {
	if (typeof value === "string" && value.length > 0) used.add(value);
}

function collectToolCalls(record: Record<string, unknown>, used: Set<string>): void {
	if (record.type === "toolCall" || record.type === "tool_use" || record.type === "tool_call" || record.type === "function_call") {
		addToolName(used, record.name);
	}
	for (const key of ["function_call", "functionCall"] as const) {
		const call = asRecord(record[key]);
		if (call) addToolName(used, call.name);
	}
	if (!Array.isArray(record.tool_calls)) return;
	for (const value of record.tool_calls) {
		const call = asRecord(value);
		if (!call) continue;
		addToolName(used, call.name);
		const fn = asRecord(call.function);
		if (fn) addToolName(used, fn.name);
	}
}

function appendText(value: string, text: string[], role: string | undefined): void {
	if (role && TEXT_MESSAGE_ROLES.has(role) && value.trim() && !isInjectedContextText(value)) {
		text.push(role === "user" ? humanText(value) : value);
	}
}

function skipContent(record: Record<string, unknown>, type: string | undefined, role: string | undefined): boolean {
	if (record.thought === true) return true;
	if (role === "user" && (type === "output_text" || (record.role !== undefined && record.role !== role))) return true;
	const isToolPayload = type !== undefined && (
		NON_HUMAN_BLOCK_TYPES.has(type)
		|| type.endsWith("_call_output")
		|| type.endsWith("_tool_result")
		|| type.endsWith("_tool_output")
	);
	return isToolPayload
		|| record.functionResponse !== undefined
		|| record.function_response !== undefined
		|| record.toolResult !== undefined
		|| record.tool_result !== undefined;
}

function collectContent(value: unknown, text: string[], used: Set<string>, role: string | undefined): void {
	if (typeof value === "string") {
		appendText(value, text, role);
		return;
	}
	if (Array.isArray(value)) {
		for (const item of value) collectContent(item, text, used, role);
		return;
	}
	const record = asRecord(value);
	if (!record) return;
	collectToolCalls(record, used);

	const type = typeof record.type === "string" ? record.type.toLowerCase() : undefined;
	if (skipContent(record, type, role)) return;

	// Typed provider blocks are allowlisted. An untyped `{ text }` is the
	// canonical Gemini text part; message wrappers may contain content/parts.
	if ((type === undefined || type === "message") && (record.content !== undefined || record.parts !== undefined)) {
		if (record.content !== undefined) collectContent(record.content, text, used, role);
		if (record.parts !== undefined) collectContent(record.parts, text, used, role);
	} else if ((type === undefined || TEXT_BLOCK_TYPES.has(type)) && typeof record.text === "string") {
		appendText(record.text, text, role);
	}
}

function messageRole(record: Record<string, unknown>, fallback?: string): string | undefined {
	// A user transport role also carries tool replies, image metadata and future provider items.
	if (record.role === "user" && record.type !== undefined && record.type !== "user_input"
		&& record.type !== "message" && record.type !== "text" && record.type !== "input_text") return undefined;
	if (typeof record.role === "string" && record.role) return record.role === "model" ? "assistant" : record.role;
	// Google Interactions and Responses use typed input items, including model and tool steps.
	if (record.type === "model_output") return "assistant";
	if (record.type === "user_input") return "user";
	return record.type === undefined || record.type === "message" || record.type === "input_text" ? fallback : undefined;
}

function messageSourceId(record: Record<string, unknown>): string | undefined {
	for (const key of ["id", "messageId", "message_id"] as const) {
		const value = record[key];
		if ((typeof value === "string" || typeof value === "number") && String(value).length > 0) {
			return String(value);
		}
	}
	return undefined;
}

function collectItem(
	value: unknown,
	fallbackRole: string | undefined,
	messages: NormalizedMessage[],
	usedToolNames: Set<string>,
): void {
	const record: Record<string, unknown> | undefined = typeof value === "string" ? { text: value } : asRecord(value);
	if (!record) return;
	const fragments: string[] = [];
	collectToolCalls(record, usedToolNames);
	const type = typeof record.type === "string" ? record.type.toLowerCase() : undefined;
	const role = messageRole(record, fallbackRole);
	if (skipContent(record, type, role)) return;
	if (record.content !== undefined) collectContent(record.content, fragments, usedToolNames, role);
	if (record.parts !== undefined) collectContent(record.parts, fragments, usedToolNames, role);
	if (record.content === undefined && record.parts === undefined && typeof record.text === "string") {
		appendText(record.text, fragments, role);
	}
	const text = fragments.join(" ");
	if (role && text.trim()) {
		const sourceId = messageSourceId(record);
		messages.push(sourceId === undefined ? { role, text } : { role, text, sourceId });
	}
}

/** Normalize a direct message history or canonical Anthropic, OpenAI, and Gemini envelopes. */
export function normalizeRequest(payload: unknown): NormalizedRequest {
	const messages: NormalizedMessage[] = [];
	const usedToolNames = new Set<string>();
	if (Array.isArray(payload)) {
		for (const item of payload) collectItem(item, undefined, messages, usedToolNames);
		return { messages, usedToolNames };
	}
	const envelope = asRecord(payload) as RequestEnvelope | undefined;
	if (!envelope) return { messages, usedToolNames };

	if (Array.isArray(envelope.messages)) {
		for (const item of envelope.messages) collectItem(item, undefined, messages, usedToolNames);
	}
	if (typeof envelope.input === "string") {
		collectItem(envelope.input, "user", messages, usedToolNames);
	} else if (Array.isArray(envelope.input)) {
		for (const item of envelope.input) collectItem(item, "user", messages, usedToolNames);
	}
	if (Array.isArray(envelope.contents)) {
		for (const item of envelope.contents) collectItem(item, undefined, messages, usedToolNames);
	}
	if (envelope.context !== undefined) {
		const nested = normalizeRequest(envelope.context);
		messages.push(...nested.messages);
		for (const name of nested.usedToolNames) usedToolNames.add(name);
	}
	return { messages, usedToolNames };
}

/** A pasted block often separates the task title from the actual question. */
function boundedQuery(text: string, limit: number): string {
	if (text.length <= limit) return text;
	// Reserve the separator, then discard split identifiers at both cuts.
	let head = Math.floor(limit / 2);
	let tail = text.length - (limit - head - 1);
	while (head > 0 && !/\s/u.test(text[head])) head--;
	while (tail < text.length && !/\s/u.test(text[tail - 1])) tail++;
	const first = text.slice(0, head).trimEnd();
	const last = text.slice(tail).trimStart();
	if (first || last) return first && last ? `${first} ${last}` : first || last;
	// For unsegmented text or very small explicit limits keep a Unicode-safe prefix.
	return text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, "");
}

/** Build the routing query from the latest genuine human turn only. */
export function extractRequestQuery(request: NormalizedRequest, maxChars = 2000): string {
	const limit = Math.floor(maxChars);
	if (!(limit > 0)) return "";
	for (let index = request.messages.length - 1; index >= 0; index--) {
		const message = request.messages[index];
		if (message.role === "user" && !isInjectedContextText(message.text)) return boundedQuery(message.text, limit);
	}
	return "";
}

// Undefined means keep looking. Identity means this target already owns the marker,
// so the caller must stop here without cloning it or touching an earlier turn.
function appendedText(value: string, appendix: string, marker?: string): string | undefined {
	if (!value.trim() || isInjectedContextText(value)) return undefined;
	if (marker && value.includes(marker)) return value;
	if (marker && !appendix.includes(marker)) {
		// Own this separator so a replay preserves any original final newline in the usage key.
		if (marker === PREFETCH_MARKER) return value + PREFETCH_SEPARATOR + appendix;
		appendix = `${marker}\n${appendix}`;
	}
	return `${value}${value.endsWith("\n") ? "" : "\n"}${appendix}`;
}

function appendToContent(value: unknown, appendix: string, marker?: string): unknown | undefined {
	if (typeof value === "string") return appendedText(value, appendix, marker);
	if (Array.isArray(value)) {
		for (let i = value.length - 1; i >= 0; i--) {
			const updated = appendToContent(value[i], appendix, marker);
			if (updated === undefined) continue;
			if (updated === value[i]) return value;
			const next = value.slice();
			next[i] = updated;
			return next;
		}
		return undefined;
	}
	const record = asRecord(value);
	if (!record) return undefined;
	const type = typeof record.type === "string" ? record.type.toLowerCase() : undefined;
	if (type === "message" || type === undefined) return appendToMessage(record, "user", appendix, marker);
	if ((type !== "text" && type !== "input_text") || skipContent(record, type, "user")) return undefined;
	if (typeof record.text !== "string") return undefined;
	const text = appendedText(record.text, appendix, marker);
	if (text === record.text) return record;
	return text === undefined ? undefined : { ...record, text };
}

function appendToMessage(value: unknown, fallbackRole: string | undefined, appendix: string, marker?: string): unknown | undefined {
	if (typeof value === "string") {
		return fallbackRole === "user" ? appendedText(value, appendix, marker) : undefined;
	}
	const record = asRecord(value);
	if (!record) return undefined;
	const role = messageRole(record, fallbackRole);
	if (role !== "user") return undefined;
	const type = typeof record.type === "string" ? record.type.toLowerCase() : undefined;
	if (skipContent(record, type, role)) return undefined;
	for (const key of ["parts", "content"] as const) {
		if (record[key] === undefined) continue;
		const updated = appendToContent(record[key], appendix, marker);
		if (updated === record[key]) return record;
		if (updated !== undefined) return { ...record, [key]: updated };
	}
	if (record.parts === undefined && record.content === undefined && typeof record.text === "string") {
		const text = appendedText(record.text, appendix, marker);
		if (text === record.text) return record;
		if (text !== undefined) return { ...record, text };
	}
	return undefined;
}

function appendToItems(items: readonly unknown[], fallbackRole: string | undefined, appendix: string, marker?: string): readonly unknown[] | undefined {
	for (let i = items.length - 1; i >= 0; i--) {
		const updated = appendToMessage(items[i], fallbackRole, appendix, marker);
		if (updated === undefined) continue;
		if (updated === items[i]) return items;
		const next = items.slice();
		next[i] = updated;
		return next;
	}
	return undefined;
}

/**
 * Append a cache-stable overlay to the latest genuine human text across canonical
 * Anthropic, OpenAI Chat/Responses, Gemini, and Mistral request shapes. Only the
 * path to the target text is cloned. Tool outputs and injected context are never
 * targets. Returns the original reference when no target exists or marker is present.
 */
export function appendToLatestHumanInput(payload: unknown, appendix: string, marker?: string): unknown {
	if (!appendix) return payload;
	if (Array.isArray(payload)) return appendToItems(payload, undefined, appendix, marker) ?? payload;
	const envelope = asRecord(payload);
	if (!envelope) return payload;

	if (Array.isArray(envelope.contents)) {
		const contents = appendToItems(envelope.contents, undefined, appendix, marker);
		if (contents) return contents === envelope.contents ? payload : { ...envelope, contents };
	}
	if (Array.isArray(envelope.input)) {
		const input = appendToItems(envelope.input, "user", appendix, marker);
		if (input) return input === envelope.input ? payload : { ...envelope, input };
	} else if (typeof envelope.input === "string") {
		const input = appendedText(envelope.input, appendix, marker);
		if (input !== undefined) return input === envelope.input ? payload : { ...envelope, input };
	}
	if (Array.isArray(envelope.messages)) {
		const messages = appendToItems(envelope.messages, undefined, appendix, marker);
		if (messages) return messages === envelope.messages ? payload : { ...envelope, messages };
	}
	if (envelope.context !== undefined) {
		const context = appendToLatestHumanInput(envelope.context, appendix, marker);
		if (context !== envelope.context) return { ...envelope, context };
	}
	return payload;
}
