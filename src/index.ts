import { statSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import type { BeforeAgentStartEvent, ContextWithSystemEvent, ExtensionAPI, ExtensionCommandContext, ExtensionContext, Skill as PiSkill, ToolInfo } from "@earendil-works/pi-coding-agent";
import { getCurrentSystemMessage, type UserMessage } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { CATALOG_TAGS, createSkillCatalogBrowser } from "./catalog.ts";
import {
	ensureGlobalConfigTemplate,
	getConfig,
	getConfigPaths,
	getOutputConfig,
	getProfilePaths,
	getStatsPath,
	getUsageConfig,
	getGlobalUsagePath,
	isOptimizerDisabled,
	isProviderEnabled,
} from "./config.ts";
import {
	batchSkillsByWeight,
	DEFAULT_INIT_BATCH_MAX_SKILLS,
	DEFAULT_INIT_BATCH_MAX_UTF8_BYTES,
	DEFAULT_INIT_BATCH_MAX_ATTEMPTS,
	generateProfileInBatches,
	interpretBatchResponse,
	isRetryableBatchException,
	responseText,
	serializeSkillBatch,
} from "./generate.ts";
import { deduplicateToolResultHistory, type HistoryArtifact } from "./history.ts";
import {
	buildInitCatalogKey,
	buildInitNoticeKey,
	buildInitReadiness,
	INIT_READINESS_ENTRY_TYPE,
	readInitNoticeKeys,
	type InitNoticeStatus,
	type InitReadiness,
	type InitReadinessInput,
} from "./init-readiness.ts";
import { buildInitProfileWrites, planInitProfile } from "./init-profile.ts";
import { INIT_PROFILE_PROMPT, INIT_PROFILE_VERSION } from "./init-prompt.ts";
import { createInitProgress, showInitSuccess, type InitProgress, type InitSuccess } from "./init-progress.ts";
import { runInitBatch } from "./init-worker.ts";
import { awaitModelCall } from "./model-call.ts";
import { reduceToolOutput, type OutputExtraction } from "./output-pipeline.ts";
import { optimizePayload, projectForcedPrompt, RECENT_SKILL_HINT_LIMIT, type CatalogOutcome, type OptimizeConfig } from "./optimize.ts";
import {
	buildExtractPrompt,
	isRtkSource,
	outputOwner,
	shouldReduceToolResult,
} from "./output.ts";
import {
	cleanupTemporaryOutputs,
	ConcurrentFileUpdateError,
	fileExists,
	forgetRetiredUsage,
	loadStatsSnapshot,
	loadUsageFile,
	pruneUsageFile,
	readStoredProfile,
	removeAbandonedTemporaries,
	resolveTemporaryOutput,
	saveStatsDeltas,
	saveTemporaryOutput,
	saveUsageDelta,
	writeProfileFiles,
	type StoredProfile,
} from "./persistence.ts";
import {
	computeFinalHashes,
	EMPTY_PROFILE,
	mergeIncrementalProfile,
	mergeProfiles,
	pruneProfileNames,
	type SkillOptimizerProfile,
} from "./profile.ts";
import { sliceOutputPage } from "./output-recovery.ts";
import { createSkillRegistry, type SkillRegistry } from "./skill-loader.ts";
import { auditSkillDescriptions, createSkillExclusionMatcher, rankSkillQuery } from "./skills.ts";
import { registerSearchToolRenderers } from "./ui/search-renderers.ts";
import {
	addExtractionTelemetry,
	addProviderCacheTelemetry,
	addSavings,
	EMPTY_EXTRACTION_TELEMETRY,
	EMPTY_PROVIDER_CACHE_TELEMETRY,
	EMPTY_SAVINGS,
	providerUsageTelemetry,
	totalSavings,
	type ExtractionTelemetry,
	type ProviderCacheTelemetry,
	type SavingsByArea,
} from "./stats.ts";
import {
	buildToolDiscoveryCatalog,
	planToolActivation,
	searchToolDiscoveryCatalog,
	type ToolDiscoveryCatalog,
} from "./tools.ts";
import {
	buildUsagePrior,
	createUsageCollector,
	mergeUsageStats,
	pruneUsageStats,
	recordSkillUsage as updateSkillUsage,
	type SkillUsageStats,
	type UsagePruneOptions,
} from "./usage.ts";

const STATUS_KEY = "skill-optimizer";
const INIT_VERSION = INIT_PROFILE_VERSION;
const FLUSH_INTERVAL_MS = 15_000;
const LOAD_RETRY_MS = 1_000;
const MAX_SEEN_EVIDENCE = 4_096;
const MAX_HISTORY_ARTIFACTS = 128;
// All-name index floor: wrapper lines plus one "name\n" row per eligible skill.
const INIT_INDEX_FLOOR_BASE_CHARS = 170;
// Above this floor the init nudge quantifies what the index actually costs.
const INIT_NOTICE_FLOOR_CHARS = 3_500;
const INIT_NOTICE = "Optional setup: run `/skill-optimizer init` to improve skill matching (may incur model costs).";
const PROTECTED_RUNTIME_TOOLS = ["skill_search", "optimizer_tool_search", "retrieve_output"] as const;
const RESOLVER_RESULT_TOOLS = new Set<string>([...PROTECTED_RUNTIME_TOOLS, "tool_search"]);
const NATIVE_MCP_TOOLS = ["mcp__", "list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"] as const;

function isMcpTool(name: string): boolean {
	return name.startsWith(NATIVE_MCP_TOOLS[0]) || NATIVE_MCP_TOOLS.some(resource => resource === name);
}

function isExtensionSearchableTool(tool: ToolInfo): boolean {
	// Pi owns MCP activation, including tools whose schemas it keeps callable only from scripts.
	return !isMcpTool(tool.name) && (tool.exposure === "deferred" || tool.exposure === "codemode");
}

type ConfigRecord = ReturnType<typeof getConfig>;

const EMPTY_STORED_PROFILE: StoredProfile = {
	exists: false,
	profile: EMPTY_PROFILE,
	hashes: {},
	initVersion: 0,
	revision: null,
};

function trustedProjectDir(ctx: ExtensionContext): string | undefined {
	return ctx.isProjectTrusted() ? ctx.cwd : undefined;
}

interface RuntimeSnapshot {
	config: ConfigRecord;
	profile: SkillOptimizerProfile;
	globalStoredProfile: StoredProfile;
	projectStoredProfile?: StoredProfile;
	usage: SkillUsageStats;
	profileKey: string;
	usagePath: string;
	usageProblem?: string;
	initReadiness?: { catalogKey: string; value: InitReadiness };
}

interface PendingStats {
	savings: SavingsByArea;
	extraction: ExtractionTelemetry;
	cache: ProviderCacheTelemetry;
}

function emptyPendingStats(): PendingStats {
	return {
		savings: { ...EMPTY_SAVINGS },
		extraction: { ...EMPTY_EXTRACTION_TELEMETRY },
		cache: { ...EMPTY_PROVIDER_CACHE_TELEMETRY },
	};
}

function approxK(chars: number): string {
	return `${Math.round(chars / 400) / 10}k`;
}

function setStatus(ctx: ExtensionContext, text: string | undefined): void {
	try {
		ctx.ui.setStatus(STATUS_KEY, text);
	} catch {
		// Cosmetic only.
	}
}

function profileSummary(profile: SkillOptimizerProfile): string {
	const kinds = Object.values(profile.activation ?? {});
	return `${Object.keys(profile.catalog?.cards ?? {}).length} skill cards; ${profile.critical.length} universal, ${kinds.filter((tag) => tag.kind === "behavioral").length} behavioral, ${kinds.filter((tag) => tag.kind === "workflow").length} workflow, ${kinds.filter((tag) => tag.kind === "specialist").length} specialist`;
}

function initReadinessSummary(readiness: InitReadiness): string {
	switch (readiness.status) {
		case "empty": return "not initialized";
		case "manual": return "manual profile";
		case "outdated": return "generated profile is outdated";
		case "incomplete": return "generated profile is incomplete";
		case "current": return "current";
	}
}

function currentUsagePrior(state: RuntimeSnapshot) {
	return buildUsagePrior(state.usage, { halfLifeDays: state.config.usageHalfLifeDays });
}

function searchOptions(state: RuntimeSnapshot) {
	return {
		profile: state.profile,
		usagePrior: currentUsagePrior(state),
		never: state.config.excludeSkills,
		fuzzyCandidateLimit: state.config.fuzzyCandidateLimit,
	};
}

function usagePruneOptions(snapshot: RuntimeSnapshot): UsagePruneOptions {
	const usage = getUsageConfig(snapshot.config);
	return {
		...usage,
		protectedNames: [
			...snapshot.profile.critical,
			...snapshot.config.alwaysSkills,
		],
	};
}

function skillInputs(skills: readonly PiSkill[], projectDir: string | undefined): PiSkill[] {
	const seen = new Set<string>();
	return skills.filter((skill) => {
		if (!projectDir && skill.sourceInfo?.scope === "project") return false;
		if (skill.disableModelInvocation || seen.has(skill.name)) return false;
		seen.add(skill.name);
		return true;
	});
}

/** Explicit commands only. Pi owns discovery, trust, and reload; never scan for unregistered files. */
function catalogWarning(skills: readonly PiSkill[], loadedAt: number): string | undefined {
	const now = Date.now();
	let missing = 0;
	let modified = 0;
	for (const { filePath } of skills) {
		if (!filePath || !isAbsolute(filePath)) continue;
		try {
			const stat = statSync(filePath);
			if (!stat.isFile()) missing++;
			else if (Math.floor(stat.mtimeMs) > loadedAt && stat.mtimeMs <= now) modified++;
		} catch {
			missing++;
		}
	}
	if (!missing && !modified) return;
	return `Pi's skill catalog may be stale (${missing} missing or inaccessible, ${modified} modified). Run /reload, then /skill-optimizer init.`;
}

function removalPreview(names: readonly string[]): string {
	const preview = names.slice(0, 5).map((name) => name.slice(0, 48).replace(/[^\p{L}\p{N}_.-]/gu, "?"));
	return preview.join(", ") + (names.length > preview.length ? ` and ${names.length - preview.length} more` : "");
}

/** Only request prefetch uses the frozen prior. Explicit searches see new evidence immediately. */
function prepareTurnSkills(skills: readonly PiSkill[], state: RuntimeSnapshot) {
	return {
		registry: createSkillRegistry(skills),
		collectUsage: createUsageCollector(skills.map(({ name }) => name)),
		sources: skills.map(({ name, description, filePath }) => ({ name, description, location: filePath })),
		usagePrior: currentUsagePrior(state),
	};
}

function resolveOutputModel(ctx: ExtensionContext, spec: string): ExtensionContext["model"] {
	if (!spec.trim()) return undefined;
	try {
		const registry = ctx.modelRegistry;
		if (spec.includes("/")) {
			const separator = spec.indexOf("/");
			return registry.find(spec.slice(0, separator), spec.slice(separator + 1));
		}
		const provider = ctx.model?.provider;
		return provider ? registry.find(provider, spec) : undefined;
	} catch {
		return undefined;
	}
}

async function tryExtractOutput(
	ctx: ExtensionContext,
	spec: string,
	request: string,
	command: string,
	text: string,
	signal: AbortSignal,
): Promise<OutputExtraction | undefined> {
	try {
		const model = resolveOutputModel(ctx, spec);
		if (!model) return undefined;
		const prompt = buildExtractPrompt(request, command, text);
		const message: UserMessage = {
			role: "user",
			content: [{ type: "text", text: prompt.user }],
			timestamp: Date.now(),
		};
		const response = await awaitModelCall(signal, () => ctx.modelRegistry.complete(
			model,
			{ systemPrompt: prompt.system, messages: [message] },
			{ signal },
		));
		const extracted = responseText(response).trim();
		return {
			text: extracted,
			telemetry: providerUsageTelemetry(response.usage),
		};
	} catch {
		signal.throwIfAborted();
		return undefined;
	}
}

const SKILL_SEARCH_PARAMS = Type.Object({
	action: Type.Union([
		Type.Literal("search"),
		Type.Literal("load"),
		Type.Literal("resource"),
		Type.Literal("location"),
	]),
	query: Type.Optional(Type.String()),
	tags: Type.Optional(Type.Array(Type.String(), { maxItems: CATALOG_TAGS.length + 1, description: "Only IDs listed in <skill_directory>. Omit tags without a directory." })),
	match: Type.Optional(Type.Union([Type.Literal("any"), Type.Literal("all")])),
	name: Type.Optional(Type.String()),
	path: Type.Optional(Type.String()),
	cursor: Type.Optional(Type.String()),
	pageSize: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
});

const TOOL_SEARCH_PARAMS = Type.Object({
	query: Type.String(),
	cursor: Type.Optional(Type.String()),
	pageSize: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
});

const RETRIEVE_OUTPUT_PARAMS = Type.Object({
	id: Type.String({ description: "Opaque sko: or htr: handle" }),
	startLine: Type.Optional(Type.Integer({ minimum: 1 })),
	lineCount: Type.Optional(Type.Integer({ minimum: 1, maximum: 1_000 })),
	startChar: Type.Optional(Type.Integer({ minimum: 0, description: "Continuation offset in the same line window." })),
});

export default function skillOptimizer(pi: ExtensionAPI) {
	registerSearchToolRenderers(pi);
	let outputWorkController = new AbortController();
	let snapshot: RuntimeSnapshot | undefined;
	let cachedConfig: { projectDir: string | undefined; value: ConfigRecord } | undefined;
	let retryAfter = 0;
	let retryNoticeAt = 0;
	let turnSkills: ReturnType<typeof prepareTurnSkills> | undefined;
	// Retain the mutable host options: a later before_agent_start handler may own
	// or replace sections. Read them when requests are shaped, after all start handlers.
	let systemPromptOptions: BeforeAgentStartEvent["systemPromptOptions"] | undefined;
	let catalogBrowserCache: { skills: SkillRegistry["skills"]; profile: SkillOptimizerProfile; exclusions: string; browser: ReturnType<typeof createSkillCatalogBrowser> } | undefined;
	const clearSkillRegistry = (): void => {
		turnSkills = undefined;
		catalogBrowserCache = undefined;
	};
	let permittedToolNames: Set<string> | undefined;
	let lastObservedActiveNames: ReadonlySet<string> | undefined;
	const directMcpNames = new Set<string>();
	let externallyNarrowed = false;
	const deactivatedToolNames = new Set<string>();
	const searchableToolNames = new Set<string>();
	// In-process workers carry this marker only while the extension loads.
	const delegatedWorker = process.env.PI_PERSONA_LEG === "1";
	const retainedToolNames = new Set<string>();
	let latestPrompt = "";
	let lastSelected: string[] = [];
	let lastRemovedChars = 0;
	let lastBudget = { usedChars: 0, requestedChars: 0, nameOnlyCount: 0 };
	let lastCatalogOutcome: CatalogOutcome | undefined;
	// The provider pass exists only when Pi replaces the structured head after context hooks.
	let forcedProjection: {
		projectDir: string | undefined;
		original: string;
		optimized: string;
		removedChars: number;
		outcome: CatalogOutcome;
		accounted: boolean;
	} | undefined;
	const catalogOutcomeSummary = (outcome: CatalogOutcome | undefined): string => {
		if (!outcome) return "none yet";
		if (outcome.mode === "custom") return "custom section kept";
		if (outcome.mode === "replaced") return outcome.reason ? `replaced (${outcome.reason})` : "replaced";
		return `native kept (${outcome.reason ?? "unreported"})`;
	};
	let rtkPresence: boolean | undefined;
	let hasStatus = false;
	let lastStatusText: string | undefined;
	const usedTools = new Set<string>();
	const seenProviderMessages = new Set<string>();
	const historyArtifacts = new Map<string, HistoryArtifact>();
	const shownInitNoticeKeys = new Set<string>();
	// Session-frozen usage names: captured once so an in-session load cannot rewrite the
	// stable catalog bytes. Undefined means "not captured in this session yet".
	let frozenUsageHints: string[] | undefined;
	const getCatalogBrowser = (state: RuntimeSnapshot, registry: SkillRegistry): ReturnType<typeof createSkillCatalogBrowser> => {
		const exclusions = JSON.stringify(state.config.excludeSkills);
		// Registry rows are frozen copies without paths. Reuse card preparation
		// across turns, never the grants or loaders from a previous turn.
		const cached = catalogBrowserCache;
		if (cached && cached.profile === state.profile && cached.exclusions === exclusions) {
			const rows = registry.skills;
			if (rows === cached.skills) return cached.browser;
			if (rows.length === cached.skills.length && rows.every((row, i) =>
				row.name === cached.skills[i].name && row.description === cached.skills[i].description)) {
				cached.skills = rows;
				return cached.browser;
			}
		}
		const isExcluded = createSkillExclusionMatcher(state.config.excludeSkills);
		const skills = state.config.excludeSkills.length ? registry.skills.filter((skill) => !isExcluded(skill.name)) : registry.skills;
		const browser = createSkillCatalogBrowser(skills, state.profile.catalog);
		catalogBrowserCache = { skills: registry.skills, profile: state.profile, exclusions, browser };
		return browser;
	};
	// Decayed usage top names, filtered to loadable catalog entries, frozen on first use.
	const recentSkillHints = (state: RuntimeSnapshot): string[] => {
		if (frozenUsageHints) return frozenUsageHints;
		if (!turnSkills) return [];
		const eligible = new Set(turnSkills.registry.skills.map((skill) => skill.name));
		const isExcluded = createSkillExclusionMatcher(state.config.excludeSkills);
		frozenUsageHints = Object.keys(turnSkills.usagePrior)
			.filter((name) => eligible.has(name) && !isExcluded(name))
			.slice(0, RECENT_SKILL_HINT_LIMIT);
		return frozenUsageHints;
	};
	// Pi keeps hidden declarations in the active set for session and tool execution state.
	const isToolDeclarationHidden = (name: string): boolean => systemPromptOptions?.hiddenTools?.includes(name) ?? false;
	const skillResolverAvailable = (): boolean => {
		const active = pi.getActiveTools();
		return !!turnSkills && active.includes("skill_search") && (!isToolDeclarationHidden("skill_search")
			|| (active.includes("codemode") && !isToolDeclarationHidden("codemode") && !!systemPromptOptions?.sections.codemode));
	};
	// Both request passes use the same capability, source and budget guards.
	const optimizeConfig = (state: RuntimeSnapshot): OptimizeConfig => ({
		...state.config,
		profile: state.profile,
		resolverAvailable: skillResolverAvailable(),
		customSkillsSection: Boolean(systemPromptOptions?.sections.skills),
		skillSources: turnSkills?.sources,
		catalogSnapshot: state.profile.catalog && turnSkills ? getCatalogBrowser(state, turnSkills.registry) : undefined,
		usagePrior: turnSkills?.usagePrior,
		recentSkills: recentSkillHints(state),
	});

	let sessionSaved: SavingsByArea = { ...EMPTY_SAVINGS };
	let sessionExtraction: ExtractionTelemetry = { ...EMPTY_EXTRACTION_TELEMETRY };
	let sessionCache: ProviderCacheTelemetry = { ...EMPTY_PROVIDER_CACHE_TELEMETRY };
	const pendingStats = new Map<string, PendingStats>();
	const pendingUsage = new Map<string, SkillUsageStats>();
	let statsError: string | undefined;
	let lastFlushAt = 0;
	type InitOperation = { controller: AbortController; startedAt: number; progress?: InitProgress };
	let catalogLoadedAt = Number.POSITIVE_INFINITY;
	let activeInit: InitOperation | undefined;
	let dismissInitResult: (() => void) | undefined;
	const clearInitWork = (): void => {
		const operation = activeInit;
		activeInit = undefined;
		operation?.controller.abort();
		operation?.progress?.dispose();
		dismissInitResult?.();
		dismissInitResult = undefined;
	};

	const setSessionStatus = (ctx: ExtensionContext, text: string | undefined): void => {
		if (hasStatus && lastStatusText === text) return;
		setStatus(ctx, text);
		hasStatus = true;
		lastStatusText = text;
	};

	const reportInitProgress = (
		ctx: ExtensionContext,
		message: string,
		type: "info" | "warning" | "error" = "info",
		notify = true,
	): void => {
		// In the TUI the widget owns routine progress. Notifications persist in chat.
		if (notify && (ctx.mode !== "tui" || type !== "info")) ctx.ui.notify(message, type);
		if (ctx.mode !== "tui") setSessionStatus(ctx, message);
		// Headless runs have no UI; this env hook keeps init failures diagnosable in -p / rpc sessions.
		if (process.env.PI_SKILL_OPTIMIZER_DEBUG_PROGRESS) console.error(`[skill-optimizer:${type}] ${message}`);
	};

	const stateFallback = (ctx: ExtensionContext, config: ConfigRecord): RuntimeSnapshot => {
		const profilePaths = getProfilePaths(trustedProjectDir(ctx));
		return {
			config,
			profile: EMPTY_PROFILE,
			globalStoredProfile: EMPTY_STORED_PROFILE,
			usage: {},
			profileKey: `${profilePaths.global}::${profilePaths.project}`,
			usagePath: getGlobalUsagePath(),
		};
	};

	const getRuntimeConfig = (ctx: ExtensionContext, refresh = false): ConfigRecord => {
		const projectDir = trustedProjectDir(ctx);
		if (!cachedConfig || cachedConfig.projectDir !== projectDir) {
			if (cachedConfig) {
				clearSkillRegistry();
				frozenUsageHints = undefined;
				forcedProjection = undefined;
			}
			snapshot = undefined;
			retryAfter = 0;
			cachedConfig = { projectDir, value: getConfig(projectDir) };
		} else if (refresh) {
			cachedConfig.value = getConfig(projectDir);
		}
		if (snapshot) snapshot.config = cachedConfig.value;
		return cachedConfig.value;
	};

	const ensureSnapshot = (ctx: ExtensionContext, force = false): RuntimeSnapshot => {
		const config = getRuntimeConfig(ctx);
		if (!force && snapshot && (retryAfter === 0 || Date.now() < retryAfter)) return snapshot;
		try {
			const profilePaths = getProfilePaths(trustedProjectDir(ctx));
			const globalStoredProfile = readStoredProfile(profilePaths.global);
			const projectStoredProfile = profilePaths.project !== profilePaths.global
				? readStoredProfile(profilePaths.project)
				: undefined;
			const profile = projectStoredProfile
				? mergeProfiles(globalStoredProfile.profile, projectStoredProfile.profile)
				: globalStoredProfile.profile;
			const usagePath = getGlobalUsagePath();
			const candidate: RuntimeSnapshot = {
				config,
				profile,
				globalStoredProfile,
				...(projectStoredProfile ? { projectStoredProfile } : {}),
				usage: {},
				profileKey: `${profilePaths.global}::${profilePaths.project}`,
				usagePath,
			};
			// Optional usage evidence cannot invalidate a readable profile. Retry on
			// explicit refresh, not on every provider call or tool event.
			try {
				const usage = loadUsageFile(usagePath);
				const pruneOptions = usagePruneOptions(candidate);
				candidate.usage = pruneUsageStats(usage, pruneOptions);
				if (candidate.usage !== usage) candidate.usage = pruneUsageFile(usagePath, pruneOptions);
			} catch (error) {
				candidate.usageProblem = `${usagePath}: ${(error as Error).message}`;
				if (!force) ctx.ui.notify(`skill-optimizer: usage unavailable (${candidate.usageProblem})`, "warning");
			}
			// Explicit profile refreshes must retain usage not yet committed by this process.
			const pending = pendingUsage.get(usagePath);
			if (pending) candidate.usage = mergeUsageStats(candidate.usage, pending);
			snapshot = candidate;
			retryAfter = 0;
			return candidate;
		} catch (error) {
			retryAfter = Date.now() + LOAD_RETRY_MS;
			snapshot ??= stateFallback(ctx, config);
			if (Date.now() - retryNoticeAt > 5_000) {
				retryNoticeAt = Date.now();
				ctx.ui.notify(`skill-optimizer: state snapshot failed; retrying (${(error as Error).message})`, "warning");
			}
			return snapshot;
		}
	};

	const getInitReadiness = (state: RuntimeSnapshot, skills: readonly PiSkill[]): InitReadiness => {
		const hasProjectScope = state.projectStoredProfile !== undefined;
		const globalSkills = hasProjectScope
			? skills.filter((skill) => skill.sourceInfo.scope !== "project")
			: skills;
		const projectSkills = hasProjectScope
			? skills.filter((skill) => skill.sourceInfo.scope === "project")
			: undefined;
		const input: InitReadinessInput = {
			scopeKey: state.profileKey,
			initVersion: INIT_VERSION,
			global: { stored: state.globalStoredProfile, skills: globalSkills },
			...(state.projectStoredProfile && projectSkills
				? { project: { stored: state.projectStoredProfile, skills: projectSkills } }
				: {}),
		};
		const catalogKey = buildInitCatalogKey(input);
		if (state.initReadiness?.catalogKey === catalogKey) return state.initReadiness.value;
		const readiness = buildInitReadiness(input, catalogKey);
		state.initReadiness = { catalogKey: readiness.catalogKey, value: readiness };
		return readiness;
	};

	const maybeShowInitNotice = (
		ctx: ExtensionContext,
		state: RuntimeSnapshot,
		skills: readonly PiSkill[],
	): void => {
		if (!ctx.hasUI || skills.length === 0 || retryAfter !== 0) return;
		const readiness = getInitReadiness(state, skills);
		if (readiness.status !== "empty" && readiness.status !== "outdated" && readiness.status !== "incomplete") return;
		const status: InitNoticeStatus = readiness.status;
		const key = buildInitNoticeKey(state.profileKey, INIT_VERSION, status);
		if (shownInitNoticeKeys.has(key)) return;
		shownInitNoticeKeys.add(key);
		// Estimate the all-name floor arithmetically: no file reads on this hook.
		const floorEstimate = skills.reduce(
			(sum, skill) => sum + skill.name.length + 1,
			INIT_INDEX_FLOOR_BASE_CHARS,
		);
		try {
			pi.appendEntry(INIT_READINESS_ENTRY_TYPE, { schema: 1, key });
		} catch {
			// The notice is useful even when session metadata cannot be persisted.
		}
		try {
			ctx.ui.notify(!state.profile.catalog && floorEstimate > INIT_NOTICE_FLOOR_CHARS
				? `Optional setup: run \`/skill-optimizer init\` — the ${skills.length}-name skill index is at least ~${floorEstimate} chars in every request; init replaces it with a ~3k-char tag directory (one-time model cost).`
				: INIT_NOTICE, "info");
		} catch {
			// UI notification is cosmetic only.
		}
	};

	const addPending = (
		path: string,
		savings: SavingsByArea = EMPTY_SAVINGS,
		extraction: ExtractionTelemetry = EMPTY_EXTRACTION_TELEMETRY,
		cache: ProviderCacheTelemetry = EMPTY_PROVIDER_CACHE_TELEMETRY,
	): void => {
		const current = pendingStats.get(path) ?? emptyPendingStats();
		pendingStats.set(path, {
			savings: addSavings(current.savings, savings),
			extraction: addExtractionTelemetry(current.extraction, extraction),
			cache: addProviderCacheTelemetry(current.cache, cache),
		});
	};

	const flushStats = (): void => {
		for (const [path, delta] of pendingStats) {
			try {
				saveStatsDeltas(path, delta.savings, delta.extraction, delta.cache);
				pendingStats.delete(path);
				statsError = undefined;
			} catch (error) {
				// Keep the complete delta for the next flush. Status reports a lasting failure.
				statsError = (error as Error).message;
			}
		}
	};

	const flushUsage = (ctx?: ExtensionContext): void => {
		for (const [path, delta] of pendingUsage) {
			try {
				// A failed profile read means the list of protected names is unknown.
				const options = retryAfter === 0 && snapshot?.usagePath === path ? usagePruneOptions(snapshot) : undefined;
				const saved = saveUsageDelta(path, delta, options);
				pendingUsage.delete(path);
				if (snapshot?.usagePath === path) {
					snapshot.usage = saved;
					snapshot.usageProblem = undefined;
				}
			} catch (error) {
				ctx?.ui.notify(`skill-optimizer: usage flush failed (${(error as Error).message})`, "warning");
			}
		}
	};

	const maybeFlush = (ctx: ExtensionContext, force = false): void => {
		if (!force && Date.now() - lastFlushAt < FLUSH_INTERVAL_MS) return;
		lastFlushAt = Date.now();
		flushUsage(ctx);
		flushStats();
	};

	const recordSkillUsage = (ctx: ExtensionContext, names: readonly string[]): void => {
		if (names.length === 0) return;
		const state = ensureSnapshot(ctx);
		const now = Date.now();
		state.usage = updateSkillUsage(state.usage, names, now);
		const delta = updateSkillUsage(pendingUsage.get(state.usagePath) ?? {}, names, now);
		pendingUsage.set(state.usagePath, delta);
	};

	const updateStatus = (ctx: ExtensionContext): void => {
		const denominator = sessionCache.input + sessionCache.cacheRead + sessionCache.cacheWrite;
		const cache = denominator > 0 ? `${Math.round(sessionCache.cacheRead * 100 / denominator)}% cache` : "cache n/a";
		const saved = totalSavings(sessionSaved);
		const catalog = lastCatalogOutcome
			? ` | catalog ${lastCatalogOutcome.mode === "custom" ? "custom" : lastCatalogOutcome.mode === "replaced" ? "replaced" : `native (${lastCatalogOutcome.reason ?? "unreported"})`}`
			: "";
		setSessionStatus(ctx, `AUTO | -${approxK(saved)} tok | ${cache}${catalog}`);
	};

	const storeHistoryArtifact = (artifact: HistoryArtifact): void => {
		if (historyArtifacts.has(artifact.id) || historyArtifacts.size >= MAX_HISTORY_ARTIFACTS) return;
		historyArtifacts.set(artifact.id, artifact);
	};

	const rtkExtensionPresent = (): boolean => {
		if (rtkPresence !== undefined) return rtkPresence;
		try {
			rtkPresence = pi.getCommands().some((command) =>
				isRtkSource(command.name, command.sourceInfo?.path ?? "", command.sourceInfo?.source ?? ""),
			);
		} catch {
			rtkPresence = false;
		}
		return rtkPresence;
	};

	const setActiveToolsByOptimizer = (names: readonly string[]): Set<string> => {
		pi.setActiveTools([...names]);
		const active = new Set(pi.getActiveTools());
		lastObservedActiveNames = active;
		return active;
	};

	const observeExternalToolSelection = (activeNames: ReadonlySet<string>, tools?: readonly ToolInfo[]): void => {
		const previous = lastObservedActiveNames;
		lastObservedActiveNames = activeNames;
		if (!previous) return;

		const missing = [...previous].filter(name => !activeNames.has(name));
		// Pi retires MCP tools by re-registering them as hidden. That lifecycle
		// event is not a new allowlist. Any unexplained removal still narrows it.
		const retired = missing.length ? new Set((tools ?? pi.getAllTools())
			.filter(tool => isMcpTool(tool.name) && (tool.exposure === "hidden"
				|| (directMcpNames.has(tool.name) && (tool.exposure === "codemode" || tool.exposure === "deferred"))))
			.map(tool => tool.name)) : undefined;
		for (const name of missing) directMcpNames.delete(name);
		const narrowed = missing.some(name => !retired?.has(name));
		if (narrowed) {
			// An explicit host/persona removal is authoritative. Never widen its new allowlist
			// from stale optimizer state or helper-tool defaults.
			permittedToolNames = new Set(activeNames);
			externallyNarrowed = true;
			deactivatedToolNames.clear();
			for (const name of retainedToolNames) {
				if (!activeNames.has(name)) retainedToolNames.delete(name);
			}
			return;
		}

		for (const name of missing) {
			permittedToolNames?.delete(name);
			retainedToolNames.delete(name);
			deactivatedToolNames.delete(name);
			searchableToolNames.delete(name);
		}

		// Additive activation by Pi (for example its built-in tool_search) remains in scope.
		for (const name of activeNames) {
			if (previous.has(name)) continue;
			permittedToolNames?.add(name);
			retainedToolNames.add(name);
		}
	};

	const canDiscoverSearchableTools = (activeNames: ReadonlySet<string>): boolean =>
		!externallyNarrowed && activeNames.has("optimizer_tool_search") && !isToolDeclarationHidden("optimizer_tool_search");
	const outputRecoveryAvailable = (): boolean =>
		pi.getActiveTools().includes("retrieve_output") && !isToolDeclarationHidden("retrieve_output");

	const updatePermittedTools = (state: RuntimeSnapshot) => {
		const allTools = pi.getAllTools();
		const activeNames = new Set(pi.getActiveTools());
		observeExternalToolSelection(activeNames, allTools);
		directMcpNames.clear();
		const alwaysToolPrefixes = state.config.alwaysTools
			.map((pattern) => pattern.trim().toLowerCase())
			.filter((pattern) => pattern.length > 0);
		permittedToolNames ??= new Set(activeNames);
		for (const tool of allTools) {
			const name = tool.name;
			if (tool.exposure === "hidden") {
				permittedToolNames.delete(name);
				retainedToolNames.delete(name);
				deactivatedToolNames.delete(name);
				continue;
			}
			if (activeNames.has(name)) {
				if (tool.exposure === "direct" && isMcpTool(name)) directMcpNames.add(name);
				const newlyActive = !permittedToolNames.has(name);
				const reactivated = deactivatedToolNames.delete(name);
				if (newlyActive || reactivated) retainedToolNames.add(name);
				permittedToolNames.add(name);
			} else if (canDiscoverSearchableTools(activeNames)
				&& isExtensionSearchableTool(tool)
				&& alwaysToolPrefixes.some((pattern) => name.toLowerCase().startsWith(pattern))) {
				permittedToolNames.add(name);
			}
		}
		return { allTools, activeNames };
	};

	/** Pi does not restore an opt-in tool on resume, so never defer one the operator turned on. */
	const defaultToolNames = (): ReadonlySet<string> => {
		const configured: unknown = pi.getSettings().defaultTools;
		const names = new Set<string>();
		for (const entry of Array.isArray(configured) ? configured : []) {
			if (typeof entry !== "string") continue;
			if (entry.startsWith("-")) names.delete(entry.slice(1));
			else names.add(entry.replace(/^\+/, ""));
		}
		return names;
	};

	const buildActiveToolCatalog = (state: RuntimeSnapshot, includeExtensionDeferred: boolean): ToolDiscoveryCatalog => {
		const { allTools, activeNames } = updatePermittedTools(state);
		// A result stays a candidate once its own search activated it, or the next page's cursor would break.
		if (includeExtensionDeferred) for (const { name } of allTools) if (!activeNames.has(name)) searchableToolNames.add(name);
		return buildToolDiscoveryCatalog(allTools.filter((tool) =>
			tool.exposure !== "hidden"
				&& (permittedToolNames?.has(tool.name)
				|| (includeExtensionDeferred && canDiscoverSearchableTools(activeNames) && isExtensionSearchableTool(tool))),
		), {
			protect: [...PROTECTED_RUNTIME_TOOLS, ...NATIVE_MCP_TOOLS, "codemode", ...state.config.alwaysTools],
			...(includeExtensionDeferred ? { inactive: searchableToolNames } : {}),
		});
	};

	const activateAdditively = (names: readonly string[]): string[] => {
		const requested = new Set(names);
		const current = new Set(pi.getActiveTools());
		if (!current.has("optimizer_tool_search") || isToolDeclarationHidden("optimizer_tool_search")) return [];
		observeExternalToolSelection(current);
		const candidates: string[] = [];
		for (const tool of pi.getAllTools()) {
			if (tool.exposure === "hidden") continue;
			if (!permittedToolNames?.has(tool.name)
				&& !(canDiscoverSearchableTools(current) && isExtensionSearchableTool(tool))) continue;
			if (requested.has(tool.name)) candidates.push(tool.name);
		}
		const applied = candidates.some((name) => !current.has(name))
			? setActiveToolsByOptimizer([...new Set([...current, ...candidates])])
			: current;
		const activated: string[] = [];
		for (const name of candidates) {
			if (!applied.has(name)) continue;
			permittedToolNames?.add(name);
			retainedToolNames.add(name);
			deactivatedToolNames.delete(name);
			if (!current.has(name)) activated.push(name);
		}
		return activated;
	};

	const restorePermittedTools = (): void => {
		observeExternalToolSelection(new Set(pi.getActiveTools()));
		if (deactivatedToolNames.size === 0) return;
		const active = new Set(pi.getActiveTools());
		for (const name of deactivatedToolNames) active.add(name);
		const ordered = pi.getAllTools()
			.filter((tool) => tool.exposure !== "hidden" && active.has(tool.name))
			.map((tool) => tool.name);
		setActiveToolsByOptimizer(ordered);
		deactivatedToolNames.clear();
	};

	pi.registerTool({
		name: "skill_search",
		label: "Skill Search",
		description: "Find skills by name or description. If an expected skill is missing, try the descriptions' language or omit query to browse. Filter by shared tags (any/all), page with cursor, or load a skill or resource by exact name.",
		promptSnippet: "Find skills for each part of the task and load by exact name",
		parameters: SKILL_SEARCH_PARAMS,
		async execute(_id, params, _signal, _update, ctx) {
			const state = ensureSnapshot(ctx);
			if (!turnSkills) throw new Error("Skill registry is not initialized.");
			const { registry } = turnSkills;
			if (params.action === "search") {
				if (state.profile.catalog || params.tags !== undefined || !params.query?.trim()) {
					// The model picks topics. Text only ranks their cards and rescues direct matches elsewhere.
					const ranking = params.query?.trim()
						? rankSkillQuery(registry.skills, params.query, searchOptions(state))
						: undefined;
					const page = getCatalogBrowser(state, registry).browse({
						tags: params.tags, match: params.match, query: params.query,
						cursor: params.cursor, pageSize: params.pageSize, ...ranking,
					});
					return { content: [{ type: "text", text: JSON.stringify(page) }], details: { action: "search", total: page.total } };
				}
				const page = registry.search(params.query, {
					...searchOptions(state),
					cursor: params.cursor,
					pageSize: params.pageSize,
				});
				return { content: [{ type: "text", text: JSON.stringify(page) }], details: { action: "search", total: page.total } };
			}
			if (!params.name) throw new TypeError("name is required");
			if (params.action === "load") {
				const resource = registry.loadExact(params.name);
				recordSkillUsage(ctx, [resource.name]);
				return { content: [{ type: "text", text: resource.content }], details: { action: "load", name: resource.name } };
			}
			if (params.action === "resource") {
				if (!params.path) throw new TypeError("path is required for resource");
				const resource = registry.loadResource(params.name, params.path);
				recordSkillUsage(ctx, [resource.name]);
				return { content: [{ type: "text", text: resource.content }], details: { action: "resource", name: resource.name, relativePath: resource.relativePath } };
			}
			if (params.action !== "location") throw new TypeError("Unknown skill_search action");
			const location = registry.locateExact(params.name);
			recordSkillUsage(ctx, [location.name]);
			return { content: [{ type: "text", text: location.location }], details: { action: "location", name: location.name } };
		},
	});

	pi.registerTool({
		name: "optimizer_tool_search",
		label: "Optimizer Tool Search",
		description: "Search local tool definitions and activate matching inactive tools without disabling current tools.",
		promptSnippet: "Search and activate additional tools on demand",
		parameters: TOOL_SEARCH_PARAMS,
		exposure: "model-only",
		directCallError: (name) => deactivatedToolNames.has(name)
			? `Tool ${name} is not loaded. Call optimizer_tool_search with query "${name}", then call it again.`
			: undefined,
		async execute(_id, params, _signal, _update, ctx) {
			if (!params.query.trim()) throw new TypeError("query must not be empty");
			const state = ensureSnapshot(ctx);
			const catalog = buildActiveToolCatalog(state, true);
			const page = searchToolDiscoveryCatalog(catalog, params.query, {
				cursor: params.cursor,
				pageSize: Math.min(
					params.pageSize ?? state.config.toolSearchPageSize,
					state.config.toolSearchPageSize,
				),
			});
			const activated = activateAdditively(page.results
				.filter((result) => result.matchedTerms.length > 0)
				.map((result) => result.name));
			return {
				content: [{ type: "text", text: JSON.stringify({ ...page, activated }) }],
				details: { activated, confidence: page.confidence, failOpen: page.failOpen },
			};
		},
	});

	pi.registerTool({
		name: "retrieve_output",
		label: "Retrieve Output",
		description: "Retrieve exact archived output by an opaque sko: or htr: handle.",
		promptSnippet: "Retrieve exact content hidden behind an output handle",
		parameters: RETRIEVE_OUTPUT_PARAMS,
		exposure: "model-only",
		async execute(_id, params) {
			const archived = params.id.startsWith("sko:")
				? resolveTemporaryOutput(params.id)
				: historyArtifacts.get(params.id)?.text;
			if (archived === undefined) {
				throw new Error(`Unknown or expired output handle: ${params.id}`);
			}
			const recovered = sliceOutputPage(archived, params.startLine, params.lineCount, params.startChar);
			const content = [{ type: "text" as const, text: recovered.text }];
			if (recovered.nextChar !== undefined) {
				content.push({ type: "text", text: `[More in this line window: repeat retrieve_output with the same arguments and startChar=${recovered.nextChar}]` });
			} else if (recovered.lineCount > 0 && recovered.startLine + recovered.lineCount <= recovered.totalLines) {
				const next = recovered.startLine + recovered.lineCount;
				content.push({ type: "text", text: `[Lines ${recovered.startLine}-${next - 1} of ${recovered.totalLines}. Continue with startLine=${next}]` });
			}
			return {
				content,
				details: {
					id: params.id,
					found: true,
					startLine: recovered.startLine,
					lineCount: recovered.lineCount,
					totalLines: recovered.totalLines,
					...(recovered.nextChar !== undefined ? { nextChar: recovered.nextChar } : {}),
				},
			};
		},
	});

	const initializeToolSelection = (state: RuntimeSnapshot, query: string): void => {
		const current = pi.getActiveTools();
		// In codemode, deactivating a direct tool also takes it out of the callable API. A saved
		// Persona worker continues only with the same tools, whatever its next task says.
		if (delegatedWorker || !current.includes("optimizer_tool_search") || isToolDeclarationHidden("optimizer_tool_search") || current.includes("codemode")) {
			restorePermittedTools();
			return;
		}
		const catalog = buildActiveToolCatalog(state, false);
		const retained = new Set([...usedTools, ...retainedToolNames, ...defaultToolNames()]);
		const plan = planToolActivation(catalog, query, {
			topK: state.config.toolPrefetchMax,
			usedNames: retained,
		});
		const active = new Set(plan.activeNames);
		deactivatedToolNames.clear();
		for (const name of permittedToolNames ?? []) {
			if (!active.has(name)) deactivatedToolNames.add(name);
		}
		const ordered = pi.getAllTools().map((tool) => tool.name).filter((name) =>
			permittedToolNames?.has(name) && active.has(name),
		);
		// setActiveTools also rebuilds Pi's prompt, even for an identical loadout.
		if (ordered.length !== current.length || ordered.some((name, i) => name !== current[i])) {
			setActiveToolsByOptimizer(ordered);
		}
	};

	/** Only a fully committed init gets a success receipt. */
	const initProfile = async (ctx: ExtensionCommandContext, operation: InitOperation, mode: "init" | "init --keep" | "init --prune"): Promise<InitSuccess | undefined> => {
		const signal = operation.controller.signal;
		const projectDir = trustedProjectDir(ctx);
		const checkScope = (): void => {
			if (trustedProjectDir(ctx) !== projectDir) operation.controller.abort(new Error("Workspace trust changed during init"));
			signal.throwIfAborted();
		};
		let savedCount = 0;
		const cancelled = (): boolean => {
			if (!signal.aborted && activeInit === operation) return false;
			if (activeInit === operation) {
				reportInitProgress(ctx, `skill-optimizer: init cancelled; ${savedCount} skills saved; run /skill-optimizer init to resume`, "warning");
			}
			return true;
		};
		if (cancelled()) return;
		const model = ctx.model;
		const registered = ctx.getSystemPromptOptions().skills ?? [];
		const skills = skillInputs(registered, projectDir);
		if (skills.length === 0) {
			reportInitProgress(ctx, "skill-optimizer: init failed: no model-invocable skills found", "warning");
			return;
		}
		const paths = getProfilePaths(projectDir);
		const warning = catalogWarning(skills, catalogLoadedAt);
		if (warning) {
			reportInitProgress(ctx, `skill-optimizer: init stopped: ${warning}`, "warning");
			return;
		}
		let stored: ReturnType<typeof readStoredProfile>;
		let projectStored: ReturnType<typeof readStoredProfile> | undefined;
		try {
			stored = readStoredProfile(paths.global);
			projectStored = paths.project !== paths.global ? readStoredProfile(paths.project) : undefined;
		} catch (error) {
			reportInitProgress(ctx, `skill-optimizer: init failed: profile read failed (${(error as Error).message})`, "error");
			return;
		}
		let globalRevision = stored.revision;
		let projectRevision = projectStored?.revision ?? null;
		const {
			baseProfile, storedHashes, hashes, sourceChanges, forceFull, targetSkills, changed, removed, projectNames,
			scopeRepair, summary, retainedGlobal, retainedProject,
		} = planInitProfile(skills, paths, stored, projectStored, INIT_VERSION, mode === "init --keep");
		if (!changed.length && !removed.length && !scopeRepair) {
			reportInitProgress(ctx, `skill-optimizer: init done: profile already current (${skills.length} skills)`);
			return summary;
		}
		if (changed.length && !model) {
			reportInitProgress(ctx, "skill-optimizer: init failed: no model selected", "error");
			return;
		}

		// History is shared across workspaces. Never prune by catalog absence alone.
		const usagePath = getGlobalUsagePath();
		let retiredUsage: SkillUsageStats = {};
		let usageRemoved = 0;
		if (removed.length) {
			const registeredNames = new Set(registered.map(({ name }) => name));
			const globalRetirements = new Set(removed.filter((name) =>
				Object.hasOwn(stored.hashes, name) && !registeredNames.has(name)
				&& !Object.hasOwn(projectStored?.hashes ?? {}, name)));
			if (globalRetirements.size) {
				try {
					retiredUsage = Object.fromEntries(Object.entries(loadUsageFile(usagePath))
						.filter(([name]) => globalRetirements.has(name)));
				} catch (error) {
					reportInitProgress(ctx, `skill-optimizer: cannot check usage history; init stopped (${(error as Error).message})`, "warning");
					return;
				}
			}
		}

		// Absence from a filtered Pi session is not proof of deletion. Ask before any checkpoint or model call.
		if (removed.length && mode !== "init --prune") {
			const historyCount = Object.keys(retiredUsage).length;
			const history = historyCount ? ` This also removes shared usage history for these names across workspaces (${historyCount}).` : "";
			const message = `${removed.length} missing from Pi's loaded catalog: ${removalPreview(removed)}.${history} If filtered, cancel and use /skill-optimizer init --keep.`;
			if (ctx.mode !== "tui" || !ctx.hasUI) {
				reportInitProgress(ctx, `skill-optimizer: init stopped. ${message} To confirm removal, run /skill-optimizer init --prune.`, "warning");
				return;
			}
			const confirmed = await ctx.ui.confirm("Remove missing skills from the saved profile?", message, { signal });
			if (cancelled()) return;
			if (!confirmed || trustedProjectDir(ctx) !== projectDir) {
				reportInitProgress(ctx, "skill-optimizer: init cancelled; profile unchanged", "warning");
				return;
			}
		}

		const batchLimits = {
			maxSkills: DEFAULT_INIT_BATCH_MAX_SKILLS,
			maxUtf8Bytes: DEFAULT_INIT_BATCH_MAX_UTF8_BYTES,
			maxAttempts: DEFAULT_INIT_BATCH_MAX_ATTEMPTS,
		};
		const batches = targetSkills.length > 0 ? batchSkillsByWeight(targetSkills, batchLimits) : [];
		if (ctx.hasUI && model && targetSkills.length > 0) {
			operation.progress = createInitProgress(ctx.ui, {
				total: targetSkills.length,
				catalogTotal: skills.length,
				model: model.id,
				startedAt: operation.startedAt,
			});
		}
		// A schema upgrade is not a source change. Keep still-valid user data until its
		// replacement batch succeeds; an interrupted init must not erase a working profile.
		const invalidatedNames = new Set([...removed, ...sourceChanges]);
		const prunedBase = pruneProfileNames(baseProfile, invalidatedNames);
		let partial = EMPTY_PROFILE;
		let appliedChanged: string[] = [];
		let checkpointedProfile: SkillOptimizerProfile | undefined;
		let checkpointedApplied = new Set<string>();

		const persist = (nextPartial: SkillOptimizerProfile, applied: readonly string[]): SkillOptimizerProfile => {
			checkScope();
			const appliedSet = new Set(applied);
			const profile = mergeIncrementalProfile(prunedBase, nextPartial, applied);
			const pending = changed.filter((name) => !appliedSet.has(name));
			const revisions = writeProfileFiles(buildInitProfileWrites({
				paths,
				profile,
				hashes: computeFinalHashes(hashes, pending, storedHashes),
				skillCount: mode === "init --keep" ? Object.keys(hashes).length : skills.length,
				projectNames, retainedGlobal, retainedProject,
				globalRevision,
				projectRevision,
				projectExists: !!projectStored?.exists,
			}), INIT_VERSION);
			// Carry our own commit receipts forward. Re-reading here could adopt a later
			// writer's revision while the next checkpoint still uses our original base.
			globalRevision = revisions.get(paths.global)!;
			projectRevision = revisions.get(paths.project) ?? projectRevision;
			snapshot = undefined;
			retryAfter = 0;
			savedCount = appliedSet.size;
			operation.progress?.saved(savedCount);
			// A rejected profile write must never remove history. Run once, after the first commit.
			if (!checkpointedProfile && removed.length) {
				const pending = pendingUsage.get(usagePath);
				if (pending) {
					for (const name of Object.keys(pending)) delete retiredUsage[name];
				}
				try {
					usageRemoved = forgetRetiredUsage(usagePath, retiredUsage);
				} catch (error) {
					reportInitProgress(ctx, `skill-optimizer: profile saved; usage cleanup failed (${(error as Error).message})`, "warning");
				}
			}
			checkpointedProfile = profile;
			checkpointedApplied = appliedSet;
			return profile;
		};

		const persistError = (error: unknown): string => error instanceof ConcurrentFileUpdateError
			? "profile changed concurrently; run init again"
			: (error as Error).message;

		reportInitProgress(
			ctx,
			`skill-optimizer: init starting (${skills.length} skills, ${targetSkills.length} pending, ${batches.length} batch${batches.length === 1 ? "" : "es"}${removed.length > 0 ? `, ${removed.length} removed` : ""})`,
		);

		if (!forceFull && removed.length > 0) {
			try {
				persist(EMPTY_PROFILE, []);
			} catch (error) {
				reportInitProgress(ctx, `skill-optimizer: init failed: profile not saved (${persistError(error)})`, "error");
				return;
			}
			reportInitProgress(ctx, `skill-optimizer: init saved ${removed.length} removal(s)`, "info", false);
		}

		let lastBatchFailure: string | undefined;
		if (changed.length > 0 && model) {
			const systemPrompt = INIT_PROFILE_PROMPT;
			let result: Awaited<ReturnType<typeof generateProfileInBatches>>;
			try {
				result = await generateProfileInBatches(
					targetSkills,
					batchLimits,
					async (batch, _index, _total, attempt, { label, previousFailure }) => {
						checkScope();
						operation.progress?.startAttempt(label, attempt);
						reportInitProgress(
							ctx,
							`skill-optimizer: init ${label} starting (${batch.length} skills${attempt > 1 ? `, attempt ${attempt}` : ""})`,
							"info",
							false,
						);
						const message: UserMessage = {
							role: "user",
							content: [{
								type: "text",
								text: serializeSkillBatch(batch, previousFailure),
							}],
							timestamp: Date.now(),
						};
						try {
							const response = await runInitBatch(ctx.modelRegistry, model, { systemPrompt, messages: [message] }, {
								signal,
								onActivity: (kind) => operation.progress?.activity(kind),
							});
							signal.throwIfAborted();
							const outcome = interpretBatchResponse(response, batch);
							if (outcome.status === "failed") {
								return outcome;
							}
							return {
								profile: mergeIncrementalProfile(EMPTY_PROFILE, outcome.profile, batch.map((skill) => skill.name)),
								processedSkills: outcome.processedSkills,
							};
						} catch (error) {
							return {
								status: "failed",
								reason: `failed (${(error as Error).message})`,
								retryable: isRetryableBatchException(error),
							};
						}
					},
					async (event) => {
						signal.throwIfAborted();
						if (event.type === "rejected") {
							const recovering = event.willRetry || event.willSplit;
							if (!recovering) lastBatchFailure = `batch ${event.label} · ${event.reason}`;
							reportInitProgress(
								ctx,
								`skill-optimizer: init ${event.label} attempt ${event.attempt} ${event.reason}${event.willRetry ? "; retrying" : event.willSplit ? "; splitting into smaller batches" : ""}`,
								"warning",
								!recovering && ctx.mode !== "tui",
							);
							return;
						}
						const applied = changed.filter((name) => event.applied.has(name));
						persist(event.partial, applied);
						appliedChanged = applied;
						partial = event.partial;
						reportInitProgress(
							ctx,
							`skill-optimizer: init ${event.label} saved (${event.batchNames.length} skills, ${applied.length} written)`,
							"info",
							false,
						);
					},
				);
			} catch (error) {
				if (cancelled()) return;
				reportInitProgress(
					ctx,
					`skill-optimizer: init failed: profile not saved (${persistError(error)})${savedCount > 0 ? `; ${savedCount} skills already written` : ""}`,
					"error",
				);
				return;
			}
			if (cancelled()) return;
			if (!result) {
				if (!checkpointedProfile) {
					try {
						persist(EMPTY_PROFILE, []);
					} catch (error) {
						reportInitProgress(
							ctx,
							`skill-optimizer: init failed: profile not saved (${persistError(error)})`,
							"error",
						);
						return;
					}
				}
				reportInitProgress(
					ctx,
					`skill-optimizer: init failed: every batch failed (${lastBatchFailure ?? "unknown batch failure"}). Run /skill-optimizer init to retry.`,
					"error",
				);
				return;
			}
			appliedChanged = changed.filter((name) => result.applied.has(name));
			partial = result.partial;
		}

		let profile: SkillOptimizerProfile;
		const finalApplied = new Set(appliedChanged);
		const checkpointIsFinal = checkpointedProfile !== undefined
			&& checkpointedApplied.size === finalApplied.size
			&& [...finalApplied].every((name) => checkpointedApplied.has(name));
		if (checkpointIsFinal && checkpointedProfile) {
			profile = checkpointedProfile;
		} else {
			try {
				profile = persist(partial, appliedChanged);
			} catch (error) {
				reportInitProgress(
					ctx,
					`skill-optimizer: init failed: profile not saved (${persistError(error)})${savedCount > 0 ? `; ${savedCount} skills already written` : ""}`,
					"error",
				);
				return;
			}
		}
		const failedChanged = changed.filter((name) => !finalApplied.has(name));
		if (ctx.mode === "tui" && failedChanged.length > 0) {
			reportInitProgress(ctx, `skill-optimizer · init incomplete · ${failedChanged.length} pending · ${lastBatchFailure ?? "batch failed"}\nRun /skill-optimizer init to resume.`, "warning");
			return;
		}
		const newCount = appliedChanged.filter((name) => !Object.prototype.hasOwnProperty.call(storedHashes, name)).length;
		reportInitProgress(
			ctx,
			`skill-optimizer: init ${failedChanged.length > 0 ? "incomplete" : "done"} v${INIT_VERSION} +${newCount}, ~${appliedChanged.length - newCount}, -${removed.length}${usageRemoved ? `, usage -${usageRemoved}` : ""}, retry ${failedChanged.length}; ${profileSummary(profile)}${failedChanged.length > 0 ? "; run /skill-optimizer init to retry remaining skills" : ""}`,
			failedChanged.length > 0 ? "warning" : "info",
		);
		return failedChanged.length ? undefined : { ...summary, usageRemoved };
	};

	/** Pi has restored the tools of this branch. Learn from it what the model has already seen. */
	const resetToolSelection = (ctx: ExtensionContext): void => {
		permittedToolNames = undefined;
		// Preserve opt-in tools activated by a command before the first prompt too.
		lastObservedActiveNames = new Set(pi.getActiveTools());
		directMcpNames.clear();
		externallyNarrowed = false;
		deactivatedToolNames.clear();
		retainedToolNames.clear();
		searchableToolNames.clear();
		usedTools.clear();
		for (const entry of ctx.sessionManager.getBranch()) {
			const message = (entry as { message?: { role?: unknown; toolName?: unknown; toolsAdded?: Array<{ name: string }> } }).message;
			if (message?.role === "system") for (const tool of message.toolsAdded ?? []) retainedToolNames.add(tool.name);
			if (
				message?.role === "toolResult"
				&& typeof message.toolName === "string"
			) {
				usedTools.add(message.toolName);
			}
		}
	};
	pi.on("session_tree", (_event, ctx) => {
		// Before the first request a branch records no tools, and Pi keeps the current ones.
		if (!ctx.sessionManager.getBranch().some((entry) => entry.type === "message" && entry.message.role === "system")) restorePermittedTools();
		resetToolSelection(ctx);
	});

	const removeLeftovers = (ctx: ExtensionContext): void => {
		cleanupTemporaryOutputs();
		for (const path of Object.values(getProfilePaths(trustedProjectDir(ctx)))) removeAbandonedTemporaries(dirname(path));
	};

	pi.on("session_start", (_event, ctx) => {
		catalogLoadedAt = Date.now();
		outputWorkController.abort();
		outputWorkController = new AbortController();
		clearInitWork();
		hasStatus = false;
		lastStatusText = undefined;
		shownInitNoticeKeys.clear();
		frozenUsageHints = undefined;
		try {
			for (const key of readInitNoticeKeys(ctx.sessionManager.getBranch())) shownInitNoticeKeys.add(key);
		} catch {
			// Dedupe recovery is best-effort; the marker is session metadata only.
		}
		restorePermittedTools();
		snapshot = undefined;
		cachedConfig = undefined;
		retryAfter = 0;
		clearSkillRegistry();
		systemPromptOptions = undefined;
		forcedProjection = undefined;
		resetToolSelection(ctx);
		latestPrompt = "";
		lastSelected = [];
		lastRemovedChars = 0;
		lastBudget = { usedChars: 0, requestedChars: 0, nameOnlyCount: 0 };
		lastCatalogOutcome = undefined;
		rtkPresence = undefined;
		seenProviderMessages.clear();
		historyArtifacts.clear();
		sessionSaved = { ...EMPTY_SAVINGS };
		sessionExtraction = { ...EMPTY_EXTRACTION_TELEMETRY };
		sessionCache = { ...EMPTY_PROVIDER_CACHE_TELEMETRY };
		lastFlushAt = 0;
		getRuntimeConfig(ctx, true);
		removeLeftovers(ctx);
		try {
			const created = ensureGlobalConfigTemplate();
			if (created) ctx.ui.notify(`skill-optimizer: wrote default config to ${created}`, "info");
		} catch {
			// Convenience only.
		}
	});

	const recordSkillSavings = (removedChars: number): void => {
		lastRemovedChars = removedChars;
		if (removedChars <= 0) return;
		sessionSaved.skills += removedChars;
		addPending(getStatsPath(), { skills: removedChars, tools: 0, output: 0 });
	};

	pi.on("before_provider_request", (event, ctx) => {
		const projection = forcedProjection;
		if (!projection) return;
		if (projection.projectDir !== trustedProjectDir(ctx) || systemPromptOptions?.sections.skills
			|| !skillResolverAvailable() || isOptimizerDisabled()
			|| !isProviderEnabled(getRuntimeConfig(ctx), ctx.model?.provider)) {
			forcedProjection = undefined;
			return;
		}
		const next = projectForcedPrompt(event.payload, projection.original, projection.optimized);
		if (next === event.payload) return;
		lastCatalogOutcome = projection.outcome;
		if (!projection.accounted) {
			projection.accounted = true;
			recordSkillSavings(projection.removedChars);
			updateStatus(ctx);
		}
		return next;
	});

	pi.on("before_agent_start", (event, ctx) => {
		turnSkills = undefined; // Only immutable catalog metadata can survive a turn boundary.
		systemPromptOptions = event.systemPromptOptions;
		forcedProjection = undefined;
		if (event.messageType === "user") latestPrompt = event.prompt;
		if (isOptimizerDisabled()) {
			restorePermittedTools();
			return;
		}
		const config = getRuntimeConfig(ctx, true);
		if (!isProviderEnabled(config, ctx.model?.provider)) {
			restorePermittedTools();
			return;
		}
		const state = ensureSnapshot(ctx);
		try {
			// Plan before Pi renders the run's active-tool prompt sections. Any explicit
			// change to selectedTools made by another handler is applied by Pi afterwards.
			initializeToolSelection(state, event.messageType === "user" ? event.prompt : "");
		} catch (error) {
			ctx.ui.notify(`skill-optimizer: tool selection failed open (${(error as Error).message})`, "warning");
		}
	});

	pi.on("agent_start", (_event, ctx) => {
		const activeNames = new Set(pi.getActiveTools());
		observeExternalToolSelection(activeNames);
		if (activeNames.has("codemode") || isToolDeclarationHidden("optimizer_tool_search")) restorePermittedTools();
		// Pi records a withdrawn declaration and honors it on resume. Defer only undeclared tools.
		for (const name of pi.getActiveTools()) retainedToolNames.add(name);
		// Pi has applied every before_agent_start handler's run-local options.
		if (!systemPromptOptions || isOptimizerDisabled()) return;
		const config = getRuntimeConfig(ctx);
		if (!isProviderEnabled(config, ctx.model?.provider)) return;
		const state = ensureSnapshot(ctx);
		try {
			const skills = skillInputs(systemPromptOptions.skills, trustedProjectDir(ctx));
			const prepared = prepareTurnSkills(skills, state);
			if (state.profile.catalog) getCatalogBrowser(state, prepared.registry);
			turnSkills = prepared;
			maybeShowInitNotice(ctx, state, skills);
			updateStatus(ctx);
			return;
		} catch (error) {
			// An optional UI/diagnostic failure after preparation must not disable a valid
			// resolver. A failed build never installs turnSkills, so context still fails open.
			ctx.ui.notify(`skill-optimizer: AUTO prefetch failed open (${(error as Error).message})`, "warning");
			return;
		}
	});

	// Returning edited history from Pi's plain context hook folds system/tool patches into
	// a new head. Edit the tool-result positions in the full request transcript instead.
	const deduplicateHistory = (messages: ContextWithSystemEvent["messages"], minBytes: number): typeof messages => {
		if (!outputRecoveryAvailable()) return messages;
		const positions: number[] = [];
		const results: Array<{ content: unknown; isError?: boolean }> = [];
		messages.forEach((message, index) => {
			if (message.role !== "toolResult" || RESOLVER_RESULT_TOOLS.has(message.toolName)) return;
			// retrieve_output returns a text window; it cannot encode original block boundaries.
			if (Array.isArray(message.content) && message.content.length !== 1) return;
			positions.push(index);
			results.push(message);
		});
		if (results.length < 2) return messages;
		const deduplicated = deduplicateToolResultHistory(results, {
			minBytes,
			retainedIds: new Set(historyArtifacts.keys()),
			maxArtifacts: MAX_HISTORY_ARTIFACTS,
		});
		if (deduplicated.next === results) return messages;
		for (const artifact of deduplicated.artifacts) storeHistoryArtifact(artifact);
		const next = messages.slice();
		deduplicated.next.forEach((message, index) => {
			next[positions[index]] = message as typeof messages[number];
		});
		return next;
	};

	pi.on("context_with_system", (event, ctx) => {
		forcedProjection = undefined;
		if (isOptimizerDisabled()) return;
		const config = getRuntimeConfig(ctx);
		if (!isProviderEnabled(config, ctx.model?.provider)) return;
		const state = ensureSnapshot(ctx);
		const history = deduplicateHistory(event.messages, state.config.historyDedupMinBytes);
		const forced = systemPromptOptions?.forceSystemPrompt;
		// Pi discards system patches in forced runs. A provider projection can still be
		// rejected, so prepare just the stable catalog and never attach a speculative overlay.
		const section = forced === undefined ? undefined : getCurrentSystemMessage(event.messages)?.sections?.skills;
		let forcedSection: string | undefined;
		if (section && forced?.includes(section) && forced.indexOf(section) === forced.lastIndexOf(section)) {
			forcedSection = section;
		} else if (forced?.startsWith("<available_skills>") && forced.endsWith("</available_skills>")) {
			forcedSection = forced;
		}
		const payload = {
			messages: forced === undefined ? history : [],
			system: forcedSection,
		};
		const transformed = optimizePayload(payload, optimizeConfig(state));
		const optimizedSection = transformed.next.system;
		if (forced !== undefined && forcedSection && optimizedSection && optimizedSection !== forcedSection) {
			forcedProjection = {
				projectDir: trustedProjectDir(ctx),
				original: forcedSection,
				optimized: optimizedSection,
				removedChars: transformed.removedChars,
				outcome: transformed.catalogOutcome,
				accounted: false,
			};
		}
		lastSelected = transformed.selected;
		lastBudget = {
			usedChars: transformed.budget.usedChars,
			requestedChars: transformed.budget.requestedChars,
			nameOnlyCount: transformed.budget.nameOnlyCount,
		};
		lastCatalogOutcome = forcedProjection ? { mode: "native", reason: "forced-projection-unconfirmed" } : transformed.catalogOutcome;
		recordSkillSavings(forcedProjection ? 0 : transformed.removedChars);
		// Persist the queued delta with the response (or on status/shutdown);
		// do not wait for a stats lock before dispatching a provider request.
		updateStatus(ctx);
		const messages = forced === undefined ? transformed.next.messages : history;
		return messages === event.messages ? undefined : { messages };
	});

	pi.on("agent_end", () => { forcedProjection = undefined; });


	pi.on("message_end", (event, ctx) => {
		const message = event.message as {
			role?: unknown;
			responseId?: unknown;
			provider?: unknown;
			model?: unknown;
			timestamp?: unknown;
			usage?: {
				input?: unknown;
				output?: unknown;
				cacheRead?: unknown;
				cacheWrite?: unknown;
				cost?: { total?: unknown };
			};
		};
		if (isOptimizerDisabled()) return;
		if (turnSkills && (message.role === "user" || message.role === "assistant")) {
			// Replayed history and tool output are not evidence.
			recordSkillUsage(ctx, turnSkills.collectUsage([event.message]).map(({ name }) => name));
		}
		if (message.role !== "assistant" || !message.usage) return;
		const config = getRuntimeConfig(ctx);
		const provider =
			typeof message.provider === "string" ? message.provider : ctx.model?.provider;
		if (!isProviderEnabled(config, provider)) return;
		const signature = typeof message.responseId === "string"
			? message.responseId
			: JSON.stringify([message.provider, message.model, message.timestamp, message.usage]);
		if (seenProviderMessages.has(signature)) return;
		seenProviderMessages.add(signature);
		while (seenProviderMessages.size > MAX_SEEN_EVIDENCE) {
			const oldest = seenProviderMessages.values().next().value as string | undefined;
			if (oldest) seenProviderMessages.delete(oldest);
		}
		const delta = providerUsageTelemetry(message.usage);
		sessionCache = addProviderCacheTelemetry(sessionCache, delta);
		addPending(getStatsPath(), EMPTY_SAVINGS, EMPTY_EXTRACTION_TELEMETRY, delta);
		maybeFlush(ctx);
		updateStatus(ctx);
	});

	pi.on("tool_result", async (event, ctx) => {
		usedTools.add(event.toolName);
		if (event.parentToolCallId !== undefined || RESOLVER_RESULT_TOOLS.has(event.toolName)) return;
		if (isOptimizerDisabled() || event.isError || !outputRecoveryAvailable()) return;
		const config = getRuntimeConfig(ctx);
		if (!isProviderEnabled(config, ctx.model?.provider)) return;
		const output = getOutputConfig(config);
		if (output.mode === "off") return;
		const projectDir = trustedProjectDir(ctx);
		const canFinish = () => trustedProjectDir(ctx) === projectDir && outputRecoveryAvailable() && !isOptimizerDisabled();
		const parentSignal = ctx.signal;
		const signal = parentSignal
			? AbortSignal.any([parentSignal, outputWorkController.signal])
			: outputWorkController.signal;
		const request = latestPrompt;
		const owner = outputOwner(event.details);
		if (owner === "pi") return;
		const rtkHandled = owner === "rtk";
		const command = typeof event.input.command === "string" ? event.input.command : "";
		let changed = false;
		let removedChars = 0;
		let extraction = { ...EMPTY_EXTRACTION_TELEMETRY };
		let cache = { ...EMPTY_PROVIDER_CACHE_TELEMETRY };
		const content = [];
		try {
			for (const block of event.content) {
				if (!canFinish()) return;
				if (block.type !== "text" || !shouldReduceToolResult({
					toolName: event.toolName, outputTools: output.tools, rtkHandled, text: block.text,
				})) {
					content.push(block);
					continue;
				}
				const reduced = await reduceToolOutput(block.text, output, {
					command, signal,
					extract: () => tryExtractOutput(ctx, output.model, request, command, block.text, signal),
					archive: (text) => canFinish()
						? saveTemporaryOutput(text, { ttlMs: output.archiveTtlMs })
						: undefined,
				});
				if (reduced.providerUsage) cache = addProviderCacheTelemetry(cache, reduced.providerUsage);
				if (reduced.extractionOutcome) {
					extraction.attempts++;
					extraction[reduced.extractionOutcome]++;
				}
				removedChars += reduced.removedChars;
				changed ||= reduced.text !== block.text;
				content.push(reduced.text === block.text ? block : { ...block, text: reduced.text });
			}
			signal.throwIfAborted();
		} catch {
			return;
		}
		if (!canFinish()) return;
		// Commit session effects only after the entire result belongs to this live run.
		if (removedChars > 0 || extraction.attempts > 0 || cache.requests > 0) {
			sessionSaved.output += removedChars;
			sessionExtraction = addExtractionTelemetry(sessionExtraction, extraction);
			sessionCache = addProviderCacheTelemetry(sessionCache, cache);
			addPending(getStatsPath(), { skills: 0, tools: 0, output: removedChars }, extraction, cache);
		}
		maybeFlush(ctx);
		updateStatus(ctx);
		return changed ? { content, structuredContent: event.structuredContent } : undefined;
	});

	pi.on("session_shutdown", (_event, ctx) => {
		outputWorkController.abort();
		clearInitWork();
		clearSkillRegistry();
		systemPromptOptions = undefined;
		forcedProjection = undefined;
		maybeFlush(ctx, true);
		removeLeftovers(ctx);
		restorePermittedTools();
		historyArtifacts.clear();
		setSessionStatus(ctx, undefined);
	});

	pi.registerCommand("skill-optimizer", {
		description: "AUTO optimizer status; subcommands: init, cancel, audit",
		handler: async (args, ctx) => {
			getRuntimeConfig(ctx, true);
			const command = args.trim().toLowerCase().replace(/\s+/gu, " ");
			if (command === "cancel") {
				if (!activeInit) ctx.ui.notify("skill-optimizer: no init is running", "info");
				else {
					activeInit.controller.abort();
					if (ctx.mode !== "tui") ctx.ui.notify("skill-optimizer: init cancellation requested", "info");
				}
				return;
			}
			if (command === "init" || command.startsWith("init ")) {
				if (command !== "init" && command !== "init --keep" && command !== "init --prune") {
					reportInitProgress(ctx, "Usage: /skill-optimizer init [--keep | --prune]", "warning");
					return;
				}
				if (activeInit) {
					ctx.ui.notify("skill-optimizer: init already running; use /skill-optimizer cancel to stop it", "warning");
					return;
				}
				clearInitWork();
				const operation: InitOperation = { controller: new AbortController(), startedAt: Date.now() };
				activeInit = operation;
				const parentSignal = ctx.signal;
				const abortFromParent = (): void => operation.controller.abort();
				parentSignal?.addEventListener("abort", abortFromParent, { once: true });
				if (parentSignal?.aborted) operation.controller.abort();
				let ready: InitSuccess | undefined;
				try {
					ready = await initProfile(ctx, operation, command);
				} finally {
					parentSignal?.removeEventListener("abort", abortFromParent);
					if (activeInit === operation) {
						operation.progress?.dispose();
						activeInit = undefined;
						if (ready !== undefined && ctx.mode === "tui") {
							dismissInitResult = showInitSuccess(ctx.ui, ready, operation.startedAt);
						}
						updateStatus(ctx);
					}
				}
				return;
			}
			const registered = ctx.getSystemPromptOptions().skills ?? [];
			const skills = skillInputs(registered, trustedProjectDir(ctx));
			if (command === "audit") {
				const report = auditSkillDescriptions(skills.map((skill) => ({
					name: skill.name,
					description: skill.description,
					location: "",
				})));
				const issues = report.issues.slice(0, 30).map((issue) =>
					`  ${issue.name}: ${issue.code}${issue.relatedSkill ? ` (like ${issue.relatedSkill})` : ""}`);
				ctx.ui.notify([
					`skill-optimizer audit: ${report.issueCount} issue(s) across ${report.skillCount} skills`,
					`  long ${report.counts.too_long}, empty ${report.counts.near_empty}, routing ${report.counts.missing_routing}, duplicate ${report.counts.duplicate_description}`,
					`  estimated source reduction: ${report.estimatedReducibleChars} chars`,
					...issues,
					...(report.issues.length > issues.length ? [`  ... ${report.issues.length - issues.length} more`] : []),
				].join("\n"), report.issueCount > 0 ? "warning" : "info");
				return;
			}

			const state = ensureSnapshot(ctx, true);
			const readiness = getInitReadiness(state, skills);
			maybeFlush(ctx, true);
			// Other sessions write here too, so read it now.
			const pending = pendingStats.get(getStatsPath()) ?? emptyPendingStats();
			let base = emptyPendingStats();
			let statsProblem = statsError && `not saved: ${statsError}`;
			try { base = loadStatsSnapshot(getStatsPath()); } catch (error) { statsProblem ??= `cannot be read: ${(error as Error).message}`; }
			const saved = addSavings(base.savings, pending.savings);
			const cache = addProviderCacheTelemetry(base.cache, pending.cache);
			const eligible = new Set(skills.map((skill) => skill.name));
			const prior = Object.keys(currentUsagePrior(state)).filter((name) => eligible.has(name)).slice(0, 8);
			const history = Object.keys(state.usage);
			const registeredNames = new Set(registered.map(({ name }) => name));
			const outside = history.filter((name) => !registeredNames.has(name)).length;
			const configPaths = getConfigPaths(trustedProjectDir(ctx));
			const profilePaths = getProfilePaths(trustedProjectDir(ctx));
			const warning = catalogWarning(skills, catalogLoadedAt);
			const unavailable = retryAfter !== 0 ? "unavailable (profile could not be read)"
				: !skills.length ? "not available (no model-invocable skills)" : warning;
			const plan = unavailable ? undefined : planInitProfile(
				skills, profilePaths, state.globalStoredProfile, state.projectStoredProfile, INIT_VERSION,
			);
			const lines = [
				"pi-skill-optimizer",
				`  enabled:        ${isOptimizerDisabled() ? "no" : "yes"}`,
				`  skills mode:    ${state.profile.catalog ? "LLM-led tag directory + paged skill cards" : "compact index (run init for tag cards)"}`,
				`  last catalog:   ${catalogOutcomeSummary(lastCatalogOutcome)} (latest request)`,
				`  catalog budget:${lastBudget.usedChars}/${lastBudget.requestedChars} chars, ${lastBudget.nameOnlyCount} name-only`,
				`  tools:          ${pi.getActiveTools().length}/${pi.getAllTools().length} active; optimizer_tool_search additive`,
				`  output:         ${getOutputConfig(state.config).mode}; RTK ${rtkExtensionPresent() ? "detected per result" : "not detected"}`,
				`  scope:          ${state.config.providers.join(", ") || "all providers"}`,
				`  init readiness: ${unavailable ?? initReadinessSummary(readiness)}`,
				...(plan ? [
					`  init changes:   +${plan.summary.added} ~${plan.summary.updated} -${plan.removed.length}${plan.scopeRepair ? " (scope repair)" : ""}`,
					...(plan.removed.length ? [`  missing in Pi:  ${removalPreview(plan.removed)} (init --keep preserves these)`] : []),
				] : []),
				`  profile:        ${profileSummary(state.profile)}`,
				`  critical:       ${state.profile.critical.join(", ") || "none"}`,
				`  usage prior:    ${prior.join(", ") || "none"}`,
				`  usage history:  ${state.usageProblem ? "unavailable: " + state.usageProblem : `${history.length} tracked, ${outside} outside current catalog`}`,
				`  cache lifetime: requests ${cache.requests}, input ${cache.input}, output ${cache.output}, read ${cache.cacheRead}, write ${cache.cacheWrite}, cost ${cache.totalCost.toFixed(4)}`,
				`  saved session:  ${totalSavings(sessionSaved)} chars (~${approxK(totalSavings(sessionSaved))} tok)`,
				`  saved lifetime: ${totalSavings(saved)} chars (~${approxK(totalSavings(saved))} tok)`,
				...(statsProblem ? [`  statistics:     ${statsProblem}`] : []),
				`  last request:   ${lastRemovedChars} chars; prefetch ${lastSelected.join(", ") || "none"}`,
				`  config:         ${fileExists(configPaths.project) ? configPaths.project : configPaths.global}`,
				`  profile files:  ${profilePaths.global}${profilePaths.project !== profilePaths.global && fileExists(profilePaths.project) ? `, ${profilePaths.project}` : ""}`,
			];
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});
}
