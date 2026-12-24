"""Post comment rules for agents (#137, #139): one text for llm.md and the PAT SKILL.md.

config_tests/test_issue137_comments.py requires SKILL.md to contain RULES verbatim.
"""
RULES = """## Post comments

The owner selects part of a saved post and comments on it. Agents read comments,
reply and resolve; they cannot start, edit, delete or reopen them.

A comment belongs to the post version it was made on and stays there, open or
resolved. A new version starts without comments.

1. `research_commented_posts` lists the posts with open comments on any version.
   `openComments` counts the latest version only; `openVersions` lists each version
   (`number`) that has open ones. For one post, `research_post_comments`
   `{"postId":ID}` returns the open comments of the latest version. When the user
   names a version ("the comments on v1"), add `"versionNumber":1`. Comments that
   were already on an older version when you started: tell the user which versions
   have them, and handle them only when asked.
   The result also has `post` (the metadata and `version` that research_post_save
   needs) and `blocks` (the latest block of every id in `position.blockIds`).
   These and `position` are about the latest version also when you read an older one.
2. `position` says where the selected text is on the latest version:
   - `same`: `anchor.quote` is still there, from `start` to `end` (a block id and
     an offset in Unicode code points of that block's text; end is exclusive).
   - `changed`: the text around the comment changed and its place is not certain.
     Only the blocks in `blockIds` remain. The same words there may be another place.
   - `missing`: those blocks are gone and the place is not certain.
3. Fix `same` comments with one `post-block-patch`: replace a `blockIds` id with
   an edited copy of `blocks[id]`, keeping its id, marks and other text. Send
   `post.version` as expectedVersion and pass the metadata in `post` unchanged.
4. For `changed` or `missing`, never guess the place. Read the version the comment
   was made on (research_version_get with `anchor.versionId`) and compare. Edit
   only if the target is then clear; otherwise reply with a question and leave
   the comment open.
5. After the save, call `research_post_comment_resolve` with the comment's own
   `version` as expectedVersion, `versionId` = the saved version, and an optional
   `reply` saying what changed. Use `research_post_comment_reply` to answer
   without resolving. Resolve only what you actually handled.
6. Finish the comments you started with. Your own save makes a new version, so those
   you have not handled yet are now on an older one; they are still your task. Read
   them again with `versionNumber` = the `anchorVersion.number` of your first read
   (without it you get the new version's comments, usually none), then fix them on
   the new latest version, reply and resolve as above.

A 409 with `details.reason` `comment_version` means the owner changed the comment
after you read it: read `details.current` before deciding again. `comment_state`
means it is already resolved. An identical retry of a reply or resolution returns
the comment as it is now. Comments of an archived post are read-only."""


def rules():
    return RULES
