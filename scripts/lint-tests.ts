// `pnpm lint:tests` flags timing that makes tests flaky on loaded CI runners: a fixed sleep longer
// than a second, and an assert on how long something took. Violations that already exist are in
// `scripts/lint-tests-baseline.json`, by file and matched text, so only new ones fail.
// `pnpm lint:tests --write` rewrites the baseline from the current tests.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export interface TestLintViolation {
	file: string;
	line: number;
	match: string;
	rule: "elapsed-assert" | "fixed-sleep";
}

interface BaselineEntry {
	file: string;
	match: string;
}

const fixHints: Record<TestLintViolation["rule"], string> = {
	"elapsed-assert":
		"Assert what the caller sees (the result, the event, the order of effects), not how long it took.",
	"fixed-sleep":
		"Wait for the condition with waitFor from tests/harness/orange-dev.ts, or use mock.timers from node:test. Sleep only for the time the test is about, and say why.",
};

const maxSleepMs = 1000;

// `delay(5000)`, `sleep(2_000)`, and `setTimeout(resolve, 5000)` on one line.
const sleepPattern = /\b(?:(?:delay|sleep)\(\s*([\d_]+)\s*[,)]|setTimeout\([^;\n]*?,\s*([\d_]+)\s*\))/g;
// An assert or expect call, up to the end of its statement.
const assertPattern = /\b(?:assert(?:\.\w+)?|expect)\([^;]*/g;
const elapsedComparison = /\w*elapsed\w*\s*[<>]|[<>]=?\s*\w*elapsed\w*\b|performance\.now\(\)\s*-|Date\.now\(\)\s*-/i;

// `tests/fixtures/` and `tests/cloudflare-examples/` hold Worker projects, not tests.
const skippedDirectories: ReadonlySet<string> = new Set(["node_modules", "tests/fixtures", "tests/cloudflare-examples"]);

function listFiles(root: string, directory: string, keep: (path: string) => boolean): string[] {
	if (!existsSync(join(root, directory))) return [];
	const files: string[] = [];
	for (const entry of readdirSync(join(root, directory), { withFileTypes: true })) {
		const path = `${directory}/${entry.name}`;
		if (entry.isDirectory()) {
			if (!skippedDirectories.has(entry.name) && !skippedDirectories.has(path)) files.push(...listFiles(root, path, keep));
		} else if (keep(path)) {
			files.push(path);
		}
	}
	return files;
}

// Test files and the test harness.
function testFiles(root: string): string[] {
	const isTest = (path: string): boolean => path.endsWith(".test.ts");
	const packages = existsSync(join(root, "packages")) ? readdirSync(join(root, "packages")) : [];
	return [
		...listFiles(root, "tests", (path) => path.endsWith(".ts")),
		...listFiles(root, "src", isTest),
		...packages.flatMap((name) => listFiles(root, `packages/${name}/src`, isTest)),
	].sort();
}

function lineAt(source: string, index: number): number {
	let line = 1;
	for (let position = source.indexOf("\n"); position !== -1 && position < index; position = source.indexOf("\n", position + 1)) {
		line += 1;
	}
	return line;
}

function inLineComment(source: string, index: number): boolean {
	const lineStart = source.lastIndexOf("\n", index) + 1;
	return source.slice(lineStart, index).trimStart().startsWith("//");
}

const normalize = (text: string): string => text.replace(/\s+/g, " ").trim();

export function findViolations(root: string): TestLintViolation[] {
	const violations: TestLintViolation[] = [];
	for (const file of testFiles(root)) {
		const source = readFileSync(join(root, file), "utf8");
		for (const match of source.matchAll(sleepPattern)) {
			const milliseconds = Number((match[1] ?? match[2] ?? "").replaceAll("_", ""));
			if (milliseconds <= maxSleepMs || inLineComment(source, match.index)) continue;
			violations.push({ file, line: lineAt(source, match.index), match: normalize(match[0]), rule: "fixed-sleep" });
		}
		for (const match of source.matchAll(assertPattern)) {
			if (!elapsedComparison.test(match[0]) || inLineComment(source, match.index)) continue;
			violations.push({ file, line: lineAt(source, match.index), match: normalize(match[0]).slice(0, 160), rule: "elapsed-assert" });
		}
	}
	return violations;
}

export interface LintTestsIo {
	error(message: string): void;
	log(message: string): void;
}

export interface LintTestsOptions {
	baselinePath?: string;
	io?: LintTestsIo;
	root?: string;
}

/** Runs `pnpm lint:tests` with its arguments and returns the exit code. */
export function runLintTests(args: readonly string[], options: LintTestsOptions = {}): number {
	const root = options.root ?? repoRoot;
	const baselinePath = options.baselinePath ?? join(root, "scripts/lint-tests-baseline.json");
	const io = options.io ?? console;
	const violations = findViolations(root);
	if (args.includes("--write")) {
		const entries: BaselineEntry[] = violations.map(({ file, match }) => ({ file, match }));
		writeFileSync(baselinePath, `${JSON.stringify(entries, null, "\t")}\n`);
		io.log(`Wrote ${entries.length} existing violations to the baseline.`);
		return 0;
	}
	const allowed = new Map<string, number>();
	const baseline: BaselineEntry[] = existsSync(baselinePath) ? JSON.parse(readFileSync(baselinePath, "utf8")) : [];
	for (const { file, match } of baseline) {
		const key = `${file}\0${match}`;
		allowed.set(key, (allowed.get(key) ?? 0) + 1);
	}
	const fresh: TestLintViolation[] = [];
	for (const violation of violations) {
		const key = `${violation.file}\0${violation.match}`;
		const remaining = allowed.get(key) ?? 0;
		if (remaining > 0) allowed.set(key, remaining - 1);
		else fresh.push(violation);
	}
	if (fresh.length === 0) {
		io.log(`No new test timing violations (${violations.length} in the baseline).`);
		return 0;
	}
	for (const violation of fresh) {
		io.error(`${violation.file}:${violation.line}: ${violation.rule}: ${violation.match}\n  Fix: ${fixHints[violation.rule]}`);
	}
	io.error(`\n${fresh.length} new test timing violation${fresh.length === 1 ? "" : "s"}.`);
	return 1;
}

const invokedPath = process.argv[1];
if (invokedPath !== undefined && resolve(invokedPath) === fileURLToPath(import.meta.url)) {
	process.exitCode = runLintTests(process.argv.slice(2));
}
