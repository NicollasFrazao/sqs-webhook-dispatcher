---
type: doc
name: tooling
description: Every npm script, hook and CI job, and what each one catches
category: tooling
generated: 2026-11-01
status: filled
scaffoldVersion: "2.0.0"
---

# Tooling

## npm scripts

| Script | What it runs | Catches |
| --- | --- | --- |
| `lint` | `eslint . --max-warnings 0` | type-aware errors, sonarjs bugs and smells, unused code, complexity, missing or uninformative doc comments, `TODO` without an issue, layout |
| `typecheck` | `tsc --noEmit` | type errors, strict mode, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes` |
| `check:architecture` | `depcruise src infra smoke test` | layer violations, cycles, orphans, unresolvable imports, devDependencies in `src/` |
| `check:unused` | `knip` | unused files, exports, types and dependencies |
| `test` / `test:coverage` | Vitest, all projects (with the 80% gate) | behaviour |
| `test:unit`, `test:tooling`, `test:watch` | one Vitest project / watch mode | — |
| `synth` | `cdk synth --quiet` | bundling errors, invalid stack |
| `deploy` | `cdk deploy` | — |
| `smoke` | `tsx smoke/run.ts` | the deployed stacks disagreeing with the code: deploys the smoke environment, checks `/ok`, `/flaky`, `/gone`, the unsigned refusal, `DeadLettersAlarm` and the redrive policy, writes `smoke-report.json`, exits non-zero on a failure or a timeout |
| `smoke:destroy` | `tsx smoke/destroy.ts` | leftovers: destroys both smoke stacks, then force-deletes the smoke signing secret |
| `check:context` / `export:context` | `scripts/check-context-surfaces.mjs` | agent surfaces drifting from `.context/docs/README.md` |

`smoke` and `smoke:destroy` are run by the owner, with their own AWS credentials, and are not in CI
nor in the quality gate: they need an AWS account, take about 15 minutes and cost money, and CI
holds no AWS credential ([ADR 0004](adr/0004-owner-run-smoke-environment.md)). What CI does check
is their verdict: `smoke/evaluate.ts` and `smoke/cdk.ts` are unit-tested like the rest.

## ESLint (`eslint.config.js`)

- `typescript-eslint` `strictTypeChecked` and `stylisticTypeChecked`.
- `eslint-plugin-sonarjs` `recommended` at error, plus rules it leaves off:
  `cognitive-complexity` (15), `no-unused-function-argument`, `no-duplicate-string` (threshold 3),
  `no-collapsible-if`, `prefer-immediate-return`, `no-commented-code`, `no-inconsistent-returns`,
  `no-variable-usage-before-declaration`. From `recommended`: `no-unused-vars`, `unused-import`,
  `no-dead-store`, `no-identical-functions`, `no-redundant-jump` and the AWS CDK security rules
  (`aws-sqs-unencrypted-queue` and friends). `todo-tag` and `fixme-tag` are off: they reject a
  `TODO` even when it names its issue, which `local/todo-with-issue` requires instead.
- `eslint-plugin-jsdoc` (`recommended-typescript-error`, `require-jsdoc` on exports, public methods
  and constructors, `require-description` and `require-description-complete-sentence` (one complete
  sentence per summary and tag description), `informative-docs` (a summary that only repeats the
  name), `require-throws`, tag order with `@deprecated` last, one blank line after the summary).
- `@stylistic`: indentation, quotes, semicolons, trailing commas, line length 120, one statement
  per line, blank lines around multi-line blocks.
- Local rules in `eslint-rules/`, each with RuleTester tests: `one-per-line`,
  `multiline-if-condition`, `block-multiline`, `jsdoc-tag-spacing`, `todo-with-issue` (a `TODO` or
  `FIXME` reads `TODO(#N): ...`; also on the `.js` / `.mjs` tooling).
- Core: `max-depth` 3, `@typescript-eslint/max-params` 4, `id-length` 2, `curly`, `eqeqeq`,
  `@typescript-eslint/no-magic-numbers` (off in tests).

## knip (`knip.jsonc`)

Entries: `src/handler.ts`, `smoke/receiver/handler.ts`, `infra/app.ts`, `scripts/*.mjs`, and,
found through the npm scripts, `smoke/run.ts` and `smoke/destroy.ts`. `tsx` and `esbuild` are ignored as
dependencies with the reason in the file: the CDK CLI runs them, nothing imports them.

## Git hooks (husky)

- `pre-commit`: `lint-staged` — `eslint --max-warnings 0` on staged `.ts`, `.js`, `.mjs`, `.cjs`,
  and `npm run check:context` when a context file or surface is staged.
- `commit-msg`: `commitlint` with `@commitlint/config-conventional`.

## CI (`.github/workflows/ci.yml`)

One job per check: `lint`, `typecheck`, `architecture`, `unused`, `test` (coverage, report uploaded
as an artifact), `synth`, `audit` (`npm audit --omit=dev --audit-level=high`), `context`, and
`commitlint` (pull requests only, every commit of the PR). CodeQL runs in `codeql.yml` (job
`CodeQL`); Dependabot opens weekly updates for npm (grouped: AWS SDK, CDK, lint, test) and GitHub
Actions.
