/** Offline external-validity check. Pass a local clone of anthropics/skills containing the pinned commit. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { planSkillPrefetch, searchSkillCatalog } from "../src/skills.ts";

const checkout = process.argv[2];
if (!checkout) throw new Error("Pass the local path of the anthropics/skills Git repository.");
const commit = "c82f95bc9d46711013adb11f692bcd915f559ce0";
const names = ["brand-guidelines", "canvas-design", "docx", "internal-comms", "pdf", "pptx", "theme-factory", "xlsx"];
const skills = names.map(name => {
	const source = execFileSync("git", ["-C", checkout, "cat-file", "blob", `${commit}:skills/${name}/SKILL.md`], { encoding: "utf8" });
	const { frontmatter } = parseFrontmatter(source);
	assert.equal(frontmatter.name, name);
	assert.ok(typeof frontmatter.description === "string" && frontmatter.description.trim());
	return { name, description: frontmatter.description, location: "" };
});

// Queries and labels were fixed before reading the descriptions. Null denotes an out-of-scope task.
const cases: readonly (readonly [string, string | null, string])[] = [
	["en", "xlsx", "Build a recurring timetable that totals units and recalculates those totals when individual cell values change."],
	["it", "xlsx", "Prepara una tabella con prezzi e quantità. Quando modifico una singola cella, anche il totale deve ricalcolarsi."],
	["en", "pdf", "Recover tabular figures from the scanned pages in a locked-layout invoice bundle."],
	["it", "pdf", "Unisci pagine scansionate in un unico fascicolo a impaginazione fissa e recupera il testo delle fatture."],
	["en", "pptx", "Prepare visuals for an investor talk and attach speaker notes to each slide while keeping the deck individually editable."],
	["it", "pptx", "Prepara una sequenza di diapositive con note per il relatore e consenti di riordinare le singole schermate."],
	["en", "docx", "Revise an editable manuscript so reviewers can see tracked insertions and deletions alongside their comments."],
	["it", "docx", "Correggi una bozza con il controllo delle revisioni, conservando i commenti dei revisori a margine."],
	["en", "brand-guidelines", "Apply Anthropic's visual identity to a memo and use the sanctioned typography and institutional colors."],
	["en", "internal-comms", "Draft an employee-facing milestone update and a FAQ about the rollout to send inside the company."],
	["en", null, "Solve 2x plus 7 equals 17, and return a single number."],
	["en", null, "Debug a Go HTTP handler returning the wrong status code under concurrent requests."],
	["it", null, "Dimmi quante lune ha Marte e dammi i loro nomi."],
];

console.table(cases.map(([language, expected, query]) => {
	const { selected } = planSkillPrefetch(skills, query, {
		targetTopK: DEFAULT_CONFIG.prefetchTarget, minTopK: DEFAULT_CONFIG.prefetchMin, maxTopK: DEFAULT_CONFIG.prefetchMax,
		fullRenderBudgetChars: DEFAULT_CONFIG.prefetchBudgetChars, fuzzyCandidateLimit: DEFAULT_CONFIG.fuzzyCandidateLimit,
	});
	const { items } = searchSkillCatalog(skills, query, { fuzzyCandidateLimit: DEFAULT_CONFIG.fuzzyCandidateLimit });
	const rank = items.findIndex(item => item.name === expected) + 1;
	return { language, expected, first: items[0]?.name ?? null, rank: rank || null, prefetched: selected.map(item => item.name).join(", ") };
}));
