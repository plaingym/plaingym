// SPDX-License-Identifier: AGPL-3.0-only
export const failureLabel = 'scheduled-failure';

/** The account the workflow token comments as. Anyone can comment on a public issue, so only its reports count. */
const reporterLogin = 'github-actions[bot]';
const reportedRun = /^Run: \S+\/actions\/runs\/([0-9]+)\/attempts\/[0-9]+\r?$/gm;

/** The newest run a failure report in the issue's body or the reporter's comments names, or 0. */
async function newestReportedRun(github, repo, issue) {
  const comments = await github.paginate(github.rest.issues.listComments, { ...repo, issue_number: issue.number, per_page: 100 });
  const reports = [issue, ...comments.filter((comment) => comment.user?.login === reporterLogin)];
  return reports.flatMap((report) => [...(report.body ?? '').matchAll(reportedRun)])
    .reduce((newest, match) => Math.max(newest, Number(match[1])), 0);
}

/**
 * Report a scheduled run on main. The caller supplies the workflow's overall failure: a failure comments on (or opens)
 * the workflow's issue, and a pass closes that issue if one is open. A pass that proves no fix writes nothing: one
 * whose `ran` is false (the work that can fail was not attempted), or one of a run older than a run the issue reports.
 */
export async function reportScheduledFailure({ github, context, failed, ran = true, dryRun = false, now = new Date() }) {
  if (context.eventName !== 'schedule' || context.ref !== 'refs/heads/main') return { action: 'skip' };
  if (!failed && !ran) return { action: 'none' };

  const repo = context.repo;
  const title = `Scheduled workflow failed: ${context.workflow}`;
  const attempt = context.runAttempt ?? process.env.GITHUB_RUN_ATTEMPT ?? 1;
  const run = `${context.serverUrl}/${repo.owner}/${repo.repo}/actions/runs/${context.runId}/attempts/${attempt}`;
  const date = now.toISOString().slice(0, 10);
  // Paginate the issue list rather than using the eventually consistent search index.
  const issues = await github.paginate(github.rest.issues.listForRepo, {
    ...repo, state: 'open', labels: failureLabel, per_page: 100,
  });
  const issue = issues.find((candidate) => !candidate.pull_request && candidate.title === title);

  if (!failed) {
    if (!issue) return { action: 'none' };
    // Run IDs only grow, and a re-run keeps its ID.
    if (context.runId < await newestReportedRun(github, repo, issue)) return { action: 'none' };
    const passed = { action: 'close', issue: issue.number, body: `Passed: ${run}, ${date} (UTC)` };
    if (dryRun) return passed;
    await github.rest.issues.createComment({ ...repo, issue_number: issue.number, body: passed.body });
    await github.rest.issues.update({ ...repo, issue_number: issue.number, state: 'closed', state_reason: 'completed' });
    return passed;
  }

  const body = `Workflow: ${context.workflow}\nRun: ${run}\nDate: ${date} (UTC)`;
  const plan = issue ? { action: 'comment', issue: issue.number, body } : { action: 'create', title, body, labels: [failureLabel] };
  if (dryRun) return plan;

  if (issue) {
    await github.rest.issues.createComment({ ...repo, issue_number: issue.number, body });
  } else {
    try {
      await github.rest.issues.getLabel({ ...repo, name: failureLabel });
    } catch (error) {
      if (error.status !== 404) throw error;
      try {
        await github.rest.issues.createLabel({ ...repo, name: failureLabel, color: 'd73a4a' });
      } catch (creationError) {
        if (creationError.status !== 422) throw creationError;
        // Another workflow can create the shared label between our lookup and creation.
        await github.rest.issues.getLabel({ ...repo, name: failureLabel });
      }
    }
    await github.rest.issues.create({ ...repo, title, body, labels: [failureLabel] });
  }
  return plan;
}
