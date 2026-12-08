# Sunset Chess repository workflow

## Cloud publication branch

- [azure.json](../azure.json) identifies the separate Azure evaluation target.
  Its PostgreSQL database and Entra registration are independent of local
  development. [compose.yaml](../compose.yaml) is the isolated development
  stack on ports 4180/55432, not the preserved SQLite deployment.
- The running SQLite instances on ports 4176 and 4175, their images, and their
  volumes are protected. Do not redeploy, stop, migrate, or mount them writable.
  The guarded legacy online-backup helper is allowed only with explicit source
  backup authorization; it cannot back up PostgreSQL.
- For cloud backups use native PostgreSQL tooling with the confirmed target,
  verify the snapshot through an isolated restore, and retain it outside live
  storage/worktrees. See [README](../README.md#cloud-deployment-and-recovery).
- Use the reviewed main-tag GitHub Actions workflow for normal Azure delivery.
  `deploy:azure` is only for explicitly authorized manual recovery/debug work,
  never a substitute for a failed release pipeline or a legacy deployment.
- Local development uses a different Entra application audience and synthetic
  data. Only explicitly approved delegated identities access APIs/MCP; do not
  add a local-auth bypass or enable app-only principals without approval.
- Start each new version from a clean checkpoint and one topic worktree, fetching
  and rebasing latest `origin/main` before bumping the package version or editing
  the app. Follow [review/release instructions](../docs/releases.md): required
  `Validate` CI, Copilot review and resolved threads, PR merge, then an immutable
  main release tag. The Commander owns publishing and protected `azure-release`
  delivery; no second human approver or policy bypass is required for the owner.
- An explicitly requested or confirmed-assignment private local development,
  manual-testing, or investigation task may refresh Azure records into NEW isolated local storage using the
  [guarded native refresh procedure](../docs/database-refresh.md).
  Automated tests remain synthetic; CI never accesses cloud databases.

## Learnings

At intake, the Commander separates the user's message stream into discrete work
items, preserving short verbatim technical excerpts while omitting secrets and
unnecessary personal details. Create or reuse an appropriately scoped Working
Memory feature/task and link its interactive worker chat; keep authored requests
separate from handoff and delivery messages. Keep the Commander's main conversation for
decisions, blockers, and brief delivery updates, with technical research and
implementation discussion in the task chat. For example, domain options and
teacher onboarding are separate features, not additions to the release-debugging
thread; capture shared Commander-policy feedback for review instead of silently
editing global or personal agent definitions.

## Start of each development session

- Discover deployment targets from the current branch's deployment
  configuration, [package scripts](../package.json), and running environment.
  Start with [compose.yaml](../compose.yaml) and the
  [deployment documentation](../README.md#container). Do not assume a version,
  port, container, or database from a previous session is still the target.
- Before app edits, migrations, or deployment, present the discovered target
  (instance, live URL, and database/storage identity) and confirm it with the
  user once per session. An explicit target in the user's request counts as
  confirmation, but still verify it against the configuration and runtime.
  If multiple instances or conflicting details exist, ask rather than guess.
- Keep the confirmed target for this session; reconfirm if it changes. Never
  stop, redeploy, migrate, restore over, or delete another instance or shared
  storage without separate explicit approval. Honor documented preservation
  restrictions even if an instance is not the selected target.
- Before app development, create a consistent database backup of the confirmed
  instance using the documented procedure. Verify that the backup command's
  source matches that instance before running it; do not assume a bundled
  helper supports every target. Adapt and validate target-specific tooling
  when needed rather than backing up a different instance or bypassing guards.
- Verify backup integrity, retain it outside the worktree and live storage,
  and report its path and checks. Back up once per session, not per message,
  and again before a destructive migration. If no verified backup exists,
  stop app changes and deployment and explain the blocker.

## Deliver changes to the confirmed instance

- By default, deploy after completing and validating an app change. Do not
  leave the result only in the worktree or a temporary preview. Honor explicit
  requests for local-only work, a pause, or no deployment.
- Run relevant tests, `npm run build`, and `npm run lint` before deployment.
  Do not run builds concurrently with HTTP integration tests: both use `dist`.
- Use the repository's deployment command only after verifying its resolved
  destination matches the confirmed target. Wait for readiness, check the
  target's health endpoint, and verify the changed behavior at its live URL,
  using browser checks when appropriate. Do not mutate live data to test.
- Preserve persistent storage. Never use `down --volumes`, copy a live SQLite
  file directly, or restore automatically. Use isolated disposable database
  copies for development tests and stop test helpers afterward.
- Documentation/instruction-only changes do not require app redeployment.
- In the final response give the live URL, deployment/verification status, and
  backup path. If deployment fails or is intentionally skipped, say so clearly.
- See [README](../README.md#container) for deployment and restore procedures.

These are agent workflow instructions, not an enforced lifecycle hook. Keep this
file versioned and available on the branch used to start new sessions.
