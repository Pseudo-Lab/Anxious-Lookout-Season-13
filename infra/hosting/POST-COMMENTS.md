# #137 post comments: production order (research revision `0013_post_comments`)

0013 only adds `research.post_comments` and `research.post_comment_replies` with their grants. It changes no existing table or row, needs no downtime and is forward-only. Like every procedure here, PM/the operator runs it after the user decides; the scripts only emit.

**Order: backup → images → checks → migration → checks.** The images go first:

| Image | Serves research revision |
|---|---|
| before #137 | `0011`, `0012`. **Not ready on `0013`** |
| #137 | `0011`, `0012`, `0013`. Before 0013 only the comment API answers 503 |
| #106 | also `0014`; its order is in [ATTACHMENTS.md](ATTACHMENTS.md) |

Use an image with #139 (comments per version) or later, so comments open with that behavior from the start.

`$K` is `k3s kubectl -n m2-hosting`; `$W` is a private 0700 directory of this run.

1. **Read only:** the marker (`SELECT version_num FROM research.alembic_version`) is `0012_remove_chatbot`. Anything else stops the run. Record the current api and web image references.
2. **Backup:** `bash infra/hosting/db-backup.sh k3s $W/db.dump`. Check it with its checksum file.
3. **Images:** `IMAGE=<new ref> bash infra/hosting/render-image-patch.sh api` (then `web`), applied as in RELEASE-ROUNDTRIP.md. Wait for each rollout.
4. **Checks at 0012:** `/api/health` 200, `/api/version` = the release, an existing post opens and saves. Comments are 503 for now; the post page must still work.
   - A failure here: put the recorded images back. Nothing else has changed.
5. **Migration:** `REVISION=0013_post_comments API_IMAGE=<new api ref> bash infra/hosting/render-migration.sh | $K apply -f -`. Wait for Job `research-alembic-0013` to complete.
   - It is one transaction with `lock_timeout` 10 s (creating the foreign keys briefly blocks writes to posts). A failed Job changed nothing: read its log, delete the Job, and run it again after the cause is clear.
6. **Checks at 0013:** the marker is `0013_post_comments`, `/api/health` 200, and on a post of your own: add a comment, reload, delete it.

**After 0013 the pre-#137 images cannot serve the database.** Fix problems with a new 0013-compatible image; never downgrade the schema or drop the tables. A database restore follows `app.restore_research` into an isolated candidate; it reapplies the 0013 grants and keeps comments.

Users of `pat-client.py` must download it again to use the comment operations. An older copy refuses the new names and keeps working for everything else.
