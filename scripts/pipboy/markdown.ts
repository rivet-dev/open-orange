// The PR comment and run summary, in the layout of Pip-Boy in Rivet's other repos (rivet-dev/agentos
// scripts/pipboy): a heading with the head commit, one bold headline, then one section per check.
// It uses only what GitHub's Markdown renderer shows by itself: no images.
import { code, duration, signedDuration } from "./format.js";
import type { JobRow, Model, TestRef } from "./model.js";

export const marker = "<!-- pipboy -->";

const e2ePrefix = "e2e / ";
/** Longer lists end with "… and N more". */
const maxListed = 20;
/** A job that waited longer than this for a runner gets the ⏳ Queue note. */
const queueNoteMs = 30_000;

const plural = (n: number, word: string) => `${n.toLocaleString("en-US")} ${n === 1 ? word : `${word}s`}`;

function table(header: string[], align: string[], rows: string[][]): string {
	const line = (cells: string[]) => `|${cells.map((cell) => (cell === "" ? " " : ` ${cell} `)).join("|")}|`;
	return [line(header), `|${align.join("|")}|`, ...rows.map(line)].join("\n");
}

function details(summary: string, body: string, open = false): string {
	return `<details${open ? " open" : ""}><summary>${summary}</summary>\n\n${body}\n\n</details>`;
}

function fence(lines: readonly string[]): string {
	// Lines come from the checked code, so the fence must be longer than any backtick run in them.
	const longest = Math.max(2, ...lines.map((line) => Math.max(0, ...(line.match(/`+/g) ?? []).map((run) => run.length))));
	const ticks = "`".repeat(longest + 1);
	return `${ticks}text\n${lines.join("\n")}\n${ticks}`;
}

const link = (label: string, url: string | undefined) => (url === undefined ? code(label) : `[${code(label)}](${url})`);
const testName = (test: TestRef) => `${code(test.file)} › ${code(test.test)}`;

/** Past runner noise: at least 10% and 5 seconds. */
const isPastNoise = (deltaMs: number, mainMs: number) => Math.abs(deltaMs) >= Math.max(5000, mainMs * 0.1);

/** Faster past noise is a bold ▼, slower past noise a ▲, anything else a plain signed change. */
function vsMain(ms: number, mainMs: number | undefined): string {
	if (mainMs === undefined) return "—";
	const delta = ms - mainMs;
	if (!isPastNoise(delta, mainMs)) return signedDuration(delta);
	return delta < 0 ? `**▼ ${duration(delta)}**` : `▲ ${duration(delta)}`;
}

const past: Record<string, string> = { success: "succeeded", failure: "failed", cancelled: "was cancelled", skipped: "was skipped" };

/**
 * After Pip-Boy's renderCheckSection: the line a job's result adds to its section. A missing report
 * is never read as "skipped": a failed job says it failed and links the run, even with no report.
 * `undefined` means the job succeeded and wrote its report, so the report speaks for itself.
 */
function jobLine(name: string, job: JobRow | undefined, hasReport: boolean, skipReason: string, runUrl: string): string | undefined {
	const run = `See the [run](${runUrl}).`;
	if (job === undefined) return `❌ The ${code(name)} job is missing from the run. ${run}`;
	switch (job.conclusion) {
		case "success":
			return hasReport ? undefined : `❌ The ${code(name)} job succeeded but produced no report. ${run}`;
		case "skipped":
			return `Skipped: ${skipReason}.`;
		case "cancelled":
			return `⊘ The ${code(name)} job was cancelled.`;
		default:
			// failure, timed_out, and any result GitHub adds later.
			return `❌ The ${code(name)} job failed. ${run}${hasReport ? "" : " It produced no report."}`;
	}
}

/** One check: its heading, the job's result line when there is one, then its report. */
function checkSection(heading: string, name: string, skipReason: string, model: Model, report: string | undefined): string {
	const job = model.jobs.find((row) => row.name === name);
	const line = jobLine(name, job, report !== undefined, skipReason, model.runUrl);
	// A skipped or cancelled job's report is from nothing this run checked.
	const body = job?.conclusion === "skipped" || job?.conclusion === "cancelled" ? undefined : report;
	return [heading, line, body].filter((part) => part !== undefined).join("\n\n");
}

interface AreaLine {
	area: string;
	job?: JobRow;
	tests?: number;
	failed: number;
	flaky: number;
	/** 0 failed, 1 flaky, 2 the rest: the sort order. */
	rank: number;
	delta: number;
}

/** The e2e matrix jobs. A matrix the Areas job never filled is one skipped job named after the template. */
const e2eJobs = (model: Model) => model.jobs.filter((job) => job.name.startsWith(e2ePrefix) && !job.name.includes("${{"));

function areaLines(model: Model): AreaLine[] {
	const jobs = new Map(e2eJobs(model).map((job) => [job.name.slice(e2ePrefix.length), job]));
	const reports = new Map(model.areas.map((area) => [area.area, area]));
	return [...new Set([...jobs.keys(), ...reports.keys()])]
		.map((area) => {
			const job = jobs.get(area);
			const report = reports.get(area);
			const failed = report?.failed ?? 0;
			const flaky = report?.flaky ?? 0;
			const jobFailed = job !== undefined && job.conclusion !== "success" && job.conclusion !== "skipped" && job.conclusion !== "cancelled";
			return {
				area,
				...(job === undefined ? {} : { job }),
				...(report === undefined ? {} : { tests: report.tests }),
				failed,
				flaky,
				rank: failed > 0 || jobFailed ? 0 : flaky > 0 ? 1 : 2,
				delta: job?.main === undefined ? 0 : Math.abs(job.wallMs - job.main.wallMs),
			};
		})
		.sort((a, b) => a.rank - b.rank || b.delta - a.delta || (b.job?.wallMs ?? 0) - (a.job?.wallMs ?? 0) || a.area.localeCompare(b.area));
}

function areaRow(line: AreaLine, model: Model): string[] {
	const { job } = line;
	const name = link(line.area, job?.url);
	if (job?.conclusion === "skipped") return ["⏭", name, "skipped", "—", "—"];
	if (job?.conclusion === "cancelled") return ["⊘", name, "cancelled", duration(job.wallMs), "—"];
	const time = job === undefined ? "—" : duration(job.wallMs);
	const change = job === undefined ? "—" : vsMain(job.wallMs, job.main?.wallMs);
	if (line.tests === undefined) {
		const note = jobLine(job?.name ?? `${e2ePrefix}${line.area}`, job, false, "", model.runUrl) ?? "no report";
		return ["❌", name, note, time, change];
	}
	const notes = [
		line.failed > 0 ? `${line.failed} failed` : undefined,
		line.flaky > 0 ? plural(line.flaky, "flake") : undefined,
	].filter((note) => note !== undefined);
	const tests = [line.tests.toLocaleString("en-US"), ...notes].join(" · ");
	const icon = line.rank === 0 ? "❌" : line.rank === 1 ? "⚠️" : "✅";
	return [icon, name, tests, time, change];
}

function headline(model: Model, lines: readonly AreaLine[]): string {
	const tests = model.areas.reduce((sum, area) => sum + area.tests, 0);
	const parts = [`✅ ${(tests - model.failures.length).toLocaleString("en-US")} passed`];
	if (model.failures.length > 0) parts.push(`❌ ${model.failures.length} failed`);
	if (model.flakes.length > 0) parts.push(`⚠️ ${plural(model.flakes.length, "flake")}`);
	const unreported = lines.filter((line) => line.tests === undefined && line.job?.conclusion !== "skipped" && line.job?.conclusion !== "cancelled");
	if (unreported.length > 0) parts.push(`❌ ${plural(unreported.length, "area")} without a report`);
	if (model.e2e !== undefined) {
		const { wallMs, mainWallMs } = model.e2e;
		let longest = `⏱ longest job ${duration(wallMs)}`;
		if (mainWallMs !== undefined) {
			const delta = wallMs - mainWallMs;
			longest += Math.abs(delta) < 1000 ? ", same as main" : `, ${delta < 0 ? "▼" : "▲"} ${duration(delta)} vs main`;
		}
		parts.push(longest);
	}
	return `**${parts.join(" · ")}**`;
}

function failuresDetails(model: Model): string | undefined {
	if (model.failures.length === 0) return undefined;
	return details(
		`❌ Failures (${model.failures.length})`,
		table(
			["Area", "Test", "Failed with"],
			["---", "---", "---"],
			model.failures.map((failure) => [code(failure.area), testName(failure), failure.error === undefined ? "—" : code(failure.error)]),
		),
		true,
	);
}

function flakesDetails(model: Model): string | undefined {
	if (model.flakes.length === 0) return undefined;
	return details(
		`⚠️ Flakes (${model.flakes.length})`,
		table(
			["Area", "Test", "Failed with"],
			["---", "---", "---"],
			model.flakes.map((flake) => [
				code(flake.area),
				testName(flake),
				`${flake.error === undefined ? "" : `${code(flake.error)} · `}passed on rerun (attempt ${flake.passedAttempt})`,
			]),
		),
		true,
	);
}

/** Tests that failed on main too: then main, not this PR, may be the cause. */
function mainFailuresDetails(model: Model): string | undefined {
	if (model.mainFailures.length === 0) return undefined;
	const rows = [...model.mainFailures].sort((a, b) => Number(b.failsHere) - Number(a.failsHere));
	return details(
		`🧭 Also failed on main: ${plural(model.mainFailures.length, "test")} in the last ${model.historyRuns} runs`,
		table(
			["Test", "Main runs failed", "Fails here"],
			["---", "---:", "---"],
			rows.map((failure) => [testName(failure), `${failure.runs}/${model.historyRuns}`, failure.failsHere ? "**yes**" : "no"]),
		),
	);
}

function slowestDetails(model: Model): string | undefined {
	if (model.slowest.length === 0) return undefined;
	return details(
		"🐢 Slowest test files",
		table(
			["File", "Time", "vs main"],
			["---", "---:", "---:"],
			model.slowest.map((file) => [
				code(file.file),
				duration(file.ms),
				model.baseline === undefined ? "—" : file.mainMs === undefined ? "new file" : vsMain(file.ms, file.mainMs),
			]),
		),
	);
}

function queueNote(model: Model): string | undefined {
	const waited = model.jobs.filter((job) => job.queueMs > queueNoteMs).sort((a, b) => b.queueMs - a.queueMs);
	if (waited.length === 0) return undefined;
	return `⏳ Queue: ${waited.map((job) => `${code(job.name)} ${duration(job.queueMs)}`).join(" · ")}`;
}

function testsSection(model: Model, lines: readonly AreaLine[]): string {
	const heading = "### 🧪 Tests";
	if (lines.length === 0) {
		const run = `See the [run](${model.runUrl}).`;
		const areas = model.jobs.find((job) => job.name === "Areas");
		const line =
			areas === undefined
				? `❌ The ${code("Areas")} job is missing from the run. ${run}`
				: areas.conclusion === "success"
					? "Skipped: no `tests/<area>/` folder has tests."
					: `❌ Not run: the ${code("Areas")} job ${past[areas.conclusion ?? ""] ?? "did not finish"}. ${run}`;
		return `${heading}\n\n${line}`;
	}
	const parts = [
		heading,
		table(["", "Area", "Tests", "Time", "vs main"], ["---", "---", "---:", "---:", "---:"], lines.map((line) => areaRow(line, model))),
		queueNote(model),
		failuresDetails(model),
		flakesDetails(model),
		mainFailuresDetails(model),
		slowestDetails(model),
	];
	return parts.filter((part) => part !== undefined).join("\n\n");
}

/** Every job outside the e2e matrix, closed. */
function otherJobsDetails(model: Model): string | undefined {
	const jobs = model.jobs.filter((job) => !job.name.startsWith(e2ePrefix)).sort((a, b) => b.wallMs - a.wallMs);
	if (jobs.length === 0) return undefined;
	const rows = jobs.map((job) => {
		if (job.conclusion === "skipped") return [`⏭ ${link(job.name, job.url)}`, "—", "skipped"];
		const icon = job.conclusion === "success" ? "" : job.conclusion === "cancelled" ? "⊘ " : "❌ ";
		return [`${icon}${link(job.name, job.url)}`, duration(job.wallMs), vsMain(job.wallMs, job.main?.wallMs)];
	});
	return details("⏱ Other jobs", table(["Job", "Time", "vs main"], ["---", "---:", "---:"], rows));
}

function apiReport(model: Model): string | undefined {
	const { api } = model;
	if (api === undefined) return undefined;
	switch (api.status) {
		case "missing":
			return "Skipped: this branch has no `api:check` script.";
		case "error":
			return `❌ \`pnpm api:check\` failed before it compared the surface.\n\n${fence([api.error ?? "no output"])}`;
		case "match":
			return "✅ No changes to the public surface.";
		case "changed": {
			const lines = fence([...api.breaks, ...api.adds]);
			if (api.breaks.length === 0) return `✅ No breaking changes · ${plural(api.adds.length, "addition")}.\n\n${lines}`;
			return `❌ ${plural(api.breaks.length, "breaking change")}${api.adds.length > 0 ? ` · ${plural(api.adds.length, "addition")}` : ""}.\n\n${lines}\n\nA removed line can break users or orphan stored data. If it is intended, run \`pnpm api:check --write\` and commit \`api-surface/\`.`;
		}
	}
}

function parityReport(model: Model): string | undefined {
	const { conformance } = model;
	if (conformance === undefined) return undefined;
	const { pass, total, newFailures, main } = conformance;
	const change = main === undefined || main.pass === pass ? "" : ` (${pass > main.pass ? "+" : "−"}${Math.abs(pass - main.pass)} vs main)`;
	if (newFailures.length === 0) return `✅ ${pass}/${total}${change} · no new failures.`;
	const listed = newFailures.slice(0, maxListed).map((test) => `- ${code(test)}`);
	if (newFailures.length > maxListed) listed.push(`- … and ${newFailures.length - maxListed} more`);
	return `❌ ${pass}/${total}${change} · ${plural(newFailures.length, "new failure")}: fails here and passes in \`results/latest.json\`.\n\n${listed.join("\n")}`;
}

export function renderMarkdown(model: Model): string {
	const lines = areaLines(model);
	const footer =
		model.baseline === undefined
			? `<sub>No main baseline yet · [CI run](${model.runUrl})</sub>`
			: `<sub>Compared with main @ \`${model.baseline.sha.slice(0, 7)}\` · [CI run](${model.runUrl})</sub>`;
	return [
		`## 📟 Pip-Boy · \`${model.headSha.slice(0, 7)}\``,
		headline(model, lines),
		testsSection(model, lines),
		otherJobsDetails(model),
		checkSection("### 🔌 API surface", "Checks", "the run skipped the `Checks` job", model, apiReport(model)),
		checkSection("### 🧩 workerd parity", "workerd parity", "the run skipped the `workerd parity` job", model, parityReport(model)),
		footer,
	]
		.filter((part) => part !== undefined)
		.join("\n\n");
}