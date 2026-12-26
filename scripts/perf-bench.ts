import { performance } from "node:perf_hooks";

import { DEFAULT_CONFIG } from "../src/config.ts";
import { deduplicateToolResultHistory } from "../src/history.ts";
import { parseSkills } from "../src/skills.ts";
import { optimizePayload } from "../src/optimize.ts";
import { createUsageCollector } from "../src/usage.ts";

function catalog(count: number): string {
	const entries = Array.from({ length: count }, (_, index) => [
		"<skill>",
		`<name>skill-${index}</name>`,
		`<description>Workflow ${index} for ${index % 17 === 0 ? "incident response logs" : "deterministic engineering support"}. ${"Detailed routing and verification guidance. ".repeat(3)}</description>`,
		`<location>/synthetic/skill-${index}/SKILL.md</location>`,
		"</skill>",
	].join("\n"));
	return `<available_skills>\n${entries.join("\n")}\n</available_skills>`;
}

function payload(skillCount: number): unknown {
	const messages = Array.from({ length: 200 }, (_, index) => ({
		role: index % 2 === 0 ? "user" : "assistant",
		content: `historical message ${index} with bounded ordinary context`,
	}));
	messages.push({ role: "user", content: "triage an incident from logs" });
	return { system: catalog(skillCount), messages };
}

function measure(skillCount: number, iterations: number, request: unknown = payload(skillCount)): void {
	// Match the hook's registry-ownership checks. Only the first invocation
	// at a new catalog size is cold; later history fixtures reuse the same XML.
	const config = { ...DEFAULT_CONFIG, skillSources: parseSkills(catalog(skillCount)) };
	const startCold = performance.now();
	const cold = optimizePayload(request, config);
	const coldMs = performance.now() - startCold;
	if (cold.removedChars <= 0 || cold.catalogNames.length !== skillCount) {
		throw new Error(`performance fixture failed for ${skillCount} skills`);
	}
	if (cold.removedChars !== JSON.stringify(request).length - JSON.stringify(cold.next).length) {
		throw new Error("reported savings differ from the serialized request");
	}
	const samples: number[] = [];
	for (let index = 0; index < iterations; index += 1) {
		const start = performance.now();
		const result = optimizePayload(request, config);
		samples.push(performance.now() - start);
		if (result.removedChars !== cold.removedChars) throw new Error("non-deterministic optimized size");
	}
	const steadyMs = samples.reduce((total, value) => total + value, 0) / samples.length;
	samples.sort((left, right) => left - right);
	const percentile = (fraction: number): number => samples[Math.ceil(samples.length * fraction) - 1];
	console.log(`${skillCount} skills | first ${coldMs.toFixed(2)} ms | steady ${steadyMs.toFixed(2)} ms | p50 ${percentile(0.5).toFixed(2)} ms | p95 ${percentile(0.95).toFixed(2)} ms | n=${iterations} | removed ${cold.removedChars} chars`);
}

console.log(`Synthetic request latency | ${process.platform}/${process.arch} | Node ${process.version} | not UI/model latency`);
measure(284, 30);
measure(2_000, 30);

for (const count of [0, 256]) {
	console.log(`Unchanged history | ${count} tool results of 24,000 characters`);
	measure(400, 30, { messages: [
		{ role: "system", sections: { skills: catalog(400) } },
		{ role: "user", content: "triage an incident from logs" },
		...Array.from({ length: count }, (_, i) => ({
			role: "toolResult", toolName: "read", content: [{ type: "text", text: String(i).padEnd(24_000, "x") }],
		})),
	] });
}

/** Context also deduplicates results before optimizePayload. Time that work separately. */
function measureHistory(duplicates: number): void {
	const unique = Array.from({ length: 256 }, (_, i) => ({
		toolName: "read", content: [{ type: "text", text: String(i).padEnd(24_000, "x") }],
	}));
	const results = [...unique, ...unique.slice(0, duplicates)];
	const samples: number[] = [];
	for (let i = 0; i <= 30; i++) {
		const start = performance.now();
		const result = deduplicateToolResultHistory(results, { maxArtifacts: 128 });
		if (i) samples.push(performance.now() - start);
		if (result.duplicates !== duplicates || result.artifacts.length !== duplicates) throw new Error("history coverage changed");
	}
	samples.sort((a, b) => a - b);
	console.log(`History dedup | 256 unique x 24,000 chars + ${duplicates} copies | p50 ${samples[14].toFixed(2)} ms | p95 ${samples[28].toFixed(2)} ms`);
}
measureHistory(0);
measureHistory(20);

// Pi emits message_end once per delivered message. Build the registry matcher once per turn.
const names = Array.from({ length: 500 }, (_, i) => `skill-${i}`);
const messages = Array.from({ length: 200 }, (_, i) => ({
	role: "user", content: `Ordinary human message ${i} about deterministic engineering support${i % 25 ? "" : " /skill:skill-" + i}`,
}));
const start = performance.now();
for (let i = 0; i < 10; i++) {
	const collect = createUsageCollector(names);
	let found = 0;
	for (const message of messages) found += collect([message]).length;
	if (found !== 8) throw new Error(`expected 8 explicit mentions, got ${found}`);
}
const perRun = (performance.now() - start) / 10;
console.log(`Usage | 500 skills x 200 delivered messages | ${perRun.toFixed(2)} ms per run including setup`);
if (perRun > 25) throw new Error("usage evidence exceeded the 25 ms budget");
