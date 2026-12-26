# AUTO benchmark

## 3.5.0 results on Pi 1.12.0

Measured on 2026-12-26 against 3.4.0 (`e6daa13`) on the same Pi host.
For the 512-skill scripted lookup with cards, total request bytes fell from
27,014 to 26,210 in three calls. The [local timing comparison](#cost-of-unchanged-history)
includes registry validation and reports history processing separately.
[SkillRet](#retrieval-on-public-skill-descriptions) aggregate retrieval counts
were unchanged. Earlier live-provider trials below are historical, not new
3.5.0 measurements.

## Complete first request

`npm run bench:request` launches the actual Pi CLI (1.12.0 here) against a loopback provider.
The three runs use the same skill files, working directory, model, host tools and user
message. The server counts the complete HTTP body, including tool declarations.
The third run adds synthetic topic cards to the isolated optimizer profile.

| Installed skills | Stock Pi | Optimizer defaults | With prepared cards |
| ---: | ---: | ---: | ---: |
| 1 | 6,226 B | 7,908 B | 7,908 B |
| 8 | 8,487 B | 8,727 B | 8,101 B |
| 128 | 47,395 B | 15,757 B | 8,114 B |
| 512 | 172,195 B | 17,519 B | 8,114 B |

Measured on Windows with Node 26.3.0. Temporary path length affects byte counts.
The declared tools alone occupy 2,841 B with stock Pi and 4,582 B with the plugin
in this fixture. The sample cards share one topic. More topics increase directory
size, and browsing or loading a skill adds subsequent requests. The experiment
measures the first turn and excludes card generation. It supplies no provider
billing, cache-hit or real-task relevance measurements.

## Complete skill lookup

The same command also asks for a verification label present only in a skill body.
Every trial starts with a fresh agent directory, so an earlier lookup cannot reveal
the answer through the recent-skills list. The scripted provider follows the native
file path, loads a visible skill by name, or browses once when it sees only the
topic. The benchmark checks the browse result, executes the tool with Pi and accepts
the final answer only after the label reaches the provider. Counts include every
request body, tool schema and repeated message up to that answer.

| Skills | Stock Pi | Default optimizer | Prepared topic cards |
| ---: | ---: | ---: | ---: |
| 1 | 13,111 B · 2 requests | 16,407 B · 2 | 16,407 B · 2 |
| 8 | 17,633 B · 2 | 19,137 B · 2 | 16,793 B · 2 |
| 128 | 95,449 B · 2 | 33,197 B · 2 | 26,210 B · 3 |
| 512 | 345,049 B · 2 | 36,721 B · 2 | 26,210 B · 3 |

These are reproducible transport measurements on Windows, Node 26.3.0, Pi 1.12.0. On this
128-skill task, cards reduced the first request by 49% relative to the default
index. The extra browse brought the saving over the completed task down to 21%.
Compared with optimizer 3.4.0 on the same host, removing Pi's superseded
file-loading instructions saved 268 bytes per request in these fixtures.
The script follows a successful path on its first try. It measures the cost of
that path and leaves discovery accuracy and billing to separate evaluations.

## Multilingual discovery with and without init

On 2026-12-12, `openai/gpt-6-luna` at low effort chose skills for eight independent
requests in Italian (two), Spanish, French, German, Japanese, Portuguese and
Dutch. The catalog held 12 synthetic English descriptions with opaque names
and 96 unrelated entries. One task required two skills and one required none.
Each decision counted as correct only if the set of requested loads matched
the expected set exactly.

| Final run | Exact sets | Stable catalog characters | Input tokens | Output tokens | Requests |
| --- | ---: | ---: | ---: | ---: | ---: |
| Compact index, no init | 7/8 | 7,986 | 38,879 | 281 | 17 |
| Topic cards | 8/8 | 1,266 | 22,121 | 562 | 24 |

With the index, both relevant descriptions were visible but the model selected
only one for the two-skill task. Cards used 43% fewer input tokens across this
run, including cache traffic, and took seven more requests. Repeats varied.
An earlier index run also scored 8/8. This sample cannot establish an accuracy
advantage or predict the cost of completing the underlying tasks.

The trial used Pi's model runtime, the optimized prompt, the actual
`skill_search` schema and local search. Loads returned acknowledgments.
The model generated the 12 candidate cards in one validated init batch.
The 96 unrelated cards had preassigned topics. Setup is excluded from the
table. For the same 12 descriptions, shortening the setup instructions cut
init input from 1,673 to 1,078 tokens. Both batches passed validation.

Compared with the earlier card prompt, the stable directory shrank from
1,511 to 1,266 characters. The earlier run achieved 8/8 in 23 requests
and 21,415 input tokens. A smaller directory alone did not reduce total
traffic in this comparison.

## Retrieval on public skill descriptions

This is a local retrieval diagnostic using [SkillRet](https://arxiv.org/abs/2605.05726).
It differs from the official evaluation. The input is limited to skill names
and descriptions, with no skill bodies, generated profiles, user history or
model calls. It measures ranking against the dataset labels. It cannot tell
whether a model would load the skill or complete the task.

The [pinned test data](https://huggingface.co/datasets/ThakiCloud/SKILLRET/tree/6583d7d2ed07644d0fb8938ed8178f3a7dc42a12/data)
contains 6,006 skills and 4,392 synthetic queries. Pi looks up a skill by name.
Removing empty entries and **all** owners of duplicate names left 5,648 skills.
We kept 3,972 queries for which every labeled target remained available. Every
23rd eligible query starting at index zero was used for exploration (173).
The table reports only the other 3,799, in original order.

| What the ranker returned | 3.2.4 | 0ad4c57 | 3.3.0 |
|---|---:|---:|---:|
| An expected skill first | 881 (23.2%) | 2,430 (64.0%) | 2,559 (67.4%) |
| At least one expected skill in five | 1,625 (42.8%) | 3,027 (79.7%) | 3,131 (82.4%) |
| Every expected skill in five | 839 (22.1%) | 2,012 (53.0%) | 2,166 (57.0%) |
| Every expected skill in ten | 1,442 (38.0%) | 2,289 (60.3%) | 2,407 (63.4%) |

The largest gain came from preserving the magnitude of BM25F matches in
task descriptions. Ranking by lexical score alone already put a target first
in 2,419 cases at `0ad4c57`. Giving an incidental word like
“report” the weight of an explicit skill name often displaced stronger matches.
On the exploratory set, adding action, object and domain fields as one extra
query hint reduced lexical top-one hits from 102 to 97. We left that out.

Multi-skill requests remain difficult. Of 1,879 tasks requiring two or three
skills, 746 had every target in five places and 904 in ten in 3.3.0. A short list can
help find the first skill while missing another essential one.

We also checked the cost of automatic suggestions at `0ad4c57` after inspecting the
ranking results. This part is exploratory. With the default settings and no
cards, the suggested descriptions included all expected skills on 1,788
tasks (47.1%), up from 614 (16.2%). The average rendered suggestion grew
from 1,427 to 1,583 characters. Expanding near ties on long, well-covered
queries would have raised that to 3,609 characters for 2,178 complete hits.
We kept the smaller default. These counts measure the planned metadata,
before any whole-request size guard. Prepared topic cards skip this step.

### Focused selection versus 0ad4c57

The same 3,799 evaluation queries were replayed locally before and after the
change. The 173 exploratory queries are excluded. This split has been used
before; it is not a new blind test. These are **planned suggestions**, not actual
model choices. Every query has at least one target and more than one skill
can be labeled. An unlabeled skill is not necessarily irrelevant.

| No-card prefetch | 0ad4c57 | 3.3.0 |
| --- | ---: | ---: |
| Suggestions matching a label | 3,633 / 11,417 (31.8%) | 3,800 / 10,298 (36.9%) |
| Unlabeled suggestions | 7,784 | 6,498 |
| Labeled skills covered | 3,633 / 6,127 (59.3%) | 3,800 / 6,127 (62.0%) |
| Queries with all targets prefetched | 1,788 (47.1%) | 1,878 (49.4%) |
| All targets prefetched, multi-skill queries | 516 / 1,879 | 573 / 1,879 |
| Mean overlay characters | 1,583 | 1,308 |

This adds 167 labeled suggestions while removing 1,286 unlabeled ones.
An earlier filter alone cut complete coverage to 1,648 queries; the final
version also rewards distinctive terms in focused descriptions and allows
independent needs in a long request to have different strengths. With the
default no-card page size the first search page contains all targets on
2,355 queries, versus 2,289 previously. A fixed ten results would reach
2,407 on the new ranking. The cursor preserves access to weaker matches.
No provider cache hits or end-to-end token savings are inferred. For short
incidental matches and abstention,
`npm run bench:ranking` checks the actual selected set as well as the rank.

To reproduce, run `node --import tsx scripts/skillret-bench.ts --public`.
This opt-in script streams the public test files, checks both SHA-256 digests
and keeps no dataset on disk. To compare against 3.2.4, run the same script
in a checkout of `4b475e2`. The ranking code never sees the expected IDs.

Version 3.5.0 was compared with 3.4.0 (`e6daa13`) on these same public inputs.
All reported aggregate retrieval counts matched, including the 1,878 queries
with complete prefetch coverage. The dataset has no generated profile or usage
prior, so cluster order and off-topic rescue are covered by separate regression
tests, not this comparison.

## Cost of unchanged history

`npm run bench:perf` now supplies the actual registry rows to `optimizePayload`.
It also measures history deduplication separately and delivers usage events one
message at a time as Pi does. The former benchmark skipped registry checks,
did not call the deduplicator, and scanned usage as a single batch.

| Local work | 3.4.0 | 3.5.0 |
| --- | ---: | ---: |
| Catalog, 284 skills | 5.01 ms | 0.96 ms |
| Catalog, 2,000 skills | 29.98 ms | 5.75 ms |
| Catalog, 400 skills, empty tool history | 5.59 ms | 0.94 ms |
| Catalog, 400 skills, 256 unchanged results | 5.69 ms | 1.15 ms |
| Deduplication, 256 unique 24,000-character results | 8.05 ms | 0.43 ms |
| Same history plus 20 exact copies | 14.31 ms | 7.09 ms |
| Usage, 500 skills and 200 delivered messages | 20.20 ms | 1.17 ms |

Windows x64, Node 26.3.0, Pi 1.12.0. Median of three paired runs of the
updated fixture. Each catalog and deduplication row uses the median of 30
warm samples per run. Usage is the mean of ten passes per run including
matcher setup. For the `e6daa13` checkout, replace the collector factory with
a call to its `collectSkillUsageEvidence([message], names)` per event. Its
third usage run exceeded the new 25 ms gate (27.14 ms); all three updated
runs passed. Timings are local, not provider latency or cache hits.

## Live model skill selection

On 2026-12-11, `openai-codex/gpt-6-luna` at low reasoning used Pi 1.9.1's
Responses adapter. The harness called Pi's skill formatter and the optimizer's
catalog and ranking code with about 400 simulated skills, hand-assigned topics and
in-memory skill bodies. Each required skill contained a distinct answer code.
The six requests covered a color-palette exception, a release comparison, an
Italian time-zone question, a two-skill task, an exact name and a task requiring
no skill. Each case ran once per mode.

| Catalog | Correct answer and only required skills loaded | Model requests | Total input tokens | Of which cached | Output tokens |
|---|---:|---:|---:|---:|---:|
| Native Pi format | 6/6 | 11 | 252,123 | 45,312 | 221 |
| Compact index | 6/6 | 11 | 36,989 | 5,632 | 215 |
| Topic cards | 6/6 | 15 | 17,814 | 0 | 393 |

The topic directory used 51.8% fewer total input tokens than the compact index
and took four extra requests. All four free-form searches picked the same topic
even when the required skill was outside it. The query-assisted search still
surfaced the skills. Tag choice alone would be a poor measure of success here.

A second trial used two pairs of skills with opaque names and identical descriptions.
Four tasks required choosing between inclusive and exclusive ledger conventions, or
between leaving chart values blank and interpolating them. Every search surfaced the
right candidate. What differed was whether the model could tell *which one to load*.

| Information visible in the card | Correct final answers | Correct answer and only required skills loaded | Model requests | Total input tokens |
|---|---:|---:|---:|---:|
| Shared description only | 3/4 | 1/4 | 17 | 28,933 |
| A sentence giving the applicable condition | 4/4 | 4/4 | 12 | 15,919 |
| The same sentence also indexed for ranking | 4/4 | 4/4 | 12 | 15,059 |

The distinguishing sentences were supplied by the experimenter using the skill
bodies. This tests the value of displaying an accurate condition. Init only sees
names and descriptions, so the trial gives no evidence that it can infer a hidden
condition. The plain-card run exhausted its five-request limit on the chart
interpolation case. Keeping that failure in the denominator matters.

We tested card generation separately with the actual init prompt, batch
serializer and validator. Two formulations each described four skill pairs and
one control pair with identical metadata. Stock init retained the applicable
condition with the right polarity in 16/16 informative cards. Adding an explicit
instruction to preserve that condition also scored 16/16. Neither invented a
condition for the four control cards. On a stricter score requiring both the
precise action and condition, the extra sentence improved 14/16 to 16/16, with
both differences in the same batch formulation. All four model responses passed
validation. The small comparison supports putting discriminators in source
descriptions and keeping the existing init prompt.

Both tables count provider-reported input including cache reads. Cache writes
were zero. Totals cover 78 scored model requests. Three provider-rejected setup
requests and one local setup failure were excluded. Arms ran partly concurrently.
One draw per case, one model, and different observed cache hits limit any
inference about latency, billing or success on other tasks. Everyday project
sessions and personal skill collections were outside this experiment.

## Indirect queries on a public skill catalog

We fixed 13 office and out-of-scope requests before reading the descriptions
of eight public Anthropic skills. All eight expected entries were present in
the pinned snapshot. Local search ranked the right skill first on **5/6 English
requests** and in the first two on **6/6**. It returned **no candidates on
4/4 Italian requests** against those English descriptions. Of three unrelated
requests, two correctly returned nothing. A request to debug a Go HTTP handler
incorrectly suggested internal communications and Word documents. [Public catalog snapshot](https://github.com/anthropics/skills/tree/c82f95bc9d46711013adb11f692bcd915f559ce0/skills)

The Go result matched ordinary terms such as `status` and `requests`.
A first-place result by itself says little about the evidence for it.

This tests the default lexical ranker and prefetch, with no generated cards,
model translation or learned profile. Reproduce from a source checkout with
`node --import tsx scripts/public-ranking-bench.ts <local-anthropics-skills-clone>`.
The script contains all 13 queries and reads the eight Git blobs at the pinned
commit. It needs no network or model after that commit is available locally.

## Duplicate-description audit speed

An exact algorithm improved the library audit itself. The old audit computed
Jaccard similarity against earlier descriptions until it found a duplicate.
The new audit still checks candidates exactly and reports the first qualifying
skill in source order. When that direct scan gets expensive, it indexes the
least frequent terms first and skips pairs whose token sets cannot reach the
threshold. The index lives only for that explicit audit. [Set-similarity joins and prefix filtering](https://archives.iw3c2.org/www2008/papers/pdf/p131-xiaoA.pdf)

| Synthetic descriptions | Previous full audit | New full audit |
|---|---:|---:|
| 2,000 with shared vocabulary and scattered duplicates | 266 ms | 23 ms |
| 10,000 with shared vocabulary and scattered duplicates | 6,152 ms | 132 ms |
| 10,000 near-identical descriptions | 57 ms | 55 ms |
| 10,000 descriptions in interleaved duplicate groups | 75 ms | 70 ms |

These are median wall times over three runs per implementation on Windows,
Node 26.3.0, with each workload running in a separate process. The full reports
matched byte for byte on all six size/distribution combinations. The mixed
10,000-skill fixture reported 1,398 duplicates. Process peak memory grew from
143 to 147 MiB there. An adversarial catalog with many shared candidate terms
can still require many exact comparisons. The ongoing diagnostic runs with
`node --import tsx scripts/audit-bench.ts`. That diagnostic compares the
old duplicate search alone against the whole current audit, and verifies the
ordered duplicate matches. The table above measured the full audit on both sides.

## What other harnesses and retrieval research contribute

| Approach | Decision for Skill Optimizer |
|---|---|
| Explicit, on-demand activation | OpenCode and Gemini CLI expose skill metadata and load a chosen skill. Pi already supports that workflow. Shortening a large metadata catalog and preserving the host's grants are where the extension adds value. [OpenCode skills](https://opencode.ai/docs/skills/) · [Gemini CLI implementation](https://github.com/google-gemini/gemini-cli/blob/main/packages/core/src/tools/activate-skill.ts) |
| Scope descriptions for similar skills | SkillRouter found that concealing skill bodies made routing harder among overlapping candidates. In our four ambiguous tasks, showing one distinguishing condition helped the model load the intended skill. For authors, put the input format, prerequisite or exclusion that separates two skills in their descriptions. Init reads those descriptions. [SkillRouter](https://arxiv.org/abs/2603.22455) |
| Two-stage phrase ranking | Re-ranking eight close lexical matches by adjacent word pairs corrected one held-out skill query and regressed another. A guide that excluded the requested operation contained the exact phrase. Held-out top-one skill accuracy stayed at 8/10. Tools rose from 8/10 to 9/10. Runtime ranking stays unchanged on this evidence. Reproduce with `node --import tsx scripts/ranking-phrase-bench.ts`. [Term-dependence model](https://ciir.cs.umass.edu/pubfiles/ir-387.pdf) · [Elasticsearch rescoring](https://www.elastic.co/docs/reference/elasticsearch/rest-apis/rescore-search-results) |
| Token-budgeted graphs | Aider ranks referenced symbols in a codebase. Graph-of-Skills retrieves bundles along dependency and workflow edges. Both have a source of relationships to rank. Here a declared skill is a name and a description, and a shared topic can denote *alternative* procedures. Implicit dependencies would require additional evidence before the plugin could load them reliably. [Aider's repository map](https://aider.chat/docs/repomap.html) · [Graph-of-Skills](https://aclanthology.org/2026.emnlp-main.2614/) |
| Masking, summarization and prompt caching | SWE-agent experiments found that simple masking can compete with summarization. Across other tasks, cached-prefix pricing and extra agent steps can reverse the savings from masking. Keep exact recovery for shortened output and preserve Pi's historical model and tool changes. The host regression test checks all four transcript positions around a duplicate result and retrieves the full original. [The Complexity Trap](https://arxiv.org/abs/2508.21433) · [Context Has a Price](https://arxiv.org/abs/2611.22238) |

Two cache effects remain visible on Pi. With the compact index, a two-turn SDK
trace showed an 864-character human message including prefetch on its first turn
and the original 22-character message when replayed on the second. In a separate
three-turn local OpenAI Chat trace, returning to the same set of active tools
placed one definition fifth where it had previously been second. Neither fixture
measured a provider bill. Carrying every prefetch forward also consumes context,
and Pi's Responses path supports incremental tool changes. The plugin leaves
declaration order to Pi. [Pi's Responses adapter](https://github.com/earendil-works/pi/blob/v1.9.1/packages/ai/src/api/openai-responses-shared.ts) · [OpenAI prompt caching](https://developers.openai.com/api/docs/guides/prompt-caching)

## Tag-directory qualification (2026-11-10 snapshot)

Run `npm run bench:catalog` for the current result. This local, synthetic check
compares native catalogs, the compact-index fallback, and initialized tag
discovery on identical source descriptions. Cards and tags are preassigned: it
does **not** establish init classification accuracy, multilingual relevance,
instruction adherence, provider token savings, or model latency.

The replay counts a complete skill load in both paths, one additional browse
request in tag mode, and eight subsequent work requests. Browse results remain
in every later request; the fallback's human prefetch remains present too.
Known-name loading needs no browse. Five-page exploration is also reported,
including cases where it costs more than the compact index.

The dated results below are retained as observed. Release 3.2.0 compacted the
browse wire and made the first response carry the remaining names; those changes
do not turn this synthetic transport comparison into evidence of generated-card
quality or provider savings.

Local working-tree run, 2026-11-10 (compact-wire revision), Windows x64 / Node
26.3.0. Two changes dominate this snapshot. Browse pages no longer repeat the
`version`/`facets` envelope on continuations, carry no provenance flag per card,
and use a 32-character signature cursor instead of the ~330-character identity
cursor; the first page also names its remainder in `rest` when that fits. The
directory kept only populated tag rows in an earlier revision and, in this one,
its instruction line grew to describe promoted outsiders and the `rest` route.

| Synthetic skills | Native initial bytes | Previous initial bytes | Tag initial bytes | Cumulative saving vs previous, one browse |
| --- | ---: | ---: | ---: | ---: |
| 355 | 71,975 | 8,523 | 3,318 | 33.8% (53,329 vs 80,571 bytes) |
| 2,000 | 406,188 | 30,373 | 3,344 | 75.7% (67,422 vs 277,221 bytes) |
| 10,000 | 2,034,592 | 150,373 | 3,383 | 95.0% (67,191 vs 1,357,221 bytes) |

Pagination enumerated **355/355, 2,000/2,000 and 10,000/10,000** cards without
duplicates or loss in 18 / 98 / 489 pages. The first browse of one hot bucket
behaved as designed: the 10-card bucket at 355 skills fit entirely in 1,519 bytes
with no cursor; the 53-card bucket at 2,000 skills returned 15 complete cards
plus 38 names in `rest` within 2,914 bytes, so one response named every candidate;
the 264-card bucket at 10,000 skills returned 19 cards with a 42-character cursor
and correctly omitted `rest` because the remainder cannot fit the cap. Five
cursor-following browses cost 53,329 / 141,975 / 236,759 bytes across 10 / 12 / 14
requests, versus 164,254 bytes across 14 requests for the five-page replay of the
2026-10-19 contract. These are complete serialized payload bytes, not token
conversions or provider savings.

The immutable catalog snapshot took approximately 7 / 24 / 118 ms respectively;
warm request preparation averaged approximately 2.3 / 9.8 / 40.5 ms in this run.
Snapshot creation is paid outside provider hot hooks; pagination reuses it.
Latency depends on hardware and runtime; rerun rather than treating these as SLAs.

Blocking deterministic gates:

- every eligible card is reachable exactly once through pagination, including
  stale/missing metadata under `unclassified`;
- the directory is query-independent and at most 4,000 characters, and renders
  only populated tag rows plus a non-zero `unclassified` row; each complete
  serialized card response is at most 3,000 characters, including cursor/facets;
- the wire carries no catalog `version`/`fingerprint`, cards are
  `{name, summary, tags}` (plus `rescue: true` on a promoted outsider), facets and
  `rest` are first-page-only, and the cursor stays a short `{o,s}` token;
- a bucket of up to 73 cards names every candidate on the first page (cards plus
  `rest`), and a larger bucket still pages without loss;
- exact loading remains verbatim and path-contained;
- no automatic skill selection or human-message overlay in tag mode;
- one browse plus load saves cumulative serialized bytes against the compact
  fallback for the synthetic 355/2,000/10,000 fixtures;
- an unavailable resolver, an unregistered external catalog, an undersized
  directory budget, or no net saving preserves native discovery.

Tags are selected by the main LLM, not inferred by a language-specific router.
With tags, optional query text orders candidates without vetoing the selected
bucket; query-only search retains lexical abstention. Arabic/Japanese regression
cases cover that availability property, **not** general relevance.

Before claiming production quality gains, run a paired, independently labeled
real-model evaluation of actual init-generated cards and subsequent loads/task
outcomes. Compare native, fallback and tag discovery, including broad buckets,
indirect method/behavior needs, multilingual requests, missing metadata and long
sessions. Record extra calls, cumulative context, time and provider usage. The
older `bench:real` recall harness below targets compact-index/prefetch exposure;
it is not a completed semantic evaluation of the new tag contract.

## Init recovery and live progress checks

The local init suites exercise complete card ownership and validation, bounded
diagnostic feedback, initial groups of at most 20 skills, two attempts per group,
and at most eight additional recovery calls shared by each original group's
subdivisions. Complete source descriptions survive retries; invalid partial
responses never become successful checkpoints. Provider errors do not trigger
subdivision, and terminal errors or cancellation stop later work.
Repeated failed schema migrations preserve previously known unchanged source
identities and routing fields while missing cards remain incomplete; failed new
or changed sources do not advance their hashes.

UI checks distinguish committed progress from streamed activity. They cover a
silent request with a one-second heartbeat, bounded redraws across thousands of
chunks, cumulative saved percentage, cancellation after a partial checkpoint,
session shutdown, ignored late responses and widget/timer cleanup. No real model
is needed for these local checks. They establish recovery and lifecycle behavior
under the fixtures, not the accuracy of actual model-generated summaries or tags.

## Evaluation questions

The benchmark asks:

1. Does every eligible skill remain discoverable and exactly loadable?
2. Is the stable base byte-identical across unrelated human requests?
3. Does tag browsing preserve selection quality while reducing cumulative context and accounting for added calls?
4. Can `skill_search` recover relevant tail skills through bounded pagination?
5. Can `optimizer_tool_search` defer schemas without making required tools unavailable?
6. Do output and history reductions preserve protected evidence and exact recovery?
7. Is every accepted serialized transformation smaller?
8. What do providers report for tokens, cache reads, cache writes, and cost?

## Data and privacy contract

### Deterministic synthetic suite

The repository-local suite covers:

- regular and irregular skill roots;
- duplicate and near-duplicate names and descriptions;
- typos, Unicode, empty queries, and unrelated queries;
- critical, usage-weighted, configured, and excluded skills;
- ties, ambiguous neighborhoods, and budget boundaries;
- Anthropic, OpenAI Chat and Responses, Gemini, and Mistral request shapes;
- dynamic tool schemas, pagination, activation, and already-used protection;
- plain text, logs, tables, source, JSON, and adversarial evidence placement.

Synthetic cases enforce invariants and regressions. They do not measure real-user quality.

### Private real corpus

`npm run corpus:build` creates an explicit local corpus of real catalogs, sanitized human requests, tool schemas, and tool outputs. Collection never runs in an ordinary Pi hook.

A publishable evaluation corpus must:

- replace identifying values with keyed irreversible identifiers;
- remove absolute paths, credentials, hostnames, account names, and repository secrets;
- retain only structure required for routing and evidence checks;
- use human-reviewed labels rather than generated profile queries;
- pass validation before any remote call;
- remain under `.pi/skill-optimizer/benchmark/`;
- never be committed or published raw.

Remote evaluation receives only validated, sanitized cases.

## Discovery protocol

### Compact-index fallback base

This and the following prefetch protocol apply to profiles without v6 cards;
initialized tag discovery uses the separate qualification gates above.

Render the AUTO index for every catalog under unrelated requests and supported provider shapes.

Blocking invariants:

- unchanged catalog, profile, and configuration produce identical bytes;
- the AUTO marker appears exactly once;
- every eligible name appears exactly once;
- no filesystem location appears;
- all catalogs in a request share one soft intent budget until their combined all-name floors are reached;
- a second transformation preserves the already transformed reference.

Reported metrics:

```text
base_bytes
base_provider_tokens
all_name_recall
byte_stability_rate
path_leak_count
```

### Human-input prefetch

Use only labeled human text as the query. Compare expected skills with verbatim
catalog descriptions appended to the latest genuine human block, not full
`SKILL.md` instructions.

Blocking invariants:

- tool and function results never become query text;
- assistant text, injected context, and image metadata never become query text;
- empty input creates no ranking signal;
- only the latest genuine human text block changes;
- the AUTO marker prevents a second append;
- no valid human target means identity;
- descriptions stay verbatim and in source order;
- count and character budgets are deterministic.

Reported metrics:

```text
overlay_recall_at_budget
overlay_precision
overlay_bytes
overlay_provider_tokens
false_promotion_rate
```

### Skill search and loading

`skill_search` is evaluated independently of proactive prefetch. Expected results come from human-reviewed corpus labels, not generated profile queries.

Measure:

- Recall@1, Recall@3, Recall@5, MRR, and nDCG;
- exact-name recovery under bounded spelling variation;
- pagination completeness and duplicate rate;
- cursor rejection after query or fingerprint changes;
- exact-load success for registered names;
- rejection of unknown names, traversal, and symlink escape;
- response bytes for search, resource, and location actions.

Search-followed-by-load and multi-page sequences are included.

## Dynamic-tool protocol

Use small and large tool catalogs with human-reviewed required-tool labels.

Blocking invariants:

- core, configured, and already used tools remain active;
- inactive schemas are absent from the initial provider request;
- `optimizer_tool_search` remains active while searchable definitions remain;
- activation makes selected tools callable in the same session;
- activation is additive and cannot strand an active provider tool loop;
- schema indexing work and response pagination remain bounded;
- weak, empty, or unrelated routing signal fails open to every permitted tool.

Fail-open protects availability but can preserve the full tool-schema cost for that request. The benchmark must report this case rather than treating it as a discovery saving.

Reported metrics:

```text
tool_recall
initial_tool_schema_bytes
activated_tool_schema_bytes
optimizer_tool_search_calls
activation_failures
```

## Output protocol

Each case records original bytes, returned bytes, archive status, recovery result, protected evidence, and reducer path.

### Smart reduction

Test plain text, logs, tables, source, JSON, Unicode, UTF-8 byte boundaries, and adversarial evidence placement.

Required properties:

- activation thresholds use UTF-8 bytes rather than JavaScript character count;
- protected evidence remains present;
- byte and line thresholds are not hard caps, and protected evidence may exceed them;
- output clears absolute and relative saving thresholds;
- archive failure returns the original;
- `retrieve_output` reproduces the original and honors line bounds;
- provider-facing text contains no archive location;
- a second pass is not larger or more destructive.

### Columnar JSON

Use homogeneous object arrays with reordered keys, missing keys, nested values, Unicode, nulls, and metadata-like values.

Required properties:

- decoding is exact under JSON semantics;
- column and row ordering are preserved;
- protected evidence prevents conversion;
- heterogeneous arrays remain unchanged;
- the complete serialized representation is smaller.

### Guarded extraction

Measure accepted and rejected candidates. Acceptance requires:

- ordered verbatim subsequence validation;
- complete protected-evidence retention;
- both saving thresholds;
- a valid local archive;
- deterministic fallback through smart processing to the original.

Provider input, output, and cost are reported separately from deterministic saved bytes. A rejected candidate is a successful safety decision, not a reduction.

### RTK pairing

| Result class | Expected owner |
| --- | --- |
| Shell result already handled by RTK | RTK only |
| Shell result not handled by RTK | AUTO eligible |
| Read, web, MCP, and other eligible result | AUTO eligible |
| Already reduced result | Neither runs again |

AUTO alone, RTK alone, and paired behavior are compared on identical raw output. Returned size and protected-evidence recall are reported per result class.

### History deduplication

The first large successful result remains intact. Only later exact copies become opaque, recoverable references. Errors, images, mixed media, small results, and protected evidence remain unchanged. A second pass cannot increase mutation.

## Provider and cache accounting

Persistent telemetry v3 records:

```text
requests
input
output
cacheRead
cacheWrite
totalCost
```

Only provider usage fields are authoritative for tokens, cache behavior, and cost. Characters, UTF-8 bytes, and characters-per-token conversions are secondary measurements.

A cache experiment must:

1. Send the same stable prefix across distinct human requests.
2. Record the exact serialized prefix hash.
3. Record provider usage and cost.
4. Separate first-write, later-read, and uncached observations where available.
5. Report unavailable counters as unavailable, not zero.
6. Keep provider results separate before aggregation.

OpenAI, Anthropic, and Gemini expose different cache semantics. Stable bytes make caching possible but do not prove a hit.

## Scale boundary

The synthetic transport checks cover 355, 2,000 and 10,000 skills. They don't establish
semantic quality at any size.

Without v6 cards, AUTO keeps every eligible name in the stable index. Its
information floor grows linearly and can exceed `catalogBudgetChars`. Initialized
tag discovery deliberately replaces immediate name visibility with a bounded
directory and paged access; all cards remain resolvable rather than all names
remaining in every prompt.

A 100,000-skill catalog is not demonstrated here. Even with a bounded directory,
source indexing and init work scale with catalog size. Large buckets and repeated
browsing can dominate conversation space and latency.

The benchmark also does not establish reduction of arbitrary system prompts or ordinary conversation history. The project targets recognized skill catalogs, dynamic tool definitions, eligible tool results, and exact duplicate history results.

## Execution

### Local blocking gates

```bash
npm run typecheck
npm test
npm run bench
npm run bench:ranking
npm run bench:catalog
npm run bench:perf
npm run bench:output
```

`npm run bench` covers discovery, loading, determinism, pagination, provider normalization, identity, and fuzz invariants. `npm run bench:output` covers byte safety, evidence, columnar round trips, extraction guards, and RTK ownership. `npm test` covers archive recovery and history.

`npm run bench:ranking` compares BM25F-only, AUTO without fuzzy and full AUTO on
a small hand-authored synthetic fixture. It is a component diagnostic, not a
held-out relevance benchmark. [Current rationale and diagnostic results](docs/RANKING.md).
`npm run bench:perf` reports runtime/platform, first-call latency and 30 warm samples
(mean, p50, p95) at 284 and 2,000 skills. These are request-preparation timings,
not model, startup or terminal-redraw timings.

For interactive development, load the checkout with `pi -e ./src/index.ts` and
exercise status, audit, search and verbatim skill loading. CI defines Windows,
Linux and macOS jobs on Node 22.19 and the current 26.x; inspect the jobs for the
commit under review rather than treating a configured matrix as a passing run.

### Packed release qualification

Inspect the package allowlist before testing the distribution:

```bash
npm pack --dry-run
npm pack
```

Unpack the tarball outside the checkout, without package-local Pi host
dependencies. Use an isolated `PI_CODING_AGENT_DIR`; `PI_AGENT_DIR` alone does not
relocate Pi's install root. Point the artifact host tests at that absolute package
root with the test-only `PI_SKILL_OPTIMIZER_TEST_PACKAGE` variable, then run
`node --import tsx --test test/host-runtime.test.ts`. Leave the variable unset for
ordinary source-suite runs.

Run `npm run smoke:blackbox -- <absolute-unpacked-package-root>` with the pinned Pi host.
To qualify another installation of the same host, set `PI_CLI` to its CLI entry point.
The black-box fixture model is local and needs no provider key. Packed loader,
offline command and tool checks qualify the tested artifact and host pair; they
do not establish live-provider init quality.
CLI loading does not exercise TUI rendering. Renderer tests must also invoke the
registered render callbacks with the supported host context, including compact,
expanded and error results.

### Private real-model workflow

```bash
npm run corpus:build
npm run bench:real
```

These commands may send sanitized material to a real provider and incur cost. They are never invoked by `npm test`.

### Captured-request measurement

```bash
npm run measure <capture.json>
```

The command reports compact JSON UTF-8 bytes for the captured request and replays the runtime
catalog transform with its default configuration, first without prefetch and then with prefetch.
A capture does not supply the live session's permissions or profile. Token counts in this report
are estimates.

For a top-level `tools` array the report also ranks the ten largest declarations. It counts the
whole array, each complete declaration, and the encoded values of its description and parameter
schema. A Chat Completions function includes its outer `function` wrapper. Gemini function groups
contribute their wrapper to the array's framing bytes. Provider-specific entries stay in the total.

## Publication checklist

Before publishing a new result:

- record commit, date, runtime, provider, model revision, corpus revision, and seed;
- run paired variants against identical sanitized inputs;
- keep ordering, concurrency, and retry policy fixed;
- separate deterministic gates from model-quality metrics;
- state failed and unavailable fields;
- retain numerators and denominators behind published percentages;
- publish no raw input, output, secret, identifier, hostname, or path;
- carry no result from an earlier architecture into the AUTO table.

## Primary references

These sources guide the protocol; they are not project benchmark evidence.

- [Pi skills](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/skills.md)
- [Pi extensions and dynamic tools](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/extensions.md)
- [OpenAI tool search](https://developers.openai.com/api/docs/guides/tools-tool-search)
- [OpenAI prompt caching](https://developers.openai.com/api/docs/guides/prompt-caching)
- [Anthropic tool search](https://platform.claude.com/docs/en/agents-and-tools/tool-use/tool-search-tool)
- [Anthropic prompt caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching)
- [Gemini context caching](https://ai.google.dev/gemini-api/docs/caching)
- [MCP tools](https://modelcontextprotocol.io/specification/2025-06-18/server/tools)
- [MCP resources](https://modelcontextprotocol.io/specification/2025-06-18/server/resources)
- [OpenAI Codex skills](https://developers.openai.com/codex/skills)
