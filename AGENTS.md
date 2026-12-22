@C:\Users\novad\.codex\RTK.md

# AGENTS.md

Pi extension that reduces repeated request tokens through one AUTO discovery contract, dynamic tool activation, and recoverable tool-output reduction. TypeScript is loaded by Pi through jiti without a build step.

Runtime floor: Pi 1.11.0 and Node.js 22.19, matching Pi. Use current Pi APIs; do not add shims for older runtimes. Reading existing user profiles is a data-preservation requirement, not a promise of support for old Pi versions.

Development host packages and integration tests currently target Pi 1.11.0. Keep all three Pi development packages aligned and use the host's TypeBox version. Wildcard peers remain host-provided.

## Package distribution

- npm identity: `@aeondave/pi-skill-optimizer`. The command and configuration directory remain `skill-optimizer`; do not rename persisted user data with the package.
- Pi supplies `@earendil-works/pi-*` and `typebox`. Imported host packages belong in wildcard optional `peerDependencies`, never runtime `dependencies`; development copies are only for tests/typechecking. Wildcards follow Pi's loader contract, not a promise of support below the documented runtime floor.
- Preserve `pi-package`, the explicit `pi.extensions` entry and a public, versioned `pi.image` banner URL. Only add `pi.video` when a real optimizer demonstration exists, with a working media content type.
- Keep the npm file allowlist narrow: runtime source (including `src/prompts/init-profile.md`), the three reference docs, selected banner and public root docs. Never ship private corpora, drafts, banner alternatives or local configuration.
- Before publication, inspect `npm pack --dry-run` and verify the packed extension with Pi's real loader outside the checkout, without package-local host dependencies. Use an isolated `PI_CODING_AGENT_DIR`; `PI_AGENT_DIR` alone does not relocate Pi's install root. Confirm registry version, integrity and gitHead after publishing; gallery eligibility is not proof that its crawler has indexed the package.
- Set `PI_SKILL_OPTIMIZER_TEST_PACKAGE` to the absolute unpacked/installed package root and run `node --import tsx --test test/host-runtime.test.ts` to exercise the artifact with the same offline status/audit/search/verbatim-load checks as the source. This variable is test-only; do not set it for ordinary suite runs.

## Commands

```bash
npm install
npm run typecheck
npm test
npm run bench
npm run bench:ranking
npm run bench:perf
npm run bench:output
npm run bench:request
npm run smoke:blackbox -- <absolute-unpacked-package-root>
npm run corpus:build
npm run bench:real
npm run measure <capture.json>
pi -e ./src/index.ts
```

Remote corpus and provider runs are explicit and never part of `npm test`.

## Architecture

- `src/request.ts` - provider-neutral human-text extraction, tool-use history, and minimal-clone overlay insertion for Anthropic, OpenAI Chat and Responses, Gemini, and Mistral.
- `src/skills.ts` - stable TSV index, BM25F and exact ranking, bounded fuzzy recovery, reciprocal-rank fusion, diversity, budgets, and fingerprints.
- `src/skill-loader.ts` - exact skill, resource, and location resolution with canonical-path containment.
- `src/tools.ts` - dynamic tool catalog, schema-aware ranking, protected activation, and paginated search.
- `src/optimize.ts` - stable-base and latest-human overlay orchestration with identity preservation.
- `src/profile.ts` - normalization and scope handling for `critical`, `queries`, `clusters`, `negativeHints`, optional `activation`, and versioned semantic catalog cards.
- `src/catalog.ts` - the shared fixed tag vocabulary, host-bound card validation, bounded tag directory, and immutable paginated card browser.
- `src/activation.ts` - typed activity tags for specialist/workflow/behavioral support; no hardcoded skill identities or runtime model calls.
- `src/generate.ts` - UTF-8-weighted init batching, complete validation, and incomplete-batch retry.
- `src/init-worker.ts` - isolated init streaming, activity-only observation, authoritative final responses, and cancellation.
- `src/init-progress.ts` - live above-editor init widget, committed progress, bounded redraws, and timer disposal.
- `src/init-readiness.ts` - pure setup-state classification from scoped profile metadata and catalog hashes; manual profiles remain supported.
- `src/usage.ts` - bounded, decayed, deduplicated usage evidence.
- `src/history.ts` - monotonic exact deduplication with opaque recovery artifacts.
- `src/output.ts` - UTF-8-safe smart reduction, guarded verbatim extraction, lossless columnar JSON, protected evidence, and per-result RTK ownership.
- `src/output-pipeline.ts` - output strategy orchestration, extraction validation, complete-result savings, and archive-before-return contract.
- `src/model-call.ts` - shared abort boundary for model calls, including providers that do not settle after cancellation.
- `src/stats.ts` - savings and authoritative provider telemetry v3.
- `src/persistence.ts` - atomic replacement, lock-serialized additive deltas, and content-addressed output archives.
- `scripts/lib/corpus.ts` - HMAC identifiers, irreversible sanitization, private corpus schema, and evidence labels.
- `scripts/lib/evaluation.ts` - paired discovery, tool, output, cache, token, cost, and safety metrics.
- `src/config.ts` - AUTO defaults, project/global normalization, provider scope, and boolean bypass.
- `src/index.ts` - Pi hooks, state, activation, `skill_search`, `optimizer_tool_search`, `retrieve_output`, diagnostics, and commands.
- `scripts/bench.ts` - deterministic AUTO invariants.
- `scripts/output-bench.ts` - output, evidence, columnar, and RTK benchmark.
- `scripts/build-real-corpus.ts` and `scripts/evaluate-real-corpus.ts` - explicit private real-provider workflow.
- `scripts/measure.ts` - serialized-size measurement.

## AUTO invariants

- AUTO is the only public discovery strategy. The only global bypass is boolean `PI_SKILL_OPTIMIZER_DISABLE`; there is no `disable` config key.
- Without valid semantic catalog metadata, the base is query-independent `<skill_index format="tsv" columns="name,intent">` with marker `<!--skill-optimizer:auto:v2-->`; this compatibility path keeps every eligible name and yields intent first at the all-name floor.
- Init v6 may add `profile.catalog` with one host-source-bound card per skill and tags from the shared fixed 38-tag vocabulary. `discipline` covers execution habits such as evidence-preserving reading, persistence, verification and safe judgment; `other` honestly marks topics outside the vocabulary for inspection rather than forcing a nearby tag. With current v1 catalog metadata, replace the per-skill TSV with a bounded category directory and counts; names are discovered by the main model through `skill_search`, not all emitted into the prompt. Missing or stale cards use a current-description summary and the `unclassified` tag.
- The tag directory is capped at `min(4,000, catalogBudgetChars)` characters per catalog. Its counts and card metadata affect stable bytes. If the complete directory cannot fit, preserve the native Pi catalog. Exception: when the complete all-name index fits within the rendered directory's own character count, keep that all-name index (no overlay); hiding names must save bytes.
- Only in the compatible no-card mode does AUTO add its lexical prefetch overlay. In catalog mode, `critical` and configured `alwaysSkills` names, plus at most eight session-frozen recently-used names, are stable metadata hints, not automatic skill selection or full-definition prefetch. No per-language query keys, embeddings, or hidden per-turn model calls.
- The stable base remains byte-identical within a session when the eligible catalog, profile, and configuration are unchanged; the recently-used hint is captured once at session start. On directory overflow the hint is dropped first, never the directory.
- Score full source text. Limit only rendered base, overlay, or search responses.
- Exact names and profile phrases match whole normalized token sequences, never character substrings (`git` is not an exact match for `digital`). Cache catalog-derived features, not mutable caller objects or query-specific scores.
- Prefetch is separate from the base and appends only selected skill names and descriptions (catalog metadata, not full `SKILL.md` instructions) to the latest genuine human block.
- A nonempty host `systemPromptOptions.sections.skills` is opaque ownership by another extension: skip only skill catalog rewriting/prefetch in both request passes, retain metadata/resolver and tool grants, and report the `custom` outcome. Observe the shared section after all start handlers so extension order cannot change this policy.
- Plan catalog substitution and any prefetch in `context_with_system` while Pi retains human/custom provenance. Among named sections, transform only `skills`. Preserve the native model switch patch, project instructions, `codemode`, and `mcp_servers`. An explicit forced prompt is projected after the context hook. Prepare only its unique matching skills section, omit user prefetch and apply that exact replacement at `before_provider_request`, accounting once upon a verified match. Ordinary structured requests skip the provider pass.
- Never derive intent from tool or function results, assistant text, injected context, or image metadata.
- Overlay insertion is idempotent, minimally clones the modified provider branch, and preserves identity without a target.
- Empty input must not manufacture a ranking signal.
- `skill_search` cursors bind to query, catalog fingerprint, and ranked name order; rank-changing usage/profile updates invalidate pagination. Tag browsing supports `any`/`all`; with tags, the query orders the complete tag-filtered bucket (listed matches first, remaining bucket members in canonical order). Off-bucket description matches are an explicit lexical rescue: at most three, only those inside the ranker's overall top three, are merged into the listed head at their rank position and marked `rescue`; every other one follows the complete bucket as the rescue tail — so lexical mismatch never vetoes a bucket member and a mistagged card remains findable by its own description text. Facets describe the bucket only and appear on the first page only; `total` counts bucket plus rescue. Query without tags retains pure lexical filtering/ranking and abstains with no signal. Each complete JSON page is at most 3,000 characters (not bytes), and can contain fewer than the requested page size. A first page may add `rest`, the complete list of remaining candidate names, only when it fits the same cap with at least three full cards.
- Exact load accepts only a registered name. Resource and location actions stay inside the canonical skill root.
- The profile preserves `critical`, `queries`, `clusters`, and `negativeHints`, plus optional name-owned `activation` and v1 `catalog` metadata. Older profiles remain readable; init version 6 regenerates cards only on explicit init, and failed migration preserves existing fields for unchanged skill sources.
- In the no-card compatibility router, `critical` is universal discipline; `behavioral` alone is not always-on. Only a selected, positively matched specialist can seed at most one activity-matched support slot, inside ordinary count/character budgets. No recursion, no excluded or negative-hint matches, no displacement of an explicit exact choice. This contextual overlay is not used in catalog mode.
- In the compatibility router, `clusters` are substitutes, not complements. Contextual candidates expose their reason and do not invent lexical scores. Init-generated queries, activation tasks, summaries, and catalog tags are hints—not independently verified relevance labels or benchmark truth.
- The v6 directory leaves tag selection to the main model and does not add a language router. Optional explicit free-text search still uses the existing local BM25F ranker over source descriptions. A persona or host policy that withholds `skill_search` keeps the native Pi skill catalog; the optimizer never force-grants its resolver.
- Init hints are optional, UI-only and never trigger provider calls. Classify from actual profile metadata/catalog ownership, not activation-tag counts. Persist only dedupe metadata in session entries, keyed by profile scope/state/init version; keep readiness visible in the status command and avoid file reads in provider/tool hot hooks.

## Dynamic tool invariants

- Keep core, configured, already used, and bounded predicted tools active.
- Preserve the host grant for `optimizer_tool_search` and leave Pi's `tool_search`, active MCP tools and pending MCP namespaces under host control. `optimizer_tool_search` is model-only. Inactive `mcp__` tools are discoverable through Pi's native tools, which own schema declarability and server readiness.
- Skip proactive pruning when codemode is active to preserve the current callable direct tools. Restore optimizer deferrals only within the observed baseline when its resolver is absent.
- Search is paginated and activates bounded results through Pi's runtime API.
- Never withdraw a tool the model has already seen. Pi records a withdrawal in the transcript and honors it on resume, where no search can offer the tool again. Defer only tools this branch never declared, and never one named in `defaultTools`: Pi does not restore an opt-in tool on resume. `session_tree` rebuilds this state from the new branch.
- Leave every tool active in a delegated Persona worker (`PI_PERSONA_LEG=1`, read when the extension loads). Its saved contract includes the active tools. Persona and Mind control tools are always protected.
- Bound schema indexing work so recursive or large schemas cannot dominate processing.
- Empty or unrelated input preserves protected tools.
- Replan at each `before_agent_start`, not every provider/tool event. Retain declared and explicitly searched tools within the current baseline; distinguish the optimizer's own selection from an external active-set change and honor that new baseline. Never restore tools removed by a persona restriction. Schema routing is not a replacement for host authorization.
- Refresh config at session/agent start and explicit commands; hot hooks reuse it without reloading profile/usage or losing pending deltas. The environment bypass stays immediate.
- Optimizer resolver validation and lookup failures throw through Pi's tool error path.

## Output and history invariants

- Reducers fail open and use real UTF-8 bytes.
- Nested results with Pi's explicit `parentToolCallId` are programmatic data: never rewrite them or count output savings for them.
- Preserve `structuredContent` when rewriting top-level text. Respect recovery for Pi-native truncated results.
- Emit output or history recovery handles only while Pi exposes model-only `retrieve_output`. Archive the complete original before returning reduced output.
- Recovery text contains an opaque content identifier, never an archive path.
- `retrieve_output` verifies content identity and supports bounded lines.
- Preserve source LF/CRLF/CR terminators in recovered pages; beyond EOF returns empty. Resolver results must not be reduced again.
- Reject malformed UTF-16 before hashing/archiving/deduplicating; UTF-8 encoding can collapse different lone surrogates to identical replacement bytes.
- Preserve protected evidence in every path.
- Extraction accepts only an ordered verbatim subsequence with material savings; rejection falls back through smart processing to the original.
- Columnar JSON requires homogeneous rows, exact round trip, and a smaller complete representation.
- RTK ownership is per result. Skip only shell output RTK already handled; read, web, MCP, and other eligible results remain available.
- History keeps the first large successful result and changes only later exact copies with recoverable artifacts.
- Admit history artifacts within the session's 128-handle capacity; do not emit a handle and then evict an earlier visible one. New duplicates fail open when full.
- Apply history deduplication in `context_with_system` so model and tool patches stay in place. Never deduplicate errors, protected evidence, images, mixed media, or small results.
- A second pass cannot be larger or more destructive.

## Persistence and telemetry invariants

- Persistent updates use atomic replacement.
- Shared usage and statistics use a process lock and additive read-modify-write deltas.
- Init checkpoints use revisions returned by their own committed writes, never a post-unlock reread that could adopt a concurrent writer's revision.
- Publish only complete, synced owner records atomically. Recover a lock only when its local owner is provably dead (`ESRCH`), under an exclusive claim that re-reads it; never by age. On Linux the owner includes its PID namespace. A pre-3.4 lock names no host and must also be an hour old. Live, foreign-host and unreadable owners fail closed with exact manual-recovery guidance.
- Session start and shutdown remove expired archives, orphan expiry records and staging files of dead processes. Match only names this code generates, at least an hour old. A fresh archive is checked without taking its lock.
- Archives are immutable, content-addressed, SHA-256 verified, and TTL-cleaned.
- Archive expiry is per-content metadata under the archive lock; readers/cleaners cannot impose their own shorter TTL. Re-saves only extend expiry; missing legacy metadata uses seven days, while malformed metadata fails closed without deletion.
- Telemetry v3 is `requests`, `input`, `output`, `cacheRead`, `cacheWrite`, and `totalCost`.
- Cache reads and writes come only from provider usage. Stable bytes do not prove a cache hit.
- Keep characters and bytes separate from provider tokens and cost.
- Usage evidence comes from each message once, at Pi's `message_end`, never from replayed history. It is bounded and decays; pruning protects current explicit evidence and configured skills.

## Privacy invariants

- Normal hooks never collect a benchmark corpus.
- Corpus creation and remote evaluation require explicit commands.
- Never send an unsanitized session or catalog remotely.
- Use keyed irreversible identifiers and remove secrets, identities, hostnames, and absolute paths.
- Generated profile queries and semantic catalog tags are hints, not labels or quality proof.
- Never commit `.pi/skill-optimizer/benchmark/`.

## Testing

- Request changes require Anthropic, OpenAI Chat and Responses, Gemini, and Mistral human/tool-result cases.
- Ranking, base, overlay, loader, or dynamic-tool changes require focused tests and `npm run bench`.
- Loader location assertions use canonical paths (`realpathSync.native`), not lexical `resolve`: macOS temporary paths may alias `/private/var`, and Windows temporary paths may use short names. Keep positive directory-alias and negative symlink-escape coverage.
- Output or history changes require focused tests and `npm run bench:output`.
- Other pure modules require their corresponding suites.
- Hook or config changes require `npm run typecheck`, then `pi -e ./src/index.ts` with status, audit, and search/load smoke paths.
- Release candidates require `smoke:blackbox` against the unpacked npm tarball with the pinned Pi host. Its default expected version follows the development manifest. Set `PI_CLI` to qualify an independently installed copy. The fixture model is local and needs no provider key.
- Run focused tests after edits, then all local gates before a completion claim.
- Never invoke `corpus:build` or `bench:real` implicitly.

## References

- [Pi skills](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/skills.md)
- [Pi extensions](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/extensions.md)
- [OpenAI tool search](https://developers.openai.com/api/docs/guides/tools-tool-search)
- [Anthropic tool search](https://platform.claude.com/docs/en/agents-and-tools/tool-use/tool-search-tool)
- [MCP tools](https://modelcontextprotocol.io/specification/2025-06-18/server/tools)
- [MCP resources](https://modelcontextprotocol.io/specification/2025-06-18/server/resources)
- [OpenAI Codex skills](https://developers.openai.com/codex/skills)
