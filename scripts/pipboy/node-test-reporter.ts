// A node:test reporter that writes one TestsReport as JSON: each file's wall time, test count, and
// failed tests. Run it beside the spec reporter:
//
//   pnpm test:e2e --test-reporter=spec --test-reporter-destination=stdout \
//     --test-reporter=./scripts/pipboy/node-test-reporter.ts --test-reporter-destination=tests.json \
//     'tests/<area>/*.test.ts'
//
// PIPBOY_AREA names the area, and GITHUB_RUN_ATTEMPT the attempt.
import { basename, relative } from "node:path";

import type { TestFile, TestsReport } from "./schema.js";

interface TestError {
	message?: string;
	cause?: unknown;
}

interface TestEventData {
	name?: string;
	nesting?: number;
	file?: string;
	duration_ms?: number;
	details?: { duration_ms?: number; type?: string; error?: TestError };
}

const maxErrorLength = 200;

/** The first line of a failure: node:test wraps the thrown error as `cause`. */
function firstLine(error: TestError | undefined): string | undefined {
	const cause = error?.cause;
	const message = (typeof cause === "object" && cause !== null && "message" in cause ? String(cause.message) : undefined) ?? error?.message;
	const line = message?.split("\n").find((text) => text.trim() !== "")?.trim();
	if (line === undefined) return undefined;
	return line.length <= maxErrorLength ? line : `${line.slice(0, maxErrorLength - 1)}…`;
}

export default async function* nodeTestReporter(
	source: AsyncIterable<{ type: string; data: TestEventData }>,
): AsyncGenerator<string> {
	const files = new Map<string, TestFile & { errors: Record<string, string>; summed: number; timed: boolean }>();
	// Names of the open suites per file. Start events come in declaration order per file.
	const stacks = new Map<string, string[]>();
	const entry = (path: string) => {
		const file = relative(process.cwd(), path);
		let found = files.get(file);
		if (found === undefined) {
			found = { file, ms: 0, tests: 0, failed: [], errors: {}, summed: 0, timed: false };
			files.set(file, found);
		}
		return found;
	};
	for await (const { type, data } of source) {
		if (data.file === undefined) continue;
		const nesting = data.nesting ?? 0;
		if (type === "test:start") {
			const stack = stacks.get(data.file) ?? [];
			stack.length = nesting;
			stack.push(data.name ?? "");
			stacks.set(data.file, stack);
		} else if (type === "test:pass" || type === "test:fail") {
			// Older Node.js versions report each file as a test named after it.
			if (data.name === data.file || data.name === basename(data.file)) continue;
			const file = entry(data.file);
			const name = [...(stacks.get(data.file) ?? []).slice(0, nesting), data.name ?? ""].join(" > ");
			if (nesting === 0) file.summed += data.details?.duration_ms ?? 0;
			const fail = () => {
				file.failed.push(name);
				const error = firstLine(data.details?.error);
				if (error !== undefined) file.errors[name] = error;
			};
			if (data.details?.type === "suite") {
				// A suite fails through its tests, or by itself when one of its hooks failed.
				if (type === "test:fail" && !file.failed.some((failed) => failed.startsWith(`${name} > `))) fail();
				continue;
			}
			file.tests += 1;
			if (type === "test:fail") fail();
		} else if (type === "test:summary" && data.duration_ms !== undefined) {
			// One summary per file, with the file's subprocess wall time.
			const file = entry(data.file);
			file.ms = data.duration_ms;
			file.timed = true;
		}
	}
	const report: TestsReport = {
		kind: "tests",
		area: process.env.PIPBOY_AREA ?? "local",
		attempt: Number(process.env.GITHUB_RUN_ATTEMPT ?? 1),
		files: [...files.values()]
			.map(({ summed, timed, errors, ...file }) => ({
				...file,
				ms: Math.round(timed ? file.ms : summed),
				...(Object.keys(errors).length === 0 ? {} : { errors }),
			}))
			.sort((a, b) => a.file.localeCompare(b.file)),
	};
	yield `${JSON.stringify(report)}\n`;
}
