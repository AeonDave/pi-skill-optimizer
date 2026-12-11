/** Run with `node --import tsx scripts/audit-bench.ts`. Synthetic data and isolated runs. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import { auditSkillDescriptions, type Skill } from "../src/skills.ts";
import { exhaustiveDescriptionDuplicates } from "./lib/description-audit-oracle.ts";

const topics = ["catalog", "calendar", "delivery", "research", "letter", "manifest", "archive", "accessibility", "inventory", "prestampa", "étiquetage", "編集"];
type Workload = "mixed" | "dense" | "dense-groups";

function fixture(count: number, workload: Workload): Skill[] {
	const docs: Skill[] = [];
	for (let index = 0; index < count; index++) {
		const topic = topics[index % topics.length]!;
		const id = index.toString(36).padStart(3, "0");
		const scope = workload === "dense-groups" ? topic : id;
		let description = `Use when reviewing ${topic} handoffs. Compare dossier${scope} fields with baseline${scope} rules, record signoff${scope} evidence and verify the assembled package before delivery.`;
		if (workload === "dense") {
			description = "Use when reviewing a catalog handoff. Compare documented fields against repository rules, record acceptance evidence and verify the assembled package before delivery.";
			if (index % 2 === 1) description += " Check.";
		} else if (workload === "mixed") {
			if (index % 7 === 0) description += " Inspect downstream dependencies and confirm calendar ownership before closing the checklist.";
			if (index > 0 && index % 11 === 0) description = docs[index - 1]!.description;
			else if (index > 0 && index % 17 === 0) description = `${docs[index - 1]!.description} Recheck.`;
			else if (index % 31 === 0) description = index % 2 ? "No details." : "";
		}
		docs.push({ name: `guide-${index}`, description, location: "" });
	}
	return docs;
}

const iterations = 3;
function auditedDuplicates(skills: readonly Skill[]): Array<[string, string | undefined]> {
	return auditSkillDescriptions(skills).issues.filter(({ code }) => code === "duplicate_description")
		.map(({ name, relatedSkill }) => [name, relatedSkill]);
}

if (process.argv[2] === "--worker") {
	const optimized = process.argv[3] === "optimized";
	const count = Number(process.argv[4]);
	const workload = process.argv[5] as Workload;
	const docs = fixture(count, workload);
	const audit = optimized ? auditedDuplicates : exhaustiveDescriptionDuplicates;
	audit(docs.slice(0, 300));
	let output: ReturnType<typeof audit> | undefined;
	const samples = Array.from({ length: iterations }, () => {
		global.gc?.();
		const cpuStart = process.cpuUsage();
		const start = performance.now();
		output = audit(docs);
		const elapsedMs = performance.now() - start;
		const { user, system } = process.cpuUsage(cpuStart);
		return { elapsedMs, cpuMs: (user + system) / 1000 };
	});
	assert.ok(output);
	const digest = createHash("sha256").update(JSON.stringify(output)).digest("hex");
	const median = (key: keyof typeof samples[number]) => +samples.map((sample) => sample[key]).sort((a, b) => a - b)[1]!.toFixed(2);
	console.log(JSON.stringify({ digest, duplicates: output.length,
		elapsedMs: median("elapsedMs"), cpuMs: median("cpuMs"), peakRssKiB: process.resourceUsage().maxRSS }));
} else {
	console.log(`Description audit | ${process.platform}/${process.arch} Node ${process.version} | median ${iterations} runs, isolated process peak RSS`);
	console.log("Reference measures tokenization and exhaustive duplicate search. Current timings include the full audit and duplicate projection.");
	for (const workload of ["mixed", "dense", "dense-groups"] as const) {
		for (const count of [2_000, 10_000]) {
			const run = (implementation: string) => JSON.parse(execFileSync(process.execPath,
				["--expose-gc", "--import", "tsx", process.argv[1]!, "--worker", implementation, String(count), workload], { encoding: "utf8" }));
			const { digest: expected, duplicates, ...original } = run("original");
			const { digest: actual, ...measured } = run("optimized");
			assert.equal(actual, expected, "every duplicate and its earliest related skill must match the exhaustive oracle");
			const { duplicates: _duplicates, ...optimized } = measured;
			console.log(JSON.stringify({ workload, count, duplicates, original, optimized, speedup: +(original.elapsedMs / optimized.elapsedMs).toFixed(2) }));
		}
	}
}
