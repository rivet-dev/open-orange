import { cpus, freemem, loadavg, totalmem } from "node:os";

const gibibytes = (bytes: number): string => (bytes / 1024 ** 3).toFixed(1);

/**
 * The host's load and free memory, and the last lines of a process's output, for the error of a
 * wait that timed out. A start that times out on a busy CI host then shows that the host was busy.
 */
export function timeoutReport(output?: string, lines = 200): string {
	const load = loadavg().map((value) => value.toFixed(2)).join(" ");
	const host = `host: load average ${load} on ${cpus().length} CPUs, ${gibibytes(freemem())} of ${gibibytes(totalmem())} GiB memory free`;
	if (output === undefined) return host;
	const tail = output.trimEnd().split("\n").slice(-lines).join("\n");
	return `${host}\nthe process's output, up to its last ${lines} lines:\n${tail}`;
}
