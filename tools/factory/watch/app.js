// The watch page's script (T0-155): polls the local server and draws what it returns. Read-only; every value from
// the server goes into the page as text, never as markup.
const EVERY_MS = 3000;
const $ = (id) => document.getElementById(id);
let state = null;
let selected = decodeURIComponent(location.hash.slice(1)) || null;
let view = 'runs';
const VIEWS = ['runs', 'metrics', 'history'];
let lastOk = 0;

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) node.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return node;
}

const usd = (n) => (n == null ? '—' : `$${Number(n).toFixed(2)}`);
const duration = (ms) => {
  const s = Math.round(Number(ms || 0) / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m ${s % 60}s` : `${Math.floor(m / 60)}h ${m % 60}m`;
};
const clock = (iso) => (iso ? new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }) : '');
const when = (iso) => (iso ? new Date(iso).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—');
const ago = (iso) => {
  if (!iso) return '';
  const s = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.floor(s / 60)}m ago` : s < 86400 ? `${Math.floor(s / 3600)}h ago` : `${Math.floor(s / 86400)}d ago`;
};
const PHASE = { running: 'Running', waiting: 'Waiting', done: 'Done', stopped: 'Stopped', interrupted: 'Interrupted' };
const tag = (phase, label) => el('span', { class: `tag tag--${phase}`, text: label ?? PHASE[phase] ?? phase });

async function copy(text, button) {
  try {
    await navigator.clipboard.writeText(text);
    button.textContent = 'Copied';
  } catch {
    button.textContent = 'Select and copy';
  }
  setTimeout(() => (button.textContent = 'Copy'), 1500);
}

function drawWaiting(runs) {
  const asks = runs.filter((r) => r.needsFounder);
  $('waiting').hidden = asks.length === 0;
  $('waiting-list').replaceChildren(
    ...asks.map((r) => {
      const button = el('button', { type: 'button', class: 'button button--primary', text: 'Copy', onclick: () => copy(r.command, button) });
      return el(
        'div',
        { class: 'ask' },
        el('div', {}, el('p', { class: 'ask__title', text: `${r.task} · ${r.title || ''}` }), el('p', { class: 'muted', text: `${r.gate || r.stage}: waiting ${ago(r.updatedAt).replace(' ago', '')}` })),
        el('button', { type: 'button', class: 'button', text: 'Open run', onclick: () => select(r.task) }),
        el('div', { class: 'ask__cmd' }, el('code', { text: r.command || r.status }), r.command ? button : null),
      );
    }),
  );
}

function drawCards(runs) {
  $('no-runs').hidden = runs.length > 0;
  $('cards').replaceChildren(
    ...runs.map((r) =>
      el(
        'button',
        { type: 'button', class: 'card', 'aria-pressed': String(r.task === selected), onclick: () => select(r.task) },
        el('div', { class: 'card__top' }, el('span', { class: 'card__task', text: r.task }), tag(r.phase)),
        el('span', { class: 'card__title', text: r.title || r.branch }),
        el('span', { class: 'mini', 'aria-hidden': 'true' }, ...r.stages.map((s) => el('span', { class: s.state, title: `${s.name}: ${s.state}` }))),
        el('span', { class: 'card__meta' }, el('span', { text: `at ${r.stage ?? '—'}` }), el('span', { text: usd(r.costUsd) }), el('span', { text: duration(r.agentMs) }), el('span', { text: `${r.returns} returns` }), el('span', { text: `updated ${ago(r.updatedAt)}` })),
      ),
    ),
  );
}

function drawDetail(r) {
  $('detail').hidden = !r;
  if (!r) return;
  $('detail-eyebrow').replaceChildren(el('span', { text: `${r.task} · run ${r.runId.slice(0, 8)} · ` }), tag(r.phase));
  $('detail-title').textContent = r.title || r.branch;
  const fact = (label, value) => el('div', { class: 'fact' }, el('dt', { text: label }), el('dd', { text: value }));
  $('detail-facts').replaceChildren(fact('Stage', r.stage ?? '—'), fact('Cost', usd(r.costUsd)), fact('Agent time', duration(r.agentMs)), fact('Returns', String(r.returns)), fact('Started', when(r.startedAt)));
  $('stages').replaceChildren(
    ...r.stages.map((s) => {
      const label = { passed: 'passed', active: 'running now', waiting: 'waiting', stopped: 'stopped', todo: 'not reached' }[s.state];
      return el('li', { class: `stage stage--${s.state}`, 'aria-current': s.state === 'active' || s.state === 'waiting' ? 'step' : null }, el('span', { class: 'stage__name', text: s.name }), el('span', { class: 'stage__state', text: s.returns ? `${label} · ${s.returns} back` : label }));
    }),
  );
  $('steps').replaceChildren(
    ...(r.steps.length
      ? [...r.steps].reverse().map((s) => el('li', {}, el('span', { class: 'mono', text: s.step === 'final' ? 'stop' : `#${s.step}` }), el('span', {}, el('strong', { text: s.stage }), ' ', tag(s.outcome, s.outcome)), el('span', { class: 'muted small', text: `${clock(s.at)}${s.costUsd ? ` · ${usd(s.costUsd)}` : ''}` }), s.reason ? el('span', { class: 'reason', text: s.reason }) : null))
      : [el('li', { class: 'muted', text: 'No step finished yet: the first stage is still running.' })]),
  );
  const pr = r.pr;
  $('pr').replaceChildren(
    pr
      ? el(
          'ul',
          { class: 'list' },
          el('li', {}, el('span', {}, pr.url ? el('a', { href: pr.url, target: '_blank', rel: 'noreferrer', text: `#${pr.number}` }) : `#${pr.number}`), tag(pr.state === 'merged' ? 'merged' : pr.state === 'open' ? 'quiet' : 'stopped', pr.state)),
          el('li', {}, el('span', { text: 'Checks' }), el('span', { class: pr.checks.failed.length ? 'bad' : '', text: `${pr.checks.passed} passed · ${pr.checks.failed.length} failed · ${pr.checks.pending} running` })),
          pr.checks.failed.length ? el('li', {}, el('span', { text: 'Failed' }), el('span', { class: 'bad', text: pr.checks.failed.join(', ') })) : null,
          el('li', {}, el('span', { text: 'Merge queue' }), el('span', { text: pr.queue ? `${pr.queue.state}${pr.queue.position ? `, position ${pr.queue.position}` : ''}` : 'not queued' })),
        )
      : el('p', { class: 'muted', text: 'Opened at the publish stage.' }),
  );
  const g = r.gates;
  $('gates').replaceChildren(
    g
      ? el('div', {}, el('p', { class: 'muted small', text: `commit ${g.sha.slice(0, 10)} · ${g.gates.filter((x) => x.passed).length} of ${g.gates.length} passed` }), el('ul', { class: 'list' }, ...g.gates.map((x) => el('li', { title: x.command }, el('span', { class: 'mono', text: x.id }), el('span', { class: x.passed ? '' : 'bad', text: x.passed ? 'pass' : 'fail' })))))
      : el('p', { class: 'muted', text: 'Run at the verify stage.' }),
  );
}

let feedTask = null;
async function drawFeed() {
  if (!selected || view !== 'runs') return;
  const res = await fetch(`/api/feed?task=${encodeURIComponent(selected)}`);
  if (!res.ok) return;
  const feed = await res.json();
  const list = $('feed');
  const nearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 40;
  $('feed-sessions').textContent = feed.sessions.length ? `${feed.sessions.length} sessions · tool calls and messages only` : 'No session has written anything yet.';
  list.replaceChildren(
    ...feed.entries.map((e) =>
      el(
        'li',
        { class: `feed__item feed__item--${e.kind}${e.sidechain ? ' feed__item--sidechain' : ''}` },
        el('span', { class: 'feed__time', text: clock(e.at) }),
        el('div', { class: 'feed__body' }, el('span', { class: 'feed__label', text: `${e.label}${e.sidechain ? ' · subagent' : ''}` }), el('span', { class: 'feed__text' }, e.kind === 'tool' ? el('span', { class: 'feed__tool', text: e.tool }) : null, e.text)),
      ),
    ),
  );
  if ($('follow').checked && (nearBottom || feedTask !== selected)) list.scrollTop = list.scrollHeight;
  feedTask = selected;
}

function drawMetrics() {
  if (!state) return;
  const t = state.totals;
  const v = state.reverts;
  const tile = (label, value, note, key) => el('div', { class: `tile${key ? ' tile--key' : ''}` }, el('span', { class: 'tile__label', text: label }), el('span', { class: 'tile__value', text: value }), note ? el('span', { class: 'tile__note', text: note }) : null);
  const tokens = t.tokens.input + t.tokens.output + t.tokens.cacheRead + t.tokens.cacheWrite;
  $('tiles').replaceChildren(
    tile('Cost per merged PR', t.costPerMergedUsd == null ? '—' : usd(t.costPerMergedUsd), t.costPerMergedUsd == null ? `No run has merged yet; ${usd(t.costUsd)} spent so far` : 'All runs’ cost over the runs that merged', true),
    tile('Merged', `${t.merged} of ${t.runs}`, 'Runs that reached the end'),
    tile('Total cost', usd(t.costUsd), `${t.agentSteps} agent launches`),
    tile('Median agent time', duration(t.medianAgentMs), 'Per run'),
    tile('Returns', String(t.returns), 'Launches and checks sent back'),
    tile('Founder stops', String(t.founderStops), 'Waits for you'),
    tile('Tokens', tokens.toLocaleString(), `${t.tokens.output.toLocaleString()} output · ${t.tokens.cacheRead.toLocaleString()} cache read`),
    tile('Revert rate', v ? `${(v.rate * 100).toFixed(1)}%` : '—', v ? `${v.reverts} of ${v.commits} commits on ${v.ref}, ${v.days} days` : ''),
  );
}

function drawHistory() {
  if (!state) return;
  $('history-rows').replaceChildren(
    ...state.history.map((r) => {
      const last = r.steps.at(-1);
      return el('tr', {}, el('td', {}, el('strong', { text: r.task }), el('br'), el('span', { class: 'muted small', text: r.title })), el('td', { class: 'mono', text: r.runId.slice(0, 8) }), el('td', { text: when(r.updatedAt) }), el('td', { class: 'last', text: last ? `${last.stage} ${last.outcome}${last.reason ? `: ${last.reason}` : ''}` : 'no steps' }), el('td', { class: 'num', text: String(r.returns) }), el('td', { class: 'num', text: duration(r.agentMs) }), el('td', { class: 'num', text: usd(r.costUsd) }), el('td', {}, tag(r.merged ? 'merged' : 'quiet', r.merged ? 'yes' : 'no')));
    }),
  );
}

function draw() {
  if (!state) return;
  $('repo').textContent = state.repo;
  const runs = state.current;
  if (!selected || !runs.some((r) => r.task === selected)) selected = runs.find((r) => r.needsFounder || r.phase === 'running')?.task ?? runs[0]?.task ?? null;
  drawWaiting(runs);
  drawCards(runs);
  drawDetail(runs.find((r) => r.task === selected));
  drawMetrics();
  drawHistory();
  document.title = runs.some((r) => r.needsFounder) ? `(${runs.filter((r) => r.needsFounder).length}) Factory watch` : 'Factory watch';
}

function select(task) {
  selected = task;
  history.replaceState(null, '', `#${encodeURIComponent(task)}`);
  showView('runs');
  draw();
  drawFeed();
  $('detail').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function showView(name) {
  view = name;
  for (const s of document.querySelectorAll('.view')) s.hidden = s.dataset.view !== name;
  for (const b of document.querySelectorAll('.tabs__tab')) b.setAttribute('aria-current', b.dataset.view === name ? 'page' : 'false');
}

async function tick() {
  try {
    const res = await fetch('/api/state');
    if (!res.ok) throw new Error(String(res.status));
    state = await res.json();
    lastOk = Date.now();
    draw();
    await drawFeed();
  } catch {
    // shown by the live indicator below
  }
  const live = $('live');
  const fresh = Date.now() - lastOk < EVERY_MS * 3;
  live.className = `live ${fresh ? 'live--on' : 'live--off'}`;
  $('live-text').textContent = fresh ? 'Live' : lastOk ? `No answer from the server since ${clock(new Date(lastOk).toISOString())}` : 'Cannot reach the server: is pnpm factory:watch running?';
}

for (const b of document.querySelectorAll('.tabs__tab')) b.addEventListener('click', () => showView(b.dataset.view));
// ?view=metrics or ?view=history opens that view, so it can be bookmarked
const asked = new URLSearchParams(location.search).get('view');
if (VIEWS.includes(asked)) showView(asked);
tick();
setInterval(tick, EVERY_MS);
