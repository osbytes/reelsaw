# Releasing

Reelsaw is one application shipped as one image, versioned with
[changesets](https://github.com/changesets/changesets). Only `@reelsaw/server` carries the
version (`apps/server/package.json`); web and shared are built into the same image and are not
versioned on their own.

## Every pull request

1. Make the change. Add a test, an eval fixture or a browser check as `docs/PRINCIPLES.md` asks.
2. `pnpm changeset`: pick `@reelsaw/server`, pick the bump, write the note **as a user reads it**
   ("Clips can be re-ordered in the editor", not "refactor clip store"). One changeset per
   user-visible change; a PR can have several. Docs-only or internal PRs: `pnpm changeset --empty`.
3. If the change needs anything from the operator at upgrade time (new required env, a manual
   step, a behaviour that changed), add an `**Upgrade:**` line to the changeset. It ends up in the
   changelog and the GitHub release.
4. CI (`ci.yml`) typechecks, builds both bundles, runs the stack-free tests and refuses a PR
   without a changeset. Those tasks run through Turborepo and replay from its cache when their
   inputs did not change; `site` and `language-matrix` are skipped when nothing they read changed
   (a skipped required check counts as passed).

## Versions (before 1.0)

- **patch**: fixes, small improvements, dependency updates, anything with no new setting.
- **minor**: new features, new settings, changed defaults, migrations that cannot be rolled back,
  anything a user would call "new".
- **major**: reserved for 1.0. Until then, breaking changes are minor and say so in `**Upgrade:**`.

The database migrates forward at boot (`drizzle/`), and so does pg-boss's own schema. Nothing
migrates backward, so **a downgrade only works to a version whose migrations match the database**
(no migration newer than that version's last one has been applied). Pinning `REELSAW_IMAGE` to an
older tag after a release that added migrations leaves the old code on a schema it does not know;
it may boot and misbehave, or refuse to. Where a release only added columns or tables, rolling back
one patch or minor is usually safe, but it is not tested or supported. Where it dropped or renamed
something (below), restore a backup instead. A release whose migration cannot be reversed says so
in its `**Upgrade:**` line. **Take a `pg_dump` before every upgrade**:

```bash
docker compose exec -T db pg_dump -U reelsaw -Fc reelsaw > reelsaw-before-upgrade.dump
# restore into a fresh database: docker compose exec -T db pg_restore -U reelsaw -d reelsaw --clean --if-exists < reelsaw-before-upgrade.dump
```

### Irreversible migrations

Older code cannot run on a database that has had these applied (find the release that shipped one
in `apps/server/CHANGELOG.md`):

- `0023_clip_bumpers_drop_off`: drops `clips.bumpers_off` after folding it into `clips.bumpers`.
- `0039_library`: renames `bumper_assets` to `assets` (and its indexes and constraint) and relaxes
  `assets.user_id`; code before it looks for the old table name.
- `0041_drop-asset-saves`: drops the `asset_saves` table and its data.

## Cutting a release

1. Merging to `main` runs `version.yml`, which keeps a **"Release …"** pull request open. It bumps
   the version, writes `apps/server/CHANGELOG.md` from the pending changesets and deletes them.
   Review it like any PR: is the changelog readable, are upgrade notes present.
2. Before merging the release PR, on the release candidate commit:
   `docker build -t reelsaw:rc --target runtime .`, `sh scripts/check-image.sh reelsaw:rc`, boot
   `deploy/` in a scratch directory with only a `.env` pointing at `reelsaw:rc`, open the app.
3. Merge. `version.yml` runs `pnpm release:tag`, which pushes `vX.Y.Z`. `release.yml` builds
   amd64 + arm64 (layers cached in `ghcr.io/osbytes/reelsaw:buildcache`, shared by every tag and
   read by CI's stack job), checks the image, publishes `ghcr.io/osbytes/reelsaw:X.Y.Z`, `:X.Y` and
   `:latest`, and attaches `reelsaw-X.Y.Z.zip` to the GitHub release. The release notes are the
   changelog section (`scripts/release-notes.mjs`; maintainers' "Thanks @…!" credits are dropped,
   outside contributors' stay).
4. Pull the published image on a real install (`docker compose pull && docker compose up -d`) and
   watch the boot log for the migration and the health check.

Installs learn about the release from GitHub's `releases/latest` (`apps/server/src/updates.ts`):
within `UPDATE_CHECK_HOURS` (6 by default) every admin's Settings shows it with the upgrade
command. A pre-release is never "latest" there, so beta installs are told about the next final
release only, and a release that must not be announced can stay a GitHub pre-release.

By hand, without the workflow: `pnpm release:version` on `main`, commit, `pnpm release:tag`.

## Pre-releases

`pnpm changeset pre enter beta` on `main` (or a release branch); every release is then
`X.Y.Z-beta.N` and the image gets the version tag only, never `:latest` (`release.yml` skips
`latest` for tags containing `-`). `pnpm changeset pre exit` before the final release.

## Hotfixes

Branch from the tag (`git switch -c hotfix/1.2.1 v1.2.0`), cherry-pick the fix with its
changeset, `pnpm release:version`, commit, `pnpm release:tag`. Merge the branch back into `main` so the
changelog and version stay ahead.

## Setup (once per repository)

Repository settings live outside the code, so this list is the record of them; change it with the
setting.

- `secrets.RELEASE_TOKEN`: a fine-grained PAT of `dillonstreator` with `contents: write` and
  `pull-requests: write`. It is required because tags pushed with the default `GITHUB_TOKEN` do
  not trigger `release.yml`. changesets/action (the Release PR), `pnpm release:tag` and the
  Dependabot changeset job all use it, never `GITHUB_TOKEN`. The tag ruleset below lets only that
  user create `v*` tags, so the PAT must be theirs: a token from anyone else, or a GitHub App
  token, cannot push the release tag.
- The same token as a **Dependabot secret** named `RELEASE_TOKEN` (Settings → Secrets and
  variables → Dependabot). The Dependabot changeset job runs on `pull_request`, and a run that
  Dependabot triggers sees Dependabot secrets, not Actions secrets; without it the job fails and
  names the missing secret. It is not `pull_request_target` because GitHub's default Actions policy
  blocks that trigger in public repositories (the run never starts).
- Settings → Actions → General:
  - "Workflow permissions": **Read repository contents**, and "Allow GitHub Actions to create and
    approve pull requests" **off**. Every workflow declares its own `permissions:`, so the default
    only catches a workflow that forgets to. Nothing creates PRs with `GITHUB_TOKEN`.
  - "Require actions to be pinned to a full-length commit SHA": **on**. Every `uses:` is a SHA with a
    `# vX.Y.Z` comment. Dependabot bumps them monthly.
- Settings → Branches → `main`: require the `check` and `site` checks (`ci`), `DCO` and `CLA`
  (`contributors`), and `dependencies`, `workflows` and `secrets` (`security`), with branches up to
  date before merging, and a pull request with one approving review from a code owner
  (`.github/CODEOWNERS`). Admins are not enforced, so a maintainer can still merge their own PR
  (the Release PR is opened with `dillonstreator`'s token) when no other owner is around. The
  Release PR is merged like any other. Settings → Rules → the `main`
  ruleset also blocks force pushes and deletion.
- Settings → Rules → tag ruleset `v*`: restricts creation, update, deletion and force pushes, with
  only `dillonstreator` on the bypass list. A `v*` tag push publishes a signed image (`release.yml`),
  so only the release flow may create one, and a published version can never be moved to another
  commit.
- Settings → Advanced Security: Dependabot security updates, secret scanning and push protection
  are on. CodeQL runs as the default setup (actions and JS/TS, weekly). Private vulnerability
  reporting is on (`SECURITY.md`).

The installers (`deploy/install.sh`, `deploy/install.ps1`) are served from `main` via
raw.githubusercontent.com, so the scripts on `main` must always work against the `:latest` image.
