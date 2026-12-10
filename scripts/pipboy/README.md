# Pipboy

One comment per PR, in the layout of Pip-Boy in Rivet's other repos: a `## 📟 Pip-Boy` heading
with the head commit, then one section per check. Against main it shows failing and flaky tests,
e2e job wall time, the slowest test files, the `pnpm api:check` result, and the
workerd parity score. The run summary gets the same report.

## Flow

`ci.yaml` jobs write the reports as artifacts. Its last job, `pipboy`, calls the reusable
`pipboy.yml` inside the same run, which reads them and writes the comment.

| Workflow and job | Writes | Artifact |
| --- | --- | --- |
| `ci` / `Checks` | `pipboy api`: the BREAK: and ADD: lines of `pnpm api:check` | `pipboy-api-<attempt>` |
| `ci` / `e2e / <area>` | `node-test-reporter.ts`: per-file time, test count, failed tests | `pipboy-tests-<area>-<attempt>` |
| `ci` / `workerd parity` | `pipboy conformance`: scored pass/total, failures not in `results/latest.json` | `pipboy-conformance-<attempt>` |
| `ci` / `pipboy / report` | `pipboy report`: comment, run summary, and on main pushes the baseline | `ci-baseline-<ci run id>` (main only, 90 days) |

## Comment

`## 📟 Pip-Boy · <sha>`, then one bold headline: tests passed, failed, and flaky (zero parts left
out, except passed), and the longest e2e job against main. Then:

| Part | Shows |
| --- | --- |
| `### 🧪 Tests` | One row per e2e area, linked to its job: tests, wall time, change against main. Failed areas first, then flaky, then by the size of the change. A ⏳ Queue line names jobs that waited over 30 s. |
| Open details | ❌ Failures and ⚠️ Flakes, each with the first line of the error the test failed with |
| Closed details | 🧭 Tests that also failed on main, 🐢 the 10 slowest test files, ⏱ the jobs outside the e2e matrix |
| `### 🔌 API surface` | No changes, or the BREAK and ADD lines. `Skipped` when the branch has no `api:check` script. |
| `### 🧩 workerd parity` | Passed/total against main, and new failures against `results/latest.json` |

A change against main past runner noise (10% and 5 seconds) is a bold `▼` when faster and `▲`
when slower. Smaller changes are a plain `+` or `−`.

Each check starts from its job's result, as Pip-Boy's `renderCheckSection` does. A failed job
says `❌ The <job> job failed.`, and that it produced no report when it wrote none. A skipped job
says `Skipped: <reason>.`, and a cancelled one `⊘`. A missing report never reads as skipped.

## Rules

- A rerun keeps every attempt's artifacts. A test that failed in an earlier attempt and passed in
  the last one is a flake.
- A PR compares with the baseline of the newest main run in its merge base's history. Tests that
  also failed on main come from the last 10 main baselines.
- `pipboy.yml` runs in the ci run with that run's event and token. It builds and runs no PR code
  beyond what ci already runs, and reads the artifacts as data: schema-checked and size-capped.
- It runs unless the ci run was cancelled: a run cancelled by a newer push must not post partial
  results. It comments only on same-repository PRs. A fork PR's token cannot comment, so fork PRs
  and main pushes get the run summary.
- Only a `ci.yaml` run of a push to `main` in this repository can supply a baseline. Any run can
  upload an artifact named `ci-baseline-<id>`, so `hasBaseline` checks that run `<id>` uploaded it
  and checks that run's `path`, `event`, and `head_branch`.
- The comment uses only what GitHub's Markdown renderer shows by itself: tables and details, no
  images, Mermaid, or hosted files.

## Preview

```sh
pnpm pipboy render --input scripts/pipboy/fixtures/input.json --out-dir /tmp/pipboy
```

## Follow-ups

- `pnpm api:check --json`: `pipboy api` parses the BREAK: and ADD: lines of the check's text
  output today. A JSON flag on `scripts/api-surface.ts` would replace that parsing.