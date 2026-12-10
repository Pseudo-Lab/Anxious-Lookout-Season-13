# Block post storage (0007)

> **#124 B3:** the proposal API (`/api/research/post-proposals*`, `/api/research/document-proposals*`, `/api/research/documents/{id}/proposals*`) is removed; proposal sections below are historical. Existing rows stay (image retention, restore) until migration 0012 drops the tables.

> **#124 (2026-12-10):** the chatbot (sessions, runner/native fixture, broker, internal callback, proposals tooling) is removed. Chatbot parts below are historical evidence; the probes and overlays they name may no longer exist.

Post content now uses the v1 `post-blocks` object described in
`contracts/post-blocks-v1/`. Research material/document Markdown is unchanged.
The new runtime requires `0007_post_blocks`; it fails readiness for post operations
on the old marker. The old runtime cannot serve the new object storage format.
Deploy the matching frontend and API together (the runner tool definitions went with the chatbot, #124).

## API and Codex boundary

Existing post-draft create/update and proposal-accept endpoints take canonical
block `content` (raw Markdown is rejected). The shared validator normalizes it,
reports source-free JSON Pointer errors in `error.details.path/code`, and validates
all structural and aggregate rules. Persisted versions/drafts/proposals/publication
snapshots retain block content and server `textProjection`. Owner serialization
also returns a readable `markdownProjection` and a `formatSummary` listing the
formatting actually present that Markdown cannot keep (#107).
Source selectors, image-owner checks, CAS, draft revision checks, preview tokens,
publication immutability, acceptance-only version creation and idempotency remain.
Image references come from `type=image.imageId` plus cover; their union is at most
50. Text/alt/caption/code/link image-looking strings grant no access.

`research_post_propose` takes the existing metadata/base/mutation fields and
`contentInput: {format: "markdown", text: "..."}`. `content` is not accepted by
this tool. Conversion uses owner + mutationId as a stable seed, never evaluates
HTML/MDX or fetches URLs, and rejects unsupported structures. Unknown code fence
language alone becomes `plain` with `conversionWarnings`. Proposal creation
stores no post version and leaves human drafts untouched. It returns candidateHash,
baseContentHash, baseTextProjection, textProjection and formatChanges.

Owner-only `POST /api/research/post-proposals/{id}/comparison` accepts exactly
`{content: blockDocument}` and recomputes against the current post head (or the
proposal's new-post draft). It returns baseVersionId/baseDraftRevision, both
content hashes, both projections and formatChanges. This is a read operation, no
idempotency key required; it neither saves nor accepts. Frontend must recompute on
candidate/base changes and keep the existing accept CAS checks. A comparison is
not an authorization to publish. API paths respect the configured base path.

Pre-0007 cached post-route mutation responses are adapted on read by deterministic
conversion; original fingerprints and cached rows are not rewritten, and no
mutation is replayed. Ordinary research document responses are not adapted.
For post HTTP writes and `research_post_propose`, the owner-scoped original
fingerprint is checked before the new input model. Only exact successful cache
hits bypass that model; changed bodies with the same key return 409, while
uncached legacy Markdown writes return 422. HTTP authentication/CSRF/readiness
and tool callback authorization/readiness still run before cache access.

## Agent block saves (#107)

`research_post_save` (Codex CLI and PAT, one dispatch) takes `contentInput` as
`markdown` (optional `allowFormatLoss`), `post-blocks` (whole `document`, same
`canonicalize`/image/limit checks as human saves) or `post-block-patch`
(`replace`/`insert`/`remove` by node id on the CAS-pinned head; existing posts
only). `app/post_block_patch.py` applies operations to a copy and validates the whole
result once. On failure the API layers (`research_api.refined`, after the
transaction and graph lock) replay it step by step within a 16 MiB work bound to
name the causing operation: the last pass-to-fail transition. A Markdown save
of a head with formatting it cannot keep (`post_blocks.markdown_losses`) is
refused with 422 `formatting_would_be_lost` unless allowed. Responses add
`formatChanges` (null for a new post); block saves store `conversionWarnings: []`.
Cached results from before #107 (fixed formatSummary, no formatChanges) still
validate on idempotent replay. Contract: `api-contracts/issue107-agent-post-blocks-v1.1.md`.

## Migration and preservation

The operator runs the approved image's `python -m app.migrate --revision
0007_post_blocks` after quiescing writers and taking a matching DB/image backup.
Restore a production backup into an isolated candidate first and test this exact
release with the correct APP_BASE_PATH. No live apply is authorized by this file.

Alembic uses one transaction. The data migration locks posts/images/retained
stores/heads, reads all versions/drafts/proposals/publications regardless of
state, and aborts the entire transaction on unsupported syntax, limits, unexpected
content shape or changed image-reference/owner/deleted-image relationships.
Unsupported input is not flattened or stripped. Code language fallback preserves
code text. UUIDv5 node IDs derive from retained row ID and structural path;
publications use their version_id so matching version/publication bodies share IDs.
Existing row IDs, timestamps, slug, heads, metadata and image_ids are unchanged.

`research.post_markdown_backups` preserves each original Markdown, its SHA-256 and
the converted canonical-content SHA-256. It has no public/API-role privileges;
no serialization/API returns these originals. A repeated helper invocation checks
existing backup/content digests rather than converting twice; mismatches fail.
Alembic revision replay skips the completed migration, including later native
block writes. There is no downgrade path. Post-migration drafts may legitimately
change; preservation digests describe their original converted content, not their
latest mutable content.

Restore candidate validation restores the reviewed no-access backup-table grants
and verifies original Markdown/conversion digest pairs. Recovery signatures include
this private table, and full pg_dump backs it up with all research rows. Keep the
same application base path when verifying original image URLs. A failed data
conversion rolls back 0007; reverting an applied release requires the reviewed
matching DB/image backup in an isolated restore candidate, not schema downgrade.
Never delete/recreate the existing production image PVC.

## Validation boundaries

Unit golden tests exercise canonicalization, semantic/shape errors, projection,
format diff and conversion. PostgreSQL tests exercise owner/CAS/D1/history/image
retention and atomic migration/replay. The restore probe compares full database
row signatures plus independently restored image bytes. These do not establish
live provider operation or browser rendering equivalence. Frontend integration,
legacy/public browser comparison and actual operator rollout remain explicit gates.

## Contract revision 1.1 client gate (#36)

See `contracts/post-blocks-v1/README.md` for additive fontSize/image/table widths,
normalization, renderer bounds and unchanged wire version1. Post draft create/update,
proposal accept and draft commit require `X-Post-Contract-Revision: 1.1` for new
writes; incompatible/missing declarations return409 `post_contract_upgrade_required`.
Exact successful cached retries remain non-mutating and replay normally. This
prevents old cached bundles from silently dropping new fields during saves.
No migration or rewriting of 0007 content is needed. After new-feature writes,
rollback requires a v1.1-capable image; #32-only runtime rollback is unsupported.

## Image list usage (#36 F8)

`GET /api/research/post-images` adds `usage` to each owned, non-deleted image:
an ordered, duplicate-free subset of `draft`, `proposal`, `version`, `publication`.
No references means `[]`. The predicate is shared with DELETE's retained
`image_ids` check (body plus cover), including closed drafts/proposals, old versions
and withdrawn/superseded publication snapshots. It exposes no counts, target IDs
or content. Correlated EXISTS flags are read with the paginated images in one SQL
statement; cache policy stays no-store. Upload/preview responses are unchanged,
so clients must accept missing usage on those responses and older servers.

This is a UI hint, not deletion permission: concurrent writes can change references
after listing, and unsaved editor references are only known to the client. DELETE's
owner/graph lock and final image_in_use409 remain authoritative. Public media
permissions and schema/migrations are unchanged.
