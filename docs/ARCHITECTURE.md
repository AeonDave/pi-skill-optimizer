# How AUTO works

[Back to the README](../README.md)

## Runtime flow and ownership

The extension is a local pipeline with a single Pi integration entry point. It
does not introduce a second agent runtime. `index.ts` owns session state, hooks,
tool registration and side effects; the modules below own the decisions those
hooks execute.

| Boundary | Responsibility | Contract |
| --- | --- | --- |
| Skills | `skill-loader.ts`, `catalog.ts`, `skills.ts` | Exact source resolution, immutable browsable cards, and one local lexical ranker. Search metadata never substitutes for loaded instructions. |
| Requests | `request.ts`, `optimize.ts` | Pi transcript roles determine prefetch. The provider hook applies a prepared substitution only when Pi projects a forced system prompt. |
| Tools | `tools.ts` | Bounded schema evidence, ranking and activation plans. The integration layer owns the host's permitted baseline. |
| Results | `output.ts`, `output-pipeline.ts`, `history.ts` | Reduction algorithms, one strategy/validation/archive sequence, and exact duplicate handling. Originals remain recoverable before a reduced result is returned. |
| Setup | `profile.ts`, `generate.ts`, `init-profile.ts`, `init-worker.ts`, `init-progress.ts` | Profile rules, bounded generation, scoped checkpoints, provider activity and disposable UI. Each accepted checkpoint advances committed coverage. |
| Shared effects | `model-call.ts`, `persistence.ts`, `stats.ts` | Cancellation, atomic writes with committed revision receipts, and normalized telemetry. Hooks retain ownership of when effects enter session state. |

Host skill metadata is captured in `agent_start`, after every
`before_agent_start` handler has finished editing the run's options. Search,
exact loading and request rewriting therefore use the same final skill set.
The immutable browser can reuse cards for identical ordered names and descriptions,
profile snapshot and exclusions. File grants are rebuilt every turn. Native XML rows
are parsed in the bounded catalog cache, but ownership is checked against the current
registry on every request, before exclusions. Only a successful substitution removes
Pi's exact adjacent file-loading preamble.
Custom preloaded instructions remain opaque. Config refresh occurs at session
and agent start and explicit commands; profiles and usage are session snapshots,
refreshed by explicit commands and after init. Provider and tool hot hooks do not
reread those files. When workspace trust changes, an old project registry can
no longer serve loads. Init, audit and the next registry exclude project skills
in an untrusted workspace. Explicit searches see new usage evidence immediately.
Automatic prefetch freezes the usage prior for the turn so loading a skill
cannot change the prefix of the next request in that turn.

This keeps shared rules in their domain modules without a generic utility layer
or an interface for every function. Initialization remains one checkpointed use
case; tool planning remains distinct from host authorization. Structural changes
must preserve these ownership boundaries and the observable request, recovery
and cancellation contracts.

## Stable skill base and semantic catalog mode

Without version-1 semantic catalog metadata, AUTO keeps the compatible, query-independent TSV index in the stable prompt prefix:

```xml
<available_skills>
<!--skill-optimizer:auto:v2-->
<skill_resolver>For each need, load relevant names via skill_search.</skill_resolver>
<skill_index format="tsv" columns="name,intent">
skill-name\tShort routing intent
</skill_index>
</available_skills>
```

The TSV index contains no filesystem paths and keeps every eligible name visible. With the same catalog, profile, and configuration, its bytes remain unchanged across requests. `catalogBudgetChars` is the request-global soft budget shared by compact indexes; intents yield first, but their all-name floor may exceed it. Existing profiles without current catalog metadata, including v5 profiles, remain on this path until the user explicitly runs `/skill-optimizer init`.

Init version 6 adds an optional `profile.catalog` with a versioned, fixed 38-tag vocabulary and one LLM-generated card per skill. `discipline` covers evidence-preserving reading, persistence, verification, safe judgment and related execution habits; `other` is an honest inspection bucket for topics not represented by the taxonomy, distinct from the host's `unclassified` fallback for missing or stale cards. When current catalog metadata exists, the stable block becomes a compact, query-independent tag directory with category descriptions and counts, not a per-skill name list. Only tags with a non-zero count are rendered, plus the `unclassified` row when it is populated; the header still reports `total` and `unclassified`, so an empty vocabulary row no longer costs prompt bytes. A malformed skill source (unusable name, non-string description, or ill-formed UTF-16) is quarantined with a recorded per-source reason (surfaced through diagnostics data, not the prompt) instead of throwing: it is skipped from the browsable catalog, and a block holding such a source keeps native discovery rather than silently losing that skill. The complete directory and any explicit `critical`/`alwaysSkills` name hints must fit within `min(4,000, catalogBudgetChars)` characters per catalog; if they do not fit, AUTO preserves Pi's original skill catalog. A changed card or catalog count can change the stable bytes; stability is conditional on unchanged catalog, profile and configuration.

In this mode the main model interprets the current task, chooses category tags, and can browse cards through `skill_search` with `match: "any"` or `"all"`. Each complete JSON browse response is bounded to 3,000 **characters** (not UTF-8 bytes), so a page can contain fewer than the requested page size; cursors continue the browse. The wire record is compact: `total`, `items` of `{name, summary, tags}`, and `usedChars`, with no catalog `version` or `fingerprint` (the cursor binds both). `facets` ship with the first page only, and `nextCursor` is a short `{o,s}` token whose signature covers version, catalog fingerprint, filter hash and offset. Tag and empty browses page at the 50-card cap while query-only lexical search defaults to at most 10. A text query can narrow the default first page to the supported prefix; cursors retain the full order. A browse page may carry `rest`, the name of every candidate not shown, when that complete list fits the same cap beside at least three full cards, so a typical bucket (up to 73 cards) completes in one response. A card is a distinguishing sentence of at most 200 characters, one to three canonical tags, and a host-computed source hash. Missing or stale cards remain searchable as `unclassified` using a summary derived from the current source description. With tags, an optional text `query` orders the complete tag-filtered bucket (matched bucket cards in ranker order, then the rest of the bucket canonically) and may then append description-matching cards from outside it as an explicit lexical rescue, so a tag choice never hides a card the source text clearly matches. A supported outsider within the ranker's top-three prefix is promoted into that head at its rank position marked `rescue: true`, at most three are promoted, and every later outsider stays behind the complete bucket; the bucket keeps its priority and membership, facets stay bucket-only, and cursors still page the complete result. Without tags, `query` retains its local BM25F lexical filtering/ranking over source descriptions. Catalog pagination performs no text matching of its own: the caller-supplied `orderedNames` is the single lexical source, and a query whose supplied ordering holds no eligible card yields `total: 0` rather than an invented ranking. The model-selected tag directory is not a new language-specific router.

Catalog mode does not automatically select or prefetch a skill. `critical` and configured `alwaysSkills` names appear as stable metadata hints, not as loaded instructions, forced tool activations or overlays. The model must choose to browse and then explicitly load a relevant exact name. The optimizer makes no per-language query keys, embedding calls, or hidden per-turn model calls: discovery decisions occur in the existing Pi turn, while tag filtering and BM25F search run locally. Init is explicit model work.

The catalog directory requires current semantic catalog metadata and a skill resolver the model can reach. Pi may hide `skill_search` from direct declarations and expose it through `codemode`. AUTO keeps discovery available through either route. When the host withholds both, Pi keeps its native skill catalog. The smaller topic directory can add a browse request, and the model still chooses which skills to load.

### Honest status contract

A nonempty host `systemPromptOptions.sections.skills` explicitly gives another extension ownership of the skills section, for example to preload selected worker instructions. AUTO preserves it opaquely in both request passes: catalog-shaped examples inside the instructions are not rewritten, and no discovery prefetch is added. The shared host options are read after all start handlers, independent of extension registration order and whether a handler mutates or replaces the sections object. Host skill metadata stays indexed for explicit `skill_search` loading when granted; this policy grants no tools and leaves tool/output optimization active. It requires no user setting or protocol marker. The actual catalog outcome is `custom`, displayed as `custom section kept` in status and `catalog custom` in the session status line.

The `last catalog` field in `/skill-optimizer status` reports the latest request's outcome. A successful substitution reports `replaced`, with `small-catalog-index` when the all-name index fits inside the tag directory. A preserved native catalog reports the guard responsible, such as `resolver-unavailable`, `registry-mismatch`, `directory-overflow`, or `not-smaller`. For a forced prompt, the status reports `forced-projection-unconfirmed` until the provider hook observes the exact source section and substitutes the prepared bytes. Replaying the same payload cannot increase the recorded savings.

## Explicit initialization and recovery

Status and init share a change plan against Pi's trusted, model-invocable skills.
Only these explicit commands check registered file metadata for stale discovery;
they never scan additional roots. A filtered catalog is indistinguishable from
deletion, so removing stored hashes or cards requires TUI confirmation or
explicit `init --prune` before any writes or generation. `init --keep` updates visible skills without removing hidden owners. Empty catalogs stop.
For global retirements only, compare the pre-confirmation usage entries with
the latest locked file after the first profile checkpoint. Keep pending or
concurrently changed entries and never sweep usage just because a name is absent.

`/skill-optimizer init` uses the selected Pi model to generate profile metadata.
The initial groups contain at most 20 skills and 32 KiB of serialized skill-input
JSON. Complete descriptions are preserved, including a single oversized skill.
Each group gets up to two attempts; content-validation failures supply bounded
feedback on retry and can then divide into smaller groups. All subdivisions share
at most eight additional calls per original group. Provider failures do not cause
division, and terminal errors or cancellation stop the run.

Only a fully validated group is checkpointed. Missing or invalid coverage, owners,
summaries or tags reject the whole response rather than saving a partial card set.
A partial profile can already use catalog mode: accepted cards retain their tags,
while every missing or stale owner remains browsable under `unclassified`.
Known unchanged source identities and v5 routing fields survive failed schema
migration attempts. Missing or stale cards still mark those owners incomplete
and eligible for retry. New or changed sources do not advance their hashes until
accepted, and source changes invalidate their stale hints. An explicit rerun
repairs the remaining owners.
Validation establishes schema and source ownership, not semantic relevance.

Each atomic profile write returns the revision of the exact bytes it committed.
The next checkpoint compares against that receipt, not a fresh read after releasing
the lock. An intervening writer therefore causes a conflict instead of becoming
the baseline for overwriting that writer's changes. Scope writes are individually
atomic. On a replacement error, previously written scopes are restored under the
same locks if the committed bytes still match. Rollback failure is reported;
the pair is not a crash-atomic filesystem transaction.

The model request streams through Pi's configured model registry. An independent
widget above the editor shows committed progress and catalog coverage, current
batch, retries, elapsed time and stream phase. The worker forwards only event
kinds. Activity does not advance the saved percentage. A one-second
heartbeat keeps a silent request visible without redrawing on every chunk.
`/skill-optimizer cancel` retains completed checkpoints. Operation cancellation,
session replacement and shutdown guard against late writes or stale UI updates.
Every exit clears the progress widget and heartbeat. A successful TUI command
shows a separate three-second confirmation in the same slot. Starting another
init or leaving the session cancels the pending dismissal. See the
[initialization reference](CONFIGURATION.md#routing-profile-initialization).

## Request-specific prefetch

AUTO extracts intent only from genuine human text in Anthropic, OpenAI Chat and Responses, Gemini, Mistral, and Pi's structured `pi-messages` request shapes. A catalog may live in a system or developer block, but neither is treated as human intent. Assistant text, tool or function results, injected context, image metadata, and empty input cannot create a ranking signal.

Pi supplies the transcript and its incremental prompt patches to `context_with_system`. AUTO can replace the native `skills` section. Project instructions, `codemode`, `mcp_servers` and the model identity section retain their own bytes, including any catalog examples they contain. Pi owns model-switch patches. An unchanged catalog retains its stable base across turns and model changes. Native `custom`, `bashExecution`, `branchSummary`, `compactionSummary` and `toolResult` entries preserve their provenance. Only a `before_agent_start` with `messageType: "user"` updates the last human prompt used for output extraction and tool routing.

If another extension explicitly returns `systemPrompt`, Pi projects that text after `context_with_system`. AUTO prepares only the stable substitution. A forced request omits the prefetch overlay because Pi can discard the projection after user messages have been prepared. The `before_provider_request` hook rechecks workspace trust and resolver ownership and replaces a unique occurrence of the native section across provider system fields. Ordinary structured requests skip this second pass. Request-local transformations leave the persisted transcript intact.

Without cards, the [local ranker](RANKING.md) scores full source descriptions,
then appends a bounded set of skill names and descriptions to the latest human
block. That overlay is separate from the stable prefix and omitted when there
is no valid target. Replaying a request excludes the generated suffix from both
ranking and usage. Current catalog mode has no automatic lexical overlay.
The bounded analysis cache stores BM25F contributions by term and skill.
Catalog and profile query fingerprints determine when to rebuild them.
Savings accounting compares changed JSON strings and skips unchanged message
objects. A shape change keeps the original request.

The resolver labels prefetch as discovery metadata, not loaded instructions or usage evidence.
Diagnostics count only overlays actually inserted. Usage follows explicit human mentions and skill
activations; the `skill_search` executor records its own loads/resources, so transcript scanning
does not count those calls twice. Catalog selections and assistant acknowledgments are not usage.

In the compatible no-card path, optional init-generated activation tags distinguish specialists, workflow methods
and behavioral discipline. An admitted specialist can bring one activity-matched
supporting skill into the ordinary prefetch budget; this does not recursively
expand dependencies or treat a behavioral tag as universal. See
[contextual routing](RANKING.md#contextual-and-behavioral-skills).
These legacy activation hints do not auto-select skills in semantic catalog mode.

## Dynamic tools

AUTO keeps protected and predicted tools active and defers other tools in its current selection to `optimizer_tool_search`. The model-only resolver ranks the catalog, pages results, and adds matching tools to Pi's active set. Core, configured, and previously declared tools stay active: Pi records a withdrawn declaration in the session and would not offer that tool again after a resume. AUTO therefore defers only tools the current branch has never shown to the model, and none that you enabled in `defaultTools`. A direct call to a deferred tool names the search that loads it. Delegated Persona workers keep all their tools, which are part of their saved contract. Weak or absent routing evidence keeps the permitted baseline. When codemode is active, AUTO skips proactive deferral to preserve the direct tools callable from scripts. If Pi withholds the optimizer resolver's model declaration, AUTO restores its own deferrals within the current host selection.

Tool owners supply the routing descriptions and parameter contracts. `npm run measure` attributes
bytes to those declarations in a captured provider request.

Schema routing inspects at most 96 object nodes, four nesting levels, 256 collection
entries shared by arrays and properties, and 2,048 characters of evidence per tool.
Scalar text is clipped before normalization; empty or invalid array entries still
consume the work budget. A property collection wider than the remaining entry
budget contributes no property evidence, avoiding a large sort or value traversal;
tool names, descriptions and other bounded schema fields remain searchable.
Enumerating the object's own keys still costs O(number of keys) in JavaScript.
Property collections within budget keep their canonical key order.

Selection is recalculated before each agent run. Declared tools and explicit search activations stay active within the current baseline. The optimizer observes Pi's active set, including changes made by later run-start handlers. An external removal establishes a new baseline and stops discovery of previously inactive extension tools. If only registered MCP tools disappeared because Pi hid them or made them indirect, retire just those tools. Additive Pi activations are retained, including opt-in tools enabled between session start and the first prompt. An identical loadout does not trigger a system prompt rebuild. An unchanged active set contains no evidence of a separate permission change. Host exclusions and call-time permission checks remain authoritative.

Optimizer search can also reach extension tools registered with `deferred` or `codemode` exposure before an external narrowing. Native MCP tools stay under Pi's discovery and schema policy. The optimizer preserves active MCP tools and Pi's `tool_search`. Pi's native search can declare eligible deferred MCP tools, while codemode can find and call MCP schemas that Pi keeps out of provider declarations. Pi lists connecting MCP namespaces in the `codemode` section when available. Codemode waits when a script addresses a pending namespace. Optimizer search works without waiting for those connections.

See Pi's [extension and dynamic-tool API](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/extensions.md).

## Recoverable output

The default `smart` reducer is deterministic and UTF-8 byte-aware. It preserves protected evidence and accepts a reduction only when the complete returned representation clears both configured saving thresholds. Size and line settings trigger reduction; they are not hard output caps. Protected evidence may make the returned result exceed them.

Homogeneous JSON object arrays may use a lossless columnar form after an exact internal round trip. Its `$recovery` field keeps the receipt inside the JSON object. With `outputMode: "extract"` and an explicit `outputModel`, sufficiently large text may first use model-assisted extraction. Extracted content must be an ordered verbatim subsequence, retain protected evidence, and provide material savings. Rejection falls back to smart reduction, then to the original.

Before AUTO returns any reduced result, it stores the complete original in a local, immutable, content-addressed archive. Provider-visible recovery text contains only an opaque identifier. The model-only `retrieve_output` tool verifies and resolves that identifier with bounded line access. When Pi hides or removes that declaration, new output and history remain verbatim.

Savings include the recovery label and are checked before an archive write. Resolver results and Pi-native truncated results with their own continuation or full-output path stay verbatim. When AUTO reduces a top-level result's text, it preserves Pi's `structuredContent`. Optimizer tools throw validation and lookup errors through Pi's tool error path.

Nested `tool_result` events identified by Pi's `parentToolCallId` keep their exact content and contribute zero output-reduction savings. Codemode scripts can parse the results directly.

The output hook delegates strategy selection, validation, complete-result savings
and archive acceptance to `output-pipeline.ts`. Model extraction and init share
`model-call.ts`: cancellation releases the caller even if a provider never settles.
The provider receives the same signal. Output work captures the originating
request and session lifetime, checks cancellation before archiving, and commits
session telemetry only after the complete result is ready. Session replacement
and shutdown cancel pending work; late responses cannot alter the new session.

Columnar conversion conservatively leaves unsafe integers, non-finite numbers,
negative zero and noncanonical numeric spellings untouched. Parsing twice is not
a losslessness oracle when both parses can round the same value. Invalid Unicode
strings also fail open. Exact recovery retains the source's original line endings;
it does not normalize Windows output to LF.

History deduplication keeps the first large successful result intact and replaces only later exact copies. The Pi hook retains multi-block results because a text page cannot reproduce block boundaries. Errors, nested results, images, mixed media, small results, text blocks with extra metadata, and protected evidence are never deduplicated. A request-local index compares exact text first; only duplicates need a recovery digest. A recovery reference must be strictly smaller than the original even when the configured eligibility threshold is zero.

The extension edits those results in Pi's `context_with_system` transcript. A model change or tool declaration between the original and the duplicate stays at its original position. This also preserves the preceding messages that a provider can reuse from its prompt cache.

History admits at most 128 distinct recovery artifacts per session. Existing
handles remain valid; once capacity is reached, new duplicate payloads stay
unchanged instead of producing references that would immediately be evicted.

## Scale and limits

AUTO reduces metadata in the tested catalogs, but does not guarantee model discovery.

- The compatible no-card path keeps every eligible skill name in its stable TSV index; that base grows linearly with names and their rendered intent. Current semantic catalog mode deliberately replaces the per-skill name list with a fixed-size directory and paginated local browsing, so name-level visibility depends on the model choosing to use the resolver.
- Synthetic transport tests exercise up to 10,000 cards, but do not qualify model discovery quality, provider cost, or extreme-catalog latency. A 100,000-skill catalog remains outside the demonstrated runtime scale.
- Catalog mode is not server-side search: it prepares and filters the registered local catalog. Larger catalogs may need a separately designed sharded or remote index, with its own privacy and relevance qualification.
- Arbitrarily large system prompts are not automatically reduced. AUTO transforms recognized skill catalogs, manages tool definitions, and processes eligible tool results; it does not summarize unrelated policy, instructions, or conversation content.
- Provider tokenization, caching, and pricing remain provider-controlled. Stable bytes improve cacheability but do not prove a cache hit or guarantee a specific bill.
- Very small catalogs or outputs may remain unchanged when framing overhead would eliminate the saving.
