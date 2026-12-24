# Agent research API (#97 / #104 / #124)

Since #124 the only agent path is the external PAT client: the platform chatbot (owner
native shell, `anxious-research` root skill/CLI, runner, broker, turn Bearer `rturn1.`,
internal callback listener and page contexts) is removed. The agent router
`POST <basePath>/api/research/agent/v1/{operation}` accepts PAT (`rpat1.`) Bearers only;
any other Bearer is 401 `unauthenticated`. Sections below that describe the removed
chatbot are kept only where they explain stored data (Codex provenance, receipts).

Document/material/post direct saves, immutable versions, CAS, idempotency, server
Codex conversation authors (stored provenance) and human drafts are preserved.
Publication/withdrawal remain human-only.

The shared response validator `app/research_results.py` is preserved for API
success/receipt validation. It validates actual serializer shapes and resource,
version, saved destination and CAS relationships; arbitrary 2xx JSON
is not evidence of a save. It does not prove a database commit by itself.

## Schema and recovery

`0009_research_pats` adds independent hashed PAT principals/issuance receipts/
safe audit and immutable PAT author names on top of `0008_version_authors`.
Current API/ORM requires009. Existing human/Codex provenance and all proposals,
drafts, publications and content remain unchanged. Direct internal agent saves
used the authenticated conversation (chatbot removed in #124); external PAT saves use credential ID/name
snapshots internally. #104 omits version provenance from DTOs, including old
idempotent responses/conflicts, without rewriting stored rows. Public snapshots
retain their public owner byline. Schema stays009; #104 has no migration.
Startup never migrates. Migrate only through the reviewed operator job after
backup/writer drain. Never downgrade the schema or delete provenance for rollback.

`0010_research_wiki` (#105, `db/research_0010_wiki.sql`) adds per-version
`summary` and material `bibliography` (CSL-JSON subset) and relation `evidence`
(≤20 entries). It is additive; existing rows read as null/[] with no backfill.
Current API/ORM requires0010 exactly, so an0009-only image cannot serve it:
back up → migrate `--revision 0010_research_wiki` → deploy the0010 image.
Rollback is forward-fix with a0010-compatible image, never a downgrade.

`0011_ui_feedback` (#119, `db/research_0011_ui_feedback.sql`) adds only the
SECURITY DEFINER `research.membership_audit(...)` read (approved-admin session
proof, same as `set_membership`; anxious_api gets EXECUTE only, never a grant on
`auth.permission_audit`). It changes no table: PATs keep the single #104 D2
authority (no access column, no read-only tokens). The API/ORM requires0011
exactly, so an0010 image is not ready on an0011 DB: back up → migrate
`--revision 0011_ui_feedback` → deploy the0011 image. `downgrade()` refuses;
rollback is forward-fix with an0011-compatible image.
The relation vocabulary lives only in `app/relation_kinds.py` (no DB CHECK; kinds
stay varchar(80)), served at `GET {BASE}/api/research/relation-kinds`. Agent
wiki rules (`app/wiki_rules.py`) render into llm.md and must appear verbatim in
the PAT SKILL.md (`config_tests/test_research_wiki.py`). `research_lint` is a
read-only operation (PAT READS). Contract:
`agent-worktree-comm/api-contracts/issue105-research-wiki-v1.1.md`.

`0013_post_comments` (#137, `db/research_0013_post_comments.sql`) adds two tables for
comments on saved post versions; see POSTS.md. One image serves 0011–0013, so the image is
deployed first and the migration follows ([infra/hosting/POST-COMMENTS.md](../infra/hosting/POST-COMMENTS.md)).
Agents get `research_commented_posts`, `research_post_comments`, `research_post_comment_reply`
and `research_post_comment_resolve`; the rules text is `app/comment_rules.py`, rendered into
llm.md and verbatim in the PAT SKILL.md. Audit rows hold the comment id and version only.

`0014_material_attachments` (#106, `db/research_0014_material_attachments.sql`) adds three tables for PDF attachments of
materials; the files live in a private Oracle Object Storage bucket ([infra/hosting/ATTACHMENTS.md](../infra/hosting/ATTACHMENTS.md)).
One image serves 0011–0014, and attachments are off without the revision or without a store. Agents get
`research_attachments`, `research_attachment_text_save` and `research_attachment_text`, and two binary routes outside the JSON
operations: `POST .../agent/v1/materials/{id}/attachments` and `GET .../agent/v1/attachments/{id}/file`. The rules text is
`app/attachment_rules.py`, rendered into llm.md and verbatim in the PAT SKILL.md. Audit rows hold the attachment id and version,
and the code of a failure; a download has one row, written when the transfer ended. Contract: `agent-worktree-comm/api-contracts/issue106-material-attachments-v1.md`.

## Activation and validation

`POST <basePath>/api/research/agent/v1/{operation}` takes the existing owner
operation JSON with a PAT Bearer. Cookies do not supply agent research authority;
human APIs keep cookie+CSRF checks. The router and its request-local SQL/lock budget
(`app/research_api_budget.py`) are registered by `app.research.register_research`.
`RESEARCH_AGENT_API_ENABLE=true` enables PAT issue/use (default false, and refused
unless the origin is HTTPS443); with it false the agent route is 404.

API mutations and strict safe receipts share one commit. Failed actions roll back
their savepoint before a fixed failure receipt; unknown commit is never success.
Current and retired research token syntax (`rpat1.`, `rturn1.`) is always redacted.

Back runs Docker pure unit tests only. Review owns PostgreSQL/API concurrency,
full regressions, TLS/network/secret isolation, e2e and recovery compatible
with the final migrated schema.

## Operating the PAT API

Carried over from the #97 production/dev procedures (`infra/hosting/m3/agent-research/`,
removed in #124; their record is #97 and PR #103). Runner-only parts (runner egress,
Traefik Service pin, kernel inode probe, dev HTTPS fixture) are gone with the runner.

- **Origin and flag.** `RESEARCH_AGENT_API_ENABLE=true` is refused at startup unless
  `AUTH_ORIGIN` is `https` on port 443 (`app/research.py`), so it is enabled only behind
  the #7 root HTTPS route, never on the plain-HTTP renderer. Disable = set it false
  and roll the API (the agent route answers 404; issued PATs, authors and audit stay).
- **Public route.** PAT clients use the public HTTPS origin only. The production route
  is the #7 root HTTPS IngressRoute (`infra/hosting/m3/https_prepare.py`): API to
  api8080, the `/api/internal` prefix excluded, encoded-character middleware. Never
  add a direct API8080 path, a TLS bypass (`-k`, temporary CA) or an origin change to
  make a check pass. The shared Traefik also serves other applications: before a
  route change, inventory every Host/path → middleware → Service on the shared
  entrypoints and stop on an unknown restriction or bypass.
- **Checks with no real credential.** In production use only no credential or fixed
  fake `rpat1.` strings: expect 401 for missing/malformed/unknown PATs on
  `POST /api/research/agent/v1/research_list`, 404 for `/api/internal/...`, and
  `GET /api/research/llm.md` 200. Wrong purpose/expired/revoked/foreign credentials are
  review's local Docker/DB gate, not a production test. Diagnose 401 as the credential
  boundary and 503 as API readiness/schema/DB; do not open another port to retry.
- **Rate limits.** Per PAT 60/min (persisted before the action, never refunded);
  anonymous public/agent attempts 120/IP/min and 600/process/min, XFF read only from
  `AUTH_TRUSTED_PROXY_CIDRS` peers (see External PATs below).
- **Image and schema.** Ordinary deploys and rollbacks are forward-only: deploy only an
  image compatible with the migrated research schema, never downgrade the schema and
  never delete provenance. An incident after 0012 that cannot be fixed forward goes to
  the reviewed backup-restore procedure in the #124 B5 runbook (`app.restore_research`
  into an isolated candidate, verified, then switched under approval); never restore a
  backup ad hoc over the live database. After an image switch or a restore, check with
  a synthetic browser session: owner read → human save (CAS) → readback shows a new
  `human` version with prior history intact.

## External PATs (B8/F5)

Cookie-only `/api/research/pats` supports issue/list and `DELETE /{id}` revoke.
Issue requires approval, exact Origin/CSRF and UUID Idempotency-Key, with owner
Account UPDATE serialization. Same normalized key/payload returns the existing
ID and token:null before the active10 cap. Only the first committed201 exposes
plaintext; the DB stores a purpose-separated hash. Default expiry30days,1–90,
immutable name1–80. Revoked rows/authors remain. Valid-cookie list/revoke survives
approval loss; new issue/use requires the feature flag. Browser logout does not
revoke independent PATs. Restore marks all imported PATs revoked, retaining rows,
version attribution, audit and content.

All PATs allow private reads and saves for currently approved editors/admins,
including existing DB scope=read rows. Commenters stay public-only, unapproved
accounts have no private access. Old scope rows are unchanged; new rows use the
existing write value. Management DTOs omit scope/effectiveScope/scopeLimitedByRole.
Issue fingerprints keep the historical hash format (default write) and recognize
either #97 scope fingerprint for identical name/expiry ACK-loss checks, ignoring
scope as authority. Private operations never trust caller
owner/author. PAT calls do not fabricate Conversation/F2 rows
or use runner RPC (the runner is gone since #124). Account SHARE→mutation advisory→Credential UPDATE locks and
fresh checks precede every action/replay. The separate bounded admission commit
persists per-PAT60/min quota and lastUsed before action; action failure cannot
refund quota. Sanitized audit and mutation commit atomically. Anonymous public/
agent attempts are limited120/IP/min and600/process/min (single-process scope),
using bounded XFF only from configured trusted peers. PAT syntax is masked even
when retired/unobserved and streamed across chunk boundaries; provider-retirement
flags remain unchanged.

Public `/api/research/llm.md` provides configured API addresses, bearer usage,
operation/schema discovery and CAS/mutation guidance without a DB/auth lookup.
Public distribution at `/api/research/client/{pat-client.py,SKILL.md,operations.json}`
provides the POSIX Python3 client and external skill from `backend/client/`.
External clients use the public HTTPS origin/platform CA and a private0700 parent/
0600 single-link owned file, with no token argv/env, proxy, TLS bypass, redirect or
retry.
Use existing public REST without PAT for public content; commenter PAT may also
read it under PAT quota. Full F5 DTO/response-loss and operation contract lives in
`agent-worktree-comm/api-contracts/issue104-research-cleanup-v1.md` (superseding the
affected fields in issue97-pat-r3-v1.md).
