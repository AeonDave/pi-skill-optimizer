# Configuration and runtime reference

[Back to the README](../README.md)

## Installation and updates

Requires Pi 1.12.0 and Node.js 22.19 or newer. Development packages and host
integration tests target Pi 1.12.0. Pi supplies the runtime libraries.

```bash
pi install npm:@aeondave/pi-skill-optimizer
```

| Need | Command |
| --- | --- |
| Install only in this project | `pi install -l npm:@aeondave/pi-skill-optimizer` |
| Pin version 3.5.0 | `pi install npm:@aeondave/pi-skill-optimizer@3.5.0` |
| Update an unpinned install | `pi update npm:@aeondave/pi-skill-optimizer` |

Restart Pi after installing or updating, then run `/skill-optimizer` to inspect
status. Pinned installs stay pinned until you explicitly install another version.
Run `/skill-optimizer init` when you want generated catalog cards; installation
and ordinary startup do not start this model work.

### Moving from the unscoped package

The supported npm identity is `@aeondave/pi-skill-optimizer`. Use `pi list` to
inspect the installed sources. For a common unpinned personal installation:

```bash
pi remove npm:pi-skill-optimizer
pi install npm:@aeondave/pi-skill-optimizer
```

For pinned or Git installations, remove the exact old source shown by `pi list`.
Add `-l` to both commands for project-local installations. Keep only one source
enabled: Pi treats scoped, unscoped and Git packages as different identities.
Commands and optimizer configuration, profile and usage paths stay unchanged;
renaming the package alone does not require re-init. Explicitly generating v6
cards is a separate operation. Restart Pi after migrating.

## Runtime tools

| Tool | Purpose |
| --- | --- |
| `skill_search` | Paginated skill search plus exact `load`, contained `resource`, and explicit `location` actions |
| `optimizer_tool_search` | Search tools deferred by AUTO and eligible extension tools. Activate bounded matches additively |
| `retrieve_output` | Recover archived output or a deduplicated history result by opaque identifier |

Exact skill loading accepts only registered names. Resource and location resolution use canonical paths and containment checks to reject traversal and symlink escape. Search cursors bind to the query, catalog and ranked name order; a changed profile or usage prior that reorders results requires a new search, rather than duplicating or skipping a page. This is an exact local resolver guarantee, not a guarantee that the model will select the right skill; see the separate [ranking diagnostics](RANKING.md) and [live model trials](../BENCHMARK.md#live-model-skill-selection).

`excludeSkills` filters optimizer-managed discovery and search by case-insensitive name or prefix. For example, `["draft-*", "internal-notes"]` hides every name beginning with `draft-` as well as `internal-notes`. The same rules apply to the compact index, topic cards and recent-skill hints. Pi controls the prompt when native fallback applies. Explicit loading by the exact registered name remains case-sensitive and available. The three resolver tools return their content without another output-reduction pass, so full skill instructions and recovered originals remain readable.

### Tool search and host grants

Use `optimizer_tool_search` for tools deferred by AUTO and eligible extension tools configured with `deferred` or `codemode` exposure. Matching results activate additively. Unrelated fallback results only appear in the search page. AUTO defers a tool only while the model has never seen it in this conversation. It never defers tools you list in `defaultTools` or `alwaysTools`, Persona and Mind controls, or any tool of a delegated Persona worker. Use Pi's built-in `tool_search` and codemode `api()` for MCP discovery. Pi decides which MCP schemas can be declared to the model. The optimizer preserves Pi's active MCP tools and skips proactive deferral while codemode is active so scripts keep their callable tools.

When Pi or a persona removes active tools during a session, the remaining exact names become the optimizer's discovery baseline. Search and `alwaysTools` respect that selection. Pi can add individual tools again during the session. A new session, or another branch opened with `/tree`, starts from its own host selection. Search reports a tool as activated only when Pi confirms it is active.

Pi's built-in search can expose registered deferred tools independently. Use host tool exclusions
or the persona's execution policy to deny a capability.

Pi's `defaultTools` setting can enable the built-in `tool_search`. Pi's MCP extension also enables it when an enabled server uses deferred exposure.

## Commands

| Command | Purpose |
| --- | --- |
| `/skill-optimizer` | Show setup readiness, AUTO state, catalog budget, critical skills, usage prior, tool activation, provider telemetry, and savings |
| `/skill-optimizer init` | Generate or incrementally update routing hints, activation metadata, and semantic catalog cards |
| `/skill-optimizer init --keep` | Update visible skills without pruning names hidden in this session |
| `/skill-optimizer init --prune` | Explicitly approve missing-name removals, including matching shared usage |
| `/skill-optimizer cancel` | Cancel this session's running init and retain completed checkpoints |
| `/skill-optimizer audit` | Report description issues without editing source skills |

The optional setup hint is informational, not an error: ordinary routing works
without init. It appears on the first eligible interactive prompt, at most once
per profile scope, readiness state and init version in the current session.
Session metadata preserves that suppression across reload/resume. It is not sent
to the model and does not run init or incur model cost itself. Headless sessions,
disabled/out-of-scope routing and empty catalogs do not emit it. Status remains
available even after the hint has been shown. Nonempty hand-authored profiles
without generation metadata are treated as manual, not as a failed setup.

## Configuration

Global configuration lives at `~/.pi/agent/skill-optimizer/config.json`. In a workspace trusted by Pi, `.pi/skill-optimizer/config.json` can override it and the project profile can supply local cards. When Pi withholds trust, discovery and output processing use the global settings and profile. A trust change during `init` stops further model requests and checkpoint writes.

| Key | Default | Purpose |
| --- | ---: | --- |
| `catalogBudgetChars` | `8000` | Soft request-global budget for compact-index intents; generated tag directories are capped at `min(4000, this value)` characters per catalog |
| `intentMaxChars` | `96` | Maximum rendered intent length |
| `prefetchTarget` | `5` | Ordinary candidate ceiling in no-card mode; never a quota |
| `prefetchMin` | `3` | Compact ceiling (not a guaranteed count) for confident matches and [longer tasks with good lexical coverage](RANKING.md#discovery-has-two-profile-modes) |
| `prefetchMax` | `8` | Upper bound on configured no-card prefetch counts |
| `prefetchBudgetChars` | `6000` | No-card overlay budget for verbatim names and descriptions, not full skill instructions |
| `fuzzyCandidateLimit` | `8` | Bound for name and alias typo recovery |
| `alwaysSkills` | `[]` | Stable name hints in catalog mode; protected routing/prefetch choices in no-card mode |
| `excludeSkills` | `[]` | Skills intentionally removed from discovery |
| `providers` | `[]` | Provider allowlist; empty means all |
| `toolPrefetchMax` | `5` | Maximum proactive tool activation |
| `toolSearchPageSize` | `8` | Default and largest tool-search page, up to 50 |
| `alwaysTools` | `[]` | Keep matching baseline tools active and admit matching extension-deferred tools when AUTO plans tool selection |
| `historyDedupMinBytes` | `4096` | Minimum result size for history deduplication |
| `usageHalfLifeDays` | `30` | Usage-evidence decay half-life |
| `usageMaxEntries` | `2048` | Persistent usage-evidence bound |
| `usageStaleDays` | `180` | Age for pruning stale one-off evidence |
| `outputMode` | `"smart"` | `"off"`, `"smart"`, or guarded `"extract"` |
| `outputMaxLines` | `400` | Line-count activation threshold |
| `outputMaxBytes` | `16000` | UTF-8 byte activation threshold |
| `outputMinSavingsBytes` | `512` | Minimum absolute saving |
| `outputMinSavingsRatio` | `0.1` | Minimum relative saving |
| `outputTools` | `["*"]` | Eligible tool-name patterns |
| `outputModel` | `""` | Explicit model for guarded extraction |
| `outputExtractMinBytes` | `32000` | Minimum input size for extraction |
| `outputExtractExclude` | common listing commands | Skip model extraction by initial program name. Recognizes common launchers and quoted executable paths on a best-effort basis. Shell pipelines and scripts are not parsed. |
| `outputArchiveTtlHours` | `168` | Archive retention period |

Configuration is also available through `PI_SKILL_OPTIMIZER_*` environment variables. Lists are comma-separated. The bypass exists only as `PI_SKILL_OPTIMIZER_DISABLE` and uses boolean semantics; there is no `disable` configuration key. Output exceptions retain the exact names `PI_SKILL_OPTIMIZER_OUTPUT_MIN_SAVINGS_RATIO` and `PI_SKILL_OPTIMIZER_OUTPUT_EXCLUDE`.

Configuration refreshes at session start, before each agent run, and when you use a `/skill-optimizer` command. Provider and tool-result hooks reuse that snapshot instead of rereading files on every event. The environment bypass is checked immediately. Profile and usage state are retained separately; refreshing settings does not reset pending usage or telemetry.

## RTK coexistence

Ownership is decided per result:

| Result | Owner |
| --- | --- |
| Shell output already handled by RTK | RTK only |
| Shell output not handled by RTK | AUTO eligible |
| Read, web, MCP, and other eligible output with `retrieve_output` available | AUTO eligible |
| Pi-native truncation with continuation or a full-output file | Pi handles recovery |
| Already reduced output | No second reduction |

RTK markers in shell output indicate a previously handled result. A literal `[rtk]` in a file or web page is ordinary text. Explicit result metadata still takes precedence. RTK never changes skill discovery or dynamic tool activation.

## Telemetry and persistence

Provider telemetry records only authoritative usage fields:

```text
requests, input, output, cacheRead, cacheWrite, totalCost
```

If `usage.json` cannot be read, the optimizer reports the usage problem separately and keeps the readable profile and catalog. After fixing the file, run `/skill-optimizer` to refresh it. Savings from context preparation are queued until a response, tool result, status check or session shutdown, so a busy statistics lock cannot delay the first request.

AUTO does not infer cache hits from stable bytes. Characters, UTF-8 bytes, provider tokens, and cost remain separate metrics.

Output recovery uses the current user’s temporary directory. On POSIX, the archive directory is private to the effective UID. Existing receipts in the previous location remain readable while its directories are private and owned by the same account. If an archive cannot be saved safely, Pi keeps the full result.

Profile updates use atomic replacement with revision checks; usage and statistics merge lock-serialized additive deltas. Archive content is immutable and SHA-256 verified. A separate expiry record belongs to each archive: saving identical content may extend its retention, but a reader or project with a shorter TTL cannot shorten it. Legacy archives without expiry records get a fixed seven-day lifetime from their last modification; corrupt expiry records fail closed without deleting content. Usage evidence is bounded and decays over time.

Lock ownership is published atomically only after the complete record is synced.
A lock left by a killed process on this computer is recovered at the next write. One
process at a time may do so, and only after the operating system confirms that the owner
is gone; age is never proof. A lock written before 3.4 doesn't name its computer, so it
must also be an hour old. A lock from another computer or container, or with unreadable
content, stays. `/skill-optimizer` then shows that statistics are not saved and names the file:
stop the Pi processes using that data, remove only that `.lock` file, then retry. Do not
delete the profile, usage, stats or archive data.

Session start and exit also remove expired outputs and, after an hour, temporary files
left by killed processes.
Storage must support same-directory hard links (as on ordinary NTFS, APFS and
ext4 volumes); unsupported filesystems fail the write rather than weakening
locking. Network and unusual filesystems are not qualified by the local tests.

Recovery preserves original LF, CRLF, CR and mixed line endings, including the selected lines' terminators. A `retrieve_output` fragment contains up to 32 KiB of original UTF-8 text. For an oversized line window, the second text block gives a `startChar` continuation (zero-based UTF-16 offset, also in `details.nextChar`). When lines remain after the window, that second block names the next `startLine` instead. Repeat the same ID, start line and line count with that offset, concatenating **only the first text block** of each fragment until there is no continuation. Adjacent pages concatenate to the original text; asking past the end returns an empty page. Invalid Unicode strings containing unpaired UTF-16 surrogates are left unreduced rather than archived with replacement characters.

Nested codemode results retain their exact content and contribute zero output
savings. For top-level results AUTO preserves Pi's structured result when it
reduces text. Output and history use recovery handles only while `retrieve_output`
is active. Session history recovery admits 128 distinct artifacts. After that,
new duplicates stay verbatim and earlier handles still resolve.

## Privacy

- Normal hooks never collect a benchmark corpus.
- Corpus building and real-provider evaluation are explicit commands.
- Remote evaluation receives only validated, sanitized cases with keyed irreversible identifiers.
- Raw private sessions, catalogs, paths, credentials, hostnames, and account identifiers are not published.
- Generated profile queries are routing hints, not benchmark labels.
- Full output archives stay local.
- `.pi/skill-optimizer/benchmark/` must not be committed.

## Routing profile initialization

`init` uses the selected Pi model and may incur provider cost. In the TUI, two lines above the editor show progress independently of the footer or theme. The percentage counts only this run's validated, saved skills. When some cards are already current, a separate count shows overall coverage. The second line shows the batch, model, phase and cancel command. Retry numbers appear only on later attempts. After 15 seconds without stream activity, a quiet timer appears. The widget refreshes once per second. It never displays or records raw thinking or JSON.

Pi discovers skills at startup and on `/reload`. After changing skill files, run `/reload`, then `/skill-optimizer` to preview the next init. The status shows additions (`+`), updates or card repairs (`~`), and missing names (`-`). Status and init check registered files for missing paths and modification times newer than session start. If stale, reload before continuing. These checks cannot see newly added files or reliably detect edits with preserved timestamps. Only a name or description change affects the source hash.

A missing skill may be hidden by filters. In a filtered session, run `/skill-optimizer init --keep` to update visible skills while keeping absent names, cards, and usage. A manual project hint is not a request to regenerate current global cards. A version migration targets the owners in that scope. A project skill that shadows a different global source keeps the global card intact. Readiness describes the visible catalog; status lists missing names separately. Before removing saved metadata, the TUI asks for confirmation with a short preview. Declining stops the whole run before any profile write or model call. RPC and headless clients must explicitly use `/skill-optimizer init --prune` to accept removals, or `init --keep` to proceed without removing anything. This also skips the TUI confirmation. Use it only with a complete catalog. An empty catalog never clears a profile. No command deletes skill files. Removal-only runs need no model.

Status reports how many usage records are outside Pi's registered catalog. That number alone never triggers deletion: history is shared by all projects. Confirming removals (including via `init --prune`) also removes matching usage entries for retired global hashes after the profile is saved. The receipt shows `usage -N` when entries were removed. History is keyed by name, so a same-named skill in another workspace shares that record. Project-only names, skills still registered but disabled for model invocation, unrelated history and entries updated during confirmation are retained. The profile and history are separate atomic writes; a history write failure leaves the profile committed and reports a warning.

On success a single line shows the ready skill count and change counts, `already current`, or `scope repaired` for three seconds and disappears. Errors, incomplete runs and cancellation leave a notification and clear the widget immediately. RPC clients still receive explicit start and completion notifications for a generation run.

Use `/skill-optimizer cancel` to stop the current init without losing saved batches. Only one init can run per session. Session replacement, reload and shutdown cancel the operation and clear its widget. Late responses cannot save profiles or repaint an old session.

Initial batches contain at most 20 skills and 32 KiB of serialized skill JSON, including escaping and framing. Descriptions are kept complete; a single oversized skill remains intact in its own batch. This is a skill-input budget, not a cap on the full provider request, validation feedback, or model tokens.

Each batch gets up to two attempts: its first request and one retry. Response validation failures return bounded diagnostics to the model on retry. If the response remains invalid, init divides the batch into smaller groups, with at most eight additional calls shared by all subdivisions of each original batch: at most ten calls for that original group. These are implementation limits, not configuration keys. Progress labels such as `1/5.1` identify a subdivision. Network/provider failures do not trigger division, and cancellation or terminal quota errors stop the entire run. Every successful group is validated completely and checkpointed immediately; no partial invalid response is accepted. An `init incomplete` result reports the number left for retry and requires another explicit `/skill-optimizer init`; it does not schedule background work. The next init skips completed, unchanged owners.

Init validates exact per-batch `processedSkills` and card ownership, a successful provider stop reason, and every generated card before saving. The model must return only `summary` and `tags` for each card: a nonempty summary of at most 200 characters and one to three distinct IDs from the fixed 38-tag vocabulary. A distinguishing sentence is requested, but relevance and prose quality cannot be established by schema validation. The host computes the source hash from the exact skill name and description; the model cannot supply that hash or other card fields. Diagnostics identify bounded examples of missing, extra or duplicate coverage and invalid card fields without dumping the model response. `discipline` represents evidence-preserving reading, persistence, verification, safe judgment and related execution habits; `other` is used honestly when no supported topic tag fits, distinct from `unclassified` for missing or stale cards.

New or changed skills whose regeneration fails stay unhashed, and changed sources invalidate their stale routing hints. Known unchanged source hashes and existing v5 fields are retained across failed migration attempts. Missing or stale cards independently keep those owners incomplete and eligible for explicit retry; retaining an old source identity does not mark card generation successful. In a partial catalog, pending skills remain browsable through their current source descriptions under `unclassified`; without catalog metadata, the compatible index still covers them. Init also repairs global/project profile ownership without another model call. Ordinary discovery and skill browsing do not make hidden model calls.

The profile is optional. Without one, AUTO still uses the catalog's names and descriptions. A v5 profile (or another profile without current v1 catalog metadata) keeps the compatible compact name/intent TSV and lexical BM25F prefetch behavior until you explicitly run init. The extension does not upgrade it on startup. Init version 6 uses the current Pi model and can incur provider cost; card generation is not automatic.

Init version 6 retains the existing routing fields and optional `activation`
metadata, and adds `catalog` cards. The model uses the shared tag descriptions to
classify each installed skill; there are no per-language query keys, embeddings, or
extra per-turn provider requests. For example, `profile.json` may contain:

```json
{
  "catalog": {
    "version": 1,
    "cards": {
      "python-patterns": {
        "summary": "Apply Python idioms and safe implementation patterns.",
        "tags": ["programming"],
        "sourceHash": "<computed by the host>"
      }
    }
  },
  "activation": {
    "python-patterns": { "kind": "specialist", "tasks": ["software-change"] },
    "software-architecture": { "kind": "workflow", "tasks": ["software-design", "software-change"] },
    "test-driven-development": { "kind": "behavioral", "tasks": ["software-change"] }
  }
}
```

Cards and activation entries are profile data, not config keys. The model emits only
the card summary and canonical tags; the host binds the source hash to the exact
skill name and description. A missing or stale card uses a short summary derived
from the current description and appears under the `unclassified` browse tag until
an explicit init successfully regenerates it.

When current v1 catalog metadata exists, AUTO replaces the per-skill stable TSV with the
shared category directory and counts. The directory is a hint for the main model,
not a retrieval result: it does not automatically select or prefetch skills. Names
in `critical` and configured `alwaysSkills` remain stable hints only. The model can
choose tags and browse using `skill_search` (`match: "any"` or `"all"`); each full
JSON page is capped at 3,000 characters, so it may return fewer than the requested
page size. When tags are supplied, they define the complete result bucket and a
free-text `query` only orders within it, plus the explicit off-bucket rescue tail
described below; lexical mismatch must not veto candidates.
With no tags, `query` retains the existing lexical filtering and BM25F ranking,
and no lexical signal returns `total: 0` rather than a fabricated order. The
browser itself never matches text: it only consumes the ranker's `orderedNames`,
so a raw catalog browse (non-empty `query`, no `orderedNames`) returns the
**complete catalog in canonical order**. That full-browse contract is
deliberate: without a supplied ranking the browser can neither narrow the
catalog nor invent a rank. The wired `skill_search` path always supplies that
BM25F order, so it still abstains on no signal. Default first pages favor
supported matches over filler. A `browseOnly` flag on a query page means that no strong textual match leads the list; compare alternatives by meaning or load nothing. Use `nextCursor` for alternatives, specify
`pageSize` for broader results, or omit the query to browse a topic.
If a persona or host policy withholds `skill_search`, the optimizer preserves
Pi's native skill catalog instead of force-enabling its tool.

The directory shows counts per category, so catalog changes can change its stable
bytes. The 4,000-character cap applies per tag directory, and a directory that
cannot fit the configured limit is not substituted. See [catalog discovery and
ranking limits](RANKING.md) and [how AUTO works](ARCHITECTURE.md).
