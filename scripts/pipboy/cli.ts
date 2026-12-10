// CI report for pull requests. See README.md.
//
//   tsx scripts/pipboy/cli.ts api --out <file>
//   tsx scripts/pipboy/cli.ts conformance --run <dir> --baseline <file> --out <file>
//   tsx scripts/pipboy/cli.ts report --reports <dir> [--baseline-out <file>]
//   tsx scripts/pipboy/cli.ts render --input <file> --out-dir <dir>
import { spawn } from "node:child_process";
import { appendFile, mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

import { isScored, type SummaryRow } from "../../packages/cloudflare-conformance/src/upstream/classify.js";
import {
	baselineArtifact,
	baseHistory,
	downloadArtifact,
	gitHub,
	type GitHub,
	hasBaseline,
	mainRuns,
	readJobs,
	upsertComment,
} from "./github.js";
import { marker, renderMarkdown } from "./markdown.js";
import { buildModel, toBaseline } from "./model.js";
import { type ApiReport, Baseline, type ConformanceReport, readJson, Report, ReportInput } from "./schema.js";

const attempt = Number(process.env.GITHUB_RUN_ATTEMPT ?? 1);

function env(name: string): string {
	const value = process.env[name];
	if (value === undefined || value === "") throw new Error(`${name} is not set`);
	return value;
}

async function writeJson(path: string, value: unknown): Promise<void> {
	await mkdir(resolve(path, ".."), { recursive: true });
	await writeFile(path, `${JSON.stringify(value)}\n`);
}

function run(command: string, args: string[]): Promise<{ code: number; output: string }> {
	return new Promise((done, fail) => {
		const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
		let output = "";
		child.stdout.on("data", (chunk) => (output += chunk));
		child.stderr.on("data", (chunk) => (output += chunk));
		child.on("error", fail);
		child.on("close", (code) => done({ code: code ?? 1, output }));
	});
}

/**
 * Runs `pnpm api:check` and keeps its BREAK: and ADD: lines. The check's own CI step gates the
 * PR; this one only reports, so it always exits 0. Follow-up: an `api:check --json` output would
 * replace the line parsing.
 */
async function apiCommand(out: string): Promise<void> {
	const scripts = (JSON.parse(await readFile("package.json", "utf8")) as { scripts?: Record<string, string> }).scripts ?? {};
	let report: ApiReport;
	if (scripts["api:check"] === undefined) {
		report = { kind: "api", attempt, status: "missing", breaks: [], adds: [] };
	} else {
		const { code, output } = await run("pnpm", ["--silent", "api:check"]);
		const lines = output.split("\n");
		const breaks = lines.filter((line) => line.startsWith("BREAK: "));
		const adds = lines.filter((line) => line.startsWith("ADD: "));
		report =
			code === 0
				? { kind: "api", attempt, status: "match", breaks: [], adds: [] }
				: breaks.length + adds.length > 0
					? { kind: "api", attempt, status: "changed", breaks, adds }
					: { kind: "api", attempt, status: "error", breaks: [], adds: [], error: output.trim().split("\n").slice(-5).join("\n") };
	}
	await writeJson(out, report);
	console.log(`api: ${report.status}, ${report.breaks.length} breaks, ${report.adds.length} adds`);
}

/** The workerd parity score of an `upstream --out <dir>` run, and failures the baseline file lacks. */
async function conformanceCommand(runDirectory: string, baselinePath: string, out: string): Promise<void> {
	const rows = JSON.parse(await readFile(join(runDirectory, "summary.json"), "utf8")) as SummaryRow[];
	const baseline = JSON.parse(await readFile(baselinePath, "utf8")) as { tests: Array<{ file: string; test: string; status: string }> };
	const known = new Set(baseline.tests.filter((test) => test.status === "fail").map((test) => `${test.file} > ${test.test}`));
	const scored = rows.filter(isScored);
	const report: ConformanceReport = {
		kind: "conformance",
		attempt,
		pass: scored.filter((row) => row.status === "pass").length,
		total: scored.length,
		newFailures: scored
			.filter((row) => row.status === "fail")
			.map((row) => `${row.file} > ${row.test}`)
			.filter((test) => !known.has(test)),
	};
	await writeJson(out, report);
	console.log(`workerd parity: ${report.pass}/${report.total}, ${report.newFailures.length} new failures`);
}

async function readReports(directory: string): Promise<Report[]> {
	let names: string[];
	try {
		names = await readdir(directory);
	} catch {
		// Every reporting job failed before writing, so there is no reports directory.
		return [];
	}
	return Promise.all(names.filter((name) => name.endsWith(".json")).sort().map((name) => readJson(join(directory, name), Report)));
}

/** Main's baseline for the merge base, and the last `count` main baselines for flake history. */
async function mainBaselines(github: GitHub, baseSha: string, headSha: string, count: number) {
	const history = new Set(await baseHistory(github, baseSha, headSha));
	const directory = await mkdtemp(join(tmpdir(), "pipboy-"));
	const load = async (ciRunId: number) => {
		const target = join(directory, String(ciRunId));
		await downloadArtifact(github, ciRunId, baselineArtifact(ciRunId), target);
		return readJson(join(target, "baseline.json"), Baseline);
	};
	const recent: Baseline[] = [];
	let baseline: Baseline | undefined;
	for (const run of await mainRuns(github, 100)) {
		const wantedForHistory = recent.length < count;
		const wantedForBaseline = baseline === undefined && history.has(run.head_sha);
		if (!wantedForHistory && !wantedForBaseline) {
			if (baseline !== undefined) break;
			continue;
		}
		if (!(await hasBaseline(github, run.id))) continue;
		const loaded = await load(run.id);
		if (wantedForHistory) recent.push(loaded);
		if (wantedForBaseline) baseline = loaded;
	}
	return { baseline, history: recent };
}

/** GitHub rejects comments over 65,536 characters. The run summary always has the whole report. */
const maxComment = 60_000;

async function reportCommand(reportsDirectory: string, baselineOut: string | undefined, historyCount: number): Promise<void> {
	const repository = env("GITHUB_REPOSITORY");
	const runId = env("GITHUB_RUN_ID");
	const runUrl = `${process.env.GITHUB_SERVER_URL ?? "https://github.com"}/${repository}/actions/runs/${runId}`;
	const headSha = env("HEAD_SHA");
	const prNumber = process.env.PR_NUMBER ?? "";
	const baseSha = process.env.BASE_SHA ?? "";
	const github = gitHub(repository, env("GITHUB_TOKEN"), process.env.GITHUB_API_URL);

	// This job is still running, so it is left out. Called from ci.yaml, it is `pipboy / report`.
	const jobs = (await readJobs(github, runId)).filter((job) => !job.name.endsWith("pipboy / report"));
	const main = baseSha === "" ? { baseline: undefined, history: [] } : await mainBaselines(github, baseSha, headSha, historyCount);
	const input: ReportInput = {
		headSha,
		runUrl,
		jobs,
		reports: await readReports(reportsDirectory),
		...(main.baseline === undefined ? {} : { baseline: main.baseline }),
		history: main.history,
	};
	if (baselineOut !== undefined) await writeJson(baselineOut, toBaseline(input));

	const body = renderMarkdown(buildModel(input));
	if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, `${body}\n`);
	if (prNumber !== "") {
		const fitted = body.length <= maxComment ? body : `${body.slice(0, maxComment)}\n\n…truncated. The [run summary](${runUrl}) has the full report.`;
		console.log(`comment ${await upsertComment(github, Number(prNumber), headSha, marker, fitted)}`);
	}
}

/** Renders a saved ReportInput to comment.md, for previews and samples. */
async function renderCommand(inputPath: string, outDirectory: string): Promise<void> {
	const model = buildModel(await readJson(inputPath, ReportInput));
	await mkdir(outDirectory, { recursive: true });
	await writeFile(join(outDirectory, "comment.md"), `${renderMarkdown(model)}\n`);
	console.log(`wrote comment.md to ${outDirectory}`);
}

const [command, ...rest] = process.argv.slice(2);
const { values } = parseArgs({
	args: rest,
	options: {
		out: { type: "string" },
		run: { type: "string" },
		baseline: { type: "string" },
		reports: { type: "string" },
		"baseline-out": { type: "string" },
		history: { type: "string", default: "10" },
		input: { type: "string" },
		"out-dir": { type: "string" },
	},
});
const required = (name: keyof typeof values): string => {
	const value = values[name];
	if (typeof value !== "string") throw new Error(`${command} needs --${name}`);
	return value;
};

switch (command) {
	case "api":
		await apiCommand(required("out"));
		break;
	case "conformance":
		await conformanceCommand(required("run"), required("baseline"), required("out"));
		break;
	case "report":
		await reportCommand(required("reports"), values["baseline-out"], Number(values.history));
		break;
	case "render":
		await renderCommand(required("input"), required("out-dir"));
		break;
	default:
		console.error("Usage: tsx scripts/pipboy/cli.ts <api|conformance|report|render> [options]. See scripts/pipboy/README.md.");
		process.exitCode = 1;
}
