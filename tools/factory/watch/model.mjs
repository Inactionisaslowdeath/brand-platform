// What the watch page shows, worked out from the run records and the agents' session files (T0-155). Pure: the server
// (tools/factory/watch.mjs) reads the files and asks GitHub; everything here takes text and objects and returns data.
import path from 'node:path';

/** How many feed entries a run's feed keeps: the newest. */
export const FEED_LIMIT = 300;
/** The longest one-line summary of a tool call's input or of a message, in characters. */
export const SUMMARY_MAX = 240;

// a reason can hold an escaped line break ("\\n") as two characters; it reads as a space too
const clip = (text, max = SUMMARY_MAX) => {
  const one = String(text ?? '').replace(/\\n/g, ' ').replace(/\s+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
};

/**
 * The folder where Claude Code keeps the session files of a working directory: every character of the path that is not
 * a letter or a digit becomes a hyphen, under <config>/projects.
 */
export function projectDirFor(cwd, configDir) {
  return path.join(configDir, 'projects', path.resolve(cwd).replace(/[^a-zA-Z0-9]/g, '-'));
}

// the input fields that say what a call does, in the order tried; the first one present is the summary
const INPUT_FIELDS = ['command', 'file_path', 'notebook_path', 'pattern', 'url', 'query', 'skill', 'description', 'prompt', 'path'];

/** A text with the worktree's own path taken out, so a file reads as docs/x.md; any case, either slash. */
export function relativeTo(text, root) {
  if (!root) return text;
  const pattern = root.replace(/[\\/]+$/, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/(\\\\|\/)/g, '[\\\\/]');
  return String(text).replace(new RegExp(`${pattern}[\\\\/]?`, 'gi'), '');
}

/** One line that says what a tool call does: its command, file, pattern or description; never file contents. */
export function toolSummary(name, input = {}, root = '') {
  const field = INPUT_FIELDS.find((f) => typeof input?.[f] === 'string' && input[f].trim());
  if (!field) return '';
  // Grep and Glob read best as "pattern in path"
  const text = field === 'pattern' && typeof input.path === 'string' ? `${input.pattern} in ${input.path}` : input[field];
  return clip(relativeTo(text, root));
}

/**
 * The feed of one session file (JSON lines): the assistant's messages and tool calls, oldest first. Tool results, the
 * user's turns, file contents and command output are left out (T0-155). A line that is not JSON is skipped, as the
 * last line of a file still being written can be.
 */
export function feedEntries(jsonlText, { label = '', since = 0, root = '' } = {}) {
  const entries = [];
  for (const line of String(jsonlText).split('\n')) {
    if (!line.trim()) continue;
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (e?.type !== 'assistant' || !Array.isArray(e.message?.content)) continue;
    const at = Date.parse(e.timestamp ?? '');
    if (!Number.isFinite(at) || at < since) continue;
    const base = { at: e.timestamp, session: e.sessionId ?? '', label, sidechain: Boolean(e.isSidechain) };
    for (const part of e.message.content) {
      if (part?.type === 'text' && String(part.text ?? '').trim()) entries.push({ ...base, kind: 'message', text: clip(relativeTo(part.text, root), SUMMARY_MAX * 2) });
      else if (part?.type === 'tool_use') entries.push({ ...base, kind: 'tool', tool: String(part.name ?? 'tool'), text: toolSummary(part.name, part.input, root) || '(this folder)' });
    }
  }
  return entries;
}

/** The first line of a session file that says who started it: "factory" for a headless run, "interactive" otherwise. */
export function sessionOrigin(jsonlText) {
  for (const line of String(jsonlText).split('\n')) {
    try {
      const e = JSON.parse(line);
      if (e?.entrypoint) return e.entrypoint === 'sdk-cli' ? 'factory' : 'interactive';
    } catch {
      // not a JSON line: keep looking
    }
  }
  return 'unknown';
}

/** Feeds of several sessions merged, oldest first, the newest FEED_LIMIT kept. */
export function mergeFeeds(feeds, limit = FEED_LIMIT) {
  return feeds
    .flat()
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
    .slice(-limit);
}

/** The stages a session served in this run, from the steps that name it, as "plan, implement". */
export function sessionStages(record, sessionId) {
  const stages = [];
  // a launch waiting at a gate is not a step yet; its stage is the one the run resumes at
  const pending = record?.resume?.pending ? { stage: record.resume.stage, ...record.resume.pending } : null;
  for (const s of [...(record?.steps ?? []), pending].filter(Boolean)) {
    const id = s.session?.id ?? s.usage?.sessionId;
    if (id === sessionId && s.stage && !stages.includes(s.stage)) stages.push(s.stage);
  }
  return stages.join(', ');
}

const costOf = (s) => Number(s?.usage?.costUsd ?? 0);
const msOf = (s) => Number(s?.usage?.durationMs ?? 0);

/**
 * A run as the page shows it. `summary` is pendingSummary's (tools/factory/run.mjs): its phase, status and command.
 * Cost and time add every launch once, the graders in scores.json and a launch that waits at a gate (resume.pending),
 * which the steps do not hold yet.
 */
export function runView({ record, scores = [], summary, stages = [], pr = null, startedAt = null, archived = false }) {
  const steps = record?.steps ?? [];
  const seen = new Set();
  let costUsd = 0;
  let agentMs = 0;
  const launches = [...steps, record?.resume?.pending ? { stage: record.resume.stage, ...record.resume.pending } : null, ...(Array.isArray(scores) ? scores : [])].filter(Boolean);
  for (const s of launches) {
    if (!s.usage) continue;
    const key = `${s.stage ?? s.scorer}|${JSON.stringify(s.usage)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    costUsd += costOf(s);
    agentMs += msOf(s);
  }
  const latest = steps.at(-1);
  const phase = summary?.phase ?? (latest?.stage === 'end' ? 'done' : 'interrupted');
  const stage = record?.resume?.stage ?? (latest?.stage === 'end' ? 'end' : latest?.stage) ?? stages[0] ?? null;
  const needsFounder = phase === 'waiting' && /founder/.test(latest?.reason ?? '');
  return {
    task: record?.task ?? summary?.taskId ?? '',
    runId: record?.runId ?? '',
    archived,
    phase,
    stage,
    status: summary?.status ?? '',
    command: summary?.command ?? '',
    needsFounder,
    gate: needsFounder ? String(record?.resume?.gate ?? '') : '',
    costUsd,
    agentMs,
    returns: steps.filter((s) => s.step !== 'final' && (s.outcome === 'revise' || s.outcome === 'fail')).length,
    merged: steps.some((s) => s.stage === 'end'),
    branch: record?.branch ?? '',
    startedAt,
    updatedAt: latest?.at ?? startedAt,
    stages: stageLine(stages, steps, stage, phase),
    steps: steps.map((s) => ({ step: s.step, stage: s.stage, outcome: s.outcome, reason: clip(s.reason, SUMMARY_MAX * 2), at: s.at, costUsd: costOf(s) })),
    grades: (Array.isArray(scores) ? scores : []).filter((s) => s.label).map((s) => ({ scorer: s.scorer, label: s.label })),
    pr,
  };
}

/** Each stage of the blueprint with what this run did there: passed, returned, current or not reached. */
export function stageLine(stages, steps, current, phase) {
  return stages.map((name) => {
    const here = steps.filter((s) => s.stage === name && s.step !== 'final');
    const returns = here.filter((s) => s.outcome === 'revise' || s.outcome === 'fail').length;
    let state = 'todo';
    if (here.some((s) => s.outcome === 'pass')) state = 'passed';
    if (name === current && phase !== 'done') state = phase === 'running' ? 'active' : phase === 'waiting' ? 'waiting' : 'stopped';
    return { name, state, returns };
  });
}

/**
 * The desktop notifications to send: one for each run that now waits for the founder and did not before. `seen` is the
 * set of waits already notified, as "<task>|<run id>|<step count>"; a run that waits again later has more steps, so it
 * notifies again. Returns the alerts and the new set.
 */
export function founderAlerts(seen, views) {
  const keys = new Set();
  const alerts = [];
  for (const v of views) {
    if (!v.needsFounder) continue;
    const key = `${v.task}|${v.runId}|${v.steps.length}`;
    keys.add(key);
    if (seen.has(key)) continue;
    alerts.push({ task: v.task, title: `${v.task} waits for you`, body: clip(`${v.gate || v.stage}: ${v.command || v.status}`, 200) });
  }
  return { alerts, seen: keys };
}

/** The verify stage's gates for its commit (verify.json), without their logs: id, command and whether it passed. */
export function gateResults(verify) {
  if (!verify || !Array.isArray(verify.results)) return null;
  return { sha: String(verify.sha ?? ''), gates: verify.results.map((r) => ({ id: String(r.id ?? ''), command: clip(r.command, 160), passed: r.code === 0 })) };
}

/**
 * The run's pull request: its number from publish.json, and from GitHub (`gh pr view --json
 * number,url,state,mergedAt,statusCheckRollup`) its state and checks, with its merge-queue entry when it has one.
 */
export function prState(publish, live = null, queueEntry = null) {
  const number = live?.number ?? publish?.pr;
  if (!number) return null;
  const checks = { passed: 0, failed: [], pending: 0 };
  for (const c of live?.statusCheckRollup ?? publish?.checks ?? []) {
    const conclusion = String(c.conclusion ?? '').toLowerCase();
    if (String(c.status ?? '').toLowerCase() !== 'completed') checks.pending += 1;
    else if (['success', 'skipped', 'neutral'].includes(conclusion)) checks.passed += 1;
    else checks.failed.push(String(c.name ?? 'check'));
  }
  return {
    number,
    url: live?.url ?? '',
    state: live ? (live.mergedAt ? 'merged' : String(live.state ?? '').toLowerCase()) : 'unknown',
    checks,
    queue: queueEntry ? { state: String(queueEntry.state ?? '').toLowerCase(), position: queueEntry.position ?? null } : null,
  };
}

/** Whether a request's Host header names this server: 127.0.0.1 or localhost at its port, nothing else (T0-155). */
export function hostAllowed(host, port) {
  return host === `127.0.0.1:${port}` || host === `localhost:${port}`;
}
