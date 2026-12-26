import {
  AUTO_MARKER,
  createSkillExclusionMatcher,
  planSkillPrefetch,
  inspectStableSkillCatalog,
  renderStableSkillCatalog,
  renderSkillPrefetch,
  nativeCatalogRows,
  type Skill,
} from "./skills.js";
import {
  PREFETCH_MARKER,
  appendToLatestHumanInput,
  extractRequestQuery,
  normalizeRequest,
} from "./request.js";
import { CATALOG_VERSION, renderTagDirectory, type createSkillCatalogBrowser } from "./catalog.ts";
import type { SkillOptimizerProfile } from "./profile.ts";
import { normalize } from "node:path";

export interface OptimizeConfig {
  catalogBudgetChars: number;
  intentMaxChars: number;
  prefetchTarget: number;
  prefetchMin: number;
  prefetchMax: number;
  prefetchBudgetChars: number;
  fuzzyCandidateLimit: number;
  profile?: SkillOptimizerProfile;
  usagePrior?: Readonly<Record<string, number>> | ReadonlyMap<string, number>;
  alwaysSkills?: string[];
  excludeSkills?: string[];
  /** Host capability, not a permission grant. Missing resolver keeps native discovery. */
  resolverAvailable?: boolean;
  /** Request-local host ownership of sections.skills; never a persisted preference. */
  customSkillsSection?: boolean;
  /** Authoritative host descriptions, before XML formatting/trimming. */
  skillSources?: readonly { name: string; description: string; location?: string }[];
  /** Private immutable host snapshot prepared outside provider hot hooks. */
  catalogSnapshot?: ReturnType<typeof createSkillCatalogBrowser>;
  /**
   * Decayed usage names captured once per session by the host. Receipt metadata only:
   * catalog mode appends them after the directory and drops them before it.
   */
  recentSkills?: readonly string[];
}

export interface OptimizeBudget extends SkillCatalogBudget {
  catalogs: number;
}

/**
 * Why the native `<available_skills>` catalog survived a request. Every value
 * comes from an existing guard in `optimizePayload`; none of them relaxes it.
 */
export type CatalogFallbackReason =
  | "no-catalog-profile"
  | "no-native-catalog"
  | "forced-projection-unconfirmed"
  | "resolver-unavailable"
  | "extension-catalog-unregistered"
  | "registry-mismatch"
  | "directory-overflow"
  | "render-failed"
  | "quarantined-source"
  | "not-smaller";

/** Non-default substitutions: the small-catalog all-name index replaces the tag directory. */
export type CatalogReplacementReason = "small-catalog-index";

/** What this pass actually did to the request's skill catalog. */
export interface CatalogOutcome {
  mode: "replaced" | "native" | "custom";
  reason?: CatalogFallbackReason | CatalogReplacementReason;
}

export const RECENT_SKILL_HINT_LIMIT = 8;

// Exact Pi 1.12 formatSkillsForPrompt strings. Their replacement already provides
// skill_search instructions; matching only the full preamble leaves other guidance alone.
const NATIVE_SKILL_PREAMBLES = [
  "Use the read tool to load a skill's file when the task matches its description.",
  "Use bash to load a skill's file when the task matches its description.",
  "Load a skill's file when the task matches its description.",
].map((line) => [
  "The following skills provide specialized instructions for specific tasks.",
  line,
  "Resolve relative paths against the skill's directory (parent of SKILL.md). Use absolute paths in tool calls.",
  "",
  "",
].join("\n"));

function nativeSkillPreambleStart(text: string, catalogStart: number): number {
  if (!text.startsWith("<available_skills>\n", catalogStart)) return catalogStart;
  for (const preamble of NATIVE_SKILL_PREAMBLES) {
    const start = catalogStart - preamble.length;
    if (start >= 0 && (start === 0 || text[start - 1] === "\n") && text.startsWith(preamble, start)) return start;
  }
  return catalogStart;
}

/**
 * Frozen usage receipt for catalog mode: names already loaded here, never a ranking
 * signal. Filtered to the eligible catalog so it can never advertise an unloadable name.
 */
function recentSkillHint(
  names: readonly string[] | undefined,
  eligible: ReadonlySet<string>,
): string {
  const picked = uniqueInOrder((names ?? [])
    .filter((name) => typeof name === "string" && eligible.has(name)))
    .slice(0, RECENT_SKILL_HINT_LIMIT);
  if (picked.length === 0) return "";
  return `\nRecently loaded here (usage metadata, not a recommendation): ${JSON.stringify(picked).replace(/</g, "\\u003c")}`;
}

export interface OptimizeResult<T> {
  next: T;
  removedChars: number;
  baseRemovedChars: number;
  addedPrefetchChars: number;
  selected: string[];
  catalogNames: string[];
  fingerprints: string[];
  budget: OptimizeBudget;
  catalogOutcome: CatalogOutcome;
}

type SkillCatalogBudget = ReturnType<typeof renderStableSkillCatalog>["budget"];

interface TextBlock {
  type?: unknown;
  text?: unknown;
  [key: string]: unknown;
}

interface MessageLike {
  role?: unknown;
  content?: unknown;
  [key: string]: unknown;
}

interface ToolLike {
  description?: unknown;
  function?: unknown;
  [key: string]: unknown;
}

interface PayloadLike {
  system?: unknown;
  systemInstruction?: unknown;
  instructions?: unknown;
  messages?: unknown;
  input?: unknown;
  context?: unknown;
  tools?: unknown;
  [key: string]: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Both rewrites clone only paths to changed strings. For a shape-preserving edit, JSON keys,
 * separators and untouched subtrees cancel exactly, including images and long tool results.
 * A shape change is outside this contract and must keep the original request.
 */
function serializedTextDelta(before: unknown, after: unknown): number {
  if (before === after) return 0;
  if (typeof before === "string" && typeof after === "string") {
    return JSON.stringify(after).length - JSON.stringify(before).length;
  }
  let delta = 0;
  if (Array.isArray(before) && Array.isArray(after) && before.length === after.length) {
    for (let i = 0; i < before.length; i++) {
      if (before[i] !== after[i]) delta += serializedTextDelta(before[i], after[i]);
    }
    return delta;
  }
  if (isRecord(before) && isRecord(after)) {
    const keys = Object.keys(after);
    if (Object.keys(before).length !== keys.length) return NaN;
    for (const key of keys) {
      if (!Object.hasOwn(before, key)) return NaN;
      if (before[key] !== after[key]) delta += serializedTextDelta(before[key], after[key]);
    }
    return delta;
  }
  return NaN;
}

function emptyBudget(config: OptimizeConfig): OptimizeBudget {
  return {
    requestedChars: config.catalogBudgetChars,
    usedChars: 0,
    floorChars: 0,
    intentCount: 0,
    nameOnlyCount: 0,
    overBudgetChars: 0,
    catalogs: 0,
  };
}

function mergeBudget(
  target: OptimizeBudget,
  source: SkillCatalogBudget,
): void {
  target.usedChars += source.usedChars;
  target.floorChars += source.floorChars;
  target.intentCount += source.intentCount;
  target.nameOnlyCount += source.nameOnlyCount;
  target.overBudgetChars += source.overBudgetChars;
  target.catalogs += 1;
}

function replaceTextBlocks(
  value: unknown,
  transform: (text: string) => string,
): unknown {
  if (typeof value === "string") return transform(value);
  if (!Array.isArray(value)) return value;

  let changed = false;
  const next = value.map((entry) => {
    if (!isRecord(entry) || typeof (entry as TextBlock).text !== "string") {
      return entry;
    }
    const text = transform((entry as TextBlock).text as string);
    if (text === (entry as TextBlock).text) return entry;
    changed = true;
    return { ...entry, text };
  });
  return changed ? next : value;
}

function replaceMessageContent(
  messages: unknown,
  transform: (text: string) => string,
  declarations: boolean,
): unknown {
  if (!Array.isArray(messages)) return messages;
  let changed = false;
  const next = messages.map((entry) => {
    if (!isRecord(entry)) return entry;
    const message = entry as MessageLike;
    if (message.role !== "system" && message.role !== "developer") return entry;
    let nextMessage: MessageLike = message;
    const content = replaceTextBlocks(message.content, transform);
    if (content !== message.content) nextMessage = { ...nextMessage, content };
    if (message.role === "system" && isRecord(message.sections) && typeof message.sections.skills === "string") {
      const skills = transform(message.sections.skills);
      if (skills !== message.sections.skills) nextMessage = { ...nextMessage, sections: { ...message.sections, skills } };
    }
    if (declarations && message.role === "system" && Array.isArray(message.toolsAdded)) {
      const toolsAdded = replaceToolDescriptions(message.toolsAdded, transform);
      if (toolsAdded !== message.toolsAdded) nextMessage = { ...nextMessage, toolsAdded };
    }
    if (nextMessage === message) return entry;
    changed = true;
    return nextMessage;
  });
  return changed ? next : messages;
}

function replaceTranscriptContext(
  value: unknown,
  transform: (text: string) => string,
  declarations: boolean,
): unknown {
  if (!isRecord(value)) return value;
  const messages = replaceMessageContent(value.messages, transform, declarations);
  return messages === value.messages ? value : { ...value, messages };
}

function replaceToolDescriptions(
  tools: unknown,
  transform: (text: string) => string,
): unknown {
  if (!Array.isArray(tools)) return tools;
  let changed = false;
  const next = tools.map((entry) => {
    if (!isRecord(entry)) return entry;
    const tool = entry as ToolLike;
    let nextTool: ToolLike = tool;
    if (typeof tool.description === "string") {
      const description = transform(tool.description);
      if (description !== tool.description) {
        nextTool = { ...nextTool, description };
      }
    }
    if (isRecord(tool.function) && typeof tool.function.description === "string") {
      const description = transform(tool.function.description);
      if (description !== tool.function.description) {
        nextTool = {
          ...nextTool,
          function: { ...tool.function, description },
        };
      }
    }
    if (nextTool === tool) return entry;
    changed = true;
    return nextTool;
  });
  return changed ? next : tools;
}

function replaceSystemInstruction(
  value: unknown,
  transform: (text: string) => string,
): unknown {
  if (typeof value === "string" || Array.isArray(value)) {
    return replaceTextBlocks(value, transform);
  }
  if (!isRecord(value)) return value;
  const parts = replaceTextBlocks(value.parts, transform);
  if (parts === value.parts) return value;
  return { ...value, parts };
}

function mapSystemText(source: PayloadLike, transform: (text: string) => string, declarations: boolean): PayloadLike {
  let next: PayloadLike = source;

  const system = replaceTextBlocks(source.system, transform);
  if (system !== source.system) next = { ...next, system };

  const systemInstruction = replaceSystemInstruction(
    source.systemInstruction,
    transform,
  );
  if (systemInstruction !== source.systemInstruction) {
    next = { ...next, systemInstruction };
  }
  // Pi's Google SDK adapters pass config.systemInstruction to onPayload.
  if (isRecord(source.config)) {
    const instruction = replaceSystemInstruction(source.config.systemInstruction, transform);
    if (instruction !== source.config.systemInstruction) next = { ...next, config: { ...source.config, systemInstruction: instruction } };
  }
  if (typeof source.system_instruction === "string") {
    const instruction = transform(source.system_instruction);
    if (instruction !== source.system_instruction) next = { ...next, system_instruction: instruction };
  }

  if (typeof source.instructions === "string") {
    const instructions = transform(source.instructions);
    if (instructions !== source.instructions) next = { ...next, instructions };
  }

  const messages = replaceMessageContent(source.messages, transform, declarations);
  if (messages !== source.messages) next = { ...next, messages };

  const input = replaceMessageContent(source.input, transform, declarations);
  if (input !== source.input) next = { ...next, input };

  const context = replaceTranscriptContext(source.context, transform, declarations);
  if (context !== source.context) next = { ...next, context };

  const tools = declarations ? replaceToolDescriptions(source.tools, transform) : source.tools;
  if (tools !== source.tools) next = { ...next, tools };

  return next;
}

/** Restore one prepared skill section in the provider's projection of a forced prompt. */
export function projectForcedPrompt(payload: unknown, original: string, optimized: string): unknown {
  if (!isRecord(payload) || original === optimized || !original) return payload;
  let matches = 0;
  const next = mapSystemText(payload, (text) => {
    const start = text.indexOf(original);
    if (start < 0) return text;
    matches += start === text.lastIndexOf(original) ? 1 : 2;
    return matches === 1 ? text.slice(0, start) + optimized + text.slice(start + original.length) : text;
  }, false);
  // A second system field can contain an unrelated copy of the same XML.
  return matches === 1 ? next : payload;
}

function uniqueInOrder(values: Iterable<string>): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    if (!value || seen.has(value)) continue;
    seen.add(value);
    result.push(value);
  }
  return result;
}

function sameSourceLocation(left: string, right: string): boolean {
  if (left === right) return true;
  const canonicalText = (value: string): string => {
    const path = normalize(value).replaceAll("\\", "/");
    return process.platform === "win32" ? path.toLowerCase() : path;
  };
  return canonicalText(left) === canonicalText(right);
}

export function optimizePayload<T>(
  payload: T,
  config: OptimizeConfig,
): OptimizeResult<T> {
  if (!isRecord(payload)) {
    return {
      next: payload,
      removedChars: 0,
      baseRemovedChars: 0,
      addedPrefetchChars: 0,
      selected: [],
      catalogNames: [],
      fingerprints: [],
      budget: emptyBudget(config),
      catalogOutcome: { mode: "native", reason: "no-native-catalog" },
    };
  }
  if (config.customSkillsSection || config.resolverAvailable === false) {
    return {
      next: payload,
      removedChars: 0,
      baseRemovedChars: 0,
      addedPrefetchChars: 0,
      selected: [],
      catalogNames: [],
      fingerprints: [],
      budget: emptyBudget(config),
      catalogOutcome: config.customSkillsSection ? { mode: "custom" } : { mode: "native", reason: "resolver-unavailable" },
    };
  }

  const source = payload as PayloadLike;
  const tagMetadata = config.profile?.catalog?.version === CATALOG_VERSION ? config.profile.catalog : undefined;
  const originalSkills = config.skillSources ? new Map(config.skillSources.map((skill) => [skill.name, skill])) : undefined;
  const catalogSkills: Skill[] = [];
  const catalogSkillNames = new Set<string>();
  const catalogNames: string[] = [];
  const fingerprints: string[] = [];
  const budget = emptyBudget(config);
  let baseRemovedChars = 0;
  const catalogFloors: number[] = [];
  // Honest status contract: report the guard that actually kept the native catalog.
  let catalogOutcome: CatalogOutcome = tagMetadata
    ? { mode: "native", reason: "no-native-catalog" }
    : { mode: "native", reason: "no-catalog-profile" };
  const noteReplaced = (reason?: CatalogReplacementReason): void => {
    catalogOutcome = reason ? { mode: "replaced", reason } : { mode: "replaced" };
  };
  const noteFallback = (reason: CatalogFallbackReason): void => {
    // A substitution that did happen stays reported; one guarded block does not
    // rewrite the whole request's outcome.
    if (catalogOutcome.mode === "replaced") return;
    catalogOutcome = { mode: "native", reason };
  };
  const isExcluded = createSkillExclusionMatcher(config.excludeSkills);
  type CatalogCheck = Skill[] | "extension-catalog-unregistered" | "registry-mismatch";
  // Inspection and rendering share validation only within this request's host registry.
  const checkedCatalogs = new Map<string, CatalogCheck>();
  const checkCatalog = (block: string): CatalogCheck => {
    const skills = nativeCatalogRows(block, config.excludeSkills);
    if (originalSkills) {
      // Check ownership before exclusions so a wildcard cannot erase a foreign catalog.
      for (const skill of skills) {
        const registered = originalSkills.get(skill.name);
        if (!registered) return "extension-catalog-unregistered";
        if (registered.description.trim() !== skill.description
          || (registered.location && (!skill.location || !sameSourceLocation(registered.location, skill.location)))) {
          return "registry-mismatch";
        }
      }
    }
    return tagMetadata && config.excludeSkills?.length ? skills.filter((skill) => !isExcluded(skill.name)) : skills;
  };
  const visitCatalogs = (text: string, visit: (block: string, skills: Skill[]) => string): string => {
    if (!tagMetadata && !originalSkills) return visit(text, []);
    let next = "";
    let cursor = 0;
    for (const match of text.matchAll(/<available_skills\b[^>]*>([\s\S]*?)<\/available_skills>/gi)) {
      const [block, inner] = match;
      if (inner.includes(AUTO_MARKER)) continue;
      let checked = checkedCatalogs.get(block);
      if (checked === undefined) {
        checked = checkCatalog(block);
        checkedCatalogs.set(block, checked);
      }
      if (typeof checked === "string") {
        noteFallback(checked);
        continue;
      }
      const replacement = visit(block, checked);
      if (replacement === block) continue;
      const offset = match.index;
      const start = originalSkills ? nativeSkillPreambleStart(text, offset) : offset;
      baseRemovedChars += offset - start;
      next += text.slice(cursor, start) + replacement;
      cursor = offset + block.length;
    }
    return cursor === 0 ? text : next + text.slice(cursor);
  };
  const inspect = (text: string): string => visitCatalogs(text, (block) => {
    const preview = inspectStableSkillCatalog(block, {
      never: config.excludeSkills,
      intentMaxChars: config.intentMaxChars,
    });
    if (preview.skills.length > 0 || preview.floorChars > 0) catalogFloors.push(preview.floorChars);
    return block;
  });
  if (!tagMetadata) mapSystemText(source, inspect, true);

  let catalogIndex = 0;
  let remainingIntentBudget = Math.max(
    0,
    config.catalogBudgetChars -
      catalogFloors.reduce((sum, floor) => sum + floor, 0),
  );

  const transform = (text: string): string => {
    if (tagMetadata) {
      return visitCatalogs(text, (block, parsed) => {
        const skills = parsed
          .map((skill) => originalSkills?.get(skill.name) ?? skill);
        if (skills.length === 0) return renderStable(block);
        const limit = Math.min(4_000, config.catalogBudgetChars);
        const eligibleNames = new Set(skills.map((skill) => skill.name));
        const priority = uniqueInOrder([...(config.profile?.critical ?? []), ...(config.alwaysSkills ?? [])])
          .filter((name) => eligibleNames.has(name));
        const priorityText = priority.length > 0
          ? `\nConfigured/universal skill names (metadata, not loaded): ${JSON.stringify(priority).replace(/</g, "\\u003c")}\nLoad relevant full instructions by exact name; no catalog acknowledgment is needed.`
          : "";
        // Session-frozen usage hints are receipt metadata, not discovery: they are the
        // first thing dropped when the complete directory does not fit beside them.
        let hintText = recentSkillHint(config.recentSkills, eligibleNames);
        const renderWithin = (): ReturnType<typeof renderTagDirectory> => {
          const directoryBudget = limit - priorityText.length - hintText.length;
          const snapshot = config.catalogSnapshot;
          const sameCatalog = snapshot?.prepared.total === skills.length
            && snapshot.prepared.skills.every((skill) => eligibleNames.has(skill.name));
          return sameCatalog ? snapshot!.renderDirectory(directoryBudget)
            : renderTagDirectory(skills, tagMetadata, directoryBudget);
        };
        let directory: ReturnType<typeof renderTagDirectory> | undefined;
        let failure: unknown;
        for (let attempt = 0; attempt < 2; attempt += 1) {
          try {
            directory = renderWithin();
            break;
          }
          catch (error) {
            failure = error;
            if (attempt === 0 && error instanceof RangeError && hintText.length > 0) {
              hintText = "";
              continue;
            }
            break;
          }
        }
        if (!directory) {
          // Preserve native discovery when the complete directory cannot fit or a
          // catalog invariant rejects it. Defense in depth: a malformed-catalog
          // TypeError is a rendering failure here, never a reason to break the request.
          if (failure instanceof RangeError) {
            noteFallback("directory-overflow");
            return block;
          }
          if (failure instanceof TypeError) {
            noteFallback("render-failed");
            return block;
          }
          throw failure;
        }
        // Quarantined sources are not represented in the directory, so replacing the
        // native block would silently hide them. Keep native discovery in that case.
        if (directory.quarantined > 0) {
          noteFallback("quarantined-source");
          return block;
        }
        // Everything the substitution says before any receipt overlay.
        let text = directory.text + priorityText;
        let replacedReason: CatalogReplacementReason | undefined;
        let intentCount = 0;
        // Small catalogs: when the complete all-name index fits inside the directory's
        // own length, naming every eligible skill beats a tag-only directory at no extra
        // cost. The guard reads the directory, never the overlays, so usage evidence
        // cannot change which substitution a session uses.
        const stableFloor = inspectStableSkillCatalog(block, {
          never: config.excludeSkills,
          intentMaxChars: config.intentMaxChars,
        }).floorChars;
        if (stableFloor > 0 && stableFloor <= text.length) {
          const index = renderStableSkillCatalog(block, {
            never: config.excludeSkills,
            intentMaxChars: config.intentMaxChars,
            budgetChars: text.length - priorityText.length,
          });
          const indexed = index.text + priorityText;
          if (index.skills.length > 0 && indexed.length <= text.length) {
            text = indexed;
            replacedReason = "small-catalog-index";
            intentCount = index.budget.intentCount;
          }
        }
        text += hintText;
        if (text.length >= block.length) {
          noteFallback("not-smaller");
          return block;
        }
        noteReplaced(replacedReason);
        baseRemovedChars += block.length - text.length;
        catalogNames.push(...skills.map((skill) => skill.name));
        fingerprints.push(directory.fingerprint);
        mergeBudget(budget, {
          requestedChars: config.catalogBudgetChars,
          usedChars: text.length,
          floorChars: text.length,
          intentCount,
          nameOnlyCount: 0,
          overBudgetChars: 0,
        });
        return text;
      });
    }
    return visitCatalogs(text, renderStable);
  };

  function renderStable(block: string): string {
    const floorChars = catalogFloors[catalogIndex] ?? 0;
    const result = renderStableSkillCatalog(block, {
      never: config.excludeSkills,
      intentMaxChars: config.intentMaxChars,
      budgetChars: floorChars + remainingIntentBudget,
    });
    if (result.skills.length === 0 && result.text === block) return block;
    if (result.text !== block) noteReplaced();

    catalogIndex += 1;
    remainingIntentBudget = Math.max(
      0,
      remainingIntentBudget - Math.max(0, result.budget.usedChars - floorChars),
    );
    baseRemovedChars += result.removedChars;
    catalogNames.push(...result.skills.map((skill) => skill.name));
    fingerprints.push(result.fingerprint);
    mergeBudget(budget, result.budget);

    for (const skill of result.skills) {
      if (catalogSkillNames.has(skill.name)) continue;
      catalogSkillNames.add(skill.name);
      catalogSkills.push(skill);
    }
    return result.text;
  }

  let next = mapSystemText(source, transform, true);

  budget.overBudgetChars = Math.max(
    budget.overBudgetChars,
    Math.max(0, budget.usedChars - config.catalogBudgetChars),
  );

  if (next === source || budget.catalogs === 0) {
    return {
      next: payload,
      removedChars: 0,
      baseRemovedChars: 0,
      addedPrefetchChars: 0,
      selected: [],
      catalogNames: uniqueInOrder(catalogNames),
      fingerprints: uniqueInOrder(fingerprints),
      budget,
      catalogOutcome,
    };
  }

  const base = next;
  let addedPrefetchChars = 0;
  let injectedSkills: string[] = [];
  const prefetchPlan = tagMetadata ? undefined : planSkillPrefetch(catalogSkills, extractRequestQuery(normalizeRequest(payload)), {
    profile: config.profile,
    usagePrior: config.usagePrior,
    always: uniqueInOrder([
      ...(config.profile?.critical ?? []),
      ...(config.alwaysSkills ?? []),
    ]),
    targetTopK: config.prefetchTarget,
    minTopK: config.prefetchMin,
    maxTopK: config.prefetchMax,
    fullRenderBudgetChars: config.prefetchBudgetChars,
    fuzzyCandidateLimit: config.fuzzyCandidateLimit,
  });
  const selectedSkills = prefetchPlan?.selected ?? [];
  if (prefetchPlan && selectedSkills.length > 0) {
    const appendix = renderSkillPrefetch(prefetchPlan);
    if (appendix) {
      const withPrefetch = appendToLatestHumanInput(
        next,
        appendix,
        PREFETCH_MARKER,
      ) as PayloadLike;
      if (withPrefetch !== next) {
        addedPrefetchChars = serializedTextDelta(next, withPrefetch);
        next = withPrefetch;
        injectedSkills = selectedSkills.map((skill) => skill.name);
      }
    }
  }

  let removedChars = -serializedTextDelta(payload, next);
  if (next !== base && !(removedChars > 0)) {
    // Drop an overlay that costs more than the base saves. The query must not change the stable base.
    next = base;
    addedPrefetchChars = 0;
    injectedSkills = [];
    removedChars = -serializedTextDelta(payload, next);
  }
  if (!Number.isFinite(removedChars) || !Number.isFinite(addedPrefetchChars) || removedChars <= 0) {
    return {
      next: payload,
      removedChars: 0,
      baseRemovedChars: 0,
      addedPrefetchChars: 0,
      selected: [],
      catalogNames: uniqueInOrder(catalogNames),
      fingerprints: uniqueInOrder(fingerprints),
      budget,
      // The whole payload was rejected as never-worse, so the request keeps the
      // native catalog even if one section was replaced during the pass.
      catalogOutcome: catalogOutcome.mode === "replaced"
        ? { mode: "native", reason: "not-smaller" }
        : catalogOutcome,
    };
  }

  return {
    next: next as T,
    removedChars,
    baseRemovedChars,
    addedPrefetchChars: Math.max(0, addedPrefetchChars),
    selected: injectedSkills,
    catalogNames: uniqueInOrder(catalogNames),
    fingerprints: uniqueInOrder(fingerprints),
    budget,
    catalogOutcome,
  };
}
