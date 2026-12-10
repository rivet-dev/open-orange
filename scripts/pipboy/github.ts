// The GitHub plumbing of the report job, after pipboy's (rivet-ee scripts/pipboy/src/github):
// job timings, baselines from main's runs, and one upserted comment.
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import type { JobTiming } from "./schema.js";

const exec = promisify(execFile);
/** The workflow whose runs pipboy reports on. Its `pipboy` job calls pipboy.yml. */
export const workflowFile = "ci.yaml";
/** The baseline of main CI run `ciRunId`, stored by that run's `pipboy` job. */
export const baselineArtifact = (ciRunId: number | string) => `ci-baseline-${ciRunId}`;

export class GitHubError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
	}
}

export interface GitHub {
	repository: string;
	get<T>(path: string): Promise<T>;
	send<T>(method: "POST" | "PATCH", path: string, body: unknown): Promise<T>;
}

export function gitHub(repository: string, token: string, apiUrl = "https://api.github.com"): GitHub {
	const request = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
		for (let attempt = 1; ; attempt++) {
			const response = await fetch(`${apiUrl}${path}`, {
				method,
				headers: {
					accept: "application/vnd.github+json",
					authorization: `Bearer ${token}`,
					"x-github-api-version": "2022-11-28",
					"user-agent": "open-orange-pipboy",
					...(body === undefined ? {} : { "content-type": "application/json" }),
				},
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
			});
			if (response.ok) return (await response.json()) as T;
			if (response.status >= 500 && attempt < 4) continue;
			throw new GitHubError(response.status, `${method} ${path}: ${response.status} ${(await response.text()).slice(0, 300)}`);
		}
	};
	return { repository, get: (path) => request("GET", path), send: (method, path, body) => request(method, path, body) };
}

interface ApiJob {
	name: string;
	conclusion: string | null;
	created_at: string;
	started_at: string | null;
	completed_at: string | null;
	html_url?: string;
}

/** Every job's last attempt in the run, with its queue wait and wall time. Running jobs end now. */
export async function readJobs(github: GitHub, runId: number | string, now = Date.now()): Promise<JobTiming[]> {
	const jobs: ApiJob[] = [];
	for (let page = 1; ; page++) {
		const batch = await github.get<{ jobs: ApiJob[] }>(`/repos/${github.repository}/actions/runs/${runId}/jobs?filter=latest&per_page=100&page=${page}`);
		jobs.push(...batch.jobs);
		if (batch.jobs.length < 100) break;
	}
	return toJobTimings(jobs, now);
}

export function toJobTimings(jobs: readonly ApiJob[], now: number): JobTiming[] {
	const time = (value: string | null) => (value === null ? now : Date.parse(value));
	return jobs
		.filter((job) => job.started_at !== null)
		.map((job) => ({
			name: job.name,
			conclusion: job.conclusion,
			queueMs: Math.max(0, time(job.started_at) - time(job.created_at)),
			wallMs: Math.max(0, time(job.completed_at) - time(job.started_at)),
			...(job.html_url === undefined ? {} : { url: job.html_url }),
		}));
}

interface ApiRun {
	id: number;
	path: string;
	event: string;
	head_branch: string | null;
	head_sha: string;
	html_url: string;
	head_repository: { full_name: string };
}

/**
 * This workflow's completed push runs on main in this repository, newest first. Nothing else is
 * trusted as a baseline: a PR run can never supply one.
 */
export async function mainRuns(github: GitHub, count: number): Promise<ApiRun[]> {
	const { workflow_runs } = await github.get<{ workflow_runs: ApiRun[] }>(
		`/repos/${github.repository}/actions/workflows/${workflowFile}/runs?event=push&branch=main&status=completed&per_page=${count}`,
	);
	return workflow_runs.filter(
		(run) =>
			run.event === "push" &&
			run.head_branch === "main" &&
			run.path === `.github/workflows/${workflowFile}` &&
			run.head_repository.full_name === github.repository,
	);
}

/**
 * Whether main CI run `ciRunId` stored a baseline. Any run in the repository can upload an
 * artifact with that name, so only one uploaded by that run counts, and only when the run is a
 * push to main of ci.yaml in this repository.
 */
export async function hasBaseline(github: GitHub, ciRunId: number): Promise<boolean> {
	const name = baselineArtifact(ciRunId);
	const { artifacts } = await github.get<{ artifacts: Array<{ name: string; expired: boolean; workflow_run?: { id?: number } | null }> }>(
		`/repos/${github.repository}/actions/runs/${ciRunId}/artifacts?name=${encodeURIComponent(name)}`,
	);
	if (!artifacts.some((artifact) => artifact.name === name && !artifact.expired && artifact.workflow_run?.id === ciRunId)) return false;
	const run = await github.get<ApiRun>(`/repos/${github.repository}/actions/runs/${ciRunId}`);
	return (
		run.event === "push" &&
		run.head_branch === "main" &&
		run.path === `.github/workflows/${workflowFile}` &&
		run.head_repository.full_name === github.repository
	);
}

/** The GitHub CLI unzips the artifact. It reads GH_TOKEN. */
export async function downloadArtifact(github: GitHub, runId: number, name: string, directory: string): Promise<void> {
	await exec("gh", ["run", "download", String(runId), "--repo", github.repository, "--name", name, "--dir", directory]);
}

/** The merge base of the PR and its first-parent history on main, newest first. */
export async function baseHistory(github: GitHub, baseSha: string, headSha: string): Promise<string[]> {
	const compare = await github.get<{ merge_base_commit: { sha: string } }>(`/repos/${github.repository}/compare/${baseSha}...${headSha}`);
	const commits = await github.get<Array<{ sha: string }>>(
		`/repos/${github.repository}/commits?sha=${compare.merge_base_commit.sha}&per_page=100`,
	);
	return commits.map((commit) => commit.sha);
}

/**
 * Creates or updates the one report comment. Skips the write when `headSha` is no longer the PR
 * head, so a run for an older push cannot overwrite a newer result.
 */
export async function upsertComment(github: GitHub, prNumber: number, headSha: string, marker: string, body: string) {
	const repo = github.repository;
	const pull = await github.get<{ head: { sha: string } }>(`/repos/${repo}/pulls/${prNumber}`);
	if (pull.head.sha !== headSha) return "stale" as const;
	let existing: number | undefined;
	for (let page = 1; existing === undefined; page++) {
		const comments = await github.get<Array<{ id: number; body?: string; user: { login: string } | null }>>(
			`/repos/${repo}/issues/${prNumber}/comments?per_page=100&page=${page}`,
		);
		existing = comments.find((comment) => comment.user?.login === "github-actions[bot]" && comment.body?.startsWith(marker))?.id;
		if (comments.length < 100) break;
	}
	const content = `${marker}\n${body}`;
	if (existing === undefined) {
		await github.send("POST", `/repos/${repo}/issues/${prNumber}/comments`, { body: content });
		return "created" as const;
	}
	await github.send("PATCH", `/repos/${repo}/issues/comments/${existing}`, { body: content });
	return "updated" as const;
}
