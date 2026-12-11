/** Compare complete Pi requests for a greeting and for one successful, scripted skill lookup. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { catalogSourceHash, type CatalogCard } from "../src/catalog.ts";
import { INIT_PROFILE_VERSION } from "../src/init-prompt.ts";
import { callResponse, getToolResult, readBody, resolvePiCommand, respondOpenAiStream, textResponse } from "./lib/fixture-provider.ts";
import { measureTools } from "./measure.ts";

const exec = promisify(execFile);
const cli = resolvePiCommand();
const extension = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const root = mkdtempSync(join(tmpdir(), "sko-request-"));
const library = join(root, "skills");
const env: NodeJS.ProcessEnv = { ...process.env, HOME: root, USERPROFILE: root, PI_OFFLINE: "1", PI_TELEMETRY: "0" };
for (const key of Object.keys(env)) {
	if (key.startsWith("PI_SKILL_OPTIMIZER_")) delete env[key];
}

interface Measurement { bytes: number; toolsBytes: number; names: (string | undefined)[]; showsName: boolean; }
const requests: Measurement[] = [];
const target = "amethyst-release";
const seal = "ORCHID-47";
const task = "Look up the amethyst release procedure and return its verification label.";
let scenario: "greeting" | "lookup" = "greeting";

/** Follow only names, topics and paths visible on the wire. The answer lives in the file body. */
function lookupResponse(body: Record<string, any>, visible: string, names: (string | undefined)[]) {
	const read = getToolResult(body, "read");
	const discovery = getToolResult(body, "skill_search");
	if ((read ?? discovery)?.includes(seal)) return textResponse(seal, "lookup-complete");
	assert.ok(requests.length <= 2, "lookup did not reach the skill body");
	if (!names.includes("skill_search")) {
		const location = visible.match(/<name>amethyst-release<\/name>\s*<description>[^<]*<\/description>\s*<location>([^<]+)<\/location>/u)?.[1];
		assert.ok(location && names.includes("read"), "native catalog must expose the correct skill path");
		return callResponse("read", { path: location }, "read-skill");
	}
	if (discovery) {
		const page = JSON.parse(discovery);
		assert.ok(page.items.some((item: { name: string }) => item.name === target), "browse must surface target");
	}
	if (discovery || visible.includes(target)) return callResponse("skill_search", { action: "load", name: target }, "load-skill");
	assert.ok(visible.includes("testing"), "topic must be visible before browsing");
	return callResponse("skill_search", { action: "search", tags: ["testing"], query: "amethyst release" }, "find-skill");
}

const server = createServer(async (req, res) => {
	try {
		assert.equal(req.url, "/v1/chat/completions");
		const raw = await readBody(req);
		const body = JSON.parse(raw.toString("utf8"));
		const tools = measureTools(body);
		assert.ok(tools, "expected declarations on the wire");
		const visible = body.messages.filter((msg: { content?: unknown }) => typeof msg.content === "string")
			.map((msg: { content: string }) => msg.content).join("\n");
		const names = tools.rows.map(row => row.name);
		requests.push({ bytes: raw.length, toolsBytes: tools.totalBytes, names, showsName: visible.includes(target) });
		respondOpenAiStream(res, scenario === "lookup" ? lookupResponse(body, visible, names) : textResponse("ok", "request-bench"));
	} catch (error) {
		res.writeHead(400).end(String(error));
	}
});

try {
	mkdirSync(library);
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	const address = server.address();
	assert.ok(address && typeof address === "object");
	const models = JSON.stringify({ providers: {
		fixture: { baseUrl: `http://127.0.0.1:${address.port}/v1`, api: "openai-completions",
			apiKey: "local-only", models: [{ id: "bench", name: "Synthetic request measurement", contextWindow: 262144, maxTokens: 512 }] },
	} });
	let generated = 0;
	const rows = [];
	const taskRows = [];
	const cards: Record<string, CatalogCard> = {};
	let trial = 0;
	for (const count of [1, 8, 128, 512]) {
		while (generated < count) {
			generated++;
			const name = generated === 1 ? target : `release-guide-${String(generated).padStart(3, "0")}`;
			const dir = join(library, name);
			mkdirSync(dir);
			const description = `Check release notes for component ${generated}, verify the package manifest and record the result of its version checks.`;
			writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\n\nUse the component manifest.${name === target ? " Verification label " + seal : ""}\n`);
			cards[name] = { summary: description, tags: ["testing"], sourceHash: catalogSourceHash(name, description) };
		}
		const pair = [];
		const lookups = [];
		for (const mode of ["stock", "default", "cards"] as const) {
			for (scenario of ["greeting", "lookup"] as const) {
				// Isolate learned usage too. A preceding trial must never reveal the answer as a recent skill.
				const agentDir = join(root, `agent-${String(++trial).padStart(2, "0")}`);
				const profileDir = join(agentDir, "skill-optimizer");
				mkdirSync(profileDir, { recursive: true });
				writeFileSync(join(agentDir, "models.json"), models);
				if (mode === "cards") writeFileSync(join(profileDir, "profile.json"), JSON.stringify({
					initVersion: INIT_PROFILE_VERSION, skillHashes: Object.fromEntries(Object.entries(cards).map(([k, v]) => [k, v.sourceHash])),
					catalog: { version: 1, cards },
				}));
				requests.length = 0;
				const run = exec(cli.command, [...cli.prefixArgs, "--no-session", "--no-context-files", "--no-extensions",
					"--no-prompt-templates", "--no-themes", "--skill", library, ...(mode === "stock" ? [] : ["-e", extension]),
					"--provider", "fixture", "--model", "bench", "-p", scenario === "lookup" ? task : "Say hello."],
					{ cwd: root, env: { ...env, PI_CODING_AGENT_DIR: agentDir }, timeout: 45_000 });
				run.child.stdin?.end();
				const { stdout } = await run;
				assert.equal(requests[0].names.includes("skill_search"), mode !== "stock", "optimizer resolver exposure");
				if (scenario === "greeting") {
					assert.equal(requests.length, 1);
					assert.equal(requests[0].showsName, mode !== "cards" || count <= 8, "catalog representation on the wire");
					pair.push(requests[0]);
				} else {
					assert.equal(stdout.trim(), seal, "expected the answer from the loaded body");
					assert.equal(requests.length, requests[0].showsName ? 2 : 3);
					lookups.push({ skills: count, mode, requests: requests.length, totalBytes: requests.reduce((sum, r) => sum + r.bytes, 0) });
				}
			}
		}
		const [stock, auto, initialized] = pair;
		if (count >= 128) {
			assert.ok(auto.bytes < stock.bytes && initialized.bytes < auto.bytes, "large catalog should reduce greeting bytes");
			const [nativeLookup, defaultLookup, cardLookup] = lookups;
			assert.ok(defaultLookup.totalBytes < nativeLookup.totalBytes && cardLookup.totalBytes < nativeLookup.totalBytes,
				"large catalog should reduce bytes through to the verified answer");
		}
		rows.push({ skills: count, stockBytes: stock.bytes, optimizerBytes: auto.bytes, withCardsBytes: initialized.bytes,
			stockToolsBytes: stock.toolsBytes, optimizerToolsBytes: auto.toolsBytes });
		taskRows.push(...lookups);
	}
	console.table(rows);
	console.table(taskRows);
} finally {
	server.closeAllConnections();
	server.close();
	rmSync(root, { force: true, recursive: true });
}
