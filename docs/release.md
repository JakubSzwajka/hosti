# Releasing

A successful push to `main` can release the exact commit CI tested. The workflow retags both CI images. It does not rebuild them. Production changes run through the Alchemy lifecycle in the `prod` environment.

## First release

No production release was proved in this PR. The coordinator performs these steps after merge:

1. Leave `HOSTI_AUTO_RELEASE_ENABLED` unset or `false`. Restrict the GitHub `prod` environment to the `main` branch.
2. Cancel or drain all queued and running old **Create release** runs before the first Alchemy release. Never rerun old Dokploy workflow revisions.
3. Set the required `prod` secrets. Retain `DOKPLOY_HOSTI_SERVICE` for preflight checks. The legacy service must be absent or at zero replicas.
4. Remove obsolete `DOKPLOY_API_KEY`, `DOKPLOY_BASE_URL`, and `DOKPLOY_APPLICATION_ID` deployment credentials and variables. Do not remove `DOKPLOY_HOSTI_SERVICE` without a separately reviewed check change. Preflight uses it to refuse a release while old Hosti containers still run.
5. Verify the live rollback image and both target CI images exist. Check the same resource IDs and shared state with a no-change Hosti stack plan.
6. Wait for green main CI. Inspect a dry run, then run **Create release** manually on `main`.
7. Verify app and landing health, any required encrypted S3 backup, the 60-second task stability check, and smoke checks.
8. Enable automatic releases with repository variable `HOSTI_AUTO_RELEASE_ENABLED=true` only after that release succeeds.
9. Retire the private infra stack source after the successful app-repo release. Never destroy shared Alchemy state or resources.

The automatic trigger requires successful push `CI` on current main HEAD from this repository. Selection compares changes since the highest reachable strict `vX.Y.Z` app release. It skips docs-only changes and an already released target. Unreleased code followed by a docs tip still releases. Without a release baseline, selection does not assume docs-only scope. The newest main push CI must also be green.

## Manual runs

Run a dry run to select a version without retagging images or touching production:

```sh
gh workflow run "Create release" --ref main -f dry_run=true -f bump=patch
```

Run a redeploy to restore an existing release image without rebuilding or creating a release:

```sh
gh workflow run "Create release" --ref main -f redeploy=vX.Y.Z
```

Explicit redeploy bypasses the docs-only skip. The selected release must be a reachable `vX.Y.Z` tag on main. Its app `prod-sha-*` and landing `landing-prod-sha-*` CI images must exist. The actual `landing-vX.Y.Z` alias must match its CI source digest before app mutation. Redeploy does not retag images.

After a failed app start, the workflow rolls back to the verified live app image and still fails. Smoke also asks the running container on the worker, over `/internal/deploy/ready`, whether its database is open and it is the writer. A `404` means that release has no readiness hook, and the check is skipped. Use the redeploy command for a manual rollback. The app rollback never restores a database backup.

## Interrupted releases

Do not cancel a running release. A cancel or a step timeout can stop it in the middle of a Swarm update.

The deploy step runs the release controller with `exec`, so the controller gets the runner's `SIGINT` and `SIGTERM`. The controller then starts no new step. It writes a private phase marker immediately before the app deploy, after the app passes its gates, and immediately before the landing deploy. It marks the release `settled` after it passes or after its own rollback.

The **Recover interrupted release** step runs after a failed or cancelled deploy job, except in a dry run. It waits up to 300 seconds for the release lock, so it never runs at the same time as the controller. It then acts on the last phase:

| Phase | Recovery |
| --- | --- |
| No marker | Nothing changed in production. No action. |
| `app` | Roll the app back in the same stack to the verified live image, then check health and smoke, including the database. |
| `app-passed` | The app passed its gates. Landing did not change. No action. |
| `landing` | Roll only landing back to its verified previous image. The new app stays. |
| `settled` | The release already settled its outcome. No action. |

A failed recovery fails the step and prints the manual command with the known tag:

```sh
gh workflow run release-create.yml -f redeploy=<live vX.Y.Z>
```

Use the live app tag from that output. After a landing failure, the live app tag is the new release version. If the output has no tag, read the app version from the last successful release run.

The recovery step cannot run when the runner is lost or the job is killed. Then check the live app and landing health and run the redeploy command above. Recovery never restores a database backup. The rolled-back app keeps the same data volume and every write made during the release.

## Backups

The release input `backup` accepts `auto` by default, `always`, or `never`. Automatic releases use `auto`.

| Mode | Pre-deploy backup |
| --- | --- |
| `auto` | Back up when schema paths differ between the live rollback commit and the release commit. |
| `always` | Back up before deploying. |
| `never` | Skip the pre-deploy backup, including recovery runs. |

[The schema pathspec file](../scripts/release-schema-paths.txt) owns the path list. It covers schema SQL, migrations, database drivers and packaging, database-location and volume configuration, writer ownership, and stored write shapes. Update it when database ownership moves.

Unknown commits or a failed diff select `always`. Redeploys, destructive overrides, and recovery profiles also select `always` unless `never` is explicit. Logs show only the requested mode, effective mode, and reason. Rollback behavior does not change. Select `always` for database-location or stored-write changes made outside Git, because no commit diff can detect them.

The **Backup SQLite** workflow backs up `hosti.db` daily at 03:27 UTC. It also accepts manual runs on `main`. It uses the `prod` environment and a separate concurrency group, so it cannot replace or cancel a release. The workflow discovers the live image without deploying or changing the database. Context hydration evaluates stack declarations with placeholder image and version inputs; it never applies those resources.

Both paths run `release-backup.sh`. It uses SQLite's backup API with a read-only source, checks the copy with `integrity_check`, encrypts it with age, uploads it, and verifies the remote size with HEAD. Objects use `s3://<bucket>/hosti/<UTC>-<sha12>.db.age`. Nightly backups cover releases without schema changes. These backups exclude bundle files; a hot volume tar is not a consistent SQLite backup.

Do not dispatch the new workflow from a PR branch. Its first scheduled run after merge must prove the hosted backup path.

### Restore

Retrieve the backup with an authorized S3 client and decrypt it to a new file:

```sh
age -d -i "$AGE_IDENTITY_FILE" "$BACKUP_FILE" > "$RESTORE_DB.tmp" && mv -- "$RESTORE_DB.tmp" "$RESTORE_DB"
```

Stop every writer before restoring. Check that the backup includes the last accepted write you need to keep. Never overwrite newer database writes with an older backup. Verify the decrypted database, then restore it during a planned single-writer maintenance window. Start Hosti only after one writer can acquire the volume lease.

## Release behavior

The GitHub release uses `--latest=false`; CLI `latest` stays on a `cli-v*` release. App version, landing version, and app `latest` image aliases must retain their exact CI source digests. The workflow never rebuilds them. The workflow deploys app first, then landing. A landing failure rolls back only landing. The previous app and landing versions can differ; each rollback needs its own verified image.

The `release-cli.yml` workflow remains separate. It owns CLI tags and release assets.
