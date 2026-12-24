-- #106 PDF attachments of materials. Additive and forward-only: no existing table or row changes.
-- attachment_objects is the ledger of every object that may exist in the object store, committed before its upload
-- starts and removed only after the object is gone. Its sizes are the service-wide total. The id is the object name.
-- attachments holds finished uploads only. A deleted one stays as a tombstone, so its version number is never reused.
-- attachment_pages holds the page texts an agent registered. They go away with the attachment.
SET LOCAL lock_timeout = '10s';
CREATE TABLE research.attachment_objects (
 id uuid PRIMARY KEY,
 owner_id uuid NOT NULL REFERENCES auth.accounts(id),
 size integer NOT NULL,
 state varchar(16) NOT NULL DEFAULT 'reserved',
 request_key uuid,
 request_hash varchar(64),
 attempt integer NOT NULL DEFAULT 1,
 busy_until timestamptz,
 attempted_at timestamptz NOT NULL DEFAULT now(),
 created_at timestamptz NOT NULL DEFAULT now(),
 CONSTRAINT attachment_objects_size_check CHECK (size > 0),
 CONSTRAINT attachment_objects_attempt_check CHECK (attempt > 0),
 CONSTRAINT attachment_objects_state_check CHECK (state = 'reserved' OR state = 'stored' OR state = 'deleting'),
 CONSTRAINT attachment_objects_request_check CHECK (
   ((state = 'reserved') = (request_key IS NOT NULL)) AND ((state = 'reserved') = (request_hash IS NOT NULL)))
);
CREATE UNIQUE INDEX research_attachment_object_request ON research.attachment_objects(owner_id,request_key) WHERE request_key IS NOT NULL;
CREATE INDEX research_attachment_object_pending ON research.attachment_objects(attempted_at) WHERE state <> 'stored';
CREATE TABLE research.attachments (
 id uuid PRIMARY KEY,
 owner_id uuid NOT NULL,
 material_id uuid NOT NULL,
 material_kind varchar(16) NOT NULL DEFAULT 'material',
 file_name varchar(200) NOT NULL,
 version integer NOT NULL,
 size integer NOT NULL,
 sha256 varchar(64) NOT NULL,
 source varchar(4096),
 author_kind varchar(16) NOT NULL,
 author_credential_id uuid,
 author_name varchar(80),
 page_count integer,
 text_pages integer NOT NULL DEFAULT 0,
 text_characters integer NOT NULL DEFAULT 0,
 text_bytes integer NOT NULL DEFAULT 0,
 deleted_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY(material_id,owner_id,material_kind) REFERENCES research.items(id,owner_id,kind),
 CONSTRAINT attachments_material_check CHECK (material_kind = 'material'),
 CONSTRAINT attachments_version_check CHECK (version > 0),
 CONSTRAINT attachments_size_check CHECK (size > 0),
 CONSTRAINT attachments_sha256_check CHECK (sha256 ~ '^[0-9a-f]{64}$'),
 CONSTRAINT attachments_author_check CHECK (
   (author_kind = 'human' OR author_kind = 'pat')
   AND ((author_kind = 'pat') = (author_credential_id IS NOT NULL))
   AND ((author_kind = 'pat') = (author_name IS NOT NULL))),
 CONSTRAINT attachments_pages_check CHECK (page_count IS NULL OR (page_count >= 1 AND page_count <= 5000)),
 CONSTRAINT attachments_text_check CHECK (
   text_pages >= 0 AND text_characters >= 0 AND text_bytes >= 0
   AND (deleted_at IS NULL OR (text_pages = 0 AND text_characters = 0 AND text_bytes = 0)))
);
CREATE UNIQUE INDEX research_attachment_version ON research.attachments(material_id,file_name,version);
CREATE UNIQUE INDEX research_attachment_content ON research.attachments(material_id,sha256) WHERE deleted_at IS NULL;
CREATE INDEX research_attachment_listing ON research.attachments(owner_id,created_at,id) WHERE deleted_at IS NULL;
CREATE TABLE research.attachment_pages (
 attachment_id uuid NOT NULL REFERENCES research.attachments(id),
 page integer NOT NULL,
 text text NOT NULL,
 PRIMARY KEY(attachment_id,page),
 CONSTRAINT attachment_pages_page_check CHECK (page >= 1 AND page <= 5000),
 CONSTRAINT attachment_pages_text_check CHECK (length(text) <= 50000)
);
REVOKE ALL ON research.attachment_objects,research.attachments,research.attachment_pages FROM PUBLIC;
GRANT SELECT,INSERT,UPDATE,DELETE ON research.attachment_objects,research.attachment_pages TO anxious_api;
GRANT SELECT,INSERT,UPDATE ON research.attachments TO anxious_api;
