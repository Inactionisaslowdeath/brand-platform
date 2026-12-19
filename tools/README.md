# Tools

Repository-local documentation and planning utilities.

| Tool | Purpose |
|---|---|
| `check_docs.py` | Validates document authority coverage against `docs/process/authority.md`, relative links and anchors, forbidden capability terms, error codes, requirement identifiers, config keys, the ADR index, stated counts and stage, that named tools exist, retired paths, and LF line endings. |
| `tasks/` | The backlog tools: `load.py` (schema and shared loader), `check.py` (rules and freshness), `render.py` (writes the task index and current status), `next.py` (prints exactly one next task). Tests: `tasks/test_tasks.py`. |
| `check_adr_immutable.py` | Fails when the Context, Decision or Consequences section of an accepted ADR changed against a base ref (`--base origin/main`). |
| `icm_walk_test.py` | Checks that every path in `docs/process/context-routing-manifest.yaml` exists and reports each bundle's size against the context budget. |
| `trace_seed.py` | Regenerates the requirement-to-task traceability seed from module specifications and task files. |
| `capacity.py` | Calculates the documented order, traffic, database, and media capacity model. |
| `check_contracts.py` | Checks every API contract file against API_SURFACE: routes, operation ids, camelCase path parameters and fields, permissions, idempotency. |
| `check_events.py` | Checks that every published event has a schema in EVENT_SCHEMAS and that payload fields are camelCase. |
| `check_roles.py` | Checks the role and permission matrix against the seed SQL. |
| `check_naming.py` | Enforces ADR-0030: camelCase contract and event fields, no retired snake_case spellings, kebab-case documentation file names. |
| `test_naming.py` | Tests the naming gates with positive and negative fixtures. |
| `check_commit.py` | Commit and pull-request format gate ("no ID, no change"): subject format, `Task:` and `Req:` trailers, task IDs that exist, branch name. Used by `.githooks/commit-msg` and CI; tests are `test_check_commit.py`. |
| `check-hygiene.mjs` | Hygiene gate with no dependencies: task-ID `TODO` markers, commented-out code, suppression comments, undeclared imports, exact dependency versions, the dependency register, runtime-pin drift; tests are `tests/hygiene/check-hygiene.test.mjs`. |
| `check-tsconfig.mjs` | Checks that every workspace `tsconfig` reaches `packages/config-ts/base.json` and does not weaken the required flag set (ADR-0033); tests are `tests/tsconfig/check-tsconfig.test.mjs`. |
| `check_gates.py` | Validates `docs/testing/quality-gates.yaml` (fields, task owners, commands, test-infrastructure coverage) and generates `docs/testing/QUALITY_GATES.md` with `--write`; tests are `test_check_gates.py`. |
| `factory/` | The software factory's runtime (`pnpm factory run\|stop\|approve\|revise\|pending\|doctor`, factory/DECISIONS.md), its validator, `pnpm factory:metrics` (cost, returns and founder stops per run, and the revert rate of main), `pnpm factory:sample` (a few pull requests merged lately, picked at random to read closely), `pnpm factory:watch` (a read-only page on 127.0.0.1 that shows each run's stage, a live feed of its agents' tool calls and messages, its pull request and the metrics, and a desktop notification when a run waits for the founder), and `pnpm run gate <id>`, which runs any catalogue gate that needs only a checkout with the right Python. Tests: `tests/factory/`. |
| `.githooks/` | Plain-script git hooks (`commit-msg`, `pre-commit`, `pre-push`), enabled with `git config core.hooksPath .githooks`; tests are `tests/hooks/hooks.test.mjs`. |
| `lint-names.mjs` | Checks source file, folder and migration names against ADR-0030; its tests are `tests/naming/lint-names.test.mjs`. The Biome, ESLint and Spectral rule sets are in `tools/lint/`. |

Run them from the repository root after installing the pinned checker dependency:

```bash
python3 -m pip install -r tools/requirements.txt
python3 -I tools/check_docs.py
python3 -I tools/trace_seed.py
python3 -I tools/capacity.py
python3 -I tools/check_contracts.py
python3 -I tools/check_events.py
python3 -I tools/check_roles.py
python3 -I tools/check_naming.py
python3 -I tools/test_naming.py
node tools/lint-names.mjs
node --test tests/naming/lint-names.test.mjs
python3 -I tools/check_gates.py
python3 -I tools/test_check_gates.py
python3 -I tools/test_check_commit.py
node tools/check-hygiene.mjs
node tools/check-tsconfig.mjs
node --test "tests/**/*.test.mjs"
```

`trace_seed.py` writes `docs/product/TRACEABILITY.md`. Review generated changes before committing them.
