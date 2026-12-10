// The report is what a PR author reads: the comment's Markdown. These tests render a fixed run
// (fixtures/input.json) and check the text the author would see.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { marker, renderMarkdown } from "./markdown.js";
import { buildModel } from "./model.js";
import nodeTestReporter from "./node-test-reporter.js";
import { type ApiReport, ReportInput } from "./schema.js";

const input = ReportInput.parse(JSON.parse(readFileSync(new URL("./fixtures/input.json", import.meta.url), "utf8")));
const render = (changed: Partial<ReportInput> = {}) => renderMarkdown(buildModel({ ...input, ...changed }));
const comment = render();
const runUrl = "https://github.com/rivet-dev/open-orange/actions/runs/1";
const run = `See the [run](${runUrl}).`;

/** The section under `### <heading>`, up to the next section or the footer. */
function section(text: string, heading: string): string {
	const start = text.indexOf(`### ${heading}\n`);
	assert.notEqual(start, -1, `no ${heading} section`);
	const rest = text.slice(start);
	const end = rest.search(/\n\n(### |<sub>)/);
	return end === -1 ? rest : rest.slice(0, end);
}

/** The body of the `<details>` block whose summary starts with `summary`. */
function detailsBody(text: string, summary: string): string {
	const start = text.indexOf(`<summary>${summary}`);
	assert.notEqual(start, -1, `no ${summary} details`);
	const rest = text.slice(text.indexOf("</summary>\n\n", start) + "</summary>\n\n".length);
	return rest.slice(0, rest.indexOf("\n\n</details>"));
}

const withJobs = (jobs: ReportInput["jobs"]) => ({ jobs });
const setJob = (name: string, conclusion: string) => input.jobs.map((job) => (job.name === name ? { ...job, conclusion } : job));
const withApi = (api: Omit<ApiReport, "kind" | "attempt">) => ({
	reports: [...input.reports.filter((report) => report.kind !== "api"), { kind: "api" as const, attempt: 1, ...api }],
});

test("the comment opens with Pip-Boy's heading and one bold headline of totals and the longest e2e job against main", () => {
	assert.deepEqual(comment.split("\n\n").slice(0, 2), [
		"## 📟 Pip-Boy · `937ee60`",
		"**✅ 96 passed · ❌ 1 failed · ⚠️ 1 flake · ⏱ longest job 6m40s, ▲ 1m00s vs main**",
	]);
	assert.deepEqual(
		comment.split("\n").filter((line) => line.startsWith("### ")),
		["### 🧪 Tests", "### 🔌 API surface", "### 🧩 workerd parity"],
	);
	assert.equal(comment.split("\n").at(-1), `<sub>Compared with main @ \`3b04ee0\` · [CI run](${runUrl})</sub>`);
	assert.equal(marker, "<!-- pipboy -->");
	assert.ok(!comment.includes(marker), "the marker is added when the comment is posted");
	assert.doesNotMatch(comment, /<img|!\[|```mermaid|<svg|█/, "plain Markdown: no images, diagrams, or text bars");
});

test("the area table lists failed, then flaky, then the rest, each linked to its job and timed against main", () => {
	assert.deepEqual(section(comment, "🧪 Tests").split("\n\n").slice(1, 3), [
		[
			"| | Area | Tests | Time | vs main |",
			"|---|---|---:|---:|---:|",
			"| ❌ | [`durable-objects`](https://github.com/rivet-dev/open-orange/actions/runs/1/job/2) | 30 · 1 failed | 3m21s | +1s |",
			"| ⚠️ | [`cli`](https://github.com/rivet-dev/open-orange/actions/runs/1/job/4) | 52 · 1 flake | 6m40s | ▲ 1m00s |",
			"| ✅ | [`outbound`](https://github.com/rivet-dev/open-orange/actions/runs/1/job/3) | 15 | 52s | −1s |",
		].join("\n"),
		// Only jobs that waited over 30 seconds for a runner.
		"⏳ Queue: `e2e / outbound` 45s",
	]);
});

test("areas without failures sort by how much they changed against main, and a faster area past noise is a bold ▼", () => {
	const text = render({
		jobs: [...input.jobs, { name: "e2e / events", conclusion: "success", queueMs: 0, wallMs: 100_000 }],
		reports: [...input.reports, { kind: "tests", area: "events", attempt: 1, files: [{ file: "tests/events/cron.test.ts", ms: 1, tests: 27, failed: [] }] }],
		baseline: { ...input.baseline!, jobs: [...input.baseline!.jobs, { name: "e2e / events", conclusion: "success", queueMs: 0, wallMs: 400_000 }] },
	});
	assert.deepEqual(section(text, "🧪 Tests").split("\n").slice(6, 8), [
		"| ✅ | `events` | 27 | 1m40s | **▼ 5m00s** |",
		"| ✅ | [`outbound`](https://github.com/rivet-dev/open-orange/actions/runs/1/job/3) | 15 | 52s | −1s |",
	]);
});

test("failures and flakes open with the first line of the error each test failed with", () => {
	assert.equal(
		detailsBody(comment, "❌ Failures (1)"),
		[
			"| Area | Test | Failed with |",
			"|---|---|---|",
			"| `durable-objects` | `tests/durable-objects/abort.test.ts` › `ctx.abort() <b>'\\|' fails` | `Expected values to be strictly equal: 'retryable' !== 'aborted'` |",
		].join("\n"),
	);
	assert.match(comment, /<details open><summary>❌ Failures \(1\)<\/summary>/);
	assert.match(comment, /<details open><summary>⚠️ Flakes \(1\)<\/summary>/);
	assert.equal(
		detailsBody(comment, "⚠️ Flakes (1)").split("\n")[2],
		"| `cli` | `tests/cli/dev.test.ts` › `dev > restarts on change` | `OpenOrange runtime startup timed out` · passed on rerun (attempt 2) |",
	);
	const failing = detailsBody(comment, "❌ Failures (1)");
	assert.ok(!failing.includes("restarts on change"), "the rerun's results count, so the flake is not a failure");
});

test("a failing test that also failed on main says how often, closed, and untrusted names cannot break the table", () => {
	assert.ok(comment.includes("<details><summary>🧭 Also failed on main: 1 test in the last 2 runs</summary>"));
	assert.ok(comment.includes("| `tests/durable-objects/abort.test.ts` › `ctx.abort() <b>'\\|' fails` | 2/2 | **yes** |"));
});

test("the slowest files and the jobs outside the e2e matrix are closed tables against main", () => {
	assert.equal(
		detailsBody(comment, "🐢 Slowest test files"),
		[
			"| File | Time | vs main |",
			"|---|---:|---:|",
			"| `tests/cli/dev.test.ts` | 4m50s | ▲ 40s |",
			"| `tests/durable-objects/abort.test.ts` | 3m00s | new file |",
			"| `tests/cli/deploy.test.ts` | 1m35s | new file |",
			"| `tests/outbound/fetch.test.ts` | 40s | new file |",
		].join("\n"),
	);
	assert.match(comment, /<details><summary>⏱ Other jobs<\/summary>/);
	assert.equal(
		detailsBody(comment, "⏱ Other jobs"),
		["| Job | Time | vs main |", "|---|---:|---:|", "| `workerd parity` | 3m20s | +10s |", "| `Checks` | 1m10s | −2s |", "| `Areas` | 7s | **▼ 6s** |"].join(
			"\n",
		),
	);
});

test("an e2e job that failed before writing its report keeps Pip-Boy's wording in its row, and the headline counts it", () => {
	const text = render({ reports: input.reports.filter((report) => !(report.kind === "tests" && report.area === "durable-objects")) });
	assert.ok(
		section(text, "🧪 Tests").includes(
			`| ❌ | [\`durable-objects\`](https://github.com/rivet-dev/open-orange/actions/runs/1/job/2) | ❌ The \`e2e / durable-objects\` job failed. ${run} It produced no report. | 3m21s | +1s |`,
		),
	);
	assert.equal(text.split("\n\n")[1], "**✅ 67 passed · ⚠️ 1 flake · ❌ 1 area without a report · ⏱ longest job 6m40s, ▲ 1m00s vs main**");
});

test("a cancelled or skipped e2e job shows ⊘ or ⏭ in its row", () => {
	const text = render(withJobs([...setJob("e2e / outbound", "cancelled"), { name: "e2e / events", conclusion: "skipped", queueMs: 0, wallMs: 0 }]));
	const rows = section(text, "🧪 Tests").split("\n");
	assert.ok(rows.includes("| ⊘ | [`outbound`](https://github.com/rivet-dev/open-orange/actions/runs/1/job/3) | cancelled | 52s | — |"));
	assert.ok(rows.includes("| ⏭ | `events` | skipped | — | — |"));
});

test("when no e2e job ran because the Areas job failed, the tests section says so", () => {
	const text = render({
		jobs: [
			{ name: "Areas", conclusion: "failure", queueMs: 0, wallMs: 1000 },
			{ name: "e2e / ${{ matrix.area }}", conclusion: "skipped", queueMs: 0, wallMs: 0 },
		],
		reports: [],
	});
	assert.deepEqual(section(text, "🧪 Tests").split("\n\n").slice(0, 2), ["### 🧪 Tests", `❌ Not run: the \`Areas\` job failed. ${run}`]);
});

test("API changes list the BREAK and ADD lines in a fence the checked lines cannot close", () => {
	assert.equal(
		section(comment, "🔌 API surface"),
		[
			"### 🔌 API surface",
			"",
			"❌ 1 breaking change · 2 additions.",
			"",
			"````text",
			"BREAK: environment.txt: ORANGE_OLD",
			"ADD: environment.txt: ORANGE_NEW",
			"ADD: help/dev.txt: ```",
			"````",
			"",
			"A removed line can break users or orphan stored data. If it is intended, run `pnpm api:check --write` and commit `api-surface/`.",
		].join("\n"),
	);
});

test("an unchanged surface passes, and a branch without the api:check script is skipped, not failed", () => {
	assert.equal(
		section(render(withApi({ status: "match", breaks: [], adds: [] })), "🔌 API surface"),
		"### 🔌 API surface\n\n✅ No changes to the public surface.",
	);
	assert.equal(
		section(render(withApi({ status: "missing", breaks: [], adds: [] })), "🔌 API surface"),
		"### 🔌 API surface\n\nSkipped: this branch has no `api:check` script.",
	);
});

test("workerd parity shows the score against main and lists new failures, or passes with none", () => {
	assert.equal(
		section(comment, "🧩 workerd parity"),
		"### 🧩 workerd parity\n\n❌ 67/77 (−1 vs main) · 1 new failure: fails here and passes in `results/latest.json`.\n\n- `synthetic--do-alarm-test > alarmRetry`",
	);
	const clean = render({
		reports: input.reports.map((report) => (report.kind === "conformance" ? { ...report, pass: 68, newFailures: [] } : report)),
	});
	assert.equal(section(clean, "🧩 workerd parity"), "### 🧩 workerd parity\n\n✅ 68/77 · no new failures.");
});

test("a check job that failed before writing its report says it failed, not that the check was skipped", () => {
	const text = render({ ...withJobs(setJob("Checks", "failure")), reports: input.reports.filter((report) => report.kind === "tests") });
	assert.equal(section(text, "🔌 API surface"), `### 🔌 API surface\n\n❌ The \`Checks\` job failed. ${run} It produced no report.`);
	assert.equal(section(text, "🧩 workerd parity"), `### 🧩 workerd parity\n\n❌ The \`workerd parity\` job succeeded but produced no report. ${run}`);
});

test("a skipped check says Skipped, and a cancelled one shows ⊘ without its stale report", () => {
	assert.equal(section(render(withJobs(setJob("Checks", "skipped"))), "🔌 API surface"), "### 🔌 API surface\n\nSkipped: the run skipped the `Checks` job.");
	assert.equal(
		section(render(withJobs(setJob("workerd parity", "cancelled"))), "🧩 workerd parity"),
		"### 🧩 workerd parity\n\n⊘ The `workerd parity` job was cancelled.",
	);
});

test("a run with no main baseline drops every comparison and says so in the footer", () => {
	const text = render({ baseline: undefined, history: [] });
	assert.equal(text.split("\n\n")[1], "**✅ 96 passed · ❌ 1 failed · ⚠️ 1 flake · ⏱ longest job 6m40s**");
	assert.ok(section(text, "🧪 Tests").includes("| ⚠️ | [`cli`](https://github.com/rivet-dev/open-orange/actions/runs/1/job/4) | 52 · 1 flake | 6m40s | — |"));
	assert.ok(detailsBody(text, "🐢 Slowest test files").includes("| `tests/cli/dev.test.ts` | 4m50s | — |"));
	assert.equal(text.split("\n").at(-1), `<sub>No main baseline yet · [CI run](${runUrl})</sub>`);
	assert.doesNotMatch(text, /vs main\*\*|▲|▼|new file|Also failed on main/);
});

test("the node:test reporter records each file's time, test count, and failed tests with their first error line", async () => {
	const cwd = process.cwd();
	const failure = { message: "test failed", cause: { message: "\nExpected values to be strictly equal:\n\n1 !== 2\n" } };
	async function* events() {
		const file = `${cwd}/tests/cli/dev.test.ts`;
		yield { type: "test:start", data: { name: "dev", nesting: 0, file } };
		yield { type: "test:start", data: { name: "restarts", nesting: 1, file } };
		yield { type: "test:fail", data: { name: "restarts", nesting: 1, file, details: { duration_ms: 5, error: failure } } };
		yield { type: "test:start", data: { name: "serves", nesting: 1, file } };
		yield { type: "test:pass", data: { name: "serves", nesting: 1, file, details: { duration_ms: 5 } } };
		yield { type: "test:fail", data: { name: "dev", nesting: 0, file, details: { duration_ms: 12, type: "suite" } } };
		yield { type: "test:summary", data: { file, duration_ms: 1234.4 } };
	}
	let output = "";
	for await (const chunk of nodeTestReporter(events())) output += chunk;
	assert.deepEqual(JSON.parse(output).files, [
		{
			file: "tests/cli/dev.test.ts",
			ms: 1234,
			tests: 2,
			failed: ["dev > restarts"],
			errors: { "dev > restarts": "Expected values to be strictly equal:" },
		},
	]);
});