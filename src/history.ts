/** Pure, view-only deduplication of repeated large tool-result text. */

import { createHash } from "node:crypto";
import { isKnownReducedOutput, isRtkSummary, outputOwner, protectedEvidenceLines } from "./output.ts";

export interface HistoryToolResult {
	content: unknown;
	isError?: boolean;
	is_error?: boolean;
	[key: string]: unknown;
}

export interface HistoryArtifact {
	/** Opaque provider-safe content handle. */
	id: string;
	/** Exact original content, retained for local recovery. */
	content: unknown;
	/** Exact textual representation used for evidence checks. */
	text: string;
	bytes: number;
}

export interface HistoryDedupOptions {
	/** Results smaller than this remain untouched. */
	minBytes?: number;
	/** Additional evidence patterns that make a result ineligible. */
	protectedPatterns?: readonly RegExp[];
	/** Handles already retained by the caller; they remain eligible for reuse. */
	retainedIds?: ReadonlySet<string>;
	/** Maximum total retained handles, including `retainedIds`; defaults to unbounded. */
	maxArtifacts?: number;
}

export interface HistoryDedupResult<T extends HistoryToolResult> {
	/** Original reference when no duplicate was replaced. */
	next: readonly T[];
	artifacts: readonly HistoryArtifact[];
	duplicates: number;
	/** Resolve only artifacts guaranteed to accompany this transformed view. */
	resolve: (id: string) => HistoryArtifact | undefined;
}

interface TextualContent {
	text: string;
	// Separate keys for strings, one text block, and exact multi-block layouts.
	blocks?: string[];
}

interface HistoryCandidate {
	content: unknown;
	reference?: string;
}

export const DEFAULT_HISTORY_DEDUP_MIN_BYTES = 4_096;
const HISTORY_REF_PREFIX = "htr:";

function textContent(content: unknown): TextualContent | undefined {
	if (typeof content === "string") return { text: content };
	if (!Array.isArray(content) || !content.length) return undefined;
	const blocks: string[] = [];
	for (const value of content) {
		if (!value || typeof value !== "object") return undefined;
		// Equality of the text cannot establish equality of citations or annotations.
		const text = Object.getOwnPropertyDescriptor(value, "text")?.value;
		if (typeof text !== "string" || Object.getOwnPropertyDescriptor(value, "type")?.value !== "text"
			|| Reflect.ownKeys(value).length !== 2) return undefined;
		blocks.push(text);
	}
	return { text: blocks.length === 1 ? blocks[0] : blocks.join("\n"), blocks };
}

function artifactId(fingerprint: string): string {
	return `${HISTORY_REF_PREFIX}${createHash("sha256").update(fingerprint).digest("base64url")}`;
}

function referenceText(id: string): string {
	return `[duplicate tool result; same-as=${id}]`;
}

/**
 * Replace only later exact duplicates in the returned view. The first content
 * remains verbatim. Errors, protected evidence, mixed/image content, native
 * limits, prior reductions and small results are never candidates.
 * Every replacement has an in-memory recovery artifact and resolver.
 */
export function deduplicateToolResultHistory<T extends HistoryToolResult>(
	results: readonly T[],
	options: HistoryDedupOptions = {},
): HistoryDedupResult<T> {
	const minBytes = typeof options.minBytes === "number" && Number.isFinite(options.minBytes) && options.minBytes >= 0
		? Math.floor(options.minBytes)
		: DEFAULT_HISTORY_DEDUP_MIN_BYTES;
	const retainedIds = options.retainedIds ?? new Set<string>();
	const maxArtifacts = typeof options.maxArtifacts === "number"
		&& Number.isFinite(options.maxArtifacts)
		&& options.maxArtifacts >= 0
		? Math.floor(options.maxArtifacts)
		: Number.POSITIVE_INFINITY;
	// Key the common cases by the original string, not a serialized copy. Only
	// multi-block results require serialization to preserve block boundaries.
	const strings = new Map<string, HistoryCandidate | null>();
	const singles = new Map<string, HistoryCandidate | null>();
	const multiples = new Map<string, HistoryCandidate | null>();
	const usedArtifacts = new Map<string, HistoryArtifact>();
	let remainingCapacity = maxArtifacts - retainedIds.size;
	let next: T[] | undefined;
	let duplicates = 0;

	for (let index = 0; index < results.length; index++) {
		const result = results[index];
		if (result.parentToolCallId !== undefined
			|| result.isError === true || result.is_error === true || outputOwner(result.details)) continue;
		const extracted = textContent(result.content);
		if (!extracted) continue;
		// UTF-8 hashing would replace them and create ambiguous recovery handles.
		if (!extracted.text.isWellFormed()) continue;
		const bytes = Buffer.byteLength(extracted.text, "utf8");
		if (bytes < minBytes) continue;
		const { text, blocks } = extracted;
		const tool = typeof result.toolName === "string" ? result.toolName : undefined;
		if (isRtkSummary(text, tool)) continue;
		const seen = !blocks ? strings : blocks.length === 1 ? singles : multiples;
		const key = seen === multiples ? JSON.stringify(blocks) : text;
		const first = seen.get(key);
		if (first === null) continue;
		if (!first) {
			seen.set(key, { content: result.content });
			continue;
		}
		if (!first.reference) {
			// Keep the established handle format; hash only proven duplicates.
			const id = artifactId(blocks ? `blocks\0${seen === multiples ? key : JSON.stringify(blocks)}` : `string\0${text}`);
			const retained = retainedIds.has(id);
			const reference = referenceText(id);
			if (usedArtifacts.has(id) || (!retained && remainingCapacity <= 0)
				|| Buffer.byteLength(reference) >= bytes || isKnownReducedOutput(text, tool)
				|| protectedEvidenceLines(text, options.protectedPatterns, 1).length) {
				seen.set(key, null);
				continue;
			}
			first.reference = reference;
			usedArtifacts.set(id, { id, content: first.content, text, bytes });
			if (!retained) remainingCapacity--;
		}

		next ??= results.slice();
		next[index] = { ...result, content: blocks ? [{ type: "text", text: first.reference }] : first.reference };
		duplicates += 1;
	}

	return {
		next: next ?? results,
		artifacts: [...usedArtifacts.values()],
		duplicates,
		resolve: (id) => usedArtifacts.get(id),
	};
}
