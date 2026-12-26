# pi-skill-optimizer

![pi-skill-optimizer: a whole library, just the skills you need](assets/banner.png)

Keep a large skill library installed and let Pi look up what it needs. Pi already reads skill instructions on demand. Skill Optimizer also reduces the catalog Pi sends on each request, brings deferred tools into view, and lets the model recover the exact text of a shortened result. [About Pi](https://github.com/earendil-works/pi)

## Install

Requires **Pi 1.12.0+** and **Node.js 22.19+**.

```bash
pi install npm:@aeondave/pi-skill-optimizer
```

Restart Pi and check its status with the following command.

```text
/skill-optimizer
```

The defaults work immediately. **Upgrading from 3.4.0?** Version 3.5.0 keeps your existing profile. Run `pi update npm:@aeondave/pi-skill-optimizer` for an unpinned npm install, then restart Pi. For a local checkout, run `/reload` after updating the source. No new `init` is needed just for this upgrade. See [installation and updates](docs/CONFIGURATION.md#installation-and-updates).

## Features

| When you want to… | What Pi can do |
|---|---|
| Find instructions for an unfamiliar task | Search eligible skills locally, browse a prepared topic, or load a known skill and its resources by name. Workers keep instructions already selected by their parent. |
| Use a tool that starts out hidden from the model | Discover a deferred extension tool with `optimizer_tool_search`. A tool the model has already seen stays available, also after you resume the session. Pi keeps control of MCP, `codemode`, and the tools each worker is allowed to use. |
| Check a detail from a long command result | Read the shorter result first, then use `retrieve_output` to recover an exact passage. Later copies of the same large output can refer back to the original. |
| See what the optimizer changed | Open `/skill-optimizer` for the latest catalog choice, estimated savings and reported provider usage. Use `/skill-optimizer audit` to spot descriptions that are hard to search. |

## When does it pay off?

On Pi 1.12.0, version 3.5.0 reduced median local preparation time for 2,000 skills from **29.98 ms to 5.75 ms** compared with 3.4.0. Aggregate retrieval scores on the same 3,799 evaluation queries were unchanged. These are [local measurements](BENCHMARK.md#cost-of-unchanged-history), not provider latency or cache hits.

In an earlier benchmark with **about 400 simulated skills**, one model answered all six tasks correctly in each mode and loaded only the skills each task needed. The provider reported these totals across the six tasks. [Benchmark setup and cache breakdown](BENCHMARK.md#live-model-skill-selection)

| Catalog the model saw | Input tokens, including cache reads | Model requests |
|---|---:|---:|
| Native Pi | 252,123 | 11 |
| Compact index | 36,989 | 11 |
| Prepared topic cards | 17,814 | 15 |

Topic cards used **52% fewer input tokens than the compact index** and took four extra requests. Small libraries have less to gain. With one installed skill, the optimizer added 1.7 kB to the first Pi request. [Complete request measurements](BENCHMARK.md#complete-first-request)

In a [public retrieval test](BENCHMARK.md#retrieval-on-public-skill-descriptions) with 5,648 skill descriptions, the first result matched an expected skill on **67.4%** of evaluation tasks, up from 23% in 3.2.4. Tasks that need several skills are harder. Use a second, more specific search if a step is missing.

See also [long-session timings](BENCHMARK.md#cost-of-unchanged-history) and [duplicate-description audit performance](BENCHMARK.md#duplicate-description-audit-speed).

## Give Pi a map of your library

**No setup is required.** Pi starts with a compact index of eligible skill names, searches their descriptions locally and can load a skill by exact name. Suggestions can be empty. A focused search returns the strongest matches first; use the cursor to see alternatives. For large libraries or tasks in several languages, you can also prepare topic cards.

```text
/skill-optimizer init
```

**Init uses your current Pi model and may incur provider cost.** Two lines above the editor track saved skills, the current batch, model activity and elapsed time. The success message disappears after three seconds. Run `/skill-optimizer` for the full profile summary.

Init saves each completed batch. To pause setup, run the following command.

```text
/skill-optimizer cancel
```

After adding, editing or removing skill files, run `/reload` first. Use `/skill-optimizer` to preview changes, then `/skill-optimizer init` to apply them. The result shows added, updated and removed counts (for example, `+2 ~3 -1`) or `already current`. Confirm removals only if Pi has loaded the full library. In a filtered session, use `/skill-optimizer init --keep` to update visible skills without removing hidden ones. [Removal safeguards and RPC](docs/CONFIGURATION.md#routing-profile-initialization)

Run init again to finish missing work or refresh changed skills. Skills without a current card remain available under `unclassified`. If two skills sound alike, include the condition that distinguishes them in their descriptions.

For example, given “Unisci i documenti scansionati”, the model can browse `office` and compare English summaries even when a text search finds no shared words. The plugin needs no translations or extra model call to choose a topic. [Multilingual trial with and without init](BENCHMARK.md#multilingual-discovery-with-and-without-init)

Reduced results keep their originals in local archives for seven days by default. Files and locks left by a Pi that was killed are cleaned up automatically. Collecting a benchmark corpus requires an explicit command. [Privacy and persistence](docs/CONFIGURATION.md#telemetry-and-persistence)

## Explore further

- [Configuration and command reference](docs/CONFIGURATION.md) — setup, controls, and everyday troubleshooting.
- [How AUTO works](docs/ARCHITECTURE.md) — discovery, dynamic tools, output recovery, and guarantees.
- [Ranking decisions](docs/RANKING.md) — selection behavior and relevance limits.
- From a source checkout, run `npm run measure -- capture.json` to see which tool definitions occupy the most bytes in a saved provider request, including their descriptions and parameter schemas. [Measurement guide and examples](BENCHMARK.md#captured-request-measurement)
- [Changelog](CHANGELOG.md) — release history.

MIT. See [LICENSE](LICENSE).
