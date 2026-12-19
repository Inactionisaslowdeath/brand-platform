#!/usr/bin/env node
// The software factory's local runtime (factory/DECISIONS.md, T0-095).
//   pnpm factory run <task>            walk the blueprint for one task; run it again to resume a waiting run
//   pnpm factory approve <task>        the founder approves the plan waiting at founder_plan
//   pnpm factory revise <task> <note>  the founder sends that plan back with what to change
//                                      or answers an implementer that ended with NEEDS FOUNDER
//   pnpm factory stop <task>           stop a task's run where it is, from any terminal; `run` continues it
//   pnpm factory pending               list every run that waits for the founder or stopped, with its cost and grades
//   pnpm factory doctor                check this machine can run the factory
// It refuses to start while an account that owns code in .github/CODEOWNERS is logged in to gh here: the founder's
// approval credential lives only in GitHub's factory-merge environment, never where an agent could read it.
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parse } from 'yaml';
import { compileBlueprint, INTERRUPTED, runTask, STOPPED } from './runtime/engine.mjs';
import { makeAgentStage } from './runtime/agent-stage.mjs';
import { agentEnv, chooseHarness, finalMessage, harnessArgs, hasApp, isDeep, readPlan, runProcess, saveStageFile, stageLimits, tokensOf, usageOf } from './runtime/harness.mjs';
import { judgeInstructions } from './runtime/instructions.mjs';
import { askToStop, holdLock, readLock } from './runtime/lock.mjs';
import { run, shell, sleep, stopRequested } from './runtime/processes.mjs';
import { resolvePython } from './runtime/python.mjs';
import { changedFiles, cleanUpAfterRun, filesForFounder, founderMergeGate, founderPlanGate, handoff, merge, publish, reviewProviders, verify, waitForChecks, withReviewers } from './runtime/stages.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const REPO = 'Brand-Plat/brand-platform';
const STAGE_TIMEOUT_MS = 60 * 60 * 1000;

export { run, shell, REPO };

const sys = {
  run,
  shell: (line, { cwd }) => shell(line, { cwd }),
  sleep,
};

/** The logins that own code in CODEOWNERS. */
export function codeOwners(text) {
  return [...new Set([...text.matchAll(/(?:^|\s)@([\w-]+)(?=\s|$)/gm)].map((m) => m[1]))];
}

/**
 * The logins gh holds on this machine, from `gh auth status --json hosts`. The run refuses when one of them owns
 * code, because any program an agent starts could ask gh or the credential store for its token.
 */
export function credentialProblems(statusJson, founders, agentLogin) {
  const hosts = JSON.parse(statusJson || '{}').hosts?.['github.com'] ?? [];
  const logins = hosts.map((h) => h.login);
  const problems = logins.filter((l) => founders.includes(l)).map((l) => `gh is logged in here as ${l}, who owns code in .github/CODEOWNERS; run 'gh auth logout --hostname github.com --user ${l}' first (the founder approves on GitHub)`);
  if (!logins.includes(agentLogin)) problems.push(`gh is not logged in as the agent account ${agentLogin}`);
  return problems;
}

/**
 * The login Git Credential Manager (or any configured helper) would hand out for github.com, read with the user's
 * own git configuration. A code owner's stored HTTPS token can approve, so the run refuses while one is stored.
 */
export function gitCredentialProblems(fillOutput, founders, gcmAccounts = '') {
  // `fill` returns one login; with several stored, Git Credential Manager's account list names them all
  const users = new Set([/^username=(.*)$/m.exec(fillOutput ?? '')?.[1], ...String(gcmAccounts).split(/\r?\n/)].map((u) => u?.trim()).filter(Boolean));
  return [...users]
    .filter((user) => founders.includes(user))
    .map((user) => `git's credential helper holds a github.com login for ${user}, who owns code; remove it (git credential-manager github logout ${user}, or delete the Windows credential git:https://github.com)`);
}

const ENVIRONMENT = 'factory-merge';

/** Why the factory-merge environment does not keep branches from the founder's token, or nothing. */
export function environmentProblems(environment, policies) {
  const p = environment?.deployment_branch_policy;
  const ok = p && p.protected_branches === false && p.custom_branch_policies === true && policies.length === 1 && policies[0].name === 'main' && (policies[0].type ?? 'branch') === 'branch';
  return ok ? [] : [`the ${ENVIRONMENT} environment must exist and admit the branch main alone, before its FOUNDER_MERGE_TOKEN secret is added (Settings, Environments, ${ENVIRONMENT}, Deployment branches: Selected branches, main)`];
}

async function preflight(identity, founders) {
  const problems = credentialProblems((await run('gh', ['auth', 'status', '--json', 'hosts'])).stdout, founders, identity.login);
  const quiet = { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' };
  const fill = await run('git', ['credential', 'fill'], { env: quiet, input: 'protocol=https\nhost=github.com\n\n' });
  const gcm = await run('git', ['credential-manager', 'github', 'list'], { env: quiet });
  problems.push(...gitCredentialProblems(fill.stdout, founders, gcm.code === 0 ? gcm.stdout : ''));
  if (problems.length) return { problems };
  const token = (await run('gh', ['auth', 'token', '--user', identity.login])).stdout.trim();
  const ghEnv = { ...process.env, GH_TOKEN: token };
  const env = await run('gh', ['api', `repos/${REPO}/environments/${ENVIRONMENT}`], { env: ghEnv });
  const environment = env.code === 0 ? JSON.parse(env.stdout) : null;
  const list = environment?.deployment_branch_policy?.custom_branch_policies ? await run('gh', ['api', `repos/${REPO}/environments/${ENVIRONMENT}/deployment-branch-policies`], { env: ghEnv }) : null;
  problems.push(...environmentProblems(environment, list?.code === 0 ? JSON.parse(list.stdout).branch_policies : []));
  return { problems, ghEnv };
}

/** The run record directory of a task, in the main checkout. */
/** The main checkout, which holds the run records and the .venv, whichever checkout this is run from. */
let home;
function mainCheckout() {
  if (!home) {
    const common = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: ROOT, encoding: 'utf8', windowsHide: true });
    if (common.status !== 0) throw new Error(`cannot find the main checkout: ${common.stderr}`);
    home = path.dirname(common.stdout.trim());
  }
  return home;
}

const runsDir = (factory) => path.join(mainCheckout(), factory['x-local'].runRecords);
const recordsFor = (factory, taskId) => path.join(runsDir(factory), taskId);

/**
 * The real executable behind an npm .cmd shim on Windows: claude.exe, or node with codex.js. A shim for a JavaScript
 * program first tests for a node.exe beside itself ("%dp0%\\node.exe"); that is the interpreter, not the program, so
 * the script wins over it and a bare node.exe is never the target.
 */
export function shimTarget(shimText, shimDir) {
  const found = [...shimText.matchAll(/"%dp0%\\([^"]+\.(exe|js))"/gi)].map((m) => ({ file: m[1], kind: m[2].toLowerCase() }));
  const script = found.find((f) => f.kind === 'js');
  if (script) return [process.execPath, path.join(shimDir, script.file)];
  const exe = found.find((f) => f.kind === 'exe' && !/(^|\\)node\.exe$/i.test(f.file));
  return exe ? [path.join(shimDir, exe.file)] : null;
}

async function resolveCommand(name) {
  if (process.platform !== 'win32') return [name];
  const found = (await run('where', [name])).stdout.split(/\r?\n/).filter(Boolean);
  const exe = found.find((f) => /\.exe$/i.test(f));
  if (exe) return [exe];
  const shim = found.find((f) => /\.cmd$/i.test(f));
  const target = shim && shimTarget(readFileSync(shim, 'utf8'), path.dirname(shim));
  if (!target) throw new Error(`cannot find an executable for '${name}'`);
  return target;
}

function frontMatter(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  return m ? { data: parse(m[1]) ?? {}, body: m[2] } : { data: {}, body: text };
}

/** factory.yaml, its workers and stage prompts, and the runner. */
export function loadFactory(root) {
  const dir = path.join(root, 'factory');
  const factory = parse(readFileSync(path.join(dir, 'factory.yaml'), 'utf8'));
  const workers = {};
  for (const name of readdirSync(path.join(dir, 'workers'))) {
    const { data, body } = frontMatter(readFileSync(path.join(dir, 'workers', name, 'worker.md'), 'utf8'));
    workers[name] = { ...data, harness: data.harness ?? factory.workerDefaults.harness, text: body };
  }
  const stageText = {};
  for (const [name, stage] of Object.entries(factory.blueprint.stages)) stageText[name] = readFileSync(path.join(dir, stage.prompt.file), 'utf8');
  const runner = parse(readFileSync(path.join(dir, 'runners', `${factory.workerDefaults.runner}.yaml`), 'utf8'));
  const scorers = {};
  for (const name of existsSync(path.join(dir, 'scorers')) ? readdirSync(path.join(dir, 'scorers')) : []) {
    const { data, body } = frontMatter(readFileSync(path.join(dir, 'scorers', name, 'scorer.md'), 'utf8'));
    scorers[name] = { ...data, text: body };
  }
  return { factory, workers, stageText, runner, scorers };
}

/** The task row `id` from the text of docs/product/tasks.yaml. */
export function taskFromBacklog(backlogText, id) {
  const task = parse(backlogText).tasks.find((t) => t.id === id);
  if (!task) throw new Error(`no task ${id} in docs/product/tasks.yaml on origin/main`);
  return task;
}

/**
 * The task's dependencies that are not finished (done or retired) in the same backlog, as `T0-010 (planned)`, in the
 * order the task lists them. A dependency missing from the backlog counts as unfinished.
 */
export function unfinishedDependencies(backlogText, task) {
  const status = new Map(parse(backlogText).tasks.map((t) => [t.id, t.status]));
  return (task.depends ?? []).filter((id) => !['done', 'retired'].includes(status.get(id))).map((id) => `${id} (${status.get(id) ?? 'not in the backlog'})`);
}

/** The run record's JSON, or undefined when there is none or it cannot be read. */
const parseRecord = (text) => {
  try {
    return text ? JSON.parse(text) : undefined;
  } catch {
    return undefined;
  }
};

/**
 * Whether a run record may resume after its task is done or retired: only a run whose own merge may have made it done.
 * That is one waiting for the founder's merge (founder_merge), one stopped or killed while the workflow was merging, or
 * one with only its handoff left. A run waiting at founder_plan, a merge stage waiting for
 * another reason (a failed dispatch, a branch that could not be updated), or a finished record may not.
 */
export function resumesAfterDone(runJsonText) {
  const resume = parseRecord(runJsonText)?.resume;
  return resume?.stage === 'handoff' || (resume?.stage === 'merge' && ['founder_merge', STOPPED, INTERRUPTED].includes(resume.gate));
}

/**
 * How a run starts. The task row comes from origin/main, never the checkout, so a stale branch cannot start a finished
 * task; and the checkout must contain origin/main, so the factory's own code and rules are current. A waiting run
 * resumes. A run that was interrupted (killed or crashed before its final step) continues in its own worktree with
 * its record, at the stage it had reached, so commits not yet pushed are kept. A finished earlier run of the same task is archived, so a
 * new run gets a new id and none of the old run's stage files; its leftover worktree must be removed first, so the new
 * run starts from origin/main. A new run also needs every task it depends on to be done or retired on origin/main.
 */
export function runStart({ task, checkoutCurrent, priorRecord, worktreeExists, worktreeDir, branch, unfinished = [] }) {
  const prior = parseRecord(priorRecord);
  const latest = prior?.steps?.at(-1);
  const finished = Boolean(prior) && !prior.resume && (latest?.step === 'final' || latest?.stage === 'end');
  const waiting = Boolean(prior) && !finished;
  const problems = [];
  if (!checkoutCurrent) problems.push("this checkout does not contain origin/main, so the factory's code and rules would be out of date; update it first (git switch main && git pull --ff-only)");
  if (['done', 'retired'].includes(task.status) && !resumesAfterDone(priorRecord)) problems.push(`${task.id} is ${task.status} on origin/main; there is nothing to run`);
  // only a new run checks: a waiting or interrupted run started when its dependencies were finished
  if (!waiting && unfinished.length) problems.push(`${task.id} depends on unfinished tasks on origin/main: ${unfinished.join(', ')}; finish them first`);
  if (!waiting && worktreeExists) problems.push(`a worktree from an earlier run of ${task.id} is still at ${worktreeDir}; remove it and its branch first (git worktree remove ${worktreeDir} && git branch -D ${branch}), so the new run starts from origin/main`);
  return { problems, resuming: waiting, archivePrior: priorRecord !== undefined && !waiting };
}

/** The task row from origin/main, after fetching it, whether this checkout contains origin/main, and its unfinished dependencies. */
async function loadTask(root, id) {
  const fetched = await run('git', ['fetch', '--quiet', 'origin', 'main'], { cwd: root });
  // a run needs GitHub throughout (the task row, publish, the checks, the merge), so it does not start offline
  if (fetched.code !== 0) throw new Error(`cannot fetch origin/main, and a run needs GitHub for its task row, publish and merge; check the network and try again (${fetched.stderr.trim()})`);
  const backlog = await run('git', ['show', 'origin/main:docs/product/tasks.yaml'], { cwd: root });
  if (backlog.code !== 0) throw new Error(`cannot read docs/product/tasks.yaml on origin/main: ${backlog.stderr.trim()}`);
  const contained = await run('git', ['merge-base', '--is-ancestor', 'origin/main', 'HEAD'], { cwd: root });
  const task = taskFromBacklog(backlog.stdout, id);
  return { task, checkoutCurrent: contained.code === 0, unfinished: unfinishedDependencies(backlog.stdout, task) };
}

const slug = (title) => title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40).replace(/-$/, '');
const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const readIf = (file) => (existsSync(file) ? readFileSync(file, 'utf8') : undefined);

/** The sensitive modules a change touches (tools/check_pr_scope.py's area()). */
async function sensitiveModules(python, cwd, files) {
  const code = "import sys;sys.path.insert(0,'tools');import check_pr_scope as c;print('\\n'.join(sorted({c.area(p) for p in sys.argv[1:]}-{None})))";
  const out = await run(python, ['-I', '-c', code, ...files], { cwd });
  // a check that could not run counts as sensitive, so the change still gets the final reviewers
  if (out.code !== 0) return ['unknown (tools/check_pr_scope.py failed)'];
  return out.stdout.split(/\r?\n/).filter(Boolean);
}

/** Where a task's worktree lives. */
const worktreeFor = (root, runner, task) => path.resolve(root, runner['x-local'].worktreeRoot, task.id.toLowerCase());

/** The branch a task's run works on. */
const branchFor = (task) => `feat/${task.id.toLowerCase()}-${slug(task.title)}`;

/**
 * The branch an existing worktree is on, from `git rev-parse --abbrev-ref HEAD`. A task's title can change after its
 * worktree was made, so the name is read from the worktree, never rebuilt from the title. A worktree that is not on a
 * branch (detached, or unreadable), or on a branch that is not this task's (feat/<task id>-...), cannot be published or
 * merged: a worktree switched to main would otherwise push to main.
 */
export function worktreeBranch(revParse, dir, taskId) {
  const name = revParse.code === 0 ? revParse.stdout.trim() : '';
  if (!name || name === 'HEAD') throw new Error(`the worktree at ${dir} is not on a branch; remove it (git worktree remove ${dir}) and start the run again`);
  if (!name.startsWith(`feat/${taskId.toLowerCase()}-`)) throw new Error(`the worktree at ${dir} is on ${name}, not a branch of ${taskId} (feat/${taskId.toLowerCase()}-...); switch it back or remove it (git worktree remove ${dir})`);
  return name;
}

const branchOf = async (dir, taskId) => worktreeBranch(await run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: dir }), dir, taskId);

/**
 * The task's worktree and its branch. `resumed` is the branch of a run that continues: its worktree, if gone, comes
 * back from that branch, never from main. It is locked in git, which then refuses to remove it under a live run. Its
 * setup runs until it has finished once: a directory that exists may hold only half an install.
 */
export async function prepareWorktree(root, runner, task, resumed) {
  const dir = worktreeFor(root, runner, task);
  const branch = existsSync(dir) ? await branchOf(dir, task.id) : await addWorktree(root, dir, task, resumed);
  await run('git', ['worktree', 'lock', '--reason', `pnpm factory run ${task.id} is using it (process ${process.pid})`, dir], { cwd: root });
  const done = path.join((await run('git', ['rev-parse', '--absolute-git-dir'], { cwd: dir })).stdout.trim(), 'factory-setup-done');
  if (!existsSync(done)) {
    for (const line of runner.setupCommands ?? []) {
      const out = await sys.shell(line, { cwd: dir });
      if (out.code !== 0) throw new Error(`setup '${line}' failed: ${`${out.stdout}${out.stderr}`.slice(-500)}`);
    }
    writeFileSync(done, '');
  }
  return { dir, branch };
}

async function addWorktree(root, dir, task, resumed) {
  const branch = resumed ?? branchFor(task);
  await run('git', ['fetch', 'origin', 'main'], { cwd: root });
  // a worktree deleted without git is still registered, which would refuse a new one on its branch
  if (resumed) {
    await run('git', ['worktree', 'unlock', dir], { cwd: root });
    await run('git', ['worktree', 'remove', dir], { cwd: root });
  }
  const add = await run('git', ['worktree', 'add', ...(resumed ? [dir, branch] : ['-b', branch, dir, 'origin/main'])], { cwd: root });
  if (add.code !== 0) throw new Error(`git worktree add failed: ${add.stderr}`);
  return branch;
}

export function prBody({ task, plan, verified, builder, reviewer }) {
  return [
    '## What and why',
    plan?.summary ?? task.title,
    '',
    '## Verification',
    `The factory's verify stage ran ${verified ?? 0} local gates on the head commit; every one exited 0.`,
    '',
    `Built-by: ${builder}`,
    `Reviewed-by: ${reviewer}`,
    // the review of a deep change is a fresh session given nothing from the build (tools/check_pr_scope.py); a change
    // that is not deep has no review, and says so: `none`
    'Review-context: none',
    '',
    `Task: ${task.id}`,
    '',
    '🤖 Generated with [Claude Code](https://claude.com/claude-code)',
    '',
  ].join('\n');
}

/**
 * What tools/check_commit.py says of a plan's title as the subject of a commit for the task, or [] when it passes
 * (T0-152). The pull request title follows the same subject rules, and the planner, not the implementer, can fix it.
 */
export async function titleProblems(runCommand, python, cwd, taskId, title) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'factory-title-'));
  try {
    const message = path.join(dir, 'message.txt');
    writeFileSync(message, `${title ?? ''}\n\nTask: ${taskId}\n`);
    const out = await runCommand(python, ['-I', 'tools/check_commit.py', '--message', message], { cwd });
    if (out.code === 0) return [];
    const errors = `${out.stdout ?? ''}${out.stderr ?? ''}`.split(/\r?\n/).filter((l) => l.startsWith('ERROR ')).map((l) => l.slice(6));
    return errors.length ? errors : [`tools/check_commit.py exited ${out.code}`];
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** One line of a run's progress log: what a step decided, why, on which commit and at what cost. */
export function progressLine(entry) {
  const reason = String(entry.reason ?? entry.verdict ?? '').split(/\r?\n/)[0].slice(0, 200);
  const cost = entry.usage?.costUsd != null ? ` $${entry.usage.costUsd.toFixed(2)}` : '';
  return `- ${entry.at} step ${entry.step} ${entry.stage}: ${entry.outcome}${reason ? ` (${reason})` : ''}${entry.sha ? ` at ${String(entry.sha).slice(0, 12)}` : ''}${cost}\n`;
}

// synchronous, and not one of the run's own processes: it must still happen after a stop
const unlockWorktree = (dir) => spawnSync('git', ['worktree', 'unlock', dir], { cwd: mainCheckout(), stdio: 'ignore', windowsHide: true });

async function commandRun(taskId) {
  const loaded = loadFactory(ROOT);
  const prior = (name) => parseRecord(readIf(path.join(recordsFor(loaded.factory, taskId), name)));
  const unanswered = unansweredQuestion(prior('run.json'), prior('founder-answers.json'));
  if (unanswered) throw new Error(`${taskId} waits for the founder's answer: pnpm factory revise ${taskId} "<your decision>". It asks: ${unanswered}`);
  return holdLock(runsDir(loaded.factory), taskId, () => unlockWorktree(worktreeFor(mainCheckout(), loaded.runner, { id: taskId })), () => runLocked(taskId, loaded));
}

async function commandStop(taskId) {
  const { factory, runner } = loadFactory(ROOT);
  const result = await askToStop(runsDir(factory), taskId);
  if (result.stale) unlockWorktree(worktreeFor(mainCheckout(), runner, { id: taskId }));
  console.log(result.message);
  return result.stopped ? 0 : 1;
}

/**
 * A task's run record, on disk from the moment it is opened: run.json (`state`) and the progress log. `record` adds a
 * step; `checkpoint` saves where the run continues if it is killed before the next one.
 */
export function openRecord(recordDir, taskId) {
  mkdirSync(recordDir, { recursive: true });
  const file = path.join(recordDir, 'run.json');
  const state = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { runId: randomUUID(), task: taskId, steps: [] };
  const save = () => writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`);
  save();
  return {
    state,
    setBranch: (branch) => {
      state.branch = branch;
      save();
    },
    record: async (entry) => {
      const at = new Date().toISOString();
      state.steps = [...(state.steps ?? []), { ...entry, at }];
      appendFileSync(path.join(recordDir, 'progress.md'), progressLine({ ...entry, at }));
      if (entry.resume) state.resume = entry.resume;
      else if (entry.step === 'final' || entry.stage === 'end') delete state.resume;
      save();
    },
    checkpoint: async (resume) => {
      state.resume = resume;
      save();
    },
  };
}

async function runLocked(taskId, { factory, workers, stageText, runner, scorers }) {
  const identity = runner['x-local'].gitIdentity;
  const founders = codeOwners(readFileSync(path.join(ROOT, '.github/CODEOWNERS'), 'utf8'));
  const { problems, ghEnv } = await preflight(identity, founders);
  problems.push(...(await harnessProblems(factory, workers)));
  if (problems.length) throw new Error(problems.join('\n'));

  const { task, checkoutCurrent, unfinished } = await loadTask(ROOT, taskId);
  const recordDir = recordsFor(factory, task.id);
  const priorRecord = readIf(path.join(recordDir, 'run.json'));
  const worktreeDir = worktreeFor(mainCheckout(), runner, task);
  const worktreeExists = existsSync(worktreeDir);
  // the branch the leftover worktree is really on, which differs from branchFor() if the task was renamed since
  const leftoverBranch = worktreeExists ? await branchOf(worktreeDir, task.id).catch(() => branchFor(task)) : branchFor(task);
  const start = runStart({ task, checkoutCurrent, priorRecord, worktreeExists, worktreeDir, branch: leftoverBranch, unfinished });
  if (start.problems.length) throw new Error(start.problems.join('\n'));
  // a finished earlier run keeps its record under .archive/<task>-<run id>, where pending does not list it; the new run
  // starts with an empty record
  if (start.archivePrior) {
    const archive = path.join(path.dirname(recordDir), '.archive');
    mkdirSync(archive, { recursive: true });
    renameSync(recordDir, path.join(archive, `${task.id}-${parseRecord(priorRecord)?.runId ?? Date.now()}`));
  }
  // in the main checkout, outside the worktree the agents work in; written before the worktree is made, so a run stopped
  // during its setup continues instead of finding a worktree nobody owns
  const saved = openRecord(recordDir, task.id);
  const { state } = saved;
  const { dir: cwd, branch } = await prepareWorktree(mainCheckout(), runner, task, state.branch);
  saved.setBranch(branch);
  const python = await resolvePython(run, [cwd, mainCheckout()]);
  const harnesses = factory['x-local'].harnesses;
  const builderType = workers.implementer.harness.type;
  const commands = {};
  const git = {
    head: async () => (await run('git', ['rev-parse', 'HEAD'], { cwd })).stdout.trim(),
    status: async () => (await run('git', ['status', '--porcelain', '--untracked-files=all'], { cwd })).stdout,
    // the content of every changed and untracked file, so a further edit to an already-changed file is seen
    digest: async () => {
      const files = (await run('git', ['ls-files', '--modified', '--others', '--exclude-standard', '-z'], { cwd })).stdout.split('\0').filter(Boolean);
      const hash = createHash('sha256');
      for (const f of files.sort()) hash.update(`${f}\0${existsSync(path.join(cwd, f)) ? readFileSync(path.join(cwd, f)).toString('base64') : '-'}\0`);
      return hash.digest('hex');
    },
    diff: async () => (await run('git', ['diff', 'origin/main...HEAD'], { cwd })).stdout,
    changedFiles: () => changedFiles(sys, cwd),
  };
  const scratch = path.join(os.tmpdir(), `factory-${state.runId}`);
  // a judge's checklist and skills are main's; a swap a killed run left in the worktree is undone first
  const { register, instructions } = judgeInstructions(cwd);

  /** Runs one headless agent: its exit, its final message (or why it could not be read) and its cost. */
  const launch = async ({ type, stage, model, prompt, withIdentity, name, effort, resume }) => {
    commands[type] ??= await resolveCommand(harnesses[type].command);
    // a file of its own for every launch, so one grader can never read another's message
    const lastMessage = path.join(scratch, `${name ?? stage}-${randomUUID()}-last.md`);
    mkdirSync(scratch, { recursive: true });
    const args = harnessArgs(type, { cwd, stage, model, lastMessage, effort, resume, limits: stageLimits(factory['x-local'], stage) });
    const env = agentEnv(process.env, path.join(scratch, name ?? stage), withIdentity ? identity : undefined);
    const out = await runProcess({ command: commands[type], args, cwd, env, input: prompt, timeoutMs: STAGE_TIMEOUT_MS });
    // a failed launch keeps the end of its output: a provider may report its outage there rather than on stderr
    const usage = usageOf(type, out.stdout);
    const tokens = tokensOf(type, out.stdout);
    const result = { code: out.code, stderr: out.stderr, usage: usage && tokens ? { ...usage, tokens } : usage, ...(out.code !== 0 ? { stdout: String(out.stdout ?? '').slice(-20000) } : {}) };
    if (out.code !== 0) return result;
    try {
      return { ...result, text: finalMessage(type, out.stdout, readIf(lastMessage)) };
    } catch (e) {
      return { ...result, error: e.message };
    }
  };

  const last = (stage) => [...(state.steps ?? [])].reverse().find((s) => s.stage === stage);

  /** The pull request publish sends, which verify checks first: its title, body and branch. */
  const pullRequestFor = async (ctx, verified) => {
    const plan = ctx.plan ?? readPlan(readIf(path.join(recordDir, 'plan.md')) ?? '', task.id).plan;
    // only a deep change is reviewed (factory/DECISIONS.md item 8), so only its body names a reviewer
    const files = await changedFiles(sys, cwd);
    const deep = isDeep({ sensitive: await sensitiveModules(python, cwd, files), files });
    const reviewer = deep ? harnesses[chooseHarness({ worker: workers.reviewer })].provider : 'none';
    const body = prBody({ task, plan, verified, builder: harnesses[builderType].provider, reviewer });
    return { title: plan?.title ?? `feat(repo): ${task.title.toLowerCase()}`, body, branch };
  };
  const { agent, grade, verdicts } = makeAgentStage({
    task,
    workers,
    stageText,
    scorers,
    harnesses,
    builderType,
    register,
    builderSession: factory['x-local'].builderSession,
    models: { tiers: factory['x-local'].models, stages: Object.fromEntries(Object.entries(factory.blueprint.stages).flatMap(([name, s]) => (s['x-local']?.model ? [[name, s['x-local'].model]] : []))) },
    ports: {
      git,
      launch,
      records: { read: (name) => readIf(path.join(recordDir, name)), save: (name, text) => saveStageFile(recordDir, name, text) },
      hasApp: () => hasApp(cwd),
      sensitiveModules: (files) => sensitiveModules(python, cwd, files),
      recorded: last,
      checkTitle: (title) => titleProblems(run, python, cwd, task.id, title),
      now: () => new Date().toISOString(),
      instructions,
    },
  });

  const ports = {
    agent,
    stopRequested,
    deterministic: {
      // verify checks the title, body and branch publish will send, as CI's pull-request job does (T0-152)
      verify: (ctx) => verify(sys, { cwd, recordDir, python, pullRequest: (verified) => pullRequestFor(ctx, verified) }),
      publish: async (ctx) => {
        const verified = (ctx.history.findLast((h) => h.stage === 'verify') ?? last('verify'))?.gates;
        const { title, body } = await pullRequestFor(ctx, verified);
        return publish(sys, { cwd, recordDir, branch, title, body, ghEnv, repo: REPO });
      },
      merge: async (ctx) => {
        const pub = ctx.history.findLast((h) => h.stage === 'publish') ?? last('publish');
        for (const s of ['audit-tests', 'review', 'e2e']) verdicts[s] ??= (ctx.history.findLast((h) => h.stage === s) ?? last(s))?.verdict;
        return merge(sys, { cwd, recordDir, repo: REPO, ghEnv, pr: pub.pr, sha: pub.sha, branch, verdicts, runId: state.runId, founderApproved: ctx.founderApproved });
      },
      handoff: async (ctx) => handoff(sys, { cwd, recordDir, python, mergeCommit: (ctx.history.findLast((h) => h.stage === 'merge') ?? last('merge'))?.mergeCommit, taskId: task.id }),
    },
    gate: async (stage, gate, ctx) => {
      if (gate.name === 'founder_merge') {
        const pub = ctx.history.findLast((h) => h.stage === 'publish') ?? last('publish');
        // after a fallback the pull request names the providers that really reviewed (factory/DECISIONS.md item 8)
        const providers = reviewProviders([...(state.steps ?? []), ...ctx.history], harnesses);
        if (providers.fallback) {
          const view = await run('gh', ['pr', 'view', String(pub.pr), '--repo', REPO, '--json', 'body,state'], { cwd, env: ghEnv });
          const pr = view.code === 0 ? JSON.parse(view.stdout) : undefined;
          const current = String(pr?.body ?? '').replace(/\r?\n$/, '');
          const fixed = withReviewers(current, { ...providers, builder: harnesses[builderType].provider });
          // once, before the founder decides: a merged pull request's record is left alone. The edit runs CI again,
          // so the merge waits for those checks rather than finding them queued
          if (pr && pr.state === 'OPEN' && fixed !== current) {
            await run('gh', ['pr', 'edit', String(pub.pr), '--repo', REPO, '--body', fixed], { cwd, env: ghEnv });
            await waitForChecks(sys, { cwd, env: ghEnv, repo: REPO, sha: pub.sha });
          }
        }
        return founderMergeGate(sys, { cwd, repo: REPO, ghEnv, taskId: task.id, pr: pub.pr, founders });
      }
      const planText = readIf(path.join(recordDir, 'plan.md')) ?? '';
      const { plan } = readPlan(planText, task.id);
      if (!plan) return { opened: false };
      const needFounder = await filesForFounder(sys, cwd, task.id, plan.files);
      return founderPlanGate({ plan, planHash: sha256(planText), needFounder, answerFile: path.join(recordDir, 'founder-plan.json') });
    },
    record: saved.record,
    checkpoint: saved.checkpoint,
  };

  const result = await runTask({ blueprint: compileBlueprint(factory), task, ports, resume: state.resume });
  if (result.status !== 'waiting') await grade('task-outcome', { 'The run record': JSON.stringify(state, null, 2), 'handoff.md': readIf(path.join(recordDir, 'handoff.md')) ?? '(none)' });
  // only a run that reached the end has merged; one that stops or waits keeps its worktree and branch (T0-145)
  const cleaned = await cleanUpAfterRun(sys, result.status, { root: mainCheckout(), dir: cwd, branch, repo: REPO, ghEnv });
  if (cleaned) {
    writeFileSync(path.join(recordDir, 'cleanup.json'), `${JSON.stringify(cleaned, null, 2)}\n`);
    for (const line of cleaned.removed) console.log(`${task.id}: removed ${line}`);
    for (const line of cleaned.problems) console.error(`${task.id}: ${line}`);
  }
  console.log(`${task.id}: ${result.status} at ${result.stage}${result.reason ? ` (${result.reason})` : ''}; run record ${recordDir}`);
  return result.status === 'stopped' ? 1 : 0;
}

// Claude Code ignores the PreSkillShellCommand hook before this version, so the agent guard would not see the
// commands a skill runs as it loads (.claude/settings.json).
export const MIN_CLAUDE_CODE = '2.1.332';

/** Why `claude --version` output is too old for the agent guard's skill hook, or null when it is new enough. */
export function claudeVersionProblem(versionOutput, min = MIN_CLAUDE_CODE) {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(versionOutput ?? '');
  if (!m) return `claude-code: cannot read its version from '${String(versionOutput ?? '').trim().slice(0, 60)}'; the agent guard's skill hook needs ${min} or later`;
  const have = m.slice(1).map(Number);
  const need = min.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if (have[i] > need[i]) return null;
    if (have[i] < need[i]) return `claude-code: version ${m[0]} ignores the agent guard's skill hook; update Claude Code to ${min} or later`;
  }
  return null;
}

// How long `claude --version` may take before doctor and run give up on it instead of hanging.
export const VERSION_TIMEOUT_MS = 30 * 1000;

/** Why the Claude Code at `command` cannot run the agent guard's skill hook, or null. `runFn` is run() (tests stub it). */
export async function claudeVersionCheck(runFn, command, timeoutMs = VERSION_TIMEOUT_MS) {
  const version = await runFn(command[0], [...command.slice(1), '--version'], { timeoutMs });
  if (version.timedOut) return `claude-code: '${command.join(' ')} --version' did not answer within ${Math.round(timeoutMs / 1000)} s; check that Claude Code starts on this machine`;
  return claudeVersionProblem(version.stdout);
}

/** What stops this machine from running the stages: a harness program a worker, the fallback or a grader uses that is missing or too old. */
async function harnessProblems(factory, workers) {
  const harnesses = factory['x-local'].harnesses;
  const used = new Set([...Object.values(workers).map((w) => w.harness?.type ?? 'claude-code'), 'claude-code']);
  const problems = [];
  for (const [type, h] of Object.entries(harnesses)) {
    if (!used.has(type)) continue;
    try {
      const command = await resolveCommand(h.command);
      if (type === 'claude-code') {
        const problem = await claudeVersionCheck(run, command);
        if (problem) problems.push(problem);
      }
    } catch (e) {
      problems.push(`${type}: ${e.message}`);
    }
  }
  return problems;
}

const ANSWER_GATE = 'founder_answer: ';

/** What the implementer of a paused run asks the founder, or undefined. */
export function askedOfFounder(state) {
  const gate = state?.resume?.stage === 'implement' ? String(state.resume.gate ?? '') : '';
  return gate.startsWith(ANSWER_GATE) ? gate.slice(ANSWER_GATE.length) : undefined;
}

/** The question a paused run still has no answer to, or undefined: without one the implementer would only ask again. */
export function unansweredQuestion(state, answers) {
  const asked = askedOfFounder(state);
  return asked && !(answers ?? []).some((a) => !a.used && a.question === asked) ? asked : undefined;
}

function commandAnswer(taskId, answer, note) {
  const { factory } = loadFactory(ROOT);
  const dir = recordsFor(factory, taskId);
  const asked = askedOfFounder(parseRecord(readIf(path.join(dir, 'run.json'))));
  if (asked) {
    if (answer !== 'revise' || !note?.trim()) throw new Error(`${taskId} waits for an answer, not an approval; answer with: pnpm factory revise ${taskId} "<your decision>" (the reviewers read it too). It asks: ${asked}`);
    const file = path.join(dir, 'founder-answers.json');
    const earlier = JSON.parse(readIf(file) ?? '[]');
    writeFileSync(file, `${JSON.stringify([...earlier, { question: asked, note: note.trim(), at: new Date().toISOString(), used: false }], null, 2)}\n`);
    console.log(`${taskId}: answer saved; run 'pnpm factory run ${taskId}' to continue`);
    return 0;
  }
  const planText = readIf(path.join(dir, 'plan.md'));
  if (!planText) throw new Error(`no plan is waiting for ${taskId}`);
  writeFileSync(path.join(dir, 'founder-plan.json'), `${JSON.stringify({ answer, note, planHash: sha256(planText), at: new Date().toISOString() }, null, 2)}\n`);
  console.log(`${taskId}: plan ${answer}; run 'pnpm factory run ${taskId}' to continue`);
  return 0;
}

async function commandDoctor() {
  const { factory, workers, runner } = loadFactory(ROOT);
  const founders = codeOwners(readFileSync(path.join(ROOT, '.github/CODEOWNERS'), 'utf8'));
  const { problems } = await preflight(runner['x-local'].gitIdentity, founders);
  problems.push(...(await harnessProblems(factory, workers)));
  try {
    const python = await resolvePython(run, [ROOT, mainCheckout()]);
    const problem = pythonVersionProblem((await run(python, ['--version'])).stdout, readIf(path.join(ROOT, '.python-version')));
    if (problem) problems.push(problem);
  } catch (e) {
    problems.push(e.message);
  }
  // an SSH key can push as its owner but cannot approve or merge: reported, not refused
  const ssh = await run('ssh', ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', 'git@github.com']);
  const sshLogin = /Hi ([\w-]+)!/.exec(`${ssh.stdout}${ssh.stderr}`)?.[1];
  if (sshLogin && founders.includes(sshLogin)) console.log(`note: an SSH key here authenticates as ${sshLogin}; an agent program could push branches as that account, though not approve or merge`);
  console.log(problems.length ? problems.join('\n') : 'factory doctor OK');
  return problems.length ? 1 : 0;
}

/** What a run is waiting for or why it stopped, its cost so far and its grades, from its run record. */
export function pendingSummary(taskId, state, scores = [], lock = undefined) {
  const steps = state.steps ?? [];
  // the latest step decides: a run started again after it stopped has newer steps than its old final one
  const latest = steps.at(-1);
  const cost = [...steps, ...scores].reduce((sum, s) => sum + (s.usage?.costUsd ?? 0), 0);
  const grades = scores.filter((s) => s.label).map((s) => `${s.scorer} ${s.label}`).join(', ');
  let status;
  let next = '';
  const gate = String(state.resume?.gate ?? '');
  if (lock?.live) {
    status = `running since ${lock.startedAt ?? 'unknown'} (process ${lock.pid ?? 'unknown'}), last step ${latest?.stage ?? 'none yet'}`;
    next = ` (to pause it: pnpm factory stop ${taskId})`;
  } else if (latest?.stage === 'end') status = 'done';
  else if (state.resume && latest?.outcome === 'waiting') {
    status = `waiting at ${state.resume.stage}: ${latest.reason ?? 'for the founder'}`;
    if (gate.startsWith('machine problem')) next = ` (after fixing the machine: pnpm factory run ${taskId})`;
    else if (gate === STOPPED) next = ` (to continue: pnpm factory run ${taskId})`;
    else if (askedOfFounder(state)) next = ` (answer: pnpm factory revise ${taskId} "<your decision>", then pnpm factory run ${taskId})`;
    else if (gate.startsWith('provider outage')) next = ` (when the provider is back: pnpm factory run ${taskId})`;
    else if (state.resume.stage === 'plan') next = ` (answer: pnpm factory approve ${taskId}, or pnpm factory revise ${taskId} "<what to change>")`;
  } else if (latest?.step === 'final' && latest.outcome === 'stopped') {
    status = `stopped at ${latest.stage}: ${latest.reason}`;
    next = ` (after fixing the cause: pnpm factory run ${taskId})`;
  } else {
    status = `interrupted after ${latest?.stage ?? 'its start'}`;
    next = ` (to continue: pnpm factory run ${taskId})`;
  }
  // the founder can open the builder's session and take over, but never while the run itself is using it (T0-151)
  const session = lock?.live || status === 'done' ? undefined : steps.findLast((s) => s.session?.id)?.session.id;
  const takeOver = session ? `; builder session ${session} (to take over, in the task's worktree: claude --resume ${session})` : '';
  // phase and command are the same facts for the watch page (T0-155): the state in one word, the command bare
  const phase = lock?.live ? 'running' : status === 'done' ? 'done' : status.startsWith('waiting') ? 'waiting' : status.startsWith('stopped') ? 'stopped' : 'interrupted';
  const command = /^ \((?:[^:]*: )?(.*)\)$/.exec(next)?.[1] ?? '';
  return { taskId, done: status === 'done', phase, status, command, session, line: `${taskId}: ${status}${next}; cost $${cost.toFixed(2)}${grades ? `; grades: ${grades}` : ''}${takeOver}` };
}

function commandPending() {
  const { factory } = loadFactory(ROOT);
  const dir = runsDir(factory);
  const runs = existsSync(dir) ? readdirSync(dir).filter((id) => existsSync(path.join(dir, id, 'run.json'))) : [];
  const open = runs
    .map((id) => pendingSummary(id, JSON.parse(readFileSync(path.join(dir, id, 'run.json'), 'utf8')), JSON.parse(readIf(path.join(dir, id, 'scores.json')) ?? '[]'), readLock(dir, id)))
    .filter((s) => !s.done);
  console.log(open.length ? open.map((s) => s.line).join('\n') : 'nothing waits for the founder');
  return 0;
}

/** Why the Python the runtime would use is not the version .python-version pins, or null. */
export function pythonVersionProblem(versionOutput, pinned) {
  const have = /Python (\d+\.\d+)/.exec(versionOutput ?? '')?.[1];
  const want = /^(\d+\.\d+)/.exec(String(pinned ?? '').trim())?.[1];
  if (!want || have === want) return null;
  return `python: the gates would run on Python ${have ?? 'unknown'}, but .python-version pins ${want}; create the virtual environment with it (uv venv --python ${want} && uv pip install -r tools/requirements.txt)`;
}

async function main([command, taskId, ...rest]) {
  if (command === 'doctor') return commandDoctor();
  if (command === 'pending') return commandPending();
  if (!/^T[0-9A-Z]+-\d{3}$/.test(taskId ?? '')) throw new Error('usage: pnpm factory run|stop|approve|revise <task-id> [note], pnpm factory pending, or pnpm factory doctor');
  if (command === 'run') return commandRun(taskId);
  if (command === 'stop') return commandStop(taskId);
  if (command === 'approve') return commandAnswer(taskId, 'approved');
  if (command === 'revise') return commandAnswer(taskId, 'revise', rest.join(' '));
  throw new Error(`unknown command '${command}'`);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      console.error(`factory: ${e.message}`);
      process.exit(1);
    },
  );
}
