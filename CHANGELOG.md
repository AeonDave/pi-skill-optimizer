# Changelog

All notable changes are documented here.

## 3.5.0 - 2026-12-26

- Target Pi 1.12.0 and remove the temporary semver override. When a verified catalog replacement succeeds, remove Pi's adjacent instructions to load files by paths that are no longer in the prompt.
- Preserve explicit tool activations across the first prompt and resume. Dropping an MCP tool no longer hides unrelated local tools. Keep supervisor commands available and avoid rebuilding an unchanged tool list.
- Preserve direct match priority during cluster diversification. Do not spend a first-page slot on an unrelated topic card just because a strong result moved to a later page.
- Reuse catalog metadata and usage matchers, defer statistics writes off the first provider dispatch, and keep a valid profile usable when usage history is unreadable.
- Avoid serializing and hashing every unique single-block history result. Preserve nested programmatic results and multi-block history. Treat literal RTK sections in files as ordinary data.

## 3.4.0 - 2026-12-22

- Target Pi 1.11.0.
- Keep every tool the model has already seen. A tool withdrawn after its first use in a session could not be found again once that session was resumed. Only tools never shown are deferred now, which also changes the tool list less often. Tools enabled in `defaultTools` are never deferred, and moving to another branch follows that branch's tools. Calling a deferred tool directly names the search that loads it.
- Recover a lock left by a killed Pi. It stopped usage and statistics from being saved, without a notice, and paused every open Pi for a quarter of a second at each attempt. Status now reports statistics that cannot be saved.
- Remove expiry records and temporary files left by killed processes. Session start no longer takes a lock for every saved output.
- Say where to continue when `retrieve_output` stops at its line limit.
- Keep errors printed in colour, and Pi's own "more lines" notice, when shortening output.
- Without init, keep the skill index stable across requests in small libraries. It could switch back to the full catalog depending on the question.
- Never defer Persona and Mind control tools, or any tool of a delegated worker. Find protected tools that are not active yet.
- Count a skill named in a `/skill:` turn, not the skills its instructions mention. Reopening, navigating or compacting a session no longer counts old mentions again, and a full history keeps the skill just used.
- Expand a leading `~` in `PI_CODING_AGENT_DIR`, as Pi does.

## 3.3.0 - 2026-12-20

- Give distinctive source terms more weight on long requests. Preserve explicit name lookup and let the model judge the alternatives when text evidence is weak.
- Use `/skill-optimizer init --keep` to refresh a filtered session without deleting hidden skills. Keep project hints local, preserve shadowed global cards, migrate only affected owners and restore earlier scope writes on a later replacement error.
- Page large `retrieve_output` results at 32 KiB of original text. Continue within the same line range with the returned `startChar` offset.
- Stop filling automatic skill suggestions with weak or redundant matches. Focus the first search page on supported results and keep alternatives available by cursor, including across languages.
- Preview init changes in status and show added, updated and removed counts on success. Warn when loaded files have disappeared or changed since session start; run `/reload` before init.
- Ask before pruning saved metadata for missing skills. RPC and headless runs with removals now require `/skill-optimizer init --prune`. Removal-only runs no longer require a model.
- Show usage outside the loaded catalog separately. Confirmed global removals also clear matching usage records without sweeping unrelated project history.

## 3.2.6 - 2026-12-12

- Keep init progress to two lines above the editor. A single success message clears after three seconds. Failed, incomplete and cancelled runs clear the widget and leave one notification.

## 3.2.5 - 2026-12-12

- Target Pi 1.10.0. Qualify skill discovery and tool activation on that host, including optimizer search while an MCP namespace is connecting and codemode calls once its tools arrive.
- Shorten the optional init prompt and topic directory. Ask the current model to choose topics by meaning across languages and keep distinguishing conditions in summaries. The compact index still works without init.
- Keep contextual suggestions out of direct topic search matches. Report only populated topics when a search uses an unknown tag.
- Keep the timeout for a contended file lock bounded across system clock changes.
- Preserve exact skill and tool identifiers, including numbers and single letters. Searching for an active tool no longer activates a similarly named one.
- Rank longer tasks by the combined evidence in the description and name. Cache lexical scores by term, skip unchanged history when counting savings and avoid constructing oversized lists for catalog pages.
- Keep suggestions stable within a turn and exclude them from usage on replay. Recheck workspace trust before serving project skills and omit speculative suggestions on forced prompts.
- Keep columnar results valid JSON, preserve diagnostics and respect recovery already provided by Pi or RTK. Reject malformed UTF-8 in loaded resources and saved output.

## 3.2.4 - 2026-12-11

- Target Pi 1.9.1 and its Node.js 22.19 minimum. Optimize its native skills section once per request and preserve the model, codemode, MCP and preloaded worker sections. Use the host’s workspace trust decision for local configuration and profiles.
- Preserve Pi’s MCP declaration rules, codemode access, structured results and native pagination. Shorten results only while their recovery tool is available.
- Speed up repeated lexical searches in large initialized libraries. Rebuild stale cards and remove retired ones during init. Handle Unicode truncation and changing resource sizes.
- Speed up duplicate-description audits on large libraries. Reports still identify the first matching skill in library order.
- Preserve the position of model and tool changes when replacing a repeated tool result with a recovery handle. An English article in a query no longer activates an unrelated tool.
- Apply skill exclusions consistently across the compact index, topic browser and recent-skill hints. Tell the model how to recover a missing expected skill when its query and the catalog use different languages.
- Qualify the unpacked extension in CI and measure complete requests against stock Pi, through to a verified skill lookup. Keep corpus and evaluation tooling in the source checkout.

## 3.2.3 - 2026-12-04

- Qualify Pi 1.8.0 as the development and integration host. Its updated Windows
  process launcher and glob matcher clear the advisories reported for Pi 1.7.0.

## 3.2.2 - 2026-11-30

- Verify tool activation against the names Pi actually enables. Preserve case-sensitive tool
  identities and respect explicit removals when searching for more tools.
- Refresh the skill registry across changes in provider scope and session state.
- Preserve an output's expiry when cleanup encounters a locked file. Record the expiry before a
  new payload becomes recoverable. Unknown handles no longer create an archive directory, and
  profile conflict detection now compares file bytes.
- Measure serialized tool definitions in a captured provider request, including the space used by
  descriptions and parameter schemas. Development and integration testing now target Pi 1.7.0.

## 3.2.1 - 2026-11-18

### Fixed

- Preserve an explicitly supplied host skills section as opaque instructions, including native-looking catalog examples. Selected worker skills are no longer rewritten or supplemented by discovery prefetch; granted on-demand skill loading remains available regardless of extension registration order.
- Build skill search and exact-load metadata from the final host skill selection after all start handlers, including later additions and removals.
- Keep init checkpoints tied to their own committed revisions so concurrent profile edits are detected and preserved.
- Cancel pending output extraction on turn abort, session replacement and shutdown, and ignore late responses. Fresh sessions clear previous-request diagnostics.
- Bound schema array entries, raw text normalization and property traversal; large collections retain tool name and description discovery.
- Keep history duplicates verbatim when they carry extra text metadata or their recovery reference would be larger.
- Keep expandable search cards compatible with the declared Pi floor by using a version-independent expansion hint; exercise the registered render callbacks as well as their text projections.

### Added

- Render `optimizer_tool_search` and both `skill_search` search response shapes as compact, expandable result cards. The renderer is display-only and uses Pi's `registerToolRenderer`; exact skill loads and other non-search actions keep their full text output.

### Changed

- Require Pi 1.0.1 or newer for the host-owned tool-renderer API. `@earendil-works/pi-tui` is an optional Pi-provided peer and a development-only test dependency; it is not bundled.
- Align all three Pi development packages with Pi 1.5.2. Share model-call cancellation, provider telemetry normalization and provider-scope checks; move output reduction orchestration into a dedicated module.
- Refresh the README around discovery, recoverable output and visible progress; document module ownership and runtime contracts in the architecture reference.

## 3.2.0 - 2026-11-10

### Added

- Tagged `skill_search` browsing now appends description-matching cards from outside the selected tag bucket as an explicit lexical rescue tail (listed matches first, then the remaining bucket in canonical order, then off-bucket matches). A card whose generated tags are wrong can still be found by querying its own description text; facets stay bucket-only and `total` counts bucket plus rescue.
- Browse responses went on an envelope diet and became bucket-complete: pages carry `{name, summary, tags}` items (no redundant version/fingerprint — the cursor binds them), facets appear only on the first page, the cursor shrank from ~250 to ~44 characters with identical binding, default page size is 50 for tag/empty browses, and a first page may include `rest` — the complete list of remaining candidate names — whenever it fits the 3,000-character cap with at least three full cards. Typical buckets up to ~70 cards are now complete in one response.
- Off-bucket rescue cards inside the ranker's overall top three are promoted into the head of the first page at their rank position (marked `rescue`), so a strongly matching mistagged card no longer hides behind a large bucket.
- Catalog mode now includes up to eight session-frozen recently-loaded skill names as stable metadata hints (captured once at session start, dropped before the directory on overflow); `/skill-optimizer init` notices are quantified ("the N-name skill index is at least ~X chars in every request") for large catalogs.
- `/skill-optimizer status` reports the actual catalog substitution outcome of the latest request with a machine-usable fallback reason (resolver-unavailable, registry-mismatch, directory-overflow, quarantined-source, not-smaller, small-catalog-index, …), captured across both the section pass and the request-time pass.

### Fixed

- The tag directory lists only populated tag rows (and omits a zero-count `unclassified` row), cutting roughly 2.3k characters on vocabulary-narrow catalogs and lowering the fail-open floor that previously disabled reduction for tight budgets. The `unclassified` header attribute remains authoritative.
- Small catalogs (all-name floor fitting inside the directory's own length, roughly below 230 skills) keep the stable all-name index instead of the tag directory: hiding names must save bytes.
- Usage evidence ignores every shared injected-context prefix (persona identity data, first-action, session/clock markers), not only `context-mode` blocks, so intent can never be derived from injected context; the mention scanner precompiles matchers and bounds the human-message window, with a perf gate at 25 ms per request for 500 skills × 200 messages.
- Columnar JSON reduction rejects rows with duplicate top-level keys (fail-open to the original text) instead of silently dropping the first value; already-reduced output fed back through the reducer is pinned never to grow.
- Catalog-mode substitution now reaches the provider payload even when another extension (e.g. `pi-persona`) forces a system prompt from `before_agent_start`: Pi re-projects that pre-rendered head after `context_with_system` section rewrites, which silently discarded the tag directory in real sessions. The same optimized transform is re-applied at `before_provider_request` (an identity pass when the section rewrite already landed, so nothing is counted or reduced twice).
- Malformed skill sources (missing/untrimmed names, missing descriptions, invalid UTF-16) are quarantined with per-source diagnostics instead of disabling the whole optimizer for the session; a block containing a quarantined source keeps Pi's native skill catalog so that skill stays discoverable, and `optimize` now fails open to the native block on catalog `TypeError` as defense in depth.
- Removed the dead substring-query branch in catalog browsing; query semantics are single-sourced through the BM25F-ranked name order, and a query with no lexical signal cleanly returns `total: 0`.

### Changed

- Development host packages and integration tests target Pi 1.5.1 (from 1.3.0); no source change was required — every API used by the extension is unchanged through 1.5.1.
- Refreshed catalog benchmark numbers (2026-11-10 run): tag directory 3,210/3,236/3,275 bytes at 355/2,000/10,000 skills; one-browse cumulative savings 31.9%/79.2%/95.7%.

## 3.1.3 - 2026-10-20

### Added

- Add explicit init v6 semantic skill cards from a shared 38-tag vocabulary, including `discipline` for execution habits and `other` for unsupported topics that need inspection. When current catalog metadata exists, the prompt uses a bounded tag directory and lets the main model choose whether to browse paginated cards; tag filters define the bucket and an optional text query only orders within it. Exact loading remains explicit. Existing profiles stay on the compatible name/intent index and lexical prefetch path until the user runs init.

### Fixed

- Preserve nested codemode tool results byte-for-byte instead of replacing programmatic JSON with reduced text; do not count those results as output savings.
- Honor external tool-set changes, including pi-persona restrictions, rather than restoring old tools or optimizer helpers. Declare the tool resolver's transitive reach for Pi 1.3.
- Keep all emitted history recovery handles resolvable within the 128-artifact session bound; leave new duplicate payloads unchanged when full.
- Preserve prototype-colliding skill names such as `constructor`, `toString` and `__proto__` through profile ranking, hashes and usage records.
- Measure init batches from the exact serialized skill JSON, including escaping and framing.
- Recover invalid init responses with precise validation feedback, initial batches of at most 20 full skill descriptions, and bounded subdivision after retries fail. Keep strict card validation and checkpoint each valid group. Stop all batches on cancellation or terminal quota errors, and label partial completion as `init incomplete` with an explicit retry command.
- Keep init visible with a live panel above the editor, including with themes that hide the footer. Show committed percentage, catalog coverage, batch/attempt, model, elapsed time and streamed activity. Add `/skill-optimizer cancel`, prevent overlapping session jobs, and stop timers/provider work on session teardown without late saves.
- Preserve still-valid profile hints across repeated failed catalog migrations; known unchanged source identities remain retryable until their semantic cards are complete.
- Publish complete lock owner records atomically. Remove unsafe automatic stale-lock deletion; timeouts now explain manual recovery after confirming no writer is active.

### Changed

- Align development host dependencies and integration checks with Pi 1.3.0 while retaining the Pi 1.0.0 runtime floor.
- Let packed-artifact smoke checks target an explicit Pi version; default to the development host version.

## 3.1.2 - 2026-10-13

### Fixed

- Handle Pi 1.2 custom-triggered runs as no-intent starts: fail open for permitted tools, ignore custom message text even if a stray prompt field is present, and preserve the previous human request for output extraction.

## 3.1.1 - 2026-10-08

### Fixed

- Optimize the native Pi transcript before provider conversion, keeping worker notifications, shell
  output and summaries out of human-intent routing and prefetch insertion.
- Preserve structured system sections and tool declarations; respect provider scoping when the
  request has no selected model.
- Label prefetch as catalog metadata, not loaded instructions or usage evidence. Emit its actual
  catalog fingerprint and report selected skills only when an overlay was inserted.
- Recognize native Pi skill-activation calls without double-counting `skill_search` usage.

## 3.1.0 - 2026-10-03

### Breaking

- Rename the optimizer's model-callable `tool_search` to `optimizer_tool_search`. Explicit tool calls must use the new name. Pi's built-in `tool_search` now loads alongside the optimizer without a replacement warning.

### Fixed

- Preserve an active built-in `tool_search` during optimizer replanning.
- Retain tools activated later by Pi or another extension, and honor `alwaysTools` for initially inactive `deferred` or `codemode` tools while respecting hidden and inactive direct tools.
- Capture an explicitly requested benchmark catalog from Pi 1.0's `before_agent_start` skill options.

### Changed

- Require Pi 1.0.0 or newer for this release.
- Run typechecking and host integration tests against Pi 1.0.0 development packages.
- Add a reproducible Pi CLI black-box smoke test for the packed artifact.

## 3.0.1 - 2026-09-30

### Fixed

- Keep Pi 0.99's initially inactive `deferred` and `codemode` tools discoverable through the optimizer's `tool_search`. Activate only matching search results, retain them across later replanning, and leave initially unavailable direct or hidden tools outside the catalog.
- Reject blank tool searches without activating fallback results. Document how to disable Pi's replaceable built-in `tool-search` at the same scope as the optimizer, avoiding its startup conflict warning.

## 3.0.0 - 2026-09-28

### Scoped distribution - 2026-09-29

- Move npm distribution to `@aeondave/pi-skill-optimizer`, replacing the old unscoped name at the same runtime version, with public access, the `pi-package` discovery keyword and a versioned banner URL for the Pi gallery. The existing Git tag and release history are unchanged.
- Declare Pi host packages and TypeBox as wildcard, optional peers; keep development copies for tests, but ship no duplicate host dependencies. The supported runtime floor remains Pi 0.87.1 / Node.js 26.3.
- Document scoped installation and migration without loading two copies. Explicitly allowlist published reference docs and cover gallery/host metadata with release tests.

### Breaking

- Require Pi 0.87.1+ and Node.js 26.3+; development dependencies, host integration tests and CI target the current APIs. Node 22/24 and older Pi releases are no longer supported. Existing profile files remain readable so users can explicitly refresh routing hints without losing their configuration.

### Added

- Init-generated activity tags distinguish specialists, workflow methods and behavioral discipline. A positively selected specialist can bring one contextual support skill into the ordinary budget even without literal keyword overlap. Tags do not make behavioral skills always-on; old profiles remain compatible and upgrade on explicit init.
- Versioned init prompt and a real Pi loader/runner smoke test that runs without provider requests.
- A brief, UI-only optional-init hint and explicit setup readiness in status. Session metadata prevents repeated hints across turns and reload/resume; manual profiles are respected and init never starts automatically.

### Fixed

- Replan tool activation on each agent run, retain used and explicitly searched tools, and restore optimizer-deferred tools on bypass without activating initially unavailable tools.
- Refresh configuration between agent runs without repeated synchronous reads in provider/tool hooks. Skill search now respects exclusions and configured fuzzy/usage settings.
- Route custom-tool errors through Pi's exception contract and keep resolver results verbatim, preventing recursive reduction of recovered output or full skill instructions.
- Exact skill/profile phrase matches respect token boundaries; `git` no longer matches inside `digital`. Skill search cursors reject ranking-order changes caused by new profile or usage evidence.
- Output recovery preserves LF, CRLF, CR and mixed terminators, and returns an empty page beyond EOF. Malformed Unicode cannot create lossy archive or ambiguous history handles.
- Columnar JSON fails open on unsafe or noncanonical numeric spellings instead of silently rounding them; zero-column decoding has a bounded expansion.
- Archive retention belongs to each stored output, not the project that happens to read or clean it. Identical-content saves can extend, never shorten, the lease; legacy files use a fixed seven-day fallback.
- Stale lock timestamps no longer let another writer steal a live process's lock; recovery also verifies that the owner has exited.

### Improved

- Check complete rendered savings before writing an output archive.
- Cache catalog-derived ranking features and calculate query-wide values once, without changing the BM25F weights or score formula.
- Add a local ranking-component diagnostic and warm-latency percentiles; keep synthetic measurements separate from historical model-quality claims.
- Put installation and everyday use first in the README, split out configuration/architecture/ranking references, and add the selected library banner.
- Add Windows/Linux/macOS CI for Node 26.3 and current 26.x, portable path/newline regressions, package-link validation and consistent source line endings.

## 2.1.1 - 2026-09-20

### Fixed

- `/skill-optimizer init` preserves the provider failure in terminal diagnostics, reports retries only when another attempt will run, and treats exhausted quota or billing limits as terminal instead of submitting the same batch again.

## 2.1.0 - 2026-09-20

### Added

- A deterministic `bench:perf` harness reports cold and steady request-transform latency at 284 and 2,000 synthetic skills.

### Changed

- Development validation now targets Pi `0.85.1`, TypeBox `1.3.34`, and the current Node 22 type line while retaining the compatible Pi `>=0.84.4` peer floor.
- Stable catalog preparation and rendering use bounded LRU caches, avoiding repeated parsing and rendering across provider requests and cache-warm refreshes.
- Init batch progress is transient status; only start, terminal batch failures, and completion create durable notifications.

### Fixed

- `/skill-optimizer init` reports progress, checkpoints successful batches immediately, and avoids the redundant final profile rewrite and its stale-CAS race.
- Init respects terminal versus retryable model failures, rejects non-success stop reasons, leaves failed changed skills inactive instead of serving stale routing, and repairs misplaced global/project profile state without another model call.
- OpenAI/Azure Responses developer catalogs in `input` and structured `pi-messages` skill sections now receive the same AUTO transformation and latest-human prefetch contract.
- Synthetic pi-persona identity and clock turns cannot become routing intent or receive a prefetch overlay.
- Repeated identical status text no longer asks Pi to redraw the footer.

## 2.0.0 - 2026-09-01

### Added

- One AUTO discovery pipeline with a stable TSV `name,intent` base and request-specific full-text overlay.
- `skill_search` for paginated search, exact load, contained resources, and validated locations.
- Paginated `tool_search` with Pi runtime activation and bounded proactive selection.
- `retrieve_output` for bounded recovery of locally archived full results.
- Content-addressed SHA-256 archives with opaque identifiers and TTL cleanup.
- Monotonic history deduplication for later exact copies of large successful results.
- Lossless columnar JSON guarded by exact internal round trip and never-larger acceptance.
- Persistent provider telemetry v3 for requests, input, output, cache reads, cache writes, and total cost.
- Catalog/profile static audit through `/skill-optimizer audit`.

### Changed

- AUTO is the sole public discovery contract. Former `off`, `compact`, `hybrid`, `drop`, and `relevance` choices are removed history.
- The stable skill base is query-independent, path-free, byte-stable, and protected by an all-name floor.
- Ranking combines BM25F, exact and bounded fuzzy signals, reciprocal-rank fusion, usage decay, and diversity.
- Prefetch is a bounded latest-human overlay rather than a stable-prefix mutation.
- Tool definitions activate on demand rather than being permanently sent or heuristically removed per request.
- Request normalization shares a human-content allowlist across Anthropic, OpenAI Chat and Responses, Gemini, and Mistral.
- Generated profiles contain only `critical`, `queries`, `clusters`, and `negativeHints`.
- `init` batches by full UTF-8 weight and count, validates coverage and stop reason, and retries incomplete batches without truncation.
- RTK coexistence is per result; only shell output RTK already handled steps aside.
- Output limits use UTF-8 bytes and guarded extraction falls back through smart processing to the original.
- Statistics and usage use lock-serialized additive deltas and atomic replacement.
- Cache counters come only from provider usage; stable-prefix measurements no longer imply hits.
- Benchmark results are reserved for a reproducible AUTO run.

### Fixed

- Tool and function results, assistant content, injected context, and image metadata cannot become routing queries.
- Provider tool-use history is normalized before protection decisions.
- Repeated overlay markers and requests without genuine human text preserve identity.
- Exact skill and resource loading rejects unknown names, traversal, and symlink escape.
- Recovery text no longer exposes archive paths, and recovery verifies archive identity.
- Incomplete generation batches are not marked processed.
- Concurrent profile, usage, and statistics writes cannot replace newer deltas with stale snapshots.
- Columnar JSON preserves schema order, row order, nested values, Unicode, and protected evidence.

### Privacy

- Real-corpus construction remains explicit and private.
- Identifiers are keyed and irreversible; sanitization rejects paths, credentials, and user-specific data.
- Full archives remain local and expire under `outputArchiveTtlHours`.

## Historical releases

Tags before AUTO contain the original experiments. Their strategies, configuration, and measurements do not describe the current contract; consult a tag only when maintaining an older installation.
