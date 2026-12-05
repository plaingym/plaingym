// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { failureLabel, reportScheduledFailure } from './scheduled-failure.mjs';

const context = {
  eventName: 'schedule', ref: 'refs/heads/main', workflow: 'Image scan',
  repo: { owner: 'example', repo: 'app' }, serverUrl: 'https://github.com', runId: 123, runAttempt: 2,
};
const title = 'Scheduled workflow failed: Image scan';
const body = 'Workflow: Image scan\nRun: https://github.com/example/app/actions/runs/123/attempts/2\nDate: 2026-11-16 (UTC)';

function fixture(issues = [], labelStatus = 404, comments = []) {
  const calls = [];
  const rest = { issues: Object.fromEntries(['listForRepo', 'listComments', 'createComment', 'update', 'getLabel', 'createLabel', 'create'].map((method) => [method, async (args) => {
    calls.push([method, args]);
    if (method === 'getLabel' && labelStatus !== 200) throw Object.assign(new Error('label lookup'), { status: labelStatus });
  }])) };
  const github = { rest, paginate: async (method, args) => { await method(args); return method === rest.issues.listComments ? comments : issues; } };
  return { calls, options: { github, context, failed: true, now: new Date('2026-11-16T20:00:00Z') } };
}

test('comments on the open issue with the exact workflow title and fixed label', async () => {
  const { calls, options } = fixture([{ number: 9, title: 'Other workflow' }, { number: 10, title, pull_request: {} }, { number: 11, title }]);
  assert.equal((await reportScheduledFailure(options)).action, 'comment');
  assert.deepEqual(calls, [
    ['listForRepo', { ...context.repo, state: 'open', labels: failureLabel, per_page: 100 }],
    ['createComment', { ...context.repo, issue_number: 11, body }],
  ]);
});

test('creates the label and issue when no matching open issue exists', async () => {
  const { calls, options } = fixture();
  assert.equal((await reportScheduledFailure(options)).action, 'create');
  assert.deepEqual(calls.slice(1), [
    ['getLabel', { ...context.repo, name: failureLabel }],
    ['createLabel', { ...context.repo, name: failureLabel, color: 'd73a4a' }],
    ['create', { ...context.repo, title, body, labels: [failureLabel] }],
  ]);
});

test('uses an existing label and propagates permission errors', async () => {
  const existing = fixture([], 200);
  await reportScheduledFailure(existing.options);
  assert.deepEqual(existing.calls.map(([method]) => method), ['listForRepo', 'getLabel', 'create']);
  const denied = fixture([], 403);
  await assert.rejects(reportScheduledFailure(denied.options), { status: 403 });
  assert.deepEqual(denied.calls.map(([method]) => method), ['listForRepo', 'getLabel']);
});

test('does nothing for other events or branches, passing or failing', async () => {
  for (const override of [
    { eventName: 'push' }, { eventName: 'pull_request' }, { eventName: 'workflow_dispatch' },
    { ref: 'refs/heads/task/example' }, { ref: 'refs/tags/main' },
  ]) {
    for (const failed of [true, false]) {
      const { calls, options } = fixture([{ number: 11, title }]);
      assert.deepEqual(await reportScheduledFailure({ ...options, failed, context: { ...context, ...override } }), { action: 'skip' });
      assert.deepEqual(calls, []);
    }
  }
});

test('a pass closes the open issue with the exact workflow title and leaves others open', async () => {
  const { calls, options } = fixture([
    { number: 9, title: 'Scheduled workflow failed: Memory' }, { number: 10, title, pull_request: {} }, { number: 11, title },
  ]);
  const passed = 'Passed: https://github.com/example/app/actions/runs/123/attempts/2, 2026-11-16 (UTC)';
  assert.deepEqual(await reportScheduledFailure({ ...options, failed: false }), { action: 'close', issue: 11, body: passed });
  assert.deepEqual(calls, [
    ['listForRepo', { ...context.repo, state: 'open', labels: failureLabel, per_page: 100 }],
    ['listComments', { ...context.repo, issue_number: 11, per_page: 100 }],
    ['createComment', { ...context.repo, issue_number: 11, body: passed }],
    ['update', { ...context.repo, issue_number: 11, state: 'closed', state_reason: 'completed' }],
  ]);
});

test('a pass with no matching open issue writes nothing and creates no label', async () => {
  const { calls, options } = fixture([{ number: 9, title: 'Scheduled workflow failed: Memory' }, { number: 10, title, pull_request: {} }]);
  assert.deepEqual(await reportScheduledFailure({ ...options, failed: false }), { action: 'none' });
  assert.deepEqual(calls.map(([method]) => method), ['listForRepo']);
});

const report = (runId, attempt = 1) => `Workflow: Image scan\nRun: https://github.com/example/app/actions/runs/${runId}/attempts/${attempt}\nDate: 2026-11-16 (UTC)`;
const bot = { login: 'github-actions[bot]' };

test('a skipped publish leaves the open issue untouched, and still reports a failure', async () => {
  const skipped = fixture([{ number: 11, title, body: report(100) }]);
  assert.deepEqual(await reportScheduledFailure({ ...skipped.options, failed: false, ran: false }), { action: 'none' });
  assert.deepEqual(skipped.calls, []);
  const failing = fixture([{ number: 11, title }]);
  assert.equal((await reportScheduledFailure({ ...failing.options, ran: false })).action, 'comment');
  assert.equal(failing.calls.at(-1)[0], 'createComment');
});

test('a pass of a run older than one the issue reports writes nothing', async () => {
  for (const [issueRun, comments] of [
    [124, []],
    [100, [{ user: bot, body: report(124) }]],
    // An older run that failed again after the newer one is not the newest report.
    [100, [{ user: bot, body: report(124).replaceAll('\n', '\r\n') }, { user: bot, body: report(123, 2) }]],
  ]) {
    const { calls, options } = fixture([{ number: 11, title, body: report(issueRun) }], 404, comments);
    assert.deepEqual(await reportScheduledFailure({ ...options, failed: false }), { action: 'none' });
    assert.deepEqual(calls.map(([method]) => method), ['listForRepo', 'listComments']);
  }
});

test('a pass of the newest reported run or a newer one closes the issue', async () => {
  for (const runId of [123, 125]) {
    const { calls, options } = fixture([{ number: 11, title, body: report(100) }], 404, [
      { user: bot, body: report(123) },
      // Only the reporter's own comments name runs.
      { user: { login: 'someone' }, body: report(999) },
      { user: bot, body: null },
    ]);
    assert.equal((await reportScheduledFailure({ ...options, failed: false, context: { ...context, runId } })).action, 'close');
    assert.deepEqual(calls.map(([method]) => method), ['listForRepo', 'listComments', 'createComment', 'update']);
  }
});

test('a failure after a closed issue opens a new one', async () => {
  // Closed issues are not in the open listing, so the failure finds no match.
  const { calls, options } = fixture([]);
  assert.equal((await reportScheduledFailure(options)).action, 'create');
  assert.equal(calls.at(-1)[0], 'create');
});

test('another workflow creating the shared label does not lose the report', async () => {
  const { calls, options } = fixture();
  let lookups = 0;
  options.github.rest.issues.getLabel = async () => {
    if (lookups++ === 0) throw Object.assign(new Error('missing'), { status: 404 });
  };
  options.github.rest.issues.createLabel = async () => { throw Object.assign(new Error('already exists'), { status: 422 }); };
  await reportScheduledFailure(options);
  assert.equal(lookups, 2);
  assert.equal(calls.at(-1)[0], 'create');
});

test('dry runs show creation and comment plans without any write requests', async () => {
  for (const issues of [[], [{ number: 11, title }]]) {
    const { calls, options } = fixture(issues);
    const plan = await reportScheduledFailure({ ...options, dryRun: true });
    assert.equal(plan.action, issues.length ? 'comment' : 'create');
    assert.equal(plan.body, body);
    assert.deepEqual(calls.map(([method]) => method), ['listForRepo']);
  }
  for (const issues of [[], [{ number: 11, title }]]) {
    const { calls, options } = fixture(issues);
    const plan = await reportScheduledFailure({ ...options, failed: false, dryRun: true });
    assert.equal(plan.action, issues.length ? 'close' : 'none');
    if (issues.length) assert.match(plan.body, /^Passed: https:\/\/github\.com\/example\/app\/actions\/runs\/123\/attempts\/2, 2026-11-16 \(UTC\)$/);
    assert.deepEqual(calls.map(([method]) => method), issues.length ? ['listForRepo', 'listComments'] : ['listForRepo']);
  }
});

test('the prerelease reporter is told whether the called release workflow attempted to publish', () => {
  const read = (name) => readFileSync(new URL(`../../.github/workflows/${name}.yml`, import.meta.url), 'utf8');
  assert.match(read('release'), /\n {4}outputs:\n {6}publish_attempted:\n {8}description: .*\n {8}value: \$\{\{ jobs\.prepare\.outputs\.prerelease \}\}\n/);
  assert.match(read('release'), /\n {6}prerelease: \$\{\{ steps\.prerelease\.outputs\.publish \}\}\n/);
  assert.match(read('prerelease'), /\n {10}PUBLISH_ATTEMPTED: \$\{\{ needs\.prerelease\.outputs\.publish_attempted == 'true' \}\}\n/);
});

test('each scheduled workflow gates the failure job and waits for every other job', () => {
  for (const name of ['advisories', 'e2e', 'image-scan', 'memory', 'prerelease']) {
    const source = readFileSync(new URL(`../../.github/workflows/${name}.yml`, import.meta.url), 'utf8');
    const start = source.indexOf('  scheduled-failure:\n');
    assert.notEqual(start, -1, `${name}.yml has no scheduled-failure job`);
    const next = source.slice(start + 1).search(/\n {2}[\w-]+:\n/);
    // Only the reporter job's own lines, so a later job's settings can't satisfy the checks below.
    const job = next === -1 ? source.slice(start) : source.slice(start, start + 1 + next + 1);
    // The job runs on every scheduled main run that isn't cancelled as a whole, so a pass can close the issue.
    assert.match(job, /\n {4}if: \$\{\{ !cancelled\(\) && github.event_name == 'schedule' && github.ref == 'refs\/heads\/main' \}\}\n/);
    // A job timeout can yield 'cancelled' in needs even when the workflow's cancelled() check is false.
    assert.match(job, /env:\n {10}FAILED: \$\{\{ contains\(needs\.\*\.result, 'failure'\) \|\| contains\(needs\.\*\.result, 'cancelled'\) \}\}\n/);
    assert.match(job, /permissions:\n {6}contents: read\n {6}issues: write/);
    // Only a prerelease night can pass without attempting the work that fails.
    const ran = name === 'prerelease' ? ", ran: process\\.env\\.PUBLISH_ATTEMPTED === 'true'" : '';
    assert.match(job, new RegExp(`reportScheduledFailure\\(\\{ github, context, failed: process\\.env\\.FAILED === 'true'${ran} \\}\\)`));
    const dependencies = job.match(/needs: \[([^\]]+)\]/)[1].split(', ');
    const jobs = source.slice(source.indexOf('\njobs:\n'));
    assert.deepEqual(dependencies.sort(), [...jobs.matchAll(/^ {2}([\w-]+):$/gm)].map((match) => match[1]).filter((id) => id !== 'scheduled-failure').sort());
  }
});

test('scheduled runs use their own workflow concurrency group when in-progress runs can be cancelled', () => {
  for (const [name, suffix] of [['e2e', "-${{ inputs.ux_pass && 'ux' || 'suite' }}"], ['image-scan', ''], ['memory', '']]) {
    const source = readFileSync(new URL(`../../.github/workflows/${name}.yml`, import.meta.url), 'utf8');
    const scheduleOrRef = "${{ github.event_name == 'schedule' && 'scheduled' || github.ref }}";
    assert.ok(source.includes(`\nconcurrency:\n  group: ${name}-${scheduleOrRef}${suffix}\n  cancel-in-progress: true\n`), name);
  }
});
