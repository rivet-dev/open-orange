// `pnpm api:check` compares Orange's public surface with the snapshots in `api-surface/`, and
// `pnpm api:check --write` updates them. The surface is what users and stored data depend on: the
// package entry points, the help of Orange's own commands, the Wrangler configuration Orange
// accepts, the environment variables it reads, the `cloudflare:*` modules and Workers globals, its
// routes, and the names and IDs it derives for stored data. A difference prints `BREAK:` for each
// removed or changed line and `ADD:` for each new one, and exits 1.
//
// It runs in one process with no network: it calls Orange's own functions and reads its source.
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { runOrange } from "../src/bin.js";
import { createTheme } from "../src/cli/theme.js";
import { renderDeployHelp } from "../src/commands/deploy.js";
import { cronTriggerUrl, renderDevHelp } from "../src/commands/dev-output.js";
import { renderDoctorHelp } from "../src/commands/doctor.js";
import { renderMcpHelp } from "../src/commands/mcp.js";
import { renderMigrateHelp } from "../src/commands/migrate.js";
import { accountCommands, renderAccountHelp } from "../src/commands/rivet-account.js";
import { renderServeHelp } from "../src/commands/serve.js";
import { runtimeModuleArtifacts, runtimeModuleEntrypoints } from "../src/build/rewrite-module-imports.js";
import {
	collectUnsupportedConfiguration,
	resolveModuleRules,
	supportedMigrationKeys,
	unsupportedArrayConfigKeys,
	unsupportedRecordConfigKeys,
	unsupportedValueConfigKeys,
} from "../src/config/load-wrangler.js";
import { deploymentDigest } from "../src/runtime/deployment.js";
import { durableObjectActorName } from "../packages/runtime-node/src/bindings/durable-objects/actor-routing.js";
import { durableObjectAlarmTable } from "../packages/runtime-node/src/bindings/durable-objects/alarm-storage.js";
import { createDurableObjectIdScope } from "../packages/runtime-node/src/bindings/durable-objects/id.js";
import { durableObjectNamespaceKey } from "../packages/runtime-node/src/bindings/durable-objects/namespace.js";
import { openOrangeInternalHeaderPrefix } from "../packages/runtime-node/src/bindings/durable-objects/transport-head.js";
import {
	cacheClassName,
	d1DatabaseClassName,
	kvNamespaceClassName,
	r2BucketClassName,
	rateLimitClassName,
} from "../packages/runtime-node/src/bindings/internal-objects.js";
import { workflowEngineClassName } from "../packages/runtime-node/src/bindings/workflows/engine-object.js";
import { inboundEmailPath } from "../packages/runtime-node/src/events/email.js";
import { globalManifest } from "../packages/runtime-node/src/globals/manifest.js";
import { cronActorName } from "../packages/runtime-node/src/internal-actors/cron.js";
import { queueActorName } from "../packages/runtime-node/src/internal-actors/queue.js";
import { tailActorName } from "../packages/runtime-node/src/internal-actors/tail.js";
import { readinessPath } from "../packages/runtime-node/src/internal/runtime-drain.js";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const defaultSnapshotDir = join(repoRoot, "api-surface");

/** Snapshot file name, such as `help/deploy.txt`, to its lines. */
export type Surface = Map<string, string[]>;

const sorted = (lines: Iterable<string>): string[] => [...new Set(lines)].sort();

function packageSurface(): string[] {
	const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as {
		bin: Record<string, string>;
		engines: Record<string, string>;
		exports: unknown;
	};
	return sorted([
		...Object.entries(pkg.bin).map(([name, path]) => `bin ${name} ${path}`),
		...Object.entries(pkg.engines).map(([name, range]) => `engines ${name} ${range}`),
		`exports ${JSON.stringify(pkg.exports)}`,
	]);
}

// Help is kept as printed, in order, without color: a pipe gets the same text.
async function helpSurface(): Promise<Map<string, string>> {
	delete process.env.FORCE_COLOR;
	const theme = createTheme({ isTTY: false } as NodeJS.WriteStream);
	const viaCli = async (args: string[]): Promise<string> => {
		const lines: string[] = [];
		const code = await runOrange(args, { error: (message) => lines.push(message), log: (message) => lines.push(message) });
		if (code !== 0) throw new Error(`open-orange ${args.join(" ")} exited ${code}: ${lines.join("\n")}`);
		return lines.join("\n");
	};
	const help = new Map<string, string>([
		["root", await viaCli(["--help"])],
		["d1-execute", await viaCli(["d1", "execute", "--help"])],
		["d1-migrations-apply", await viaCli(["d1", "migrations", "apply", "--help"])],
		["d1-migrations-list", await viaCli(["d1", "migrations", "list", "--help"])],
		["deploy", renderDeployHelp(theme)],
		["dev", renderDevHelp(theme)],
		["doctor", renderDoctorHelp(theme)],
		["mcp", renderMcpHelp(theme)],
		["migrate", renderMigrateHelp(theme)],
		["migrate-backfill", renderMigrateHelp(theme, "backfill")],
		["migrate-d1", renderMigrateHelp(theme, "d1")],
		["migrate-prepare", renderMigrateHelp(theme, "prepare")],
		["serve", renderServeHelp(theme)],
	]);
	for (const command of accountCommands) help.set(command, renderAccountHelp(command));
	return help;
}

// Every module rule type that Wrangler's `ConfigModuleRuleType` allows.
const wranglerModuleRuleTypes = ["CommonJS", "CompiledWasm", "Data", "ESModule", "PythonModule", "PythonRequirement", "Text"];

function configSurface(): string[] {
	const lines: string[] = [];
	// Binding types are the branches of parseSupportedBindings. Any other type loads as a stub that
	// throws when the Worker uses it.
	const source = readFileSync(join(repoRoot, "src/config/load-wrangler.ts"), "utf8");
	const start = source.indexOf("function parseSupportedBindings(");
	const end = source.indexOf("\nfunction ", start + 1);
	if (start === -1 || end === -1) throw new Error("parseSupportedBindings is missing from src/config/load-wrangler.ts");
	for (const match of source.slice(start, end).matchAll(/definition\.type === "([a-z0-9_]+)"/g)) {
		lines.push(`binding-type ${match[1]}`);
	}
	// Probe the real check with every key it lists, plus the keys it rejects by condition.
	const probe: Record<string, unknown> = {
		triggers: { events: ["*"] },
		unsafe: { metadata: {} },
	};
	for (const key of unsupportedArrayConfigKeys) probe[key] = ["value"];
	for (const key of unsupportedValueConfigKeys) probe[key] = "value";
	for (const key of unsupportedRecordConfigKeys) probe[key] = { key: "value" };
	for (const key of collectUnsupportedConfiguration(probe)) lines.push(`rejected-key ${key}`);
	for (const key of supportedMigrationKeys) lines.push(`durable-object-migration-key ${key}`);
	for (const type of wranglerModuleRuleTypes) {
		let outcome: string;
		try {
			const { moduleRules } = resolveModuleRules([{ globs: ["**/*.probe"], type }]);
			outcome = moduleRules.some((rule) => rule.type === type) ? "loaded" : "bundled";
		} catch {
			outcome = "rejected";
		}
		lines.push(`module-rule-type ${type} ${outcome}`);
	}
	return sorted(lines);
}

function sourceFiles(directory: string): string[] {
	return (readdirSync(join(repoRoot, directory), { recursive: true }) as string[])
		.filter((path) => path.endsWith(".ts") && !path.endsWith(".test.ts") && !path.split("/").includes("fixtures"))
		.map((path) => join(repoRoot, directory, path))
		.sort();
}

// Variables named in code, not in comments. `RIVET__*` configures the Engine, not Orange, and
// `ORANGE_TEST_*` are test hooks.
function environmentSurface(): string[] {
	const names: string[] = [];
	const pattern = /\b(ORANGE_[A-Z0-9_]+|RIVET_[A-Z0-9][A-Z0-9_]*|CLOUDFLARE_[A-Z0-9_]+|PORT)\b/g;
	for (const file of [...sourceFiles("src"), ...sourceFiles("packages/runtime-node/src")]) {
		for (const line of readFileSync(file, "utf8").split("\n")) {
			const code = line.trimStart();
			if (code.startsWith("//") || code.startsWith("*") || code.startsWith("/*")) continue;
			for (const match of line.matchAll(pattern)) {
				if (!match[1]!.startsWith("ORANGE_TEST_")) names.push(match[1]!);
			}
		}
	}
	return sorted(names);
}

async function moduleSurface(): Promise<string[]> {
	const lines: string[] = [];
	for (const [specifier, artifact] of Object.entries(runtimeModuleArtifacts)) {
		lines.push(`module ${specifier}`);
		if (specifier.startsWith("node:")) continue;
		const entry = runtimeModuleEntrypoints[artifact];
		if (entry === undefined) throw new Error(`${specifier} has no entrypoint`);
		const exports = (await import(join(repoRoot, entry))) as Record<string, unknown>;
		for (const name of Object.keys(exports)) lines.push(`export ${specifier} ${name}`);
	}
	return sorted(lines);
}

function globalSurface(): string[] {
	return sorted(globalManifest.map((entry) => `${entry.name} ${entry.status}`));
}

function routeSurface(): string[] {
	return sorted([
		`header-prefix ${openOrangeInternalHeaderPrefix}`,
		`route ${inboundEmailPath}`,
		`route ${readinessPath}`,
		`route ${new URL(cronTriggerUrl("http://localhost", "* * * * *")).pathname}`,
	]);
}

// Stored data is found by these names and IDs. A change orphans every existing actor and object.
function storageSurface(): string[] {
	const lines = [
		...[cronActorName, queueActorName, tailActorName].map((name) => `internal-actor ${name}`),
		...[cacheClassName, d1DatabaseClassName, kvNamespaceClassName, r2BucketClassName, rateLimitClassName, workflowEngineClassName].map(
			(name) => `internal-class ${name}`,
		),
		`reserved-table ${durableObjectAlarmTable}`,
	];
	// Tables that Orange creates in a Durable Object's SQLite database.
	for (const file of sourceFiles("packages/runtime-node/src/bindings/durable-objects")) {
		for (const match of readFileSync(file, "utf8").matchAll(/CREATE TABLE IF NOT EXISTS (_(?:cf|rivet)_[A-Za-z0-9_]+)/g)) {
			lines.push(`reserved-table ${match[1]}`);
		}
	}
	const identity = "api-surface-deployment";
	const className = "GoldenCounter";
	lines.push(`vector durableObjectActorName(${identity}, ${className}) ${durableObjectActorName(identity, className)}`);
	const namespaceKey = durableObjectNamespaceKey(identity, className);
	lines.push(`vector durableObjectNamespaceKey(${identity}, ${className}) ${namespaceKey}`);
	lines.push(`vector idFromName(golden) ${createDurableObjectIdScope({ namespaceKey }).idFromName("golden").toString()}`);
	lines.push(
		`vector idFromName(golden, eu) ${createDurableObjectIdScope({ jurisdiction: "eu", namespaceKey }).idFromName("golden").toString()}`,
	);
	const deployment = { environment: "staging", projectRoot: "/api-surface/project", workerName: "golden-worker" };
	lines.push(`vector deploymentDigest(current) ${deploymentDigest(undefined, deployment)}`);
	lines.push(`vector deploymentDigest(legacy) ${deploymentDigest(deployment.projectRoot, deployment)}`);
	return sorted(lines);
}

export async function collectSurface(): Promise<Surface> {
	const surface: Surface = new Map([
		["config.txt", configSurface()],
		["environment.txt", environmentSurface()],
		["globals.txt", globalSurface()],
		["modules.txt", await moduleSurface()],
		["package.txt", packageSurface()],
		["routes.txt", routeSurface()],
		["storage.txt", storageSurface()],
	]);
	for (const [command, text] of await helpSurface()) surface.set(`help/${command}.txt`, text.split("\n"));
	return surface;
}

function readSnapshots(directory: string): Surface {
	const snapshots: Surface = new Map();
	let files: string[];
	try {
		files = readdirSync(directory, { recursive: true }) as string[];
	} catch {
		return snapshots;
	}
	for (const file of files.filter((path) => path.endsWith(".txt")).sort()) {
		snapshots.set(file, readFileSync(join(directory, file), "utf8").replace(/\n$/, "").split("\n"));
	}
	return snapshots;
}

function countLines(lines: readonly string[]): Map<string, number> {
	const counts = new Map<string, number>();
	for (const line of lines) counts.set(line, (counts.get(line) ?? 0) + 1);
	return counts;
}

// A changed line shows as a BREAK of the old line and an ADD of the new one.
function compareSurfaces(expected: Surface, actual: Surface): string[] {
	const report: string[] = [];
	for (const file of sorted([...expected.keys(), ...actual.keys()])) {
		const before = expected.get(file) ?? [];
		const after = actual.get(file) ?? [];
		const beforeCounts = countLines(before);
		const afterCounts = countLines(after);
		const changes: string[] = [];
		for (const [line, count] of beforeCounts) {
			for (let missing = count - (afterCounts.get(line) ?? 0); missing > 0; missing -= 1) changes.push(`BREAK: ${file}: ${line}`);
		}
		for (const [line, count] of afterCounts) {
			for (let added = count - (beforeCounts.get(line) ?? 0); added > 0; added -= 1) changes.push(`ADD: ${file}: ${line}`);
		}
		if (changes.length === 0 && before.join("\n") !== after.join("\n")) changes.push(`BREAK: ${file}: lines reordered`);
		report.push(...changes);
	}
	return report;
}

export interface ApiCheckIo {
	error(message: string): void;
	log(message: string): void;
}

/** Runs `pnpm api:check` with its arguments and returns the exit code. */
export async function runApiCheck(
	args: readonly string[],
	io: ApiCheckIo = console,
	snapshotDir = defaultSnapshotDir,
): Promise<number> {
	const actual = await collectSurface();
	const shownDir = relative(process.cwd(), snapshotDir) || ".";
	if (args.includes("--write")) {
		rmSync(snapshotDir, { force: true, recursive: true });
		for (const [file, lines] of actual) {
			mkdirSync(dirname(join(snapshotDir, file)), { recursive: true });
			writeFileSync(join(snapshotDir, file), `${lines.join("\n")}\n`);
		}
		io.log(`Wrote ${actual.size} snapshots to ${shownDir}.`);
		return 0;
	}
	const report = compareSurfaces(readSnapshots(snapshotDir), actual);
	if (report.length === 0) {
		io.log(`Public surface matches ${shownDir}.`);
		return 0;
	}
	for (const line of report) io.error(line);
	io.error(
		"\nThe public surface changed. A BREAK can break users or orphan stored data. If the change is intended, run `pnpm api:check --write` and commit api-surface/ in the same PR.",
	);
	return 1;
}

const invokedPath = process.argv[1];
if (invokedPath !== undefined && resolve(invokedPath) === fileURLToPath(import.meta.url)) {
	process.exitCode = await runApiCheck(process.argv.slice(2));
}
