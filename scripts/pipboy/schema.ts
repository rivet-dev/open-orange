// The JSON that CI jobs hand to the report job as artifacts. Artifacts come from CI runs, so the
// report job decodes them with these schemas instead of trusting their shape.
import { readFile, stat } from "node:fs/promises";
import { z } from "zod";

/**
 * One test file of an e2e area. `failed` holds test names, nested names joined with " > ".
 * `errors` maps a failed test to the first line of its error.
 */
export const TestFile = z.object({
	file: z.string(),
	ms: z.number(),
	tests: z.number(),
	failed: z.array(z.string()),
	errors: z.record(z.string(), z.string()).optional(),
});
export type TestFile = z.infer<typeof TestFile>;

/** Written by node-test-reporter.ts for one `e2e / <area>` job attempt. */
export const TestsReport = z.object({
	kind: z.literal("tests"),
	area: z.string(),
	attempt: z.number(),
	files: z.array(TestFile),
});
export type TestsReport = z.infer<typeof TestsReport>;

/** `pnpm api:check` result: its BREAK: and ADD: lines. `missing`: package.json has no api:check script. */
export const ApiReport = z.object({
	kind: z.literal("api"),
	attempt: z.number(),
	status: z.enum(["match", "changed", "error", "missing"]),
	breaks: z.array(z.string()),
	adds: z.array(z.string()),
	error: z.string().optional(),
});
export type ApiReport = z.infer<typeof ApiReport>;

/** workerd parity: scored synthetic tests, and failures that results/latest.json does not record. */
export const ConformanceReport = z.object({
	kind: z.literal("conformance"),
	attempt: z.number(),
	pass: z.number(),
	total: z.number(),
	newFailures: z.array(z.string()),
});
export type ConformanceReport = z.infer<typeof ConformanceReport>;

export const Report = z.discriminatedUnion("kind", [TestsReport, ApiReport, ConformanceReport]);
export type Report = z.infer<typeof Report>;

/** A job of the run, from the Actions API. Queue wait is created to started. */
export const JobTiming = z.object({
	name: z.string(),
	conclusion: z.string().nullable(),
	queueMs: z.number(),
	wallMs: z.number(),
	url: z.string().optional(),
});
export type JobTiming = z.infer<typeof JobTiming>;

/** What a push to main stores for later PRs: its job timings and final reports. */
export const Baseline = z.object({
	sha: z.string(),
	runUrl: z.string(),
	jobs: z.array(JobTiming),
	tests: z.array(TestsReport),
	api: ApiReport.optional(),
	conformance: ConformanceReport.optional(),
});
export type Baseline = z.infer<typeof Baseline>;

/** Everything the renderer needs. `render` reads it from a file, `report` builds it in CI. */
export const ReportInput = z.object({
	headSha: z.string(),
	runUrl: z.string(),
	jobs: z.array(JobTiming),
	/** Every attempt's reports. A later attempt replaces an earlier one; the difference is flakes. */
	reports: z.array(Report),
	baseline: Baseline.optional(),
	/** Recent main runs, newest first, for tests that also fail on main. */
	history: z.array(Baseline),
});
export type ReportInput = z.infer<typeof ReportInput>;

/** Reports larger than this are rejected before parsing. */
const maxReportBytes = 16 * 1024 * 1024;

export async function readJson<T>(path: string, schema: z.ZodType<T>): Promise<T> {
	const { size } = await stat(path);
	if (size > maxReportBytes) throw new Error(`${path} is ${size} bytes, over the ${maxReportBytes} byte limit`);
	return schema.parse(JSON.parse(await readFile(path, "utf8")));
}
