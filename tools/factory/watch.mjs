#!/usr/bin/env node
// A local, read-only page that shows the factory's runs as they happen (T0-155).
//   pnpm factory:watch [--port N] [--no-notify]
// Serves http://127.0.0.1:<port>/ and nothing else: it answers GET only, refuses any other Host, and changes no file,
// branch or pull request. Answering a founder gate stays in the terminal (factory/DECISIONS.md, FD-001); the page
// shows the command. It reads:
//   .factory/runs/<task>/ and .factory/runs/.archive/   the run records (run.json, scores.json, verify.json, publish.json)
//   <claude config>/projects/<worktree>/*.jsonl          the agents' session files, for the feed of tool calls and messages
//   gh pr view and the merge queue                       the run's pull request, every 30 seconds
// When a run starts waiting for the founder it sends one desktop notification (--no-notify turns them off).
import { execFile, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { buildReport } from './metrics.mjs';
import { loadFactory, pendingSummary, REPO } from './run.mjs';
import { readLock } from './runtime/lock.mjs';
import { feedEntries, founderAlerts, gateResults, hostAllowed, mergeFeeds, prState, projectDirFor, runView, sessionOrigin, sessionStages } from './watch/model.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const PAGE = path.join(HERE, 'watch');
const FILES = { '/': ['index.html', 'text/html; charset=utf-8'], '/style.css': ['style.css', 'text/css; charset=utf-8'], '/app.js': ['app.js', 'text/javascript; charset=utf-8'] };
const GITHUB_EVERY_MS = 30 * 1000;
const METRICS_EVERY_MS = 30 * 1000;
const NOTIFY_EVERY_MS = 5 * 1000;

const readJson = (file, fallback = null) => {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
};

/** The main checkout, which holds the run records, whichever checkout this runs from. */
function mainCheckout() {
  const common = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: ROOT, encoding: 'utf8', windowsHide: true });
  return common.status === 0 ? path.dirname(common.stdout.trim()) : ROOT;
}

const gh = (args) =>
  new Promise((resolve) => {
    execFile('gh', args, { encoding: 'utf8', windowsHide: true, timeout: 20000 }, (error, stdout) => resolve(error ? null : stdout));
  });

/** One desktop notification, by the system's own notifier; the text goes in the environment, never in a command line. */
export function notifyCommand(platform) {
  if (platform === 'win32') {
    // Windows PowerShell 5.1 loads the WinRT toast types; PowerShell 7 does not
    const script = [
      '$ErrorActionPreference = "Stop"',
      '[void][Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]',
      '$x = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)',
      '$t = $x.GetElementsByTagName("text")',
      '[void]$t.Item(0).AppendChild($x.CreateTextNode($env:FACTORY_TITLE))',
      '[void]$t.Item(1).AppendChild($x.CreateTextNode($env:FACTORY_BODY))',
      '[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier("{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe").Show([Windows.UI.Notifications.ToastNotification]::new($x))',
    ].join('; ');
    return ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script]];
  }
  if (platform === 'darwin') return ['osascript', ['-e', 'display notification (system attribute "FACTORY_BODY") with title (system attribute "FACTORY_TITLE")']];
  return ['sh', ['-c', 'notify-send "$FACTORY_TITLE" "$FACTORY_BODY"']];
}

function notify({ title, body }) {
  const [command, args] = notifyCommand(process.platform);
  execFile(command, args, { env: { ...process.env, FACTORY_TITLE: title, FACTORY_BODY: body }, windowsHide: true, timeout: 20000 }, (error) => {
    console.log(error ? `could not show the notification "${title}": ${error.message.split('\n')[0]}` : `notified: ${title}: ${body}`);
  });
}

export function createWatch({ home = mainCheckout(), configDir = process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), '.claude') } = {}) {
  const { factory, runner } = loadFactory(ROOT);
  const stages = Object.keys(factory.blueprint.stages);
  const runsDir = path.join(home, factory['x-local'].runRecords);
  const worktreeOf = (task) => path.resolve(home, runner['x-local'].worktreeRoot, task.toLowerCase());
  const github = { prs: new Map(), queue: new Map(), at: 0 };
  const metrics = { report: null, at: 0 };
  const sessions = new Map();
  const backlog = { mtimeMs: -1, titles: new Map() };

  /** Task titles from the main checkout's backlog, read again when it changes. */
  function titleOf(task) {
    const file = path.join(home, 'docs', 'product', 'tasks.yaml');
    try {
      const { mtimeMs } = statSync(file);
      if (mtimeMs !== backlog.mtimeMs) backlog.titles = new Map((parse(readFileSync(file, 'utf8')).tasks ?? []).map((t) => [t.id, String(t.title ?? '')]));
      backlog.mtimeMs = mtimeMs;
    } catch {
      // no backlog here: the page shows the id alone
    }
    return backlog.titles.get(task) ?? '';
  }

  /** The run folders: the current one of each task, and the archived ones. */
  function runDirs() {
    if (!existsSync(runsDir)) return [];
    const dirs = [];
    for (const name of readdirSync(runsDir)) {
      if (name === '.archive') for (const old of readdirSync(path.join(runsDir, name))) dirs.push({ dir: path.join(runsDir, name, old), archived: true });
      else if (!name.startsWith('.')) dirs.push({ dir: path.join(runsDir, name), task: name, archived: false });
    }
    return dirs.filter((d) => existsSync(path.join(d.dir, 'run.json')));
  }

  function viewOf({ dir, task, archived }) {
    const file = path.join(dir, 'run.json');
    const record = readJson(file, { steps: [] });
    const scores = readJson(path.join(dir, 'scores.json'), []);
    const id = task ?? record.task;
    const summary = pendingSummary(id, record, scores, archived ? undefined : readLock(runsDir, id));
    const publish = readJson(path.join(dir, 'publish.json'));
    const number = publish?.pr;
    const startedAt = new Date(statSync(file).birthtimeMs || statSync(file).ctimeMs).toISOString();
    const view = runView({ record, scores, summary, stages, startedAt, archived, pr: prState(publish, number ? github.prs.get(number) : null, number ? github.queue.get(number) : null) });
    return { ...view, title: titleOf(view.task), gates: gateResults(readJson(path.join(dir, 'verify.json'))) };
  }

  const current = () => runDirs().filter((d) => !d.archived).map(viewOf);

  async function refreshGithub() {
    if (Date.now() - github.at < GITHUB_EVERY_MS) return;
    github.at = Date.now();
    const numbers = runDirs()
      .filter((d) => !d.archived)
      .map((d) => readJson(path.join(d.dir, 'publish.json'))?.pr)
      .filter(Boolean);
    for (const n of numbers) {
      const out = await gh(['pr', 'view', String(n), '-R', REPO, '--json', 'number,url,state,mergedAt,statusCheckRollup']);
      if (out) github.prs.set(n, JSON.parse(out));
    }
    const [owner, name] = REPO.split('/');
    const query = `query { repository(owner: "${owner}", name: "${name}") { mergeQueue(branch: "main") { entries(first: 50) { nodes { state position pullRequest { number } } } } } }`;
    const out = await gh(['api', 'graphql', '-f', `query=${query}`]);
    if (out) {
      github.queue = new Map((JSON.parse(out).data?.repository?.mergeQueue?.entries?.nodes ?? []).map((e) => [e.pullRequest.number, e]));
    }
  }

  function report() {
    if (!metrics.report || Date.now() - metrics.at > METRICS_EVERY_MS) {
      metrics.report = buildReport({ root: home });
      metrics.at = Date.now();
    }
    return metrics.report;
  }

  function state() {
    refreshGithub().catch(() => {});
    const views = runDirs().map(viewOf);
    const { totals, reverts, problems } = report();
    return { now: new Date().toISOString(), repo: REPO, current: views.filter((v) => !v.archived), history: views.filter((v) => v.archived).sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt))), totals, reverts, problems };
  }

  /** The feed of a task's current run: every session file in its worktree's folder written since the run started. */
  function feed(task) {
    const d = runDirs().find((r) => !r.archived && r.task === task);
    if (!d) return { task, entries: [], sessions: [] };
    const record = readJson(path.join(d.dir, 'run.json'), { steps: [] });
    const since = statSync(path.join(d.dir, 'run.json')).birthtimeMs || 0;
    const worktree = worktreeOf(task);
    const dir = projectDirFor(worktree, configDir);
    const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.jsonl')) : [];
    const feeds = [];
    const list = [];
    for (const f of files) {
      const file = path.join(dir, f);
      const st = statSync(file);
      if (st.mtimeMs < since) continue;
      let cached = sessions.get(file);
      if (!cached || cached.mtimeMs !== st.mtimeMs || cached.size !== st.size) {
        const text = readFileSync(file, 'utf8');
        cached = { mtimeMs: st.mtimeMs, size: st.size, origin: sessionOrigin(text), text };
        sessions.set(file, cached);
      }
      const id = f.replace(/\.jsonl$/, '');
      const label = sessionStages(record, id) || cached.origin;
      feeds.push(feedEntries(cached.text, { label, since, root: worktree }));
      list.push({ id, label, updatedAt: new Date(st.mtimeMs).toISOString() });
    }
    return { task, entries: mergeFeeds(feeds), sessions: list.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)) };
  }

  return { state, feed, current, refreshGithub };
}

/** The port tried first. Windows keeps ranges of ports back (netsh int ipv4 show excludedportrange protocol=tcp), and they move after a restart. */
export const DEFAULT_PORT = 3747;

/** The HTTP handler: GET of the page, /api/state and /api/feed?task=, from 127.0.0.1 or localhost only. `portOf` gives the port listened on. */
export function handler(watch, portOf) {
  return (req, res) => {
    const port = portOf();
    const send = (code, type, body) => {
      res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'" });
      res.end(body);
    };
    if (!hostAllowed(req.headers.host, port)) return send(403, 'text/plain', 'this page answers on 127.0.0.1 and localhost only');
    if (req.method !== 'GET') return send(405, 'text/plain', 'the watch page is read-only');
    const url = new URL(req.url, `http://127.0.0.1:${port}`);
    try {
      if (url.pathname === '/api/state') return send(200, 'application/json', JSON.stringify(watch.state()));
      if (url.pathname === '/api/feed') return send(200, 'application/json', JSON.stringify(watch.feed(String(url.searchParams.get('task') ?? ''))));
      const file = FILES[url.pathname];
      if (file) return send(200, file[1], readFileSync(path.join(PAGE, file[0])));
      return send(404, 'text/plain', 'not found');
    } catch (e) {
      return send(500, 'text/plain', `could not read the factory's records: ${e.message}`);
    }
  };
}

function main(argv) {
  const at = argv.indexOf('--port');
  const asked = at === -1 ? null : Number(argv[at + 1]);
  if (asked !== null && (!Number.isInteger(asked) || asked < 1024 || asked > 65535)) {
    console.error('factory:watch: --port takes a port from 1024 to 65535, for example --port 3747');
    return 2;
  }
  const watch = createWatch();
  // without --port, a refused default port falls back to one the system picks; a port asked for is that port or nothing
  const tries = asked === null ? [DEFAULT_PORT, 0] : [asked];
  const server = createServer(handler(watch, () => server.address()?.port));
  const listen = () => server.listen(tries.shift(), '127.0.0.1');
  server.on('error', (e) => {
    if (tries.length && (e.code === 'EACCES' || e.code === 'EADDRINUSE')) return listen();
    console.error(`factory:watch: cannot listen on 127.0.0.1: ${e.message}`);
    process.exit(1);
  });
  server.on('listening', () => {
    console.log(`factory watch: http://127.0.0.1:${server.address().port}/ (read-only; Ctrl+C to stop)`);
    if (!argv.includes('--no-notify')) startNotifications(watch);
  });
  listen();
  return undefined;
}

/** Every few seconds, one desktop notification for each run that has started waiting for the founder. */
function startNotifications(watch) {
  let seen = new Set();
  const tick = () => {
    try {
      const result = founderAlerts(seen, watch.current());
      seen = result.seen;
      for (const alert of result.alerts) notify(alert);
    } catch (e) {
      console.log(`could not read the runs for notifications: ${e.message}`);
    }
  };
  tick();
  setInterval(tick, NOTIFY_EVERY_MS);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const code = main(process.argv.slice(2));
  if (code !== undefined) process.exitCode = code;
}
