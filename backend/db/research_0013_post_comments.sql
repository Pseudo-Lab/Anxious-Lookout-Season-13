-- #137 comments on part of a saved post version. Additive and forward-only: no existing table or row changes.
-- anchor: the selected position and text of version_id, checked by app/post_comment_anchors.py when written.
-- Agent (PAT) replies and resolutions keep the credential id as provenance without a foreign key, like post_versions.
SET LOCAL lock_timeout = '10s';
CREATE TABLE research.post_comments (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 owner_id uuid NOT NULL,
 post_id uuid NOT NULL,
 version_id uuid NOT NULL,
 version integer NOT NULL DEFAULT 1,
 anchor jsonb NOT NULL,
 body varchar(2000) NOT NULL,
 resolved_at timestamptz,
 resolved_kind varchar(16),
 resolved_credential_id uuid,
 resolved_version_id uuid,
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY(post_id,owner_id) REFERENCES research.posts(id,owner_id),
 FOREIGN KEY(version_id,post_id) REFERENCES research.post_versions(id,post_id),
 FOREIGN KEY(resolved_version_id,post_id) REFERENCES research.post_versions(id,post_id),
 CONSTRAINT post_comments_version_check CHECK (version > 0),
 CONSTRAINT post_comments_anchor_check CHECK (jsonb_typeof(anchor) = 'object'),
 CONSTRAINT post_comments_body_check CHECK (length(btrim(body)) > 0),
 CONSTRAINT post_comments_resolved_check CHECK (
   (resolved_at IS NULL AND resolved_kind IS NULL AND resolved_credential_id IS NULL AND resolved_version_id IS NULL)
   OR (resolved_at IS NOT NULL AND resolved_kind IS NOT NULL AND (resolved_kind = 'human' OR resolved_kind = 'pat')
       AND ((resolved_kind = 'pat') = (resolved_credential_id IS NOT NULL)))
 )
);
CREATE INDEX research_post_comment_listing ON research.post_comments(post_id,created_at,id);
CREATE INDEX research_post_comment_open ON research.post_comments(owner_id,post_id) WHERE resolved_at IS NULL;
CREATE TABLE research.post_comment_replies (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 comment_id uuid NOT NULL REFERENCES research.post_comments(id),
 author_kind varchar(16) NOT NULL,
 author_credential_id uuid,
 body varchar(2000) NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now(),
 CONSTRAINT post_comment_replies_body_check CHECK (length(btrim(body)) > 0),
 CONSTRAINT post_comment_replies_author_check CHECK (
   (author_kind = 'human' OR author_kind = 'pat')
   AND ((author_kind = 'pat') = (author_credential_id IS NOT NULL))
 )
);
CREATE INDEX research_post_comment_reply_listing ON research.post_comment_replies(comment_id,created_at,id);
REVOKE ALL ON research.post_comments,research.post_comment_replies FROM PUBLIC;
GRANT SELECT,INSERT,UPDATE,DELETE ON research.post_comments,research.post_comment_replies TO anxious_api;
