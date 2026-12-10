// Turns one run's reports and main's baselines into what the comment shows. Pure: no I/O.
import type { ApiReport, Baseline, ConformanceReport, ReportInput, TestsReport } from "./schema.js";

export interface JobRow {
	name: string;
	conclusion: string | null;
	queueMs: number;
	wallMs: number;
	url?: string;
	main?: { queueMs: number; wallMs: number };
}

export interface AreaRow {
	area: string;
	tests: number;
	failed: number;
	flaky: number;
	/** The attempt whose results count. Above 1 when the job was rerun. */
	attempt: number;
}

export interface TestRef {
	area: string;
	file: string;
	test: string;
	/** The first line of the error it failed with. */
	error?: string;
}

export interface Model {
	headSha: string;
	runUrl: string;
	baseline?: { sha: string; runUrl: string };
	jobs: JobRow[];
	/** The e2e stage lasts as long as its slowest area job. */
	e2e?: { area: string; wallMs: number; mainWallMs?: number };
	areas: AreaRow[];
	failures: TestRef[];
	/** Failed in an earlier attempt of this run, passed in the last one. */
	flakes: Array<TestRef & { failedAttempt: number; passedAttempt: number }>;
	/** Tests that failed in recent main runs, with how many of them. */
	mainFailures: Array<TestRef & { runs: number; failsHere: boolean }>;
	historyRuns: number;
	slowest: Array<{ area: string; file: string; ms: number; mainMs?: number }>;
	api?: ApiReport;
	conformance?: ConformanceReport & { main?: { pass: number; total: number } };
}

const e2ePrefix = "e2e / ";
export const slowestCount = 10;

/** The last attempt's report of each kind, and of each area for tests. */
function latest<T extends { attempt: number }>(reports: readonly T[], key: (report: T) => string): Map<string, T> {
	const byKey = new Map<string, T>();
	for (const report of reports) {
		const current = byKey.get(key(report));
		if (current === undefined || report.attempt > current.attempt) byKey.set(key(report), report);
	}
	return byKey;
}

function lastReports(input: ReportInput): { api?: ApiReport; conformance?: ConformanceReport } {
	const api = latest(input.reports.filter((report): report is ApiReport => report.kind === "api"), () => "api").get("api");
	const conformance = latest(
		input.reports.filter((report): report is ConformanceReport => report.kind === "conformance"),
		() => "conformance",
	).get("conformance");
	return { ...(api === undefined ? {} : { api }), ...(conformance === undefined ? {} : { conformance }) };
}

const testKey = (file: string, test: string) => `${file}\u0000${test}`;

function e2eStage(jobs: readonly { name: string; wallMs: number }[]) {
	const slowest = jobs.filter((job) => job.name.startsWith(e2ePrefix)).sort((a, b) => b.wallMs - a.wallMs)[0];
	return slowest === undefined ? undefined : { area: slowest.name.slice(e2ePrefix.length), wallMs: slowest.wallMs };
}

export function buildModel(input: ReportInput): Model {
	const { baseline } = input;
	const tests = input.reports.filter((report): report is TestsReport => report.kind === "tests");
	const finalTests = [...latest(tests, (report) => report.area).values()].sort((a, b) => a.area.localeCompare(b.area));

	const failures: TestRef[] = [];
	const flakes: Model["flakes"] = [];
	const areas: AreaRow[] = [];
	for (const final of finalTests) {
		const finalFiles = new Map(final.files.map((file) => [file.file, file]));
		const areaFlakes = new Map<string, Model["flakes"][number]>();
		for (const earlier of tests.filter((report) => report.area === final.area && report.attempt < final.attempt)) {
			for (const file of earlier.files) {
				const rerun = finalFiles.get(file.file);
				if (rerun === undefined) continue;
				for (const test of file.failed) {
					const key = testKey(file.file, test);
					if (rerun.failed.includes(test) || areaFlakes.has(key)) continue;
					const error = file.errors?.[test];
					areaFlakes.set(key, {
						area: final.area,
						file: file.file,
						test,
						...(error === undefined ? {} : { error }),
						failedAttempt: earlier.attempt,
						passedAttempt: final.attempt,
					});
				}
			}
		}
		let failed = 0;
		for (const file of final.files) {
			for (const test of file.failed) {
				const error = file.errors?.[test];
				failures.push({ area: final.area, file: file.file, test, ...(error === undefined ? {} : { error }) });
			}
			failed += file.failed.length;
		}
		flakes.push(...areaFlakes.values());
		areas.push({
			area: final.area,
			tests: final.files.reduce((sum, file) => sum + file.tests, 0),
			failed,
			flaky: areaFlakes.size,
			attempt: final.attempt,
		});
	}

	const failingHere = new Set(failures.map((failure) => testKey(failure.file, failure.test)));
	const mainCounts = new Map<string, Model["mainFailures"][number]>();
	for (const run of input.history) {
		const seen = new Set<string>();
		for (const report of run.tests) {
			for (const file of report.files) {
				for (const test of file.failed) {
					const key = testKey(file.file, test);
					if (seen.has(key)) continue;
					seen.add(key);
					const entry = mainCounts.get(key) ?? { area: report.area, file: file.file, test, runs: 0, failsHere: failingHere.has(key) };
					entry.runs += 1;
					mainCounts.set(key, entry);
				}
			}
		}
	}

	const mainFileMs = new Map((baseline?.tests ?? []).flatMap((report) => report.files.map((file) => [file.file, file.ms] as const)));
	const slowest = finalTests
		.flatMap((report) => report.files.map((file) => ({ area: report.area, file: file.file, ms: file.ms, mainMs: mainFileMs.get(file.file) })))
		.sort((a, b) => b.ms - a.ms)
		.slice(0, slowestCount);

	const mainJobs = new Map((baseline?.jobs ?? []).map((job) => [job.name, job]));
	const jobs: JobRow[] = input.jobs.map((job) => {
		const main = mainJobs.get(job.name);
		return { ...job, ...(main === undefined ? {} : { main: { queueMs: main.queueMs, wallMs: main.wallMs } }) };
	});

	const stage = e2eStage(input.jobs);
	const mainStage = baseline === undefined ? undefined : e2eStage(baseline.jobs);
	const { api, conformance } = lastReports(input);

	return {
		headSha: input.headSha,
		runUrl: input.runUrl,
		...(baseline === undefined ? {} : { baseline: { sha: baseline.sha, runUrl: baseline.runUrl } }),
		jobs,
		...(stage === undefined ? {} : { e2e: { ...stage, ...(mainStage === undefined ? {} : { mainWallMs: mainStage.wallMs }) } }),
		areas,
		failures,
		flakes,
		mainFailures: [...mainCounts.values()].sort((a, b) => b.runs - a.runs || a.file.localeCompare(b.file)),
		historyRuns: input.history.length,
		slowest,
		...(api === undefined ? {} : { api }),
		...(conformance === undefined
			? {}
			: {
					conformance: {
						...conformance,
						...(baseline?.conformance === undefined
							? {}
							: { main: { pass: baseline.conformance.pass, total: baseline.conformance.total } }),
					},
				}),
	};
}

/** What a main push stores for later PRs: its timings and the last attempt of each report. */
export function toBaseline(input: ReportInput): Baseline {
	const { api, conformance } = lastReports(input);
	const tests = input.reports.filter((report): report is TestsReport => report.kind === "tests");
	return {
		sha: input.headSha,
		runUrl: input.runUrl,
		jobs: input.jobs,
		tests: [...latest(tests, (report) => report.area).values()],
		...(api === undefined ? {} : { api }),
		...(conformance === undefined ? {} : { conformance }),
	};
}
