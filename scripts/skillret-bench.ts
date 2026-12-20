/** Opt-in retrieval diagnostic. No local skills, executable skill files or model calls. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { planSkillPrefetch, renderSkillPrefetch } from "../src/skills.ts";

if (process.argv[2] !== "--public") throw new Error("Pass --public to stream the pinned SkillRet test files from Hugging Face.");
const revision = "6583d7d2ed07644d0fb8938ed8178f3a7dc42a12";
const hashes = {
	skills: "1960453e422e4ba01977197580934ca3c02b2ac302dfa9c0d074707d961b7c81",
	queries: "4d07a35f40e597f8468c6dab480c95a1f9b40ecbde80274081ba2e7c643d0f6d",
};

async function readRows<T>(name: keyof typeof hashes, project: (row: T) => T): Promise<T[]> {
	const url = `https://huggingface.co/datasets/ThakiCloud/SKILLRET/resolve/${revision}/data/${name}/test.jsonl`;
	const response = await fetch(url, { signal: AbortSignal.timeout(180_000) });
	if (!response.ok || !response.body) throw new Error(`${name} download failed (HTTP ${response.status})`);
	const stream = Readable.fromWeb(response.body);
	const hash = createHash("sha256");
	const lines = createInterface({ input: stream, crlfDelay: Infinity });
	stream.on("data", (chunk) => hash.update(chunk));
	const rows: T[] = [];
	for await (const line of lines) if (line.trim()) rows.push(project(JSON.parse(line)));
	assert.equal(hash.digest("hex"), hashes[name], `unexpected ${name} fixture`);
	return rows;
}

const rows = await readRows<{ id: string; name: string; description: string }>("skills",
	({ id, name, description }) => ({ id, name, description }));
const queries = await readRows<{ query: string; skill_ids: string[] }>("queries",
	({ query, skill_ids }) => ({ query, skill_ids }));

// SkillRet identifies targets by ID. Pi resolves by name, so exclude ambiguous owners.
const counts = new Map<string, number>();
for (const { name } of rows) counts.set(name, (counts.get(name) ?? 0) + 1);
const eligible = rows.filter(({ name, description }) => counts.get(name) === 1 && name?.trim() && description?.trim());
const byId = new Map(eligible.map(({ id, name }) => [id, name]));
const skills = eligible.map(({ name, description }) => ({ name, description, location: "" }));
const cases = queries.filter(({ skill_ids }) => skill_ids.length && skill_ids.every((id) => byId.has(id)));
console.log(`${skills.length} unambiguous skills, ${cases.length} eligible queries. Name and description only.`);

function counters() {
	return { queries: 0, top1: 0, any5: 0, all5: 0, all10: 0, firstPageAll: 0,
		targets: 0, selected: 0, correct: 0, prefetchedAll: 0, prefetchChars: 0 };
}
const scores = { calibration: counters(), heldOut: counters(), singleHeldOut: counters(), multiHeldOut: counters() };
for (const [i, { query, skill_ids }] of cases.entries()) {
	const plan = planSkillPrefetch(skills, query, {
		fuzzyCandidateLimit: DEFAULT_CONFIG.fuzzyCandidateLimit,
		minTopK: DEFAULT_CONFIG.prefetchMin,
		targetTopK: DEFAULT_CONFIG.prefetchTarget,
		maxTopK: DEFAULT_CONFIG.prefetchMax,
		fullRenderBudgetChars: DEFAULT_CONFIG.prefetchBudgetChars,
	});
	const top = plan.ranked.slice(0, 10).map(({ skill }) => skill.name);
	const names = skill_ids.map((id) => byId.get(id)!);
	const positions = names.map((name) => top.indexOf(name) + 1 || Infinity);
	const prefetchChars = renderSkillPrefetch(plan).length;
	const correct = plan.selectedNames.filter(name => names.includes(name)).length;
	const groups = i % 23 === 0 ? [scores.calibration]
		: [scores.heldOut, positions.length === 1 ? scores.singleHeldOut : scores.multiHeldOut];
	for (const group of groups) {
		group.queries++;
		group.top1 += Number(positions.includes(1));
		group.any5 += Number(Math.min(...positions) <= 5);
		group.all5 += Number(Math.max(...positions) <= 5);
		group.all10 += Number(Math.max(...positions) <= 10);
		group.firstPageAll += Number(Math.max(...positions) <= Math.min(10, plan.focusCount || 3));
		group.targets += names.length;
		group.selected += plan.selectedNames.length;
		group.correct += correct;
		group.prefetchedAll += Number(names.every((name) => plan.selectedNames.includes(name)));
		group.prefetchChars += prefetchChars;
	}
}
console.table(scores);
