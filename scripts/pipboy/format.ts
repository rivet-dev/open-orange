/** `420ms`, `42s`, `4m12s`, in whole seconds from one second up. */
export function duration(ms: number): string {
	const abs = Math.abs(ms);
	if (abs < 1000) return `${Math.round(abs)}ms`;
	const seconds = Math.round(abs / 1000);
	if (seconds < 60) return `${seconds}s`;
	return `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, "0")}s`;
}

/** `+1m02s` or `−31s`, or `±0s` under a second. */
export function signedDuration(deltaMs: number): string {
	if (Math.abs(deltaMs) < 1000) return "±0s";
	return `${deltaMs > 0 ? "+" : "−"}${duration(deltaMs)}`;
}

/** Inline code for untrusted text: backticks cannot close the span, and pipes cannot break a table. */
export function code(text: string): string {
	return `\`${text.replace(/`/g, "'").replace(/\|/g, "\\|").replace(/[\r\n]+/g, " ")}\``;
}
