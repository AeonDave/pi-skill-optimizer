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
	/** Supported prefix of the full ranking, independent of protected names and render budgets. */
	focusCount: number;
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
const SUFFICIENT_LEXICAL_COVERAGE = 0.6;
// Only explicit, unambiguous technology names constrain a candidate named for
// another stack. Never infer the runtime from prose words like "go" or "run".
const STACK_TERMS = new Set(["typescript", "javascript", "python", "kotlin", "rust", "golang", "java", "ruby", "scala", "swift", "php", "c++", "c#"]);

function conflictsWithStack(stack: string | undefined, requested: readonly string[], matched: readonly string[] = []): boolean {
	if (!stack || !requested.length || requested.includes(stack)) return false;
	if (stack === "javascript" && requested.includes("typescript")) return false;
	if (stack === "typescript" && requested.includes("javascript")) return false;
	return !requested.some(term => matched.includes(term));
}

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

/** Preserve every identifier component for exact matching, including C in c-testing and 2 in build-2. */
function normalizedTokens(text: string): string[] {
	const normalized = decodeXml(text)
		// Keep product names intact inside camel-case identifiers.
		.replace(/GitHub|TypeScript|JavaScript/gi, word => word[0] + word.slice(1).toLowerCase())
		.replace(/([\p{Ll}\d])([\p{Lu}])/gu, "$1 $2")
		.normalize("NFKD")
		.replace(/[\u0300-\u036f]/g, "")
		.toLocaleLowerCase("en-US")
		.replace(/[_/\\.-]+/g, " ");
	return normalized.match(/[\p{L}\p{N}][\p{L}\p{N}+#]*/gu) ?? [];
}

function isLexicalToken(token: string): boolean {
	return token.length >= 2 && !/^\d+$/.test(token) && !STOPWORDS.has(token);
}

export function tokenize(text: string): string[] {
	return normalizedTokens(text).filter(isLexicalToken);
}

/** Treat plain `an` as weak evidence in prose without removing it from names or indexed text. */
function queryTokens(query: string): string[] {
	const tokens = normalizedTokens(query);
	if (!tokens.includes("an") || !tokens.some((token) => token !== "an" && isLexicalToken(token))) return tokens;
	// Work before case/accent folding to preserve AN, ăn and segments of identifiers.
	const withoutArticle = query.replace(/(?<![\p{L}\p{M}\p{N}+#_./\\'’-])[Aa]n(?![\p{L}\p{M}\p{N}+#_./\\'’-])/gu, " ");
	return withoutArticle === query ? tokens : normalizedTokens(withoutArticle);
}

export function tokenizeSearchQuery(query: string): string[] {
	return queryTokens(query).filter(isLexicalToken);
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
	const sentences = clean.split(/(?<=[.!?])\s+/u);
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
		"<skill_resolver>For each need, load relevant names via skill_search.</skill_resolver>",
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

/** Validate every raw row of a single native block, including duplicates and
 * exclusions. Reuse the bounded XML cache, never a caller's permission decision. */
export function nativeCatalogRows(block: string, never: readonly string[] = []): Skill[] {
	return prepareStableCatalog(block, never).blocks[0]?.parsed.map(skill => ({ ...skill })) ?? [];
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
	hasLexicalName: boolean;
	namePhraseTokens: string[];
	namePhrase: string;
	profileQueryPhrases: string[];
	profileOnly?: Set<string>;
	sourceNorm: number;
	stack?: string;
	name: string;
	nameSuffix: string | undefined;
	aliasLabels: string[];
	fuzzyLabelTrigrams: Set<string>[] | undefined;
	marginalChars?: number;
}

interface CatalogAnalysis {
	documents: TermDocument[];
	postings: Map<string, { index: number; score: number }[]>;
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

	const fields: Record<FieldName, string[]>[] = [];
	const documents = skills.map((skill): TermDocument => {
		const namePhraseTokens = normalizedTokens(skill.name);
		const profileQueries = ownRecordValue(profile.queries, skill.name) ?? [];
		const name = namePhraseTokens.filter(isLexicalToken);
		const description = tokenize(skill.description);
		const queries = profileQueries.flatMap(tokenize);
		const profileOnly = queries.length ? new Set(queries) : undefined;
		if (profileOnly) {
			for (const token of name) profileOnly.delete(token);
			for (const token of description) profileOnly.delete(token);
		}
		fields.push({ name, intent: tokenize(routingIntent(skill.description)), description, queries });
		return {
			hasLexicalName: name.length > 0,
			namePhraseTokens,
			profileOnly,
			sourceNorm: 1 / Math.sqrt(Math.max(1, name.length + description.length)),
			stack: name.find(term => STACK_TERMS.has(term)),
			namePhrase: namePhraseTokens.join(" "),
			profileQueryPhrases: profileQueries.map(queryTokens).filter((tokens) => tokens.some(isLexicalToken)).map((tokens) => tokens.join(" ")),
			name: skill.name,
			nameSuffix: undefined,
			aliasLabels: [],
			fuzzyLabelTrigrams: undefined,
		};
	});
	const postings = buildPostings(fields);
	const aliases = buildCatalogAliases((term) => postings.has(term));
	for (const [source, targets] of aliases) {
		const matched = new Set<number>();
		for (const target of targets) {
			for (const { index } of postings.get(target) ?? []) matched.add(index);
		}
		for (const index of matched) documents[index].aliasLabels.push(source);
	}
	const analysis: CatalogAnalysis = { documents, postings, aliases, fingerprint };
	analysisCache.set(cacheKey, analysis);
	while (analysisCache.size > ANALYSIS_CACHE_MAX) analysisCache.delete(analysisCache.keys().next().value as string);
	return analysis;
}

/** BM25F weights depend only on the catalog. Keep one posting per term and skill
 * in the existing bounded analysis cache, and discard the per-field token lists. */
function buildPostings(documents: readonly Record<FieldName, string[]>[]): CatalogAnalysis["postings"] {
	const averages = Object.fromEntries(FIELD_NAMES.map((field) => [
		field, Math.max(1, documents.reduce((sum, doc) => sum + doc[field].length, 0) / documents.length),
	])) as Record<FieldName, number>;
	const postings: CatalogAnalysis["postings"] = new Map();
	for (const [index, document] of documents.entries()) {
		const weights = new Map<string, number>();
		for (const field of FIELD_NAMES) {
			const tokens = document[field];
			const normalization = Math.max(0.2, 1 - FIELD_B[field] + FIELD_B[field] * (tokens.length / averages[field]));
			for (const [term, frequency] of termFrequency(tokens)) {
				weights.set(term, (weights.get(term) ?? 0) + FIELD_WEIGHTS[field] * frequency / normalization);
			}
		}
		for (const [term, weight] of weights) {
			const list = postings.get(term);
			const hit = { index, score: weight };
			if (list) list.push(hit);
			else postings.set(term, [hit]);
		}
	}
	for (const list of postings.values()) {
		const idf = Math.log(1 + (documents.length - list.length + 0.5) / (list.length + 0.5));
		for (const hit of list) hit.score = idf * (hit.score * 2.2) / (hit.score + 1.2);
	}
	return postings;
}

function containsTokenPhrase(text: string, phrase: string): boolean {
	return phrase.length > 0 && (` ${text} `).includes(` ${phrase} `);
}

function exactScore(
	document: TermDocument,
	queryPhrase: string,
	queryTerms: ReadonlySet<string>,
): number {
	if (document.hasLexicalName) {
		if (containsTokenPhrase(queryPhrase, document.namePhrase)) return 12;
		if (document.namePhraseTokens.every((term) => queryTerms.has(term))) return 8;
	}
	return document.profileQueryPhrases.some((phrase) => containsTokenPhrase(queryPhrase, phrase)) ? 7 : 0;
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
	if (rawTerms.length === 0 || coverage >= SUFFICIENT_LEXICAL_COVERAGE || limit <= 0) return scores;
	const queryLabels = rawTerms.filter((term) => term.length >= 5);
	if (queryLabels.length === 0) return scores;
	const queryTrigrams = queryLabels.map(trigrams);
	const querySuffix = terminalLabelSegment(query);
	for (let index = 0; index < analysis.documents.length; index += 1) {
		const document = analysis.documents[index];
		if (!document.fuzzyLabelTrigrams) {
			const nameTokens = document.namePhraseTokens.filter(isLexicalToken);
			document.fuzzyLabelTrigrams = unique([nameTokens.join(""), ...nameTokens, ...document.aliasLabels])
				.filter((label) => label.length >= 5).map(trigrams);
		}
		let best = 0;
		for (const queryLabelTrigrams of queryTrigrams) {
			for (const labelTri of document.fuzzyLabelTrigrams) best = Math.max(best, dice(queryLabelTrigrams, labelTri));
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

/** Reorder the prefix of this query's sorted indexes, preserving the tail. */
function diversityOrder(
	remaining: number[],
	skills: readonly Skill[],
	scores: readonly number[],
	tier: (index: number) => number,
	profile: SkillOptimizerProfile,
	prefixLimit: number,
): number[] {
	if (!Object.keys(profile.clusters).length) return remaining;
	const ordered: number[] = [];
	const clusterCounts = new Map<string, number>();
	const clusters = skillClusters(profile);
	const limit = Math.min(prefixLimit, remaining.length);
	while (remaining.length > 0 && ordered.length < limit) {
		let bestIndex = 0;
		let bestAdjusted = -Infinity;
		// Cluster penalties can reorder scores only within the leading rank tier.
		const leadingTier = tier(remaining[0]);
		for (let index = 0; index < remaining.length; index += 1) {
			const candidate = remaining[index];
			if (tier(candidate) !== leadingTier) break;
			const repeated = (clusters.get(skills[candidate].name) ?? [])
				.reduce((sum, cluster) => sum + (clusterCounts.get(cluster) ?? 0), 0);
			const adjusted = scores[candidate] / (1 + repeated * 0.18);
			if (adjusted > bestAdjusted) {
				bestAdjusted = adjusted;
				bestIndex = index;
			}
			if (!repeated) break; // Later scores in this tier cannot beat an unpenalized one.
		}
		const [picked] = remaining.splice(bestIndex, 1);
		ordered.push(picked);
		for (const cluster of clusters.get(skills[picked].name) ?? []) {
			clusterCounts.set(cluster, (clusterCounts.get(cluster) ?? 0) + 1);
		}
	}
	return remaining.length ? [...ordered, ...remaining] : ordered;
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

function emptyPlan(query: string): SkillPrefetchPlan {
	return {
		query,
		fingerprint: catalogFingerprint([]),
		hasSignal: false,
		focusCount: 0,
		confidence: 0,
		selected: [],
		selectedNames: [],
		ranked: [],
		marginalChars: 0,
		skippedForBudget: [],
	};
}

function rankMatches(
	skills: readonly Skill[],
	query: string,
	options: SkillPrefetchOptions,
) {
	const profile = options.profile ?? EMPTY_PROFILE;
	const never = options.never ?? [];
	const isExcluded = createSkillExclusionMatcher(never);
	const available = never.length ? skills.filter((skill) => !isExcluded(skill.name)) : skills;
	if (available.length === 0) return undefined;
	const analysis = analyzeCatalog(available, profile);
	const tokens = queryTokens(query);
	const queryTerms = new Set(tokens);
	const queryPhrase = tokens.join(" ");
	const rawTerms = [...queryTerms].filter(isLexicalToken);
	// A direct registry lookup must win even if a shorter name has stronger usage or profile evidence.
	const requested = query.trim();
	const directName = available.some(({ name }) => name === requested) ? requested : requested.toLowerCase();
	const expandedTerms = expandQueryTokens(rawTerms, analysis.aliases);
	const termMatches = rawTerms.filter((term) =>
		analysis.postings.has(term) || (analysis.aliases.get(term)?.length ?? 0) > 0
	).length;
	const coverage = rawTerms.length > 0 ? termMatches / rawTerms.length : 0;
	const prose = rawTerms.length > 6;
	const lexical = available.map(() => 0);
	// Evidence is counted once per original term. Expanding one alias into several
	// postings can improve ranking but cannot manufacture corroboration.
	const evidence: (string[] | undefined)[] = new Array(available.length);
	for (const term of expandedTerms) {
		const literal = queryTerms.has(term);
		const postings = analysis.postings.get(term);
		if (!postings) continue;
		// In long tasks, reward distinctive source terms concentrated in a focused
		// description. Reuse BM25's document frequency; no second index or pass.
		const rarity = prose ? Math.log((available.length + 1) / (postings.length + 0.5)) ** 2 : 0;
		for (const { index, score } of postings) {
			lexical[index] += score;
			const doc = analysis.documents[index];
			if (!literal || doc.profileOnly?.has(term)) continue;
			(evidence[index] ??= []).push(term);
			lexical[index] += rarity * doc.sourceNorm;
		}
	}
	// A generic name mentioned in a longer task is weak evidence, not an explicit
	// lookup. Keep its bonus bounded and preserve the magnitude of BM25F matches.
	const nameMatches = new Set<string>();
	const exact = available.map(({ name }, index) => {
		const match = name === directName ? 12 : exactScore(analysis.documents[index], queryPhrase, queryTerms);
		// Once the normal ranking selects a name, contextual support must not displace it.
		if (match >= 8) nameMatches.add(name);
		return prose && name !== directName ? Math.min(match, 2) : match;
	});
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
	const hasSignal = eligible.size > 0;
	const usage = available.map((skill) => usageValue(options.usagePrior, skill.name));
	const maximumUsage = usage.reduce((maximum, value) => Math.max(maximum, value), 0);
	const normalizedUsage = usage.map((value) => maximumUsage > 0 ? value / maximumUsage : 0);
	const fused = available.map(() => 0);
	if (prose) {
		for (const i of eligible) {
			fused[i] = lexical[i] + exact[i] + 0.8 * fuzzy[i] + 0.35 * normalizedUsage[i];
		}
	} else {
		addRrfSignal(fused, lexical, 1.5);
		addRrfSignal(fused, exact, 2.2);
		addRrfSignal(fused, fuzzy, 0.8);
		if (hasSignal) addRrfSignal(fused, normalizedUsage, 0.35, eligible);
	}

	const stacks = rawTerms.filter(term => STACK_TERMS.has(term));
	const discouraged = new Set<number>();
	for (const index of eligible) {
		const stack = analysis.documents[index].stack;
		if (conflictsWithStack(stack, stacks, evidence[index])) discouraged.add(index);
		const hints = ownRecordValue(profile.negativeHints, available[index].name);
		if (hints?.length) {
			const negative = new Set(hints.flatMap(tokenize));
			if (rawTerms.some((term) => negative.has(term))) discouraged.add(index);
		}
		if (discouraged.has(index)) fused[index] *= 0.55;
		if (!prose) fused[index] *= 100;
	}

	// RRF's small rank gaps let one past use outrank several matching words.
	// Keep a weak favorite behind corroborated hits, but let usage break comparable ties.
	const corroborated = (i: number) => exact[i] >= 8
		|| (!discouraged.has(i) && (exact[i] >= 7 || (evidence[i]?.length ?? 0) >= 2));
	const tier = (i: number) => available[i].name === directName ? 2 : Number(!prose && rawTerms.length >= 2 && corroborated(i));
	const sorted = [...eligible].sort((a, b) => tier(b) - tier(a)
		|| fused[b] - fused[a] || exact[b] - exact[a] || available[a].name.localeCompare(available[b].name));
	const minTopK = clamp(Math.trunc(options.minTopK ?? 3), 0, available.length);
	const maxTopK = clamp(Math.trunc(options.maxTopK ?? 16), minTopK, available.length);
	const order = diversityOrder(sorted, available, fused, tier, profile, maxTopK);

	// RRF ranks are deliberately close together. Judge support on the original
	// evidence instead, keeping the complete ranking available for pagination.
	const first = order[0];
	const direct = first !== undefined && available[first].name === directName;
	const supported = (index: number): boolean => {
		if (direct) return index === first;
		const doc = analysis.documents[index];
		if (nameMatches.has(doc.name) && (!prose || doc.namePhraseTokens.length > 1)) return true;
		if (discouraged.has(index)) return false;
		if (exact[index] >= 7) return true;
		const terms = evidence[index] ?? [];
		if (terms.length < 2) {
			// A short lookup can be a single alias or typo. In a sentence, require
			// a distinctive name component rather than one incidental prose word.
			if (!terms.length) return index === first && rawTerms.length <= 2
				&& (fuzzy[index] > 0 || (eligible.size === 1 && rawTerms.some(term => analysis.aliases.has(term))));
			const [term] = terms;
			// A matching task suffix can supply the second half of a compound need.
			// The family alone is never evidence, and a repeated term adds no value.
			if (index !== first && prose && corroborated(first) && doc.namePhraseTokens.length === 2
				&& term === doc.namePhraseTokens[1] && !evidence[first]?.includes(term)
				&& doc.namePhraseTokens[0] === analysis.documents[first].namePhraseTokens[0]) return true;
			return term.length >= 4 && analysis.postings.get(term)?.length === 1
				&& ((index === first && rawTerms.length >= 2 && rawTerms.length <= 3) || term === doc.namePhraseTokens[0]);
		}
		return index === first || lexical[index] >= lexical[first] * (prose ? 0.4 : 0.6);
	};
	let focusCount = 0;
	while (focusCount < order.length && supported(order[focusCount])) {
		if (focusCount && exact[first] >= 8 && exact[order[focusCount]] < 7) break;
		focusCount++;
	}

	// Browsing needs only this order. Defer reasons and XML render costs to the prefetch path.
	const describe = (index: number): RankedSkill => {
		const skill = available[index];
		const reasons: RankReason[] = [];
		if (exact[index] > 0) reasons.push("exact");
		if (lexical[index] > 0) reasons.push("lexical");
		if (fuzzy[index] > 0) reasons.push("fuzzy");
		if ((ownRecordValue(profile.queries, skill.name)?.length ?? 0) > 0 && lexical[index] > 0) reasons.push("profile");
		if (normalizedUsage[index] > 0) reasons.push("usage");
		return {
			skill,
			score: fused[index],
			lexicalScore: lexical[index],
			exactScore: exact[index],
			fuzzyScore: fuzzy[index],
			usageScore: normalizedUsage[index],
			reasons,
			marginalChars: analysis.documents[index].marginalChars ??= marginalRenderChars(skill),
		};
	};
	return { order, available, describe, fingerprint: analysis.fingerprint, profile, minTopK, maxTopK, hasSignal,
		coverage, prose, nameMatches, rawTerms, stacks, evidence, supported, focusCount, direct };
}

/** Direct matches only. A contextual support skill is not evidence for a catalog rescue. */
export function rankSkillQuery(skills: readonly Skill[], query: string, options: SkillPrefetchOptions = {}) {
	const matches = rankMatches(skills, query, options);
	return {
		orderedNames: matches ? matches.order.map((index) => matches.available[index].name) : [],
		focusCount: matches?.focusCount ?? 0,
	};
}

export function planSkillPrefetch(
	skills: readonly Skill[],
	query: string,
	options: SkillPrefetchOptions = {},
): SkillPrefetchPlan {
	const matches = rankMatches(skills, query, options);
	if (!matches) return emptyPlan(query);
	const { available, profile, minTopK, maxTopK, hasSignal, coverage, prose, nameMatches, rawTerms } = matches;
	const ranked = matches.order.map(matches.describe);
	const targetTopK = clamp(Math.trunc(options.targetTopK ?? 8), minTopK, maxTopK);

	const top = ranked[0]?.score ?? 0;
	const second = ranked[1]?.score ?? 0;
	const gap = top > 0 ? clamp((top - second) / top, 0, 1) : 0;
	const exactConfidence = (ranked[0]?.exactScore ?? 0) >= 7 ? 1 : (ranked[0]?.exactScore ?? 0) > 0 ? 0.5 : 0;
	const confidence = matches.focusCount ? clamp(0.15 + 0.35 * coverage + 0.35 * exactConfidence + 0.15 * gap, 0, 1) : 0;
	// Broad tasks often produce many similar low-value hits. Limit automatic
	// metadata when enough terms match. Explicit search still pages every hit.
	const compact = confidence >= 0.8 || (prose && coverage >= SUFFICIENT_LEXICAL_COVERAGE);
	// These are ceilings, never a quota. Uncertainty and score ties do not earn more slots.
	const desired = compact ? minTopK : targetTopK;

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
			if (matches.stacks.length && conflictsWithStack(tokenize(name).find(term => STACK_TERMS.has(term)), matches.stacks)) return false;
			const negative = new Set((ownRecordValue(profile.negativeHints, name) ?? []).flatMap(tokenize));
			if (rawTerms.some((term) => negative.has(term))) return false;
			const directIndex = directSelectionOrder.get(name);
			return directIndex === undefined || directIndex >= desired;
		});
	};
	const exactDirectNames = new Set(ranked
		.slice(0, desired)
		.filter(({ skill }) => nameMatches.has(skill.name) && !selectedNames.has(skill.name))
		.map((entry) => entry.skill.name));
	const reservedDirectLimit = Math.max(desired - 1, exactDirectNames.size);
	const hasReachableContextualCandidate = desired >= 2 && !matches.direct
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
	let nextDirect = 0;
	let remaining = desired;
	const covered = new Set<string>();
	const selectDirectUntil = (limit: number): void => {
		while (nextDirect < directOrder.length && directSelected.length < limit && remaining > 0) {
			const entry = directOrder[nextDirect++];
			if (selectedNames.has(entry.skill.name)) continue;
			remaining--;
			const index = matches.order[directSelectionOrder.get(entry.skill.name)!];
			if (!matches.supported(index)) continue;
			const terms = matches.evidence[index] ?? [];
			if (directSelected.length && !nameMatches.has(entry.skill.name)) {
				let novel = 0;
				for (const term of terms) if (!covered.has(term)) novel++;
				if (novel * (prose ? 3 : 2) < terms.length || !novel) continue;
			}
			if (ordinaryChars + entry.marginalChars > budget) {
				remaining++; // A size miss may fall back to another strong hit; a relevance miss never expands the window.
				skippedForBudget.push(entry.skill.name);
				continue;
			}
			for (const term of terms) covered.add(term);
			directSelected.push(entry);
			selectedNames.add(entry.skill.name);
			ordinaryChars += entry.marginalChars;
		}
	};
	selectDirectUntil(directLimit);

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
	if (!contextualEntry) selectDirectUntil(desired);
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
		fingerprint: matches.fingerprint,
		hasSignal,
		focusCount: matches.focusCount,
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
		"  <skill_resolver>Catalog metadata only, not loaded instructions or usage evidence. Not exhaustive. Load via skill_search(action=load, name); no acknowledgment is needed.</skill_resolver>",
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
	const firstPageSize = Math.min(pageSize, plan.focusCount || 3);
	const limit = !options.cursor && options.pageSize === undefined ? firstPageSize : pageSize;
	const page = plan.ranked.slice(offset, offset + limit);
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
