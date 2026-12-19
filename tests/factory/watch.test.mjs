// Tests for the factory watch page (T0-155): tools/factory/watch/model.mjs and the server in tools/factory/watch.mjs.
// Run: node --test tests/factory/watch.test.mjs
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import path from 'node:path';
import { describe, it } from 'node:test';
import { pendingSummary } from '../../tools/factory/run.mjs';
import { feedEntries, founderAlerts, gateResults, hostAllowed, mergeFeeds, prState, projectDirFor, relativeTo, runView, sessionOrigin, sessionStages, stageLine, toolSummary } from '../../tools/factory/watch/model.mjs';
import { handler, notifyCommand } from '../../tools/factory/watch.mjs';

const STAGES = ['plan', 'implement', 'verify', 'publish'];
const use = (costUsd, durationMs, sessionId) => ({ costUsd, turns: 3, durationMs, ...(sessionId ? { sessionId } : {}) });
const line = (o) => JSON.stringify(o);
const assistant = (timestamp, content, extra = {}) => line({ type: 'assistant', timestamp, sessionId: 's-1', entrypoint: 'sdk-cli', message: { role: 'assistant', content }, ...extra });

// a run waiting for the founder at founder_plan, after a launch the founder sent back (the shape of .factory/runs/T0-027)
const WAITING = {
  runId: 'run-1',
  task: 'T0-027',
  branch: 'feat/t0-027-test-stack',
  steps: [
    { step: 1, stage: 'plan', outcome: 'revise', reason: 'founder_plan: change\\n\\nthe plan', usage: use(1.5, 1000, 's-plan'), session: { id: 's-plan' }, at: '2026-12-19T08:11:30.000Z' },
    { step: 'final', stage: 'plan', outcome: 'waiting', reason: 'waiting for the founder at founder_plan', at: '2026-12-19T08:13:44.000Z' },
  ],
  resume: { stage: 'plan', gate: 'founder_plan', pending: { outcome: 'pass', usage: use(2, 3000, 's-plan'), session: { id: 's-plan', resumed: true } } },
};

describe('a run as the page shows it', () => {
  it('a founder wait: waiting at its stage, the founder needed with the command to answer, cost with the launch waiting at the gate', () => {
    const summary = pendingSummary('T0-027', WAITING, []);
    const v = runView({ record: WAITING, scores: [{ scorer: 'plan-quality', label: 'testable', usage: use(0.25, 500) }], summary, stages: STAGES });
    assert.equal(v.phase, 'waiting');
    assert.equal(v.stage, 'plan');
    assert.equal(v.needsFounder, true);
    assert.equal(v.gate, 'founder_plan');
    assert.equal(v.command, 'pnpm factory approve T0-027, or pnpm factory revise T0-027 "<what to change>"');
    assert.equal(v.costUsd, 3.75);
    assert.equal(v.agentMs, 4500);
    assert.equal(v.returns, 1);
    assert.deepEqual(v.grades, [{ scorer: 'plan-quality', label: 'testable' }]);
    assert.equal(v.steps[0].reason, 'founder_plan: change the plan');
    assert.deepEqual(v.stages.map((s) => [s.name, s.state, s.returns]), [['plan', 'waiting', 1], ['implement', 'todo', 0], ['verify', 'todo', 0], ['publish', 'todo', 0]]);
  });

  it('a machine wait does not need the founder; a launch recorded twice on resume counts once', () => {
    const record = {
      runId: 'run-2',
      task: 'T0-070',
      steps: [
        { step: 1, stage: 'plan', outcome: 'pass', usage: use(1, 100) },
        { step: 1, stage: 'plan', outcome: 'pass', usage: use(1, 100) },
        { step: 'final', stage: 'implement', outcome: 'waiting', reason: 'machine problem: the harness gave no answer' },
      ],
      resume: { stage: 'implement', gate: 'machine problem' },
    };
    const v = runView({ record, summary: pendingSummary('T0-070', record, []), stages: STAGES });
    assert.equal(v.phase, 'waiting');
    assert.equal(v.needsFounder, false);
    assert.equal(v.costUsd, 1);
    assert.deepEqual(v.stages.map((s) => s.state), ['passed', 'waiting', 'todo', 'todo']);
  });

  it('each state in one word: running under a live lock, done after end, stopped, interrupted', () => {
    const passed = { runId: 'r', task: 'T1', steps: [{ step: 1, stage: 'plan', outcome: 'pass' }] };
    assert.equal(pendingSummary('T1', passed, [], { live: true, pid: 1, startedAt: 'now' }).phase, 'running');
    assert.equal(pendingSummary('T1', { steps: [{ step: 9, stage: 'end', outcome: 'pass' }] }, []).phase, 'done');
    assert.equal(pendingSummary('T1', { steps: [{ step: 'final', stage: 'review', outcome: 'stopped', reason: 'return 4 exceeds loopLimit 3' }] }, []).phase, 'stopped');
    assert.equal(pendingSummary('T1', passed, []).phase, 'interrupted');
    assert.equal(pendingSummary('T1', passed, []).command, 'pnpm factory run T1');
    const running = runView({ record: passed, summary: pendingSummary('T1', passed, [], { live: true }), stages: STAGES });
    assert.deepEqual(stageLine(STAGES, passed.steps, 'implement', 'running').map((s) => s.state), ['passed', 'active', 'todo', 'todo']);
    assert.equal(running.phase, 'running');
  });
});

describe('the live feed', () => {
  const ROOT = 'C:\\Users\\me\\worktrees\\t0-027';
  const TEXT = [
    line({ type: 'user', timestamp: '2026-12-19T08:00:00.000Z', entrypoint: 'sdk-cli', sessionId: 's-1', message: { role: 'user', content: 'plan the task' } }),
    assistant('2026-12-19T08:00:01.000Z', [{ type: 'text', text: 'Reading the task.' }, { type: 'tool_use', name: 'Read', input: { file_path: `${ROOT}\\docs\\adr\\0032.md` } }]),
    line({ type: 'user', timestamp: '2026-12-19T08:00:02.000Z', sessionId: 's-1', message: { role: 'user', content: [{ type: 'tool_result', content: 'SECRET FILE CONTENTS' }] } }),
    assistant('2026-12-19T08:00:03.000Z', [{ type: 'tool_use', name: 'Bash', input: { command: 'pnpm test', description: 'Run tests' } }], { isSidechain: true }),
    '{"type":"assistant","timestamp":"2026-12-19T08:00:04', // the last line of a file still being written
  ].join('\n');

  it('lists the assistant messages and tool calls with a one-line summary, never a tool result', () => {
    const entries = feedEntries(TEXT, { label: 'plan', root: ROOT });
    assert.deepEqual(
      entries.map((e) => [e.kind, e.tool ?? '', e.text, e.sidechain]),
      [
        ['message', '', 'Reading the task.', false],
        ['tool', 'Read', 'docs\\adr\\0032.md', false],
        ['tool', 'Bash', 'pnpm test', true],
      ],
    );
    assert.ok(!JSON.stringify(entries).includes('SECRET FILE CONTENTS'));
    assert.ok(!JSON.stringify(entries).includes('plan the task'));
    assert.equal(entries[0].label, 'plan');
  });

  it('leaves out what was written before the run started', () => {
    assert.deepEqual(feedEntries(TEXT, { since: Date.parse('2026-12-19T08:00:02.000Z') }).map((e) => e.tool), ['Bash']);
  });

  it('summarises a call by its command, file or pattern, and the worktree path drops in any case or slash', () => {
    assert.equal(toolSummary('Grep', { pattern: 'G-058', path: `${ROOT}\\tools` }, ROOT), 'G-058 in tools');
    assert.equal(toolSummary('Skill', { skill: 'blast-radius' }), 'blast-radius');
    assert.equal(toolSummary('TodoWrite', { todos: [] }), '');
    assert.equal(toolSummary('Bash', { command: `x${'y'.repeat(400)}` }).length, 240);
    assert.equal(relativeTo('c:/users/me/worktrees/t0-027/a.md', ROOT), 'a.md');
  });

  it('merges sessions oldest first and keeps the newest', () => {
    const a = [{ at: '2026-12-19T08:00:03.000Z', text: 'a' }];
    const b = [{ at: '2026-12-19T08:00:01.000Z', text: 'b' }, { at: '2026-12-19T08:00:05.000Z', text: 'c' }];
    assert.deepEqual(mergeFeeds([a, b]).map((e) => e.text), ['b', 'a', 'c']);
    assert.deepEqual(mergeFeeds([a, b], 2).map((e) => e.text), ['a', 'c']);
  });

  it('names a session by the stages it served, else by who started it', () => {
    assert.equal(sessionStages(WAITING, 's-plan'), 'plan');
    assert.equal(sessionStages(WAITING, 'other'), '');
    assert.equal(sessionOrigin(TEXT), 'factory');
    assert.equal(sessionOrigin(line({ type: 'user', entrypoint: 'cli' })), 'interactive');
  });

  it("finds Claude Code's folder for the worktree", () => {
    assert.equal(projectDirFor('/home/me/brand-platform-worktrees/t0-027', '/home/me/.claude'), path.join('/home/me/.claude', 'projects', path.resolve('/home/me/brand-platform-worktrees/t0-027').replace(/[^a-zA-Z0-9]/g, '-')));
  });
});

describe('desktop notifications', () => {
  const view = (task, steps, needsFounder = true) => ({ task, runId: `run-${task}`, needsFounder, gate: 'founder_plan', stage: 'plan', command: `pnpm factory approve ${task}`, steps: Array.from({ length: steps }) });

  it('a run that starts waiting for the founder notifies once; the same wait does not notify again', () => {
    const first = founderAlerts(new Set(), [view('T0-027', 2), view('T0-070', 3, false)]);
    assert.deepEqual(first.alerts, [{ task: 'T0-027', title: 'T0-027 waits for you', body: 'founder_plan: pnpm factory approve T0-027' }]);
    assert.deepEqual(founderAlerts(first.seen, [view('T0-027', 2)]).alerts, []);
  });

  it('the same run waiting again later, with more steps, notifies again', () => {
    const first = founderAlerts(new Set(), [view('T0-027', 2)]);
    assert.equal(founderAlerts(first.seen, [view('T0-027', 4)]).alerts.length, 1);
  });

  it("the notification's text goes in the environment, never in the command line", () => {
    for (const platform of ['win32', 'darwin', 'linux']) {
      const [, args] = notifyCommand(platform);
      assert.ok(args.join(' ').includes('FACTORY_TITLE'), platform);
    }
  });
});

describe('gates and the pull request', () => {
  it('gates without their logs', () => {
    assert.deepEqual(gateResults({ sha: 'abc', results: [{ id: 'G-005', command: 'node x', code: 0, log: 'LOG' }, { id: 'G-062', command: 'y', code: 1, log: 'LOG' }] }), {
      sha: 'abc',
      gates: [
        { id: 'G-005', command: 'node x', passed: true },
        { id: 'G-062', command: 'y', passed: false },
      ],
    });
    assert.equal(gateResults(null), null);
  });

  it("the pull request's state, checks and merge-queue entry", () => {
    const live = { number: 48, url: 'u', state: 'OPEN', mergedAt: null, statusCheckRollup: [{ name: 'gates', status: 'COMPLETED', conclusion: 'FAILURE' }, { name: 'post', status: 'COMPLETED', conclusion: 'SKIPPED' }, { name: 'docs', status: 'IN_PROGRESS', conclusion: '' }] };
    assert.deepEqual(prState({ pr: 48 }, live, { state: 'AWAITING_CHECKS', position: 2 }), { number: 48, url: 'u', state: 'open', checks: { passed: 1, failed: ['gates'], pending: 1 }, queue: { state: 'awaiting_checks', position: 2 } });
    assert.equal(prState({ pr: 48 }, { ...live, mergedAt: '2026-12-19T00:00:00Z' }).state, 'merged');
    assert.equal(prState(null), null);
  });
});

describe('the server', () => {
  const watch = { state: () => ({ current: [] }), feed: (task) => ({ task, entries: [], sessions: [] }) };
  const serve = async () => {
    const server = createServer(handler(watch, () => server.address().port));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    return server;
  };
  const ask = (port, { method = 'GET', pathname = '/', host = `127.0.0.1:${port}` } = {}) =>
    new Promise((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, method, path: pathname, headers: { host } }, (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => resolve({ status: res.statusCode, body, headers: res.headers }));
      });
      req.on('error', reject);
      req.end();
    });

  it('listens on 127.0.0.1 and answers GET from 127.0.0.1 or localhost: the page, the state and a feed', async () => {
    const server = await serve();
    const { port } = server.address();
    try {
      assert.equal(server.address().address, '127.0.0.1');
      const page = await ask(port);
      assert.equal(page.status, 200);
      assert.match(page.body, /<title>Factory watch<\/title>/);
      assert.match(page.headers['content-security-policy'], /default-src 'self'/);
      assert.deepEqual(JSON.parse((await ask(port, { pathname: '/api/state', host: `localhost:${port}` })).body), { current: [] });
      assert.equal(JSON.parse((await ask(port, { pathname: '/api/feed?task=T0-027' })).body).task, 'T0-027');
      assert.equal((await ask(port, { pathname: '/../package.json' })).status, 404);
    } finally {
      server.close();
    }
  });

  it('refuses another Host and every method but GET', async () => {
    const server = await serve();
    const { port } = server.address();
    try {
      assert.equal((await ask(port, { pathname: '/api/state', host: `attacker.example:${port}` })).status, 403);
      assert.equal((await ask(port, { pathname: '/api/state', host: '127.0.0.1:1' })).status, 403);
      for (const method of ['POST', 'PUT', 'DELETE']) assert.equal((await ask(port, { method, pathname: '/api/state' })).status, 405);
    } finally {
      server.close();
    }
  });

  it('hostAllowed takes the exact port', () => {
    assert.equal(hostAllowed('127.0.0.1:3747', 3747), true);
    assert.equal(hostAllowed('localhost:3747', 3747), true);
    assert.equal(hostAllowed('127.0.0.1.attacker.example:3747', 3747), false);
    assert.equal(hostAllowed(undefined, 3747), false);
  });
});
