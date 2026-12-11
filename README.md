# pi-skill-optimizer

![pi-skill-optimizer: a whole library, just the skills you need](assets/banner.png)

Keep a large skill library installed and let Pi look up what it needs. Pi already reads skill instructions on demand. Skill Optimizer also reduces the catalog Pi sends on each request, brings deferred tools into view, and lets the model recover the exact text of a shortened result. [About Pi](https://github.com/earendil-works/pi)

## Install

Requires **Pi 1.9.1+** and **Node.js 22.19+**.

```bash
pi install npm:@aeondave/pi-skill-optimizer
```

Restart Pi and check its status with the following command.

```text
/skill-optimizer
```

The defaults work immediately. For project-local installs, version pinning and upgrades, see [installation and updates](docs/CONFIGURATION.md#installation-and-updates).

## Features

| When you want to… | What Pi can do |
|---|---|
| Find instructions for an unfamiliar task | Search eligible skills locally, browse a prepared topic, or load a known skill and its resources by name. Workers keep instructions already selected by their parent. |
| Use a tool that starts out hidden from the model | Discover a deferred extension tool with `optimizer_tool_search`. Pi keeps control of MCP, `codemode`, and the tools each worker is allowed to use. |
| Check a detail from a long command result | Read the shorter result first, then use `retrieve_output` to recover an exact passage. Later copies of the same large output can refer back to the original. |
| See what the optimizer changed | Open `/skill-optimizer` for the latest catalog choice, estimated savings and reported provider usage. Use `/skill-optimizer audit` to spot descriptions that are hard to search. |

## When does it pay off?

In a benchmark with **about 400 simulated skills**, one model answered all six tasks correctly in each mode and loaded only the skills each task needed. The provider reported these totals across the six tasks. [Benchmark setup and cache breakdown](BENCHMARK.md#live-model-skill-selection)

| Catalog the model saw | Input tokens, including cache reads | Model requests |
|---|---:|---:|
| Native Pi | 252,123 | 11 |
| Compact index | 36,989 | 11 |
| Prepared topic cards | 17,814 | 15 |

Topic cards used **52% fewer input tokens than the compact index** and took four extra requests. Small libraries have less to gain. With one installed skill, the optimizer added 1.9 kB to the first Pi request. [Complete request measurements](BENCHMARK.md#complete-first-request-on-pi-191)

For authors maintaining large libraries, the duplicate-description audit fell from **6.15 s to 0.13 s** on 10,000 mixed synthetic descriptions, with the same 1,398 duplicate findings in the same order. [Audit timings and memory use](BENCHMARK.md#duplicate-description-audit-speed)

## Give Pi a map of your library

Run the optional setup to organize your installed skills into browsable topics.

```text
/skill-optimizer init
```

**Init uses your current Pi model and may incur provider cost.** A panel above the editor shows saved progress, the current batch and model, elapsed time, and provider activity while it works.

Init saves each completed batch. To pause setup, run the following command.

```text
/skill-optimizer cancel
```

Run init again to finish missing work or refresh changed skills. It saves the generated topic cards in the optimizer profile. Everyday discovery runs locally, and Pi's main model chooses which skills to load. If two skills sound alike, put the input format or condition that distinguishes them in their descriptions. Init reads those descriptions when it creates the cards.

If your request and the skill descriptions use different languages, Pi can browse a topic or search in the language of the descriptions. The local text search can miss an otherwise relevant skill. [English and Italian search results](BENCHMARK.md#indirect-queries-on-a-public-skill-catalog)

Reduced results keep their originals in local archives for seven days by default. Collecting a benchmark corpus requires an explicit command. [Privacy and persistence](docs/CONFIGURATION.md#telemetry-and-persistence)

## Explore further

- [Configuration and command reference](docs/CONFIGURATION.md) — setup, controls, and everyday troubleshooting.
- [How AUTO works](docs/ARCHITECTURE.md) — discovery, dynamic tools, output recovery, and guarantees.
- [Ranking decisions](docs/RANKING.md) — selection behavior and relevance limits.
- From a source checkout, run `npm run measure -- capture.json` to see which tool definitions occupy the most bytes in a saved provider request, including their descriptions and parameter schemas. [Measurement guide and examples](BENCHMARK.md#captured-request-measurement)
- [Changelog](CHANGELOG.md) — release history.

MIT. See [LICENSE](LICENSE).
