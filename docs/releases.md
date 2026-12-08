# Reviewed cloud releases

The initial cloud product version is **1.0.0**, tagged **v1.0.0**. This resets
product naming for the cloud release; it does not change storage, QR, settings,
or resource protocol versions. Protected SQLite 1.4 instances remain independent.
The Azure subscription is still development/evaluation, not production licensing.

## Start each new version

1. Finish or checkpoint existing work first. Require a clean worktree
   (`git status --porcelain` must be empty); never discard someone else's work.
2. Fetch main, create one topic branch/worktree, and rebase **at the start,
   before the version bump or application edits**:

   ```sh
   git fetch origin main
   git worktree add ../sunset-next-version -b release/v1.1.0 origin/main
   cd ../sunset-next-version
   git rebase origin/main
   npm version 1.1.0 --no-git-tag-version
   ```

   Substitute the agreed next version. Never reuse/move an existing release tag.
   The initial v1.0.0 branch has already completed its starting rebase.
3. Discover and confirm the target from `azure.json`, `compose.yaml`, and runtime
   metadata. Obtain a verified native backup of that target before app edits.
   The Commander owns backup/target approval and cloud delivery; workers do not
   deploy shared services.
4. Follow [local development](../README.md#local-development), using the separate
   development Entra audience and synthetic data by default. An explicitly
   requested or confirmed-assignment [private Azure DB refresh](database-refresh.md)
   can support local development/manual testing; automated tests stay synthetic.
5. Run `npm ci`, `npm run build`, `npm run typecheck:tests`,
   `npm run test:local -- --maxWorkers=2`, and `npm run lint`, sequentially;
   then `npm audit --omit=dev --audit-level=high`.
   Test URLs must name an explicitly disposable loopback PostgreSQL instance,
   not a    refreshed private-data database. For frontend iteration, stop only your own
   development server, rebuild, and restart `npm run dev:server` following
   [local development](../README.md#local-development). Use the Node HTTP origin
   at `http://localhost:4180`; standalone `npm run dev` has no authentication/API
   proxy and is not the supported authenticated workflow. Never bypass Entra.
   Camera remains off until an explicit user action.

## Review, merge, tag

- Open a non-draft PR to main. Read the actual diff; request Copilot review and
  address substantive findings, explaining consequences of leaving them unfixed.
  Resolve every review thread and rerun checks after changes.
- The main ruleset must require the **`Validate`** status check from GitHub
  Actions ([CI workflow](../.github/workflows/ci.yml), job ID `validate`).
  Check its first observed name before enabling the requirement. Require a PR,
  dismissed stale reviews, all threads resolved, and no force-push/deletion.
  Keep automatic Copilot review on non-draft PRs and pushes. The sole maintainer
  needs **zero human approval count**, not a fabricated second approver or bypass.
- Merge the reviewed, passing PR. The authorized maintainer then fetches main,
  confirms the package/lock versions and exact merged commit, and creates the
  immutable version tag **on main**:

  ```sh
  git fetch origin main --tags
  git switch --detach origin/main
  test -z "$(git status --porcelain)"
  git tag -a v1.0.0 -m "Sunset Chess 1.0.0"
  GITHUB_REF_NAME=v1.0.0 GITHUB_SHA="$(git rev-parse HEAD)" npm run release:guard
  git push origin v1.0.0
  ```

  Do not execute publishing commands as a coding worker. If a local check fails,
  correct the source before pushing; never move/delete an already published tag.
  A reviewed release-tag ruleset should restrict tag creation/update/deletion to
  the authorized release owner. Keep workflow files and OIDC configuration under
  the same reviewed-main discipline.

## Pipeline and permission contract

[Release](../.github/workflows/release.yml) accepts `v*` tag pushes, but its source
guard permits only stable `vMAJOR.MINOR.PATCH` (no leading zeros/prereleases).
It fetches origin/main, checks the tag/checkout/event commit match, both lockfile
versions equal the package/tag, and the commit is an ancestor of fetched main.
Malformed, off-main, and mismatched tags fail **before Azure login**.
Dirty tracked files and untracked source are also rejected so the Docker context
cannot silently differ from the reviewed tag.

The exact tagged source repeats full CI: Node 22, `npm ci`, disposable PG16,
all tests, build, lint, and high/critical production audit. Tests and build are
sequential because HTTP tests write `dist`. PR CI uses `pull_request`, never
`pull_request_target`; its token has only `contents: read`, with no cloud
credentials, private DB, or production firewall access.

The Commander must configure:

- GitHub environment **`azure-release`**, restricted to approved release tags
  (`v*`, not all branches), with the owner's explicit deployment review policy.
  Protect release tag creation as well; the workflow source itself must be trusted.
- Nonsecret environment/repository variables **`AZURE_CLIENT_ID`**,
  **`AZURE_TENANT_ID`**, **`AZURE_SUBSCRIPTION_ID`**. Tenant/subscription must
  match `azure.json`. The client ID is a separate release OIDC principal, **not**
  the application's web registration or runtime managed identity.
- Federated credential issuer `https://token.actions.githubusercontent.com`,
  audience `api://AzureADTokenExchange`, and the exact subject from the
  repository's active OIDC configuration. Inspect it with
  `gh api repos/mkubarycz/sunset-chess/actions/oidc/customization/sub`.
  This repository has `use_immutable_subject: true`; its verified subject is
  `repo:mkubarycz@6887372/sunset-chess@1396642457:environment:azure-release`.
  Use the verified `sub_claim_prefix` plus `:environment:azure-release`, and
  compare it with Azure login's subject metadata without printing the OIDC token.
  Do not assume the older name-only subject or disable immutable subjects to
  make an incorrect credential match.
- ACR repository-scoped image push/pull (e.g. `AcrPush` at the named registry
  under RBAC mode, or equivalent repository writer under ABAC), plus registry
  nonsecret metadata read.
- On the existing configured app, `Microsoft.App/containerApps/read`,
  `Microsoft.App/containerApps/write`, and
  `Microsoft.App/containerApps/revisions/read`; configured managed-environment
  `Microsoft.App/managedEnvironments/read`, and subscription nonsecret metadata
  read as needed by Azure CLI. Scope write to that one app. No secret-listing,
  identity reassignment, role assignment, resource creation/deletion, DB,
  PostgreSQL firewall, or deployment-template permissions are required.
  Azure CLI may validate reuse of the existing runtime identity during an app
  update; if needed, grant Managed Identity Operator on **that identity only**,
  never permission to create/reassign arbitrary identities.

Only the protected deploy job has `id-token: write`; all preceding jobs have
read-only tokens. It runs [image-only release tooling](../scripts/release-azure.ts),
not the manual deployment helper. It builds linux/amd64 on the GitHub runner,
labels version/SHA, pushes private ACR tags `v<version>` and `sha-<full SHA>`,
resolves the registry digest, and updates only the existing named app container.
Existing identity, secrets, database, ingress, and firewall stay unchanged.
The app must already be in single-revision mode with exactly one container;
unexpected topology fails rather than silently changing it.

`azure.json` must contain the canonical HTTPS `publicOrigin`. Before building or
updating the image, the tooling checks that the existing container has exactly
one plain `SUNSET_CHESS_PUBLIC_ORIGIN` runtime setting matching that origin.
Missing, invalid, secret-referenced, or mismatched origins fail closed; an
invalid custom origin never falls back to the generated Azure FQDN.
The same check is repeated while waiting for readiness. Only this nonsecret
origin setting is selected from the runtime environment; no secret-listing
permission is added. Normal releases remain image-only, database/firewall-free.
The manual recovery helper uses the same origin validation/probe destination,
including validation of an explicitly supplied initial runtime file.

The Commander must configure DNS delegation/records, bind a valid managed TLS
certificate, and coordinate the exact Entra web callback
`<publicOrigin>/auth/callback` and matching runtime origin **before** the release.
See [custom domain setup](../README.md#custom-domain-and-portable-image).
The portable container is not rebuilt for a domain change, and no hostname is
passed as a Docker build argument.

Release runs are serialized and never cancel an in-progress deployment.
Completion requires the exact digest in the requested active, healthy,
latest-ready revision serving 100% of traffic **and** live `/health` matching
the product version and full source SHA at the configured canonical origin.
HTTPS probes reject redirects rather than verifying another hostname.
A healthy old revision is insufficient.
Revision suffixes include the GitHub run ID and attempt, so a retried workflow
does not collide with an earlier failed revision of the same source commit.
The pipeline does not migrate or access the real database and never
automatically restores/rolls back data. Failed rollout may leave a failed
revision; the Commander inspects it before another attempt.

Only after verified deployment, a separate `contents: write` job creates the
GitHub release with generated notes. It has no OIDC permission. The Commander
owns the first merge/tag and publication decision; tagging starts this
automatic publication path. If publication alone fails, create the release
separately after confirming deployment rather than moving the tag.

Official action pins were resolved from official release tags on 2026-12-08:
checkout v7.0.1 `3d3c42e5aac5ba805825da76410c181273ba90b1`, setup-node
v7.2.0 `8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce`, azure/login v3.1.0
`a641126d1b8aa4d1fa005f4f92df94a3a4c4c906` (dereferenced annotated tag).
Update pins only after verifying official release metadata.

## Dependency readiness

The MCP SDK floor is 1.32.0 and Zod floor 4.6.6. The MCP server explicitly opts
into `maxToolInputElements: 256`, above existing scalar/small-record tool needs;
both the HTTP parser and transport enforce 64 KiB MCP requests. Upgrading the
SDK alone does not enable its collection protection. Synthetic tests check the
limit and continued service. Compatible transitive cross-spawn/body-parser
updates remove the audited critical/high findings without overrides or forced
major upgrades. Moderate findings remain subject to separate triage; the
release gate fails on any high/critical **production** dependency finding.
