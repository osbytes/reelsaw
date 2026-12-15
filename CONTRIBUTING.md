# Contributing to Reelsaw

Thanks for helping. A few things keep the project easy to run and easy to license.

## Before you start

- Read [docs/PRINCIPLES.md](docs/PRINCIPLES.md): the consistency, concurrency and UI rules every
  change follows. Agent instructions live in `AGENTS.md` (the only agent file; see the process principles).
- Everyday commands (typecheck, lint, build, deploy, evals, tests) are listed in `AGENTS.md`.
- Files are UTF-8 with LF line endings (`.gitattributes` normalises them on commit, `.editorconfig`
  tells your editor). Biome lints and formats the TypeScript and JavaScript in the app and `website/`
  (`biome.json`): `pnpm format` formats, `pnpm lint` lints. Unformatted code and lint errors fail CI
  and the pre-commit hook; lint warnings are known debt to fix as you touch the code. Your editor's
  Biome extension can format on save. The one-time reformat is listed in `.git-blame-ignore-revs`
  (GitHub skips it in blame; locally, `git config blame.ignoreRevsFile .git-blame-ignore-revs`).
- TypeScript runs `strict` plus `noUncheckedIndexedAccess` (an index read may be `undefined`) and
  `exactOptionalPropertyTypes` (`foo?: T` means absent, not `undefined`: write `foo?: T | undefined`
  when a caller passes `undefined`, or leave the key out with `...(x ? { foo: x } : {})`).
- Found a vulnerability? Report it privately, see [SECURITY.md](SECURITY.md); not in an issue.
- Questions and help go to Discussions ([SUPPORT.md](SUPPORT.md)); bugs and ideas through the
  issue forms. Everyone follows the [code of conduct](CODE_OF_CONDUCT.md).
- `pnpm install` sets up the Git hooks in `lefthook.yml` (via `scripts/hook.mjs`, so they run on
  Windows Git as well as macOS and Linux): a gitleaks scan and a Biome lint of staged changes before
  each commit, the DCO sign-off below, and a zizmor lint of the workflows and `dependabot.yml` before a push.
  The scans need `gitleaks` and `zizmor` on your PATH and are skipped with a note without them. CI
  runs the same checks (`security` workflow) either way.
- Pipeline behaviour (selection, cuts, framing, transcription) changes only with an eval run
  (`docs/EVALS.md`). Add a fixture for the failure you are fixing.

## Adding a feature

[docs/FEATURES.md](docs/FEATURES.md) is how a feature is judged and landed. First whether it belongs
in Reelsaw at all: whose job, the evidence, the automatic version, the cost, and the honest case
against. Then whether it fits in: one shared plan for the render and the editor preview, every surface (web, MCP, CLI), the code that reads
what you changed, graceful failure, proof on a local stack, and public copy. For anything beyond a
small change, start with a spec from [docs/specs/TEMPLATE.md](docs/specs/TEMPLATE.md) as a draft PR,
so the shape is agreed before the work is done twice. The `feature-cohesion` skill in
`.agents/skills/` runs both parts with an agent, on a feature request, a spec or a PR. None of this is a gate on contributing: open the
PR you have and a reviewer will help with the rest.

## Pull requests

- One change per PR, with a description of what and why.
- Typecheck both apps, run `pnpm --filter @reelsaw/server test` against a local stack, and check
  UI changes in the browser at phone width. Desktop device mode does not simulate the URL bar;
  a bottom bar that only fails on a real phone is the `100vh` gap ([docs/UI.md](docs/UI.md)).
  CI runs the stack-free tests (`test:unit`), `eval:offline` (all model-free eval suites against
  the baselines; both through Turborepo, so a change that cannot affect them replays the cached
  result, and `pnpm check` runs the same locally) and, unless the change is only docs or Markdown, the stack tests against a mock
  model (`test:stack`, [docs/EVALS.md](docs/EVALS.md#stack-tests-in-ci)), so `pnpm eval` with a
  model is on you.
- `pnpm eval <suite> --update` refuses to record regressions; pass `--accept-regressions "<reason>"`
  when a worse number is intended. Never read the `heldout` disfluency cases while tuning (see
  `docs/EVALS.md`).
- The consistency-core tests (`uow-atomic`, `render-gen`, `finalize-race`, `reopen-transitions`,
  `reconcile-idempotent`) call `svc.tx`, the lifecycle functions and the reconciler in-process through
  `test/lifecycle-harness.ts`, needing only Postgres (no models, no running app). They skip with a reason when
  the database schema is older than the checkout (the running stack is an older build); to test newer code,
  create a scratch database, run the migrations into it and set `TEST_DATABASE_URL` to it. Their jobs are held
  an hour in the future and removed afterwards, so workers never touch the fake clips.
- Changed an env var, a CLI command or an eval suite? Run `pnpm docs:gen` (CI runs `pnpm docs:check`):
  `.env.example`, `docs/CONFIG.md` and the command/suite tables are generated from the code.
- Keep docs current in the same change as the capability ([docs/PRINCIPLES.md](docs/PRINCIPLES.md), Process): `README.md` (the short pitch and roadmap), the matching `docs/` page (`docs/CAPABILITIES.md`, `docs/MCP.md`, …; the MCP and CLI tables are generated), `website/content/` and the home page when the public story changes, `docs/CONFIG.md` (generated; `pnpm docs:gen`), `docs/TROUBLESHOOTING.md`, `docs/EVALS.md`, `docs/RESEARCH.md` (status note if a listed gap closed), `docs/UI.md` (overlay/portal/stacking and mobile-viewport gotchas).

## Licensing: the CLA and the Developer Certificate of Origin

Reelsaw's core is licensed under the [GNU AGPL-3.0](LICENSE) and the `ee/` folders under the
Reelsaw Enterprise License ([LICENSING.md](LICENSING.md)). Two things keep that possible, and CI
checks both on every pull request (`contributors` workflow: `DCO` and `CLA`):

1. **Sign the [Contributor License Agreement](CLA.md) once.** In your first pull request, add a
   line with your GitHub login to `.github/cla-signatures.json`. The CLA is a licence, not an
   assignment: you keep your copyright and grant osbytes the right to distribute your contribution
   under the project's licences, which is what lets the AGPL part and `ee/` ship as one program.
2. **Certify the [Developer Certificate of Origin 1.1](https://developercertificate.org/) on every
   commit:** that you wrote the change or have the right to submit it.

Sign off every commit to say so:

```bash
git commit -s -m "Describe the change"
```

This adds a `Signed-off-by: Your Name <you@example.com>` trailer; the email must be the commit's
author email. The commit-msg hook from `pnpm install` adds the same trailer to every commit, so with
the hooks installed, committing is the certification. Forgot? `git rebase --signoff origin/main && git push --force-with-lease`.

Contributions to `apps/server/src/ee` and `apps/web/src/ee` are accepted under the Reelsaw
Enterprise License in those folders; everything else is AGPL.
