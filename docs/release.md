# Releasing

A successful push to `main` can release the exact commit CI tested. The workflow retags both CI images. It does not rebuild them. Production changes run through the Alchemy lifecycle in the `prod` environment.

## First release

No production release was proved in this PR. The coordinator performs these steps after merge:

1. Leave `HOSTI_AUTO_RELEASE_ENABLED` unset or `false`. Restrict the GitHub `prod` environment to the `main` branch.
2. Cancel or drain all queued and running old **Create release** runs before the first Alchemy release. Never rerun old Dokploy workflow revisions.
3. Set the required `prod` secrets. Retain `DOKPLOY_HOSTI_SERVICE` and the legacy service at zero replicas for preflight checks.
4. Remove obsolete `DOKPLOY_API_KEY`, `DOKPLOY_BASE_URL`, and `DOKPLOY_APPLICATION_ID` deployment credentials and variables. Do not remove `DOKPLOY_HOSTI_SERVICE` or delete the legacy service without a separately reviewed check change.
5. Verify the live rollback image and both target CI images exist. Check the same resource IDs and shared state with a no-change Hosti stack plan.
6. Wait for green main CI. Inspect a dry run, then run **Create release** manually on `main`.
7. Verify app and landing health, the encrypted S3 backup, the 60-second task stability check, and smoke checks.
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

After a failed app start, the workflow rolls back to the verified live app image and still fails. Use the redeploy command for a manual rollback. The app rollback never restores a database backup.

## Backup restore

Each deploy uploads an encrypted SQLite backup to `s3://<bucket>/hosti/<UTC>-<sha12>.db.age`. The backup excludes bundle files. Retrieve it with an authorized S3 client and decrypt it to a new file:

```sh
age -d -i "$AGE_IDENTITY_FILE" "$BACKUP_FILE" > "$RESTORE_DB.tmp" && mv -- "$RESTORE_DB.tmp" "$RESTORE_DB"
```

Stop every writer before restoring. Check that the backup includes the last accepted write you need to keep. Never overwrite newer database writes with an older backup. Verify the decrypted database, then restore it during a planned single-writer maintenance window. Start Hosti only after one writer can acquire the volume lease.

## Release behavior

The GitHub release uses `--latest=false`; CLI `latest` stays on a `cli-v*` release. App version, landing version, and app `latest` image aliases must retain their exact CI source digests. The workflow never rebuilds them. The workflow deploys app first, then landing. A landing failure rolls back only landing. The previous app and landing versions can differ; each rollback needs its own verified image.

The `release-cli.yml` workflow remains separate. It owns CLI tags and release assets.
