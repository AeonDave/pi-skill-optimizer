import { createHash } from "node:crypto";
import { contextualSkillNames } from "./activation.ts";
import { buildCatalogAliases, expandQueryTokens, type QueryAliasMap } from "./aliases.ts";
import { EMPTY_PROFILE, type SkillOptimizerProfile } from "./profile.ts";

export interface Skill {
	name: string;
	description: string;
	location: string;
}

export interface StableCatalogOptions {
	never?: readonly string[];
	intentMaxChars?: number;
	budgetChars?: number;
}

export interface CatalogBudgetOutcome {
	requestedChars: number;
	usedChars: number;
	floorChars: number;
	intentCount: number;
	nameOnlyCount: number;
	overBudgetChars: number;
}

export interface StableCatalogResult {
	text: string;
	removedChars: number;
	skills: Skill[];
	fingerprint: string;
	budget: CatalogBudgetOutcome;
}

export interface StableCatalogInspection {
	skills: Skill[];
	fingerprint: string;
	floorChars: number;
}

export interface SkillPrefetchOptions {
	profile?: SkillOptimizerProfile;
	usagePrior?: Readonly<Record<string, number>> | ReadonlyMap<string, number>;
	always?: readonly string[];
	never?: readonly string[];
	targetTopK?: number;
	minTopK?: number;
	maxTopK?: number;
	fullRenderBudgetChars?: number;
	fuzzyCandidateLimit?: number;
}

export type RankReason = "exact" | "lexical" | "fuzzy" | "profile" | "usage" | "contextual";

export interface RankedSkill {
	skill: Skill;
	score: number;
	lexicalScore: number;
	exactScore: number;
	fuzzyScore: number;
	usageScore: number;
	reasons: RankReason[];
	marginalChars: number;
}

export interface SkillPrefetchPlan {
	query: string;
	fingerprint: string;
	hasSignal: boolean;
	confidence: number;
	selected: Skill[];
	selectedNames: string[];
	ranked: RankedSkill[];
	marginalChars: number;
	skippedForBudget: string[];
}

export interface SkillSearchOptions extends SkillPrefetchOptions {
	cursor?: string;
	pageSize?: number;
	intentMaxChars?: number;
}

export interface SkillSearchItem {
	name: string;
	intent: string;
	score: number;
	confidence: number;
	reasons: RankReason[];
}

export interface SkillSearchResult {
	query: string;
	fingerprint: string;
	confidence: number;
	total: number;
	items: SkillSearchItem[];
	nextCursor?: string;
}

export type SkillDescriptionIssueCode =
	| "too_long"
	| "near_empty"
	| "missing_routing"
	| "duplicate_description";

export interface SkillDescriptionIssue {
	name: string;
	code: SkillDescriptionIssueCode;
	descriptionChars: number;
	relatedSkill?: string;
}

export interface SkillDescriptionAuditOptions {
	maxChars?: number;
	minChars?: number;
	duplicateThreshold?: number;
}

export interface SkillDescriptionAudit {
	skillCount: number;
	issueCount: number;
	counts: Record<SkillDescriptionIssueCode, number>;
	estimatedReducibleChars: number;
	issues: SkillDescriptionIssue[];
}

export interface SkillCatalogOptimizationResult extends StableCatalogResult {
	plan: SkillPrefetchPlan;
}

export const DEFAULT_FULL_RENDER_BUDGET_CHARS = 12_000;
export const DEFAULT_CATALOG_BUDGET_CHARS = 12_000;
export const DEFAULT_INTENT_MAX_CHARS = 96;
/** Stable-base identity marker. A second pass must recognize its own output by it. */
export const AUTO_MARKER = "<!--skill-optimizer:auto:v2-->";
const CATALOG_RE = /<available_skills\b[^>]*>([\s\S]*?)<\/available_skills>/gi;
const XML_SKILL_RE = /<skill\b[^>]*>([\s\S]*?)<\/skill>/gi;
const INDEX_RE = /<skill_index\b[^>]*>([\s\S]*?)<\/skill_index>/gi;
const STABLE_CATALOG_CACHE_MAX = 8;
const FIELD_NAMES = ["name", "intent", "description", "queries"] as const;
type FieldName = typeof FIELD_NAMES[number];

const FIELD_WEIGHTS: Readonly<Record<FieldName, number>> = {
	name: 5,
	intent: 2.4,
	description: 1,
	queries: 2,
};
const FIELD_B: Readonly<Record<FieldName, number>> = {
	name: 0.2,
	intent: 0.5,
	description: 0.72,
	queries: 0.45,
};

const STOPWORDS = new Set([
	"about", "after", "again", "also", "and", "are", "con", "come", "che", "da", "del", "della",
	"delle", "dei", "degli", "di", "do", "does", "for", "from", "gli", "how", "il", "in", "into",
	"is", "it", "la", "le", "lo", "nel", "nella", "of", "on", "or", "per", "please", "questo", "that",
	"the", "this", "to", "un", "una", "use", "using", "with",
]);

function decodeXml(text: string): string {
	return text
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&#39;|&apos;/g, "'")
		.replace(/&amp;/g, "&");
}

function encodeXml(text: string): string {
	return text
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");
}

function readTag(body: string, tag: string): string {
	const match = body.match(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, "i"));
	return match ? decodeXml(match[1].trim()) : "";
}

function escapeTsv(text: string): string {
	return text.replace(/\\/g, "\\\\").replace(/\t/g, "\\t").replace(/\r/g, "\\r").replace(/\n/g, "\\n");
}

function unescapeTsv(text: string): string {
	let out = "";
	for (let index = 0; index < text.length; index += 1) {
		if (text[index] !== "\\" || index + 1 >= text.length) {
			out += text[index];
			continue;
		}
		const next = text[index + 1];
		index += 1;
		out += next === "t" ? "\t" : next === "r" ? "\r" : next === "n" ? "\n" : next;
	}
	return out;
}

function clamp(value: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, value));
}

function unique<T>(values: Iterable<T>): T[] {
	return [...new Set(values)];
}

export function tokenize(text: string): string[] {
	const normalized = decodeXml(text)
		.replace(/github/gi, " github ")
		.replace(/([\p{Ll}\d])([\p{Lu}])/gu, "$1 $2")
		.normalize("NFKD")
		.replace(/[\u0300-\u036f]/g, "")
		.toLocaleLowerCase("en-US")
		.replace(/[_/\\.-]+/g, " ");
	const matches = normalized.match(/[\p{L}\p{N}][\p{L}\p{N}+#]*/gu) ?? [];
	return matches.filter((token) =>
		token.length >= 2
		&& !/^\d+$/.test(token)
		&& !STOPWORDS.has(token)
	);
}

/** Treat plain `an` as weak evidence in prose without removing it from names or indexed text. */
export function tokenizeSearchQuery(query: string): string[] {
	const tokens = tokenize(query);
	if (!tokens.includes("an") || tokens.every((token) => token === "an")) return tokens;
	// Work before case/accent folding to preserve AN, ăn and segments of identifiers.
	const withoutArticle = query.replace(/(?<![\p{L}\p{M}\p{N}+#_./\\'’-])[Aa]n(?![\p{L}\p{M}\p{N}+#_./\\'’-])/gu, " ");
	return withoutArticle === query ? tokens : tokenize(withoutArticle);
}

export function parseSkills(text: string): Skill[] {
	const xmlSkills: Skill[] = [];
	for (const match of text.matchAll(XML_SKILL_RE)) {
		const body = match[1];
		const name = readTag(body, "name");
		if (!name) continue;
		xmlSkills.push({
			name,
			description: readTag(body, "description"),
			location: readTag(body, "location"),
		});
	}
	if (xmlSkills.length > 0) return xmlSkills;

	const indexed: Skill[] = [];
	for (const match of text.matchAll(INDEX_RE)) {
		const decoded = decodeXml(match[1]);
		for (const rawLine of decoded.split(/\r?\n/)) {
			const line = rawLine.trim();
			if (!line) continue;
			const columns = line.split("\t").map(unescapeTsv);
			const name = columns[0]?.trim() ?? "";
			if (!name) continue;
			indexed.push({
				name,
				description: columns[1]?.trim() ?? "",
				location: columns[2]?.trim() ?? "",
			});
		}
	}
	return indexed;
}

function truncateAtWord(text: string, maxChars: number): string {
	if (maxChars <= 0) return "";
	if (text.length <= maxChars) return text;
	let end = maxChars;
	if (maxChars > 3) {
		const boundary = text.lastIndexOf(" ", maxChars - 3);
		end = boundary >= Math.floor(maxChars / 2) ? boundary : maxChars - 3;
	}
	if (/[\uD800-\uDBFF]/u.test(text[end - 1] ?? "")) end -= 1;
	const clipped = text.slice(0, end);
	return maxChars <= 3 ? clipped : `${clipped.trimEnd()}...`;
}

export function compactDescription(description: string, maxChars: number): string {
	const clean = decodeXml(description).replace(/\s+/g, " ").trim();
	if (!clean || maxChars <= 0) return "";
	const sentences = clean.match(/[^.!?]+[.!?]+|[^.!?]+$/g)?.map((part) => part.trim()) ?? [clean];
	const lead = sentences[0] ?? clean;
	const routing = sentences.slice(1).find((sentence) => /\b(?:apply|load|trigger|use)\s+when\b/i.test(sentence));
	if (!routing) return truncateAtWord(lead, maxChars);
	if (lead === routing) return truncateAtWord(lead, maxChars);
	const combined = `${lead} ${routing}`;
	if (combined.length <= maxChars) return combined;
	const separator = " ";
	const minimumLead = Math.min(32, Math.max(12, Math.floor(maxChars * 0.4)));
	const routeBudget = Math.max(0, maxChars - minimumLead - separator.length);
	const shortRoute = truncateAtWord(routing, routeBudget);
	const leadBudget = Math.max(0, maxChars - shortRoute.length - separator.length);
	return truncateAtWord(`${truncateAtWord(lead, leadBudget)}${separator}${shortRoute}`.trim(), maxChars);
}

export function createSkillExclusionMatcher(patterns: readonly string[] = []): (name: string) => boolean {
	if (patterns.length === 0) return () => false;
	const exact = new Set<string>();
	const prefixes: string[] = [];
	for (const rawPattern of patterns) {
		const pattern = rawPattern.trim().toLocaleLowerCase("en-US");
		if (!pattern) continue;
		if (pattern === "*") return () => true;
		if (pattern.endsWith("*")) prefixes.push(pattern.slice(0, -1));
		else exact.add(pattern);
	}
	return (name) => {
		const lower = name.toLocaleLowerCase("en-US");
		return exact.has(lower) || prefixes.some((prefix) => lower.startsWith(prefix));
	};
}

function denseRow(skill: Skill, intentMaxChars = DEFAULT_INTENT_MAX_CHARS): string {
	const fields = [
		escapeTsv(skill.name),
		escapeTsv(compactDescription(skill.description, intentMaxChars)),
	];
	while (fields.length > 1 && fields.at(-1) === "") fields.pop();
	return fields.map(encodeXml).join("\t");
}

function renderStableBlock(skills: readonly Skill[], intentLimits: readonly number[]): string {
	// An explicitly empty catalog needs no resolver instructions or directory rows.
	if (skills.length === 0) return AUTO_MARKER;
	const rows = skills.map((skill, index) => denseRow(skill, intentLimits[index] ?? 0)).join("\n");
	return [
		"<available_skills>",
		AUTO_MARKER,
		"<skill_resolver>Load full instructions for any listed name with skill_search.</skill_resolver>",
		'<skill_index format="tsv" columns="name,intent">',
		rows,
		"</skill_index>",
		"</available_skills>",
	].join("\n");
}

function canonicalSkillData(skills: readonly Skill[]): string {
	return skills.map((skill) =>
		`${skill.name.length}:${skill.name}${skill.description.length}:${skill.description}`
	).join("");
}

export function catalogFingerprint(skills: readonly Skill[]): string {
	return createHash("sha256").update(canonicalSkillData(skills), "utf8").digest("hex");
}

interface PreparedStableCatalogBlock {
	blockIndex: number;
	marked: boolean;
	parsed: readonly Skill[];
	retained: readonly Skill[];
}

interface PreparedStableCatalog {
	cacheKey: string;
	source: string;
	exclusions: string;
	blocks: readonly PreparedStableCatalogBlock[];
	skills: readonly Skill[];
	fingerprint: string;
	floorChars: number;
}

const stableCatalogCache = new Map<string, PreparedStableCatalog>();
const stableCatalogRenderCache = new Map<string, StableCatalogResult>();

function prepareStableCatalog(text: string, never: readonly string[]): PreparedStableCatalog {
	const exclusions = JSON.stringify(never);
	const cacheKey = createHash("sha256")
		.update("pi-skill-optimizer:stable-catalog:v1\0", "utf8")
		.update(exclusions, "utf8")
		.update("\0", "utf8")
		.update(text, "utf8")
		.digest("hex");
	const cached = stableCatalogCache.get(cacheKey);
	if (cached?.source === text && cached.exclusions === exclusions) {
		stableCatalogCache.delete(cacheKey);
		stableCatalogCache.set(cacheKey, cached);
		return cached;
	}

	const isExcluded = createSkillExclusionMatcher(never);
	const blocks = [...text.matchAll(CATALOG_RE)].map((match, blockIndex): PreparedStableCatalogBlock => {
		const inner = match[1];
		const parsed = parseSkills(inner);
		return {
			blockIndex,
			marked: inner.includes(AUTO_MARKER),
			parsed,
			retained: never.length ? parsed.filter((skill) => !isExcluded(skill.name)) : parsed,
		};
	});
	const skills = [...new Map(blocks
		.flatMap((block) => block.retained)
		.map((skill) => [skill.name, skill])).values()];
	const floorChars = blocks
		.filter((block) => !block.marked && block.parsed.length > 0)
		.reduce((sum, block) => sum + renderStableBlock(block.retained, block.retained.map(() => 0)).length, 0);
	const prepared: PreparedStableCatalog = {
		cacheKey,
		source: text,
		exclusions,
		blocks,
		skills,
		fingerprint: catalogFingerprint(skills),
		floorChars,
	};
	stableCatalogCache.set(cacheKey, prepared);
	while (stableCatalogCache.size > STABLE_CATALOG_CACHE_MAX) {
		stableCatalogCache.delete(stableCatalogCache.keys().next().value as string);
	}
	return prepared;
}

function cloneStableCatalogResult(result: StableCatalogResult): StableCatalogResult {
	return {
		...result,
		skills: result.skills.map((skill) => ({ ...skill })),
		budget: { ...result.budget },
	};
}

/** Inspect the immutable all-name floor without rendering the catalog a first time. */
export function inspectStableSkillCatalog(
	text: string,
	options: Omit<StableCatalogOptions, "budgetChars"> = {},
): StableCatalogInspection {
	const prepared = prepareStableCatalog(text, options.never ?? []);
	return {
		skills: prepared.skills.map((skill) => ({ ...skill })),
		fingerprint: prepared.fingerprint,
		floorChars: prepared.floorChars,
	};
}

export function renderStableSkillCatalog(text: string, options: StableCatalogOptions = {}): StableCatalogResult {
	const never = options.never ?? [];
	const intentMaxChars = clamp(Math.trunc(options.intentMaxChars ?? DEFAULT_INTENT_MAX_CHARS), 24, 240);
	const requestedChars = Math.max(0, Math.trunc(options.budgetChars ?? DEFAULT_CATALOG_BUDGET_CHARS));
	const prepared = prepareStableCatalog(text, never);
	const renderCacheKey = `${prepared.cacheKey}:${intentMaxChars}:${requestedChars}`;
	const cached = stableCatalogRenderCache.get(renderCacheKey);
	if (cached) {
		stableCatalogRenderCache.delete(renderCacheKey);
		stableCatalogRenderCache.set(renderCacheKey, cached);
		return cloneStableCatalogResult(cached);
	}
	const blocks = prepared.blocks.map((block) => ({
		...block,
		intentLimits: block.retained.map(() => 0),
	}));
	const rawBlocks = blocks.filter((block) => !block.marked && block.parsed.length > 0);
	const floorChars = prepared.floorChars;
	let remaining = Math.max(0, requestedChars - floorChars);
	const candidates = rawBlocks.flatMap((block) => block.retained
		.map((skill, skillIndex) => {
			if (!skill.description) return undefined;
			const floor = denseRow(skill, 0).length;
			const full = denseRow(skill, intentMaxChars).length;
			return {
				block,
				skill,
				skillIndex,
				cost: full - floor,
			};
		})
		.filter((candidate): candidate is NonNullable<typeof candidate> => candidate !== undefined))
		.sort((left, right) =>
			left.cost - right.cost
			|| left.skill.name.localeCompare(right.skill.name)
			|| left.block.blockIndex - right.block.blockIndex
			|| left.skillIndex - right.skillIndex
		);
	const deferred: typeof candidates = [];
	for (const candidate of candidates) {
		if (candidate.cost <= remaining) {
			candidate.block.intentLimits[candidate.skillIndex] = intentMaxChars;
			remaining -= candidate.cost;
		} else {
			deferred.push(candidate);
		}
	}
	// Spend a useful remainder on one partial intent rather than padding or
	// exceeding the cap. The binary search accounts for XML/TSV escaping.
	if (remaining > 4) {
		for (const candidate of deferred) {
			const floor = denseRow(candidate.skill, 0).length;
			let low = 24;
			let high = intentMaxChars;
			let best = 0;
			while (low <= high) {
				const middle = Math.floor((low + high) / 2);
				const cost = denseRow(candidate.skill, middle).length - floor;
				if (cost <= remaining) {
					best = middle;
					low = middle + 1;
				} else {
					high = middle - 1;
				}
			}
			if (best > 0 && denseRow(candidate.skill, best).length > floor) {
				candidate.block.intentLimits[candidate.skillIndex] = best;
				remaining -= denseRow(candidate.skill, best).length - floor;
				break;
			}
		}
	}
	let changed = false;
	let blockCursor = 0;
	let usedChars = 0;
	let intentCount = 0;
	let nameOnlyCount = 0;
	const next = text.replace(CATALOG_RE, (block) => {
		const state = blocks[blockCursor++];
		if (!state || state.parsed.length === 0) return block;
		if (state.marked) {
			usedChars += block.length;
			for (const skill of state.retained) {
				if (skill.description) intentCount += 1;
				else nameOnlyCount += 1;
			}
			return block;
		}
		const rebuilt = renderStableBlock(state.retained, state.intentLimits);
		usedChars += rebuilt.length;
		for (const limit of state.intentLimits) {
			if (limit > 0) intentCount += 1;
			else nameOnlyCount += 1;
		}
		changed = true;
		return rebuilt;
	});
	const result: StableCatalogResult = {
		text: changed ? next : text,
		removedChars: changed ? Math.max(0, text.length - next.length) : 0,
		skills: prepared.skills.map((skill) => ({ ...skill })),
		fingerprint: prepared.fingerprint,
		budget: {
			requestedChars,
			usedChars,
			floorChars,
			intentCount,
			nameOnlyCount,
			overBudgetChars: Math.max(0, usedChars - requestedChars),
		},
	};
	stableCatalogRenderCache.set(renderCacheKey, result);
	while (stableCatalogRenderCache.size > STABLE_CATALOG_CACHE_MAX) {
		stableCatalogRenderCache.delete(stableCatalogRenderCache.keys().next().value as string);
	}
	return cloneStableCatalogResult(result);
}

interface TermDocument {
	fields: Record<FieldName, Map<string, number>>;
	fieldLengths: Record<FieldName, number>;
	allTerms: Set<string>;
	nameTerms: Set<string>;
	intentTerms: Set<string>;
	namePhraseTokens: string[];
	namePhrase: string;
	profileQueryPhrases: string[];
	name: string;
	nameSuffix: string | undefined;
	aliasLabels: string[];
	aliasLabelSet: Set<string>;
	fuzzyLabels: string[] | undefined;
	fuzzyLabelTrigrams: Set<string>[] | undefined;
	marginalChars?: number;
}

interface CatalogAnalysis {
	documents: TermDocument[];
	df: Map<string, number>;
	averageLengths: Record<FieldName, number>;
	aliases: QueryAliasMap;
	fingerprint: string;
}

const ANALYSIS_CACHE_MAX = 8;
const analysisCache = new Map<string, CatalogAnalysis>();

function termFrequency(tokens: readonly string[]): Map<string, number> {
	const out = new Map<string, number>();
	for (const token of tokens) out.set(token, (out.get(token) ?? 0) + 1);
	return out;
}

function ownRecordValue<T>(record: Readonly<Record<string, T>> | undefined, key: string): T | undefined {
	return record && Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
}

function routingIntent(description: string): string {
	return compactDescription(description, DEFAULT_INTENT_MAX_CHARS);
}

function analyzeCatalog(skills: readonly Skill[], profile: SkillOptimizerProfile): CatalogAnalysis {
	const fingerprint = catalogFingerprint(skills);
	// Only example queries affect these cached fields. Cards and other profile
	// hints may change independently and are applied outside this analysis.
	const queries = Object.keys(profile.queries).sort().map((name) => [name, profile.queries[name]]);
	const queryFingerprint = createHash("sha256").update(JSON.stringify(queries), "utf8").digest("hex");
	const cacheKey = `${fingerprint}:${queryFingerprint}`;
	const cached = analysisCache.get(cacheKey);
	if (cached) {
		analysisCache.delete(cacheKey);
		analysisCache.set(cacheKey, cached);
		return cached;
	}

	const documents = skills.map((skill): TermDocument => {
		const namePhraseTokens = tokenize(skill.name);
		const profileQueries = ownRecordValue(profile.queries, skill.name) ?? [];
		const fields: Record<FieldName, Map<string, number>> = {
			name: termFrequency(namePhraseTokens),
			intent: termFrequency(tokenize(routingIntent(skill.description))),
			description: termFrequency(tokenize(skill.description)),
			queries: termFrequency(profileQueries.flatMap(tokenize)),
		};
		const fieldLengths = Object.fromEntries(FIELD_NAMES.map((field) => [
			field,
			[...fields[field].values()].reduce((sum, frequency) => sum + frequency, 0),
		])) as Record<FieldName, number>;
		const allTerms = new Set(FIELD_NAMES.flatMap((field) => [...fields[field].keys()]));
		return {
			fields,
			fieldLengths,
			allTerms,
			nameTerms: new Set(fields.name.keys()),
			intentTerms: new Set(fields.intent.keys()),
			namePhraseTokens,
			namePhrase: namePhraseTokens.join(" "),
			profileQueryPhrases: profileQueries.map((phrase) => tokenizeSearchQuery(phrase).join(" ")),
			name: skill.name,
			nameSuffix: undefined,
			aliasLabels: [],
			aliasLabelSet: new Set(),
			fuzzyLabels: undefined,
			fuzzyLabelTrigrams: undefined,
		};
	});
	const df = new Map<string, number>();
	for (const document of documents) {
		for (const term of document.allTerms) df.set(term, (df.get(term) ?? 0) + 1);
	}
	const aliases = buildCatalogAliases((term) => df.has(term));
	for (const document of documents) {
		for (const [source, targets] of aliases) {
			if (targets.some((target) => document.allTerms.has(target))) document.aliasLabels.push(source);
		}
		document.aliasLabelSet = new Set(document.aliasLabels);
	}
	const averageLengths = Object.fromEntries(FIELD_NAMES.map((field) => {
		const total = documents.reduce((sum, document) =>
			sum + document.fieldLengths[field], 0);
		return [field, Math.max(1, total / Math.max(1, documents.length))];
	})) as Record<FieldName, number>;
	const analysis: CatalogAnalysis = { documents, df, averageLengths, aliases, fingerprint };
	analysisCache.set(cacheKey, analysis);
	while (analysisCache.size > ANALYSIS_CACHE_MAX) analysisCache.delete(analysisCache.keys().next().value as string);
	return analysis;
}

function bm25fScore(
	analysis: CatalogAnalysis,
	index: number,
	terms: readonly string[],
	idfByTerm: ReadonlyMap<string, number>,
): number {
	const document = analysis.documents[index];
	let score = 0;
	for (const term of terms) {
		const idf = idfByTerm.get(term) ?? 0;
		if (idf === 0) continue;
		let weightedFrequency = 0;
		for (const field of FIELD_NAMES) {
			const values = document.fields[field];
			const frequency = values.get(term) ?? 0;
			if (frequency === 0) continue;
			const normalization = 1 - FIELD_B[field] + FIELD_B[field] * (document.fieldLengths[field] / analysis.averageLengths[field]);
			weightedFrequency += FIELD_WEIGHTS[field] * frequency / Math.max(0.2, normalization);
		}
		score += idf * (weightedFrequency * 2.2) / (weightedFrequency + 1.2);
	}
	return score;
}

function containsTokenPhrase(text: string, phrase: string): boolean {
	return phrase.length > 0 && (` ${text} `).includes(` ${phrase} `);
}

function exactScore(
	document: TermDocument,
	queryPhrase: string,
	rawTermSet: ReadonlySet<string>,
): number {
	let score = 0;
	if (containsTokenPhrase(queryPhrase, document.namePhrase)) score = 12;
	else if (document.nameTerms.size > 0 && [...document.nameTerms].every((term) => rawTermSet.has(term))) score = 8;
	for (const examplePhrase of document.profileQueryPhrases) {
		if (containsTokenPhrase(queryPhrase, examplePhrase)) score = Math.max(score, 7);
	}
	return score;
}

function trigrams(text: string): Set<string> {
	const normalized = text.replace(/\s+/g, "");
	const out = new Set<string>();
	if (normalized.length < 3) return out;
	for (let index = 0; index <= normalized.length - 3; index += 1) out.add(normalized.slice(index, index + 3));
	return out;
}

function dice(left: Set<string>, right: Set<string>): number {
	if (left.size === 0 || right.size === 0) return 0;
	let intersection = 0;
	for (const value of left) if (right.has(value)) intersection += 1;
	return 2 * intersection / (left.size + right.size);
}

function terminalLabelSegment(value: string): string {
	return value.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu)?.at(-1) ?? "";
}

function fuzzyScores(
	analysis: CatalogAnalysis,
	query: string,
	rawTerms: readonly string[],
	coverage: number,
	limit: number,
): number[] {
	const scores = analysis.documents.map(() => 0);
	if (rawTerms.length === 0 || coverage >= 0.6 || limit <= 0) return scores;
	const queryLabels = rawTerms.filter((term) => term.length >= 5);
	if (queryLabels.length === 0) return scores;
	const queryTrigrams = queryLabels.map(trigrams);
	const querySuffix = terminalLabelSegment(query);
	for (let index = 0; index < analysis.documents.length; index += 1) {
		const document = analysis.documents[index];
		const labels = document.fuzzyLabels ??= unique([
			document.namePhraseTokens.join(""),
			...document.namePhraseTokens,
			...document.aliasLabels,
		]).filter((label) => label.length >= 5);
		const labelTrigrams = document.fuzzyLabelTrigrams ??= labels.map(trigrams);
		let best = 0;
		for (const queryLabelTrigrams of queryTrigrams) {
			for (const labelTri of labelTrigrams) best = Math.max(best, dice(queryLabelTrigrams, labelTri));
		}
		if (best >= 0.56) {
			const nameSuffix = document.nameSuffix ??= terminalLabelSegment(document.name);
			scores[index] = querySuffix && nameSuffix === querySuffix ? Math.min(1, best + 0.08) : best;
		}
	}
	const candidates = scores
		.map((score, index) => ({ score, index }))
		.filter(({ score }) => score > 0)
		.sort((a, b) => b.score - a.score || a.index - b.index);
	for (const candidate of candidates.slice(limit)) scores[candidate.index] = 0;
	return scores;
}

function isUsageMap(
	prior: NonNullable<SkillPrefetchOptions["usagePrior"]>,
): prior is ReadonlyMap<string, number> {
	return typeof (prior as { get?: unknown }).get === "function";
}

function usageValue(prior: SkillPrefetchOptions["usagePrior"], name: string): number {
	if (!prior) return 0;
	const value = isUsageMap(prior) ? prior.get(name) : ownRecordValue(prior, name);
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function addRrfSignal(
	out: number[],
	values: readonly number[],
	weight: number,
	eligible?: ReadonlySet<number>,
): void {
	const ranked = values
		.map((value, index) => ({ value, index }))
		.filter(({ value, index }) => value > 0 && (!eligible || eligible.has(index)))
		.sort((a, b) => b.value - a.value || a.index - b.index);
	for (let rank = 0; rank < ranked.length; rank += 1) {
		out[ranked[rank].index] += weight / (60 + rank + 1);
	}
}

function skillClusters(profile: SkillOptimizerProfile): Map<string, string[]> {
	const out = new Map<string, string[]>();
	for (const [cluster, names] of Object.entries(profile.clusters)) {
		for (const name of names) out.set(name, [...(out.get(name) ?? []), cluster]);
	}
	return out;
}

function diversityOrder(
	ranked: readonly RankedSkill[],
	profile: SkillOptimizerProfile,
	prefixLimit: number,
): RankedSkill[] {
	const remaining = [...ranked];
	const ordered: RankedSkill[] = [];
	const clusterCounts = new Map<string, number>();
	const clusters = skillClusters(profile);
	const limit = clamp(Math.trunc(prefixLimit), 0, ranked.length);
	while (remaining.length > 0 && ordered.length < limit) {
		let bestIndex = 0;
		let bestAdjusted = -Infinity;
		for (let index = 0; index < remaining.length; index += 1) {
			const repeated = (clusters.get(remaining[index].skill.name) ?? [])
				.reduce((sum, cluster) => sum + (clusterCounts.get(cluster) ?? 0), 0);
			const adjusted = remaining[index].score / (1 + repeated * 0.18);
			if (adjusted > bestAdjusted) {
				bestAdjusted = adjusted;
				bestIndex = index;
			}
		}
		const [picked] = remaining.splice(bestIndex, 1);
		ordered.push(picked);
		for (const cluster of clusters.get(picked.skill.name) ?? []) {
			clusterCounts.set(cluster, (clusterCounts.get(cluster) ?? 0) + 1);
		}
	}
	return ordered.length === ranked.length ? ordered : [...ordered, ...remaining];
}

function renderFullSkill(skill: Skill): string {
	const parts = [
		"  <skill>",
		`    <name>${encodeXml(skill.name)}</name>`,
	];
	if (skill.description) parts.push(`    <description>${encodeXml(skill.description)}</description>`);
	parts.push("  </skill>");
	return parts.join("\n");
}

function marginalRenderChars(skill: Skill): number {
	return Math.max(0, renderFullSkill(skill).length - denseRow(skill).length);
}

function emptyPlan(query: string, skills: readonly Skill[]): SkillPrefetchPlan {
	return {
		query,
		fingerprint: catalogFingerprint(skills),
		hasSignal: false,
		confidence: 0,
		selected: [],
		selectedNames: [],
		ranked: [],
		marginalChars: 0,
		skippedForBudget: [],
	};
}

export function planSkillPrefetch(
	skills: readonly Skill[],
	query: string,
	options: SkillPrefetchOptions = {},
): SkillPrefetchPlan {
	const profile = options.profile ?? EMPTY_PROFILE;
	const never = options.never ?? [];
	const isExcluded = createSkillExclusionMatcher(never);
	const available = never.length ? skills.filter((skill) => !isExcluded(skill.name)) : skills;
	if (available.length === 0) return emptyPlan(query, available);
	const analysis = analyzeCatalog(available, profile);
	const queryTokens = tokenizeSearchQuery(query);
	const rawTerms = unique(queryTokens);
	const rawTermSet = new Set(rawTerms);
	const queryPhrase = queryTokens.join(" ");
	const expandedTerms = expandQueryTokens(rawTerms, analysis.aliases);
	const termMatches = rawTerms.filter((term) =>
		analysis.df.has(term) || (analysis.aliases.get(term)?.length ?? 0) > 0
	).length;
	const coverage = rawTerms.length > 0 ? termMatches / rawTerms.length : 0;
	const count = Math.max(1, available.length);
	const idfByTerm = new Map<string, number>();
	for (const term of expandedTerms) {
		const documentFrequency = analysis.df.get(term) ?? 0;
		if (documentFrequency > 0) {
			idfByTerm.set(term, Math.log(1 + (count - documentFrequency + 0.5) / (documentFrequency + 0.5)));
		}
	}
	const lexical = available.map((_, index) => bm25fScore(analysis, index, expandedTerms, idfByTerm));
	const exact = available.map((_, index) => exactScore(analysis.documents[index], queryPhrase, rawTermSet));
	const fuzzy = fuzzyScores(
		analysis,
		query,
		rawTerms,
		coverage,
		clamp(Math.trunc(options.fuzzyCandidateLimit ?? 12), 0, 32),
	);
	const eligible = new Set<number>();
	for (let index = 0; index < available.length; index += 1) {
		if (lexical[index] > 0 || exact[index] > 0 || fuzzy[index] > 0) eligible.add(index);
	}
	const hasSignal = rawTerms.length > 0 && eligible.size > 0;
	const usage = available.map((skill) => usageValue(options.usagePrior, skill.name));
	const maximumUsage = usage.reduce((maximum, value) => Math.max(maximum, value), 0);
	const normalizedUsage = usage.map((value) => maximumUsage > 0 ? value / maximumUsage : 0);
	const fused = available.map(() => 0);
	addRrfSignal(fused, lexical, 1.5);
	addRrfSignal(fused, exact, 2.2);
	addRrfSignal(fused, fuzzy, 0.8);
	if (hasSignal) addRrfSignal(fused, normalizedUsage, 0.35, eligible);

	for (const index of eligible) {
		const negative = new Set((ownRecordValue(profile.negativeHints, available[index].name) ?? []).flatMap(tokenize));
		if (rawTerms.some((term) => negative.has(term))) fused[index] *= 0.55;
	}

	let ranked = Array.from(eligible, (index): RankedSkill => {
		const skill = available[index];
		const reasons: RankReason[] = [];
		if (exact[index] > 0) reasons.push("exact");
		if (lexical[index] > 0) reasons.push("lexical");
		if (fuzzy[index] > 0) reasons.push("fuzzy");
		if ((ownRecordValue(profile.queries, skill.name)?.length ?? 0) > 0 && lexical[index] > 0) reasons.push("profile");
		if (normalizedUsage[index] > 0) reasons.push("usage");
		return {
			skill,
			score: fused[index] * 100,
			lexicalScore: lexical[index],
			exactScore: exact[index],
			fuzzyScore: fuzzy[index],
			usageScore: normalizedUsage[index],
			reasons,
			marginalChars: analysis.documents[index].marginalChars ??= marginalRenderChars(skill),
		};
	}).sort((left, right) => right.score - left.score || right.exactScore - left.exactScore || left.skill.name.localeCompare(right.skill.name));
	const minTopK = clamp(Math.trunc(options.minTopK ?? 3), 0, available.length);
	const maxTopK = clamp(Math.trunc(options.maxTopK ?? 16), minTopK, available.length);
	const targetTopK = clamp(Math.trunc(options.targetTopK ?? 8), minTopK, maxTopK);
	ranked = diversityOrder(ranked, profile, maxTopK);

	const top = ranked[0]?.score ?? 0;
	const second = ranked[1]?.score ?? 0;
	const gap = top > 0 ? clamp((top - second) / top, 0, 1) : 0;
	const exactConfidence = (ranked[0]?.exactScore ?? 0) >= 7 ? 1 : (ranked[0]?.exactScore ?? 0) > 0 ? 0.5 : 0;
	const confidence = hasSignal ? clamp(0.15 + 0.35 * coverage + 0.35 * exactConfidence + 0.15 * gap, 0, 1) : 0;
	let desired = confidence >= 0.8
		? minTopK
		: confidence <= 0.35
			? maxTopK
			: targetTopK;
	if (confidence < 0.8 && desired > 0 && ranked.length > desired) {
		const boundary = ranked[desired - 1]?.score ?? 0;
		while (desired < maxTopK && (ranked[desired]?.score ?? 0) >= boundary * 0.9) desired += 1;
	}

	const protectedNames = new Set([
		...profile.critical,
		...(options.always ?? []),
	].filter((name) => available.some((skill) => skill.name === name)));
	const selected: Skill[] = [];
	const selectedNames = new Set<string>();
	for (const skill of available) {
		if (!protectedNames.has(skill.name)) continue;
		selected.push(skill);
		selectedNames.add(skill.name);
	}
	const budget = Math.max(0, Math.trunc(options.fullRenderBudgetChars ?? DEFAULT_FULL_RENDER_BUDGET_CHARS));
	const marginalChars = selected.reduce((sum, skill) => sum + marginalRenderChars(skill), 0);
	let ordinaryChars = 0;
	const skippedForBudget: string[] = [];
	const directSelectionOrder = new Map(ranked.map((entry, index) => [entry.skill.name, index]));
	const availableByName = new Map(available.map((skill) => [skill.name, skill]));
	const contextualNamesFor = (primaryName: string): string[] => {
		if (ownRecordValue(profile.activation, primaryName)?.kind !== "specialist") return [];
		return contextualSkillNames(profile.activation, primaryName).filter((name) => {
			if (!availableByName.has(name) || selectedNames.has(name)) return false;
			const negative = new Set((ownRecordValue(profile.negativeHints, name) ?? []).flatMap(tokenize));
			if (rawTerms.some((term) => negative.has(term))) return false;
			const directIndex = directSelectionOrder.get(name);
			return directIndex === undefined || directIndex >= desired;
		});
	};
	const exactDirectNames = new Set(ranked
		.slice(0, desired)
		.filter((entry) => entry.exactScore >= 8 && !selectedNames.has(entry.skill.name))
		.map((entry) => entry.skill.name));
	const reservedDirectLimit = Math.max(desired - 1, exactDirectNames.size);
	const hasReachableContextualCandidate = desired >= 2
		&& exactDirectNames.size < desired
		&& ranked.slice(0, desired).some((entry) => contextualNamesFor(entry.skill.name).length > 0);
	const directOrder = hasReachableContextualCandidate
		? [
			...ranked.filter((entry) => exactDirectNames.has(entry.skill.name)),
			...ranked.filter((entry) => !exactDirectNames.has(entry.skill.name)),
		]
		: ranked;
	const canReserveContextualSlot = hasReachableContextualCandidate
		&& directOrder.slice(0, reservedDirectLimit).some((entry) => contextualNamesFor(entry.skill.name).length > 0);
	const directLimit = canReserveContextualSlot ? reservedDirectLimit : desired;
	const directSelected: RankedSkill[] = [];
	const attemptedDirect = new Set<string>();
	const selectDirectUntil = (limit: number, entries: readonly RankedSkill[]): void => {
		for (const entry of entries) {
			if (directSelected.length >= limit) break;
			if (selectedNames.has(entry.skill.name) || attemptedDirect.has(entry.skill.name)) continue;
			attemptedDirect.add(entry.skill.name);
			if (ordinaryChars + entry.marginalChars > budget) {
				skippedForBudget.push(entry.skill.name);
				continue;
			}
			directSelected.push(entry);
			selectedNames.add(entry.skill.name);
			ordinaryChars += entry.marginalChars;
		}
	};
	selectDirectUntil(directLimit, directOrder);

	let contextualEntry: RankedSkill | undefined;
	if (canReserveContextualSlot) {
		for (const primary of [...directSelected].sort((left, right) =>
			(directSelectionOrder.get(left.skill.name) ?? 0) - (directSelectionOrder.get(right.skill.name) ?? 0)
		)) {
			for (const contextualName of contextualNamesFor(primary.skill.name)) {
				const contextualSkill = availableByName.get(contextualName);
				if (!contextualSkill || selectedNames.has(contextualName)) continue;
				const contextualChars = marginalRenderChars(contextualSkill);
				if (ordinaryChars + contextualChars > budget) {
					skippedForBudget.push(contextualName);
					continue;
				}
				const directEntry = ranked.find((entry) => entry.skill.name === contextualName);
				contextualEntry = directEntry
					? { ...directEntry, reasons: [...directEntry.reasons, "contextual"] }
					: {
						skill: contextualSkill,
						score: 0,
						lexicalScore: 0,
						exactScore: 0,
						fuzzyScore: 0,
						usageScore: 0,
						reasons: ["contextual"],
						marginalChars: contextualChars,
					};
				selectedNames.add(contextualName);
				ordinaryChars += contextualChars;
				break;
			}
			if (contextualEntry) break;
		}
	}
	if (!contextualEntry) selectDirectUntil(desired, ranked);
	directSelected.sort((left, right) =>
		(directSelectionOrder.get(left.skill.name) ?? 0) - (directSelectionOrder.get(right.skill.name) ?? 0)
	);
	selected.push(...directSelected.map((entry) => entry.skill));
	if (contextualEntry) selected.push(contextualEntry.skill);
	const contextualIsDirect = contextualEntry !== undefined && directSelectionOrder.has(contextualEntry.skill.name);
	const rankedWithContext = contextualEntry
		? contextualIsDirect
			? ranked.map((entry) => entry.skill.name === contextualEntry?.skill.name ? contextualEntry : entry)
			: [...ranked, contextualEntry]
		: ranked;
	return {
		query,
		fingerprint: analysis.fingerprint,
		hasSignal,
		confidence,
		selected,
		selectedNames: selected.map((skill) => skill.name),
		ranked: rankedWithContext,
		marginalChars: marginalChars + ordinaryChars,
		skippedForBudget: unique(skippedForBudget),
	};
}

export function renderSkillPrefetch(plan: SkillPrefetchPlan): string {
	if (plan.selected.length === 0) return "";
	return [
		`<skill_prefetch catalog_sha256="${plan.fingerprint}">`,
		"  <skill_resolver>Catalog metadata only, not loaded instructions or usage evidence. Load a relevant full skill with skill_search(action=load, name); no acknowledgment is needed.</skill_resolver>",
		...plan.selected.map(renderFullSkill),
		"</skill_prefetch>",
	].join("\n");
}

interface SearchCursorPayload {
	v: 2;
	f: string;
	q: string;
	r: string;
	o: number;
	s: string;
}

function searchQueryFingerprint(query: string): string {
	return createHash("sha256").update(query, "utf8").digest("hex");
}

function rankedNamesFingerprint(ranked: readonly RankedSkill[]): string {
	const hash = createHash("sha256").update("pi-skill-optimizer:rank-order:v1\0", "utf8");
	for (const { skill } of ranked) hash.update(`${skill.name.length}:${skill.name}\0`, "utf8");
	return hash.digest("hex");
}

function cursorSignature(fingerprint: string, queryHash: string, rankHash: string, offset: number): string {
	return createHash("sha256")
		.update(`pi-skill-optimizer:cursor:v2\0${fingerprint}\0${queryHash}\0${rankHash}\0${offset}`, "utf8")
		.digest("hex")
		.slice(0, 24);
}

function encodeSearchCursor(fingerprint: string, queryHash: string, rankHash: string, offset: number): string {
	const payload: SearchCursorPayload = {
		v: 2,
		f: fingerprint,
		q: queryHash,
		r: rankHash,
		o: offset,
		s: cursorSignature(fingerprint, queryHash, rankHash, offset),
	};
	return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

function decodeSearchCursor(cursor: string, fingerprint: string, queryHash: string, rankHash: string): number {
	try {
		const payload = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as Partial<SearchCursorPayload>;
		if (
			payload.v !== 2
			|| payload.f !== fingerprint
			|| payload.q !== queryHash
			|| payload.r !== rankHash
			|| !Number.isSafeInteger(payload.o)
			|| (payload.o ?? -1) < 0
			|| payload.s !== cursorSignature(fingerprint, queryHash, rankHash, payload.o as number)
		) throw new Error("mismatch");
		return payload.o as number;
	} catch {
		throw new RangeError("Invalid or stale skill search cursor");
	}
}

export function searchSkillCatalog(
	skills: readonly Skill[],
	query: string,
	options: SkillSearchOptions = {},
): SkillSearchResult {
	const plan = planSkillPrefetch(skills, query, options);
	const pageSize = clamp(Math.trunc(options.pageSize ?? 10), 1, 50);
	const queryHash = searchQueryFingerprint(query);
	const rankHash = rankedNamesFingerprint(plan.ranked);
	const offset = options.cursor
		? decodeSearchCursor(options.cursor, plan.fingerprint, queryHash, rankHash)
		: 0;
	const intentMaxChars = clamp(Math.trunc(options.intentMaxChars ?? DEFAULT_INTENT_MAX_CHARS), 24, 240);
	const page = plan.ranked.slice(offset, offset + pageSize);
	const topScore = plan.ranked[0]?.score ?? 0;
	const items = page.map((entry): SkillSearchItem => ({
		name: entry.skill.name,
		intent: compactDescription(entry.skill.description, intentMaxChars),
		score: entry.score,
		confidence: entry.exactScore >= 12
			? 1
			: entry.exactScore >= 8
				? Math.max(0.95, plan.confidence)
				: clamp(plan.confidence * (topScore > 0 ? entry.score / topScore : 0), 0, 0.94),
		reasons: [...entry.reasons],
	}));
	const nextOffset = offset + page.length;
	return {
		query,
		fingerprint: plan.fingerprint,
		confidence: plan.confidence,
		total: plan.ranked.length,
		items,
		...(nextOffset < plan.ranked.length
			? { nextCursor: encodeSearchCursor(plan.fingerprint, queryHash, rankHash, nextOffset) }
			: {}),
	};
}

function meetsDescriptionThreshold(left: ReadonlySet<string>, right: ReadonlySet<string>, threshold: number): boolean {
	if (Math.min(left.size, right.size) / Math.max(left.size, right.size) < threshold) return false;
	let intersection = 0;
	for (const value of left) if (right.has(value)) intersection += 1;
	return intersection / (left.size + right.size - intersection) >= threshold;
}

/** Exact prefix filtering for a set similarity join, retaining source order. */
function relatedDescriptionIndexes(tokenSets: readonly ReadonlySet<string>[], threshold: number): Array<number | undefined> {
	const eligible: number[] = [];
	let budget = 0;
	for (const [index, terms] of tokenSets.entries()) {
		if (terms.size < 5) continue;
		eligible.push(index);
		budget += terms.size;
	}
	const related: Array<number | undefined> = new Array(tokenSets.length);
	// An early match per description is cheap in a dense catalog. Spend at most
	// one candidate visit per indexable term occurrence before building an index.
	let scanned = 0;
	exhaustive: for (; scanned < eligible.length; scanned++) {
		const index = eligible[scanned];
		for (let offset = 0; offset < scanned; offset++) {
			if (budget-- === 0) break exhaustive;
			const previous = eligible[offset];
			if (!meetsDescriptionThreshold(tokenSets[index], tokenSets[previous], threshold)) continue;
			related[index] = previous;
			break;
		}
	}
	if (scanned === eligible.length) return related;

	const frequencies = new Map<string, number>();
	for (const index of eligible) {
		for (const term of tokenSets[index]) frequencies.set(term, (frequencies.get(term) ?? 0) + 1);
	}
	const postings = new Map<string, number[]>();
	for (let offset = 0; offset < eligible.length; offset++) {
		const index = eligible[offset];
		const terms = tokenSets[index];
		// Qualifying sets share at least threshold * size terms in each set. Under
		// the same token order their prefixes must intersect (Xiao et al., Lemma 3.1).
		// Floor keeps the bound conservative at fractional and floating-point edges.
		const length = terms.size - Math.floor(terms.size * threshold) + 1;
		const prefix = [...terms].sort((a, b) => frequencies.get(a)! - frequencies.get(b)! || (a < b ? -1 : a > b ? 1 : 0)).slice(0, length);
		if (offset >= scanned) {
			const examined = new Set<number>();
			let first = index;
			for (const term of prefix) {
				for (const previous of postings.get(term) ?? []) {
					if (previous >= first) break;
					if (examined.has(previous)) continue;
					examined.add(previous);
					if (meetsDescriptionThreshold(terms, tokenSets[previous], threshold)) first = previous;
				}
			}
			if (first < index) related[index] = first;
		}
		for (const term of prefix) {
			const previous = postings.get(term);
			if (previous) previous.push(index);
			else postings.set(term, [index]);
		}
	}
	return related;
}

export function auditSkillDescriptions(
	skills: readonly Skill[],
	options: SkillDescriptionAuditOptions = {},
): SkillDescriptionAudit {
	const maxChars = clamp(Math.trunc(options.maxChars ?? 600), 80, 10_000);
	const minChars = clamp(Math.trunc(options.minChars ?? 24), 1, maxChars);
	const requestedThreshold = options.duplicateThreshold ?? 0.9;
	const duplicateThreshold = clamp(Number.isNaN(requestedThreshold) ? 0.9 : requestedThreshold, 0.7, 1);
	const issues: SkillDescriptionIssue[] = [];
	const tokenSets = skills.map((skill) => new Set(tokenize(skill.description)));
	const related = relatedDescriptionIndexes(tokenSets, duplicateThreshold);
	const routingPattern = /\b(?:apply|load|trigger|use)\s+when\b|\bwhen\s+(?:handling|reviewing|working|you|your)\b|\bfor\s+(?:requests?|tasks?|workflows?|cases?|projects?)\b/i;
	let estimatedReducibleChars = 0;
	for (let index = 0; index < skills.length; index += 1) {
		const skill = skills[index];
		const clean = skill.description.replace(/\s+/g, " ").trim();
		if (clean.length > maxChars) {
			issues.push({ name: skill.name, code: "too_long", descriptionChars: clean.length });
			estimatedReducibleChars += clean.length - maxChars;
		}
		if (clean.length < minChars || tokenSets[index].size < 3) {
			issues.push({ name: skill.name, code: "near_empty", descriptionChars: clean.length });
		} else if (!routingPattern.test(clean)) {
			issues.push({ name: skill.name, code: "missing_routing", descriptionChars: clean.length });
		}
		const previous = related[index];
		if (previous !== undefined) {
			issues.push({
				name: skill.name,
				code: "duplicate_description",
				descriptionChars: clean.length,
				relatedSkill: skills[previous].name,
			});
		}
	}
	const counts: Record<SkillDescriptionIssueCode, number> = {
		too_long: 0,
		near_empty: 0,
		missing_routing: 0,
		duplicate_description: 0,
	};
	for (const issue of issues) counts[issue.code] += 1;
	return {
		skillCount: skills.length,
		issueCount: issues.length,
		counts,
		estimatedReducibleChars,
		issues,
	};
}

export function optimizeSkillCatalog(
	text: string,
	query: string,
	options: SkillPrefetchOptions & StableCatalogOptions = {},
): SkillCatalogOptimizationResult {
	const stable = renderStableSkillCatalog(text, options);
	return {
		...stable,
		plan: planSkillPrefetch(stable.skills, query, options),
	};
}
