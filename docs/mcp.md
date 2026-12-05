# MCP setup

Hosti serves Streamable HTTP MCP at `/mcp`. Clerk OAuth authenticates the owner.
Push tokens and owner cookies do not unlock MCP. Existing API and CLI routes do not change.

## Runtime configuration

Set these values in the GitHub `prod` environment secret `HOSTI_RUNTIME_ENV` for the Alchemy Hosti stack.
For local Compose runs, `web.environment` in `docker-compose.yml` forwards them into the container.

| Variable | Value |
| --- | --- |
| `HOSTI_MCP_URL` | `https://hosti-private.kubaszwajka.com/mcp` |
| `CLERK_ISSUER` | `https://diverse-peacock-3117.clerk.accounts.dev` |
| `HOSTI_OWNER_CLERK_USER_ID` | `user_3MdlecctrCTuI16pwtIowDHOBsu` |
| `HOSTI_MCP_DELETE_CLIENT_IDS` | Empty by default |

Keep existing `HOSTI_SECRET`, `HOSTI_PUBLIC_URL`, data and owner password settings.
Missing MCP configuration disables MCP without changing the existing API or catalog.
No Clerk key, publishable key or OAuth client secret is needed.
Hosti fetches the issuer's public JWKS and accepts RS256 only.

Clerk setup is complete. JWT access tokens and the audience claim are enabled.
PKCE is required. Production OpenBot sign-in and transfer proof remain Majster's work after release.

## Discovery and scopes

Public metadata is available at `/.well-known/oauth-protected-resource` and
`/.well-known/oauth-protected-resource/mcp`. Both advertise the exact configured resource,
Clerk issuer, header bearer method and `email` scope. Metadata allows cross-origin reads.

Every MCP request needs a signed JWT with the exact issuer and audience, numeric expiry,
nonempty subject and `client_id`, and the `email` scope.
Only the configured owner's subject is admitted. Web sessions and delegation claims are refused.
Expiry has five seconds of tolerance. Invalid credentials receive 401 and a metadata challenge.
A valid other subject or missing email scope receives 403.
Foreign Origin headers are refused. Native clients without Origin are allowed.

Every admitted OAuth client has Hosti's `publish` and `share` scopes.
Only signed `client_id` values in `HOSTI_MCP_DELETE_CLIENT_IDS` have `delete`.
Separate client IDs with commas. There are no custom Clerk scopes.
A tool annotation or confirmation never grants a scope.

Sessions bind the verified subject and client ID. They expire after 30 minutes.
A restart requires MCP initialization again, but transfer grants survive.
Hosti accepts protocol versions 2025-03-26, 2025-06-18 and 2025-11-25.
GET SSE and event resumption are not supported. DELETE ends the authenticated session.
Requests are limited to 64 KiB and 15 seconds. At most 128 MCP sessions remain active.

## Tools

| Tool | Arguments and result |
| --- | --- |
| `list_bundles` | Optional `collection`, `offset`, `limit`. Limit defaults to 50, maximum 100. Returns `nextOffset`. |
| `get_bundle` | `slug`. Returns metadata, kept revisions, sharing, attribution and URLs. |
| `push` | `slug`, optional `title` and `collection`. Returns an upload grant, not a revision. |
| `get_download_link` | `slug`, optional positive `revision` or `"current"`. Returns an exact-revision download grant. |
| `set_sharing` | `slug`, `mode`, optional owner-supplied `pin`. Uses existing pin rules. |
| `rotate_link` | `slug`. Changes the share link, not the mode or pin. |
| `prune` | `slug`. Uses `HOSTI_KEEP_REVISIONS`, never deletes current. |
| `delete_bundle` | `slug`, `confirm` equal to that slug. Also requires delete scope. |

A collection filter of `null` selects bundles without a collection.
Titles are limited to 200 characters. Existing slug and collection rules apply.
A push never changes sharing. Hosti never returns a pin or pin hash.

Share links, admin links and upload-result links use `HOSTI_PUBLIC_URL`.
Without that setting, they use the request origin, as existing API routes do.
Capability links always use the configured `HOSTI_MCP_URL` origin.

Each MCP revision records `mcp:<client-name>` in `pushedBy`.
Hosti normalizes the initialization name, removes controls and caps it at 80 Unicode codepoints.
This is declared attribution, not an authenticated bot identity.
One shared OpenBot name cannot identify individual bots.
Hosti stores verified subject and client ID separately in transfer state.

## Archive transfers

MCP carries metadata only. Use curl without Authorization headers for archive bytes:

```text
push -> PUT /api/mcp/uploads/<id>?sig=<capability> -> revision
get_download_link -> GET /api/mcp/downloads/<id>?sig=<capability> -> tar.gz
```

Keep grant URLs private. Do not log their query strings or send them to another person.
Configure reverse proxies and tracing to omit transfer query strings.
Next development request logging omits MCP paths.
Auth and transfer responses use no-store.

Grants last ten minutes. HMAC signatures bind purpose, HTTP method and ID using `HOSTI_SECRET`.
Changing that secret revokes existing grants.
State lives under `HOSTI_DATA_DIR/mcp-transfers`, outside served bundles.
It contains no bearer tokens, push tokens, pins or signatures.
Keep this directory on the same persistent volume as the catalog.
Expired state is cleaned when a new grant is issued.
The outstanding-grant check counts shared files, including consumed uploads until expiry.
Each process serializes its own allocations and refuses issuance at 256 grants.
The allocation lock is not shared between processes.
With N overlapping processes, simultaneous allocation can exceed 256 by up to N-1 grants.

Small tar.gz archives still use one PUT without Content-Range.
For larger archives, send sequential PUTs to the same capability URL.
Cloudflare Free/Pro rejects a single request body over 100 MB, including CLI requests.

| Limit | Bytes |
| --- | ---: |
| Compressed tar.gz | 209715200 (200 MiB) |
| Each part | 33554432 (32 MiB) |
| Each file | 52428800 (50 MiB) |
| Total unpacked | 536870912 (512 MiB) |
| Files | 2000 |
| All staged parts, including in-flight reservations | 1073741824 (1 GiB) |
| Free disk space to retain at part admission | 2147483648 (2 GiB) |
| Zip or browser archive | 52428800 (50 MiB) |

Split in a fresh directory. Set UPLOAD_URL to the push tool's returned URL:

```bash
total=$(wc -c < bundle.tar.gz)
parts=$(mktemp -d)
split -b 33554432 bundle.tar.gz "$parts/part-"
start=0
for part in "$parts"/part-*; do
  size=$(wc -c < "$part")
  end=$((start + size - 1))
  curl --fail-with-body -X PUT "$UPLOAD_URL" \
    -H "Content-Range: bytes $start-$end/$total" --data-binary @"$part" || break
  start=$((end + 1))
done
```

Offsets are inclusive. Each body must match its range length.
Intermediate parts return 202 with `{received,total}`. Final success returns the normal 201 result.
An out-of-order part or changed total returns 409 with the stored `received` offset and `total`.
Resume at that offset, keeping the same total. Concurrent PUTs return 409; retry after the active request ends.
Short, long or interrupted parts roll back to their starting offset.
If a crash leaves complete staging without a used marker, retry a final range ending at total minus one.
That request finalizes the staged bytes without appending the repeated body.

The deployed proxy deadlines are Traefik readTimeout 60 seconds for the whole request, including its body,
and Cloudflare proxy_read_timeout 125 seconds for the origin response.
Hosti gives the full receive and unpack operation 120 seconds, then interrupts it and awaits cleanup before releasing its writer permit.
The ten-minute grant expiry does not extend between parts.
At about 4.5 Mbps, 32 MiB takes almost 60 seconds. Use smaller parts on slower or unstable links.

After a timeout, retry the last range. If it was committed, 409 returns the saved received offset and total.
Seek to that byte offset in the original archive and send the next part, up to 33554432 bytes, with the unchanged total.
Do not assume the offset is part-aligned after a process crash.
If the failed body was rolled back, the same range is accepted normally.
A busy 409 has error upload_busy instead of an offset; wait for the active request to finish, then retry.
A final unpack timeout consumes the grant. Check get_bundle for a completed revision; otherwise request a new grant.

Parts append to a mode-0600 `<id>.part` file on the data volume, not memory.
The final request streams that file through the existing archive validation.
The final unpack attempt reserves the persistent single-use marker before creating a revision.
It consumes the grant even on failure. A single-PUT attempt also consumes its grant.
Staging files disappear after final success or failure. Issuing a new grant sweeps expired staging files.
An abandoned upload can occupy up to 200 MiB until that sweep.
The sweep removes staging before metadata and reconciles orphan .part files with no metadata.
Admission sums .part sizes from disk and reserves incoming bytes under one process-wide gate.
This enforces the 1 GiB aggregate cap across grants and survives restarts without an in-memory byte counter.
A part that would exceed the cap, leave less than 2 GiB free according to statfs, or cannot obtain free-space information returns a clear 507 before reading its body.
In-flight reservations are conservative: bytes already written may also count until that request closes.
This is an admission guard, not a filesystem quota for revision extraction or other processes.
Only the leased writer accepts parts. Its per-grant lock prevents interleaved writes.
Restart replay cannot create another revision.

Zip and browser uploads stay bounded at 50 MiB because they buffer bytes.
Use MCP with tar.gz for larger archives. The CLI still uses a single request.
The unpacked cap also counts tar headers, padding and ignored entries, including __MACOSX files.
Nested gzip is rejected before the tar parser, and parser-side zstd/brotli decoding is disabled.
Bytes after tar EOF are drained without being retained by the parser, but still count toward the cap.
An invalid archive never becomes current. PUT cannot change the grant's metadata or attribution.

Downloads are reusable until expiry. Current is fixed when the grant is issued.
A grant binds the directory device, inode and nanosecond birth time observed at issue.
The catalog must still contain that revision when the grant is used.
Before streaming, Hosti compares that generation with the opened directory handle.
Pruning or deleting a revision revokes its download grants.
Hosti refuses a replacement directory if its device, inode or birth time differs from the grant's identity.
This protection assumes that replacement directories do not repeat all three values during a grant's lifetime.
Inode reuse within a coarse birth-time tick remains a residual risk, including with an older writer.
No revision sidecar is read or written. Legacy writes never need MCP metadata storage.
Grants from the sidecar-based implementation fail closed after this change.
Linux `/proc/self/fd` keeps archive streaming tied to the checked directory.
MCP downloads require Linux and filesystem support for nonzero directory birth times.
A nonzero value alone does not prove real, high-resolution birth-time support.
Before release, confirm that support and birth-time resolution on the actual persistent volume.
Check rapid directory deletion and recreation for repeated device, inode and birth-time tuples.
Do not release MCP downloads on a volume that cannot support the identity uniqueness assumption.
Missing generation information fails closed; macOS MCP downloads are not supported.
Downloads do not change sharing or retention.
Responses are attachments with no-store, nosniff and no-referrer.

## Transport boundary and limits

Effect MCP runs a transport-only HTTP handler for each session in delivery.
This is the approved exception to the delivery rule against running Effects.
It hosts protocol state and tool dispatch, not domain services.
Tools cross `app/_http/run-use-case.ts` into the single domain ManagedRuntime.
There is no second domain runtime and no internal HTTP or CLI hop.
Transfer service methods capture their filesystem, path and crypto dependencies.

Discovery supports simple cross-origin GET requests, not custom-header browser preflights.
Missing email scope returns 403 without a step-up scope challenge.
The bearer scheme requires `Bearer ` with that exact case.
The 15-second MCP body timeout currently returns 413, like the byte limit.
Titles keep the existing text policy; the 200-character cap does not remove controls.
These limits do not change the native-client flow.

## Local proof and production handoff

Run `pnpm build`, then `node apps/web/scripts/mcp-proof.mjs`.
The runner starts an isolated real Next server on an unused port and a local JWKS issuer.
It signs synthetic JWTs and uses actual curl PUT and GET without printing grants or credentials.
It verifies nested and binary file hashes, sharing, replay, restart persistence, retention and delete scope.
The pin check sends `Accept: text/html` and requires the HTML gate form.
Locked `*/*` requests and assets must still return 404.
The runner also observes wrong transfer methods and tampered signatures before valid use.
It kills only its own server during a reserved upload and proves that replay stays refused.
It removes only its own temporary data and stops only its own processes.
See [the proof setup skill](../.agents/skills/prove-setup/SKILL.md) for the exact evidence command and CLI setup.

This implementation requires no database migration.
Do not deploy or change production during local proof.

Public `GET /api/health` returns HTTP 200 with `{status:"ok",commit}` for release and uptime probes. It does not report writer readiness. The deploy control hooks remain private and require container loopback. See [single-writer handover](./handover.md#activation-blockers-and-proof-limits). Local MCP proof does not prove a live deployment or zero downtime.

Before any separately approved release, the release owner must check one real Clerk OAuth access token without retaining its clear value.
Confirm string `aud` equals the exact resource, no `sid` or delegation claim exists, and `email` is present.
Do not loosen RS256, audience or session-credential checks without a separate policy decision.
After release, Majster must prove real Clerk/OpenBot OAuth and curl transfer on deployed Hosti.
Local signed-JWT proof does not prove Clerk's login UI or OpenBot compatibility.
