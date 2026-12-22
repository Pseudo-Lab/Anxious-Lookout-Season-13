"""Posts are a distinct content layer; no changes to item kinds or relations."""
import uuid
from datetime import datetime
from sqlalchemy import Boolean, DateTime, Integer, String, text
from sqlalchemy.dialects.postgresql import ARRAY, JSONB, UUID
from sqlalchemy.orm import Mapped, mapped_column
from .models import Base


class Post(Base):
    __tablename__ = 'posts'
    __table_args__ = {'schema': 'research'}
    id: Mapped[uuid.UUID] = mapped_column(UUID, primary_key=True, server_default=text('gen_random_uuid()'))
    owner_id: Mapped[uuid.UUID | None] = mapped_column(UUID)
    legacy_import: Mapped[bool] = mapped_column(Boolean, server_default='false')
    slug: Mapped[str] = mapped_column(String(100))
    version: Mapped[int] = mapped_column(Integer, server_default='1')
    content_number: Mapped[int] = mapped_column(Integer, server_default='1')
    archived: Mapped[bool] = mapped_column(Boolean, server_default='false')
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=text('now()'))
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=text('now()'))


class PostVersion(Base):
    __tablename__ = 'post_versions'
    __table_args__ = {'schema': 'research'}
    id: Mapped[uuid.UUID] = mapped_column(UUID, primary_key=True, server_default=text('gen_random_uuid()'))
    post_id: Mapped[uuid.UUID] = mapped_column(UUID)
    number: Mapped[int] = mapped_column(Integer)
    payload: Mapped[dict] = mapped_column(JSONB)
    author_kind: Mapped[str] = mapped_column(String(16), server_default='human')
    author_conversation_id: Mapped[uuid.UUID | None] = mapped_column(UUID)
    author_credential_id: Mapped[uuid.UUID | None] = mapped_column(UUID)
    author_name: Mapped[str | None] = mapped_column(String(80))
    image_ids: Mapped[list[uuid.UUID]] = mapped_column(ARRAY(UUID), server_default=text("'{}'"))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=text('now()'))
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=text('now()'))


class PostDraft(Base):
    __tablename__ = 'post_drafts'
    __table_args__ = {'schema': 'research'}
    id: Mapped[uuid.UUID] = mapped_column(UUID, primary_key=True, server_default=text('gen_random_uuid()'))
    owner_id: Mapped[uuid.UUID] = mapped_column(UUID)
    post_id: Mapped[uuid.UUID | None] = mapped_column(UUID)
    revision: Mapped[int] = mapped_column(Integer, server_default='1')
    base_post_version: Mapped[int | None] = mapped_column(Integer)
    base_version_id: Mapped[uuid.UUID | None] = mapped_column(UUID)
    payload: Mapped[dict] = mapped_column(JSONB)
    image_ids: Mapped[list[uuid.UUID]] = mapped_column(ARRAY(UUID), server_default=text("'{}'"))
    state: Mapped[str] = mapped_column(String(16), server_default='active')
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=text('now()'))
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=text('now()'))


class PostProposal(Base):
    __tablename__ = 'post_proposals'
    __table_args__ = {'schema': 'research'}
    id: Mapped[uuid.UUID] = mapped_column(UUID, primary_key=True, server_default=text('gen_random_uuid()'))
    owner_id: Mapped[uuid.UUID] = mapped_column(UUID)
    post_id: Mapped[uuid.UUID | None] = mapped_column(UUID)
    version: Mapped[int] = mapped_column(Integer, server_default='1')
    base_post_version: Mapped[int | None] = mapped_column(Integer)
    base_version_id: Mapped[uuid.UUID | None] = mapped_column(UUID)
    base_draft_id: Mapped[uuid.UUID | None] = mapped_column(UUID)
    base_draft_revision: Mapped[int | None] = mapped_column(Integer)
    payload: Mapped[dict] = mapped_column(JSONB)
    image_ids: Mapped[list[uuid.UUID]] = mapped_column(ARRAY(UUID), server_default=text("'{}'"))
    status: Mapped[str] = mapped_column(String(16), server_default='pending')
    accepted_post_id: Mapped[uuid.UUID | None] = mapped_column(UUID)
    accepted_version_id: Mapped[uuid.UUID | None] = mapped_column(UUID)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=text('now()'))
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=text('now()'))


class PostPublication(Base):
    __tablename__ = 'post_publications'
    __table_args__ = {'schema': 'research'}
    id: Mapped[uuid.UUID] = mapped_column(UUID, primary_key=True, server_default=text('gen_random_uuid()'))
    post_id: Mapped[uuid.UUID] = mapped_column(UUID)
    version_id: Mapped[uuid.UUID] = mapped_column(UUID)
    snapshot: Mapped[dict] = mapped_column(JSONB)
    image_ids: Mapped[list[uuid.UUID]] = mapped_column(ARRAY(UUID), server_default=text("'{}'"))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=text('now()'))
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=text('now()'))


class PostPublicationHead(Base):
    __tablename__ = 'post_publication_heads'
    __table_args__ = {'schema': 'research'}
    post_id: Mapped[uuid.UUID] = mapped_column(UUID, primary_key=True)
    publication_id: Mapped[uuid.UUID | None] = mapped_column(UUID)


class PostImage(Base):
    __tablename__ = 'post_images'
    __table_args__ = {'schema': 'research'}
    id: Mapped[uuid.UUID] = mapped_column(UUID, primary_key=True, server_default=text('gen_random_uuid()'))
    owner_id: Mapped[uuid.UUID] = mapped_column(UUID)
    mime_type: Mapped[str] = mapped_column(String(32))
    size: Mapped[int] = mapped_column(Integer)
    width: Mapped[int] = mapped_column(Integer)
    height: Mapped[int] = mapped_column(Integer)
    sha256: Mapped[str] = mapped_column(String(64))
    deleted: Mapped[bool] = mapped_column(Boolean, server_default='false')
    purged: Mapped[bool] = mapped_column(Boolean, server_default='false')
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=text('now()'))
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=text('now()'))


class PostComment(Base):
    """#137: a comment on part of a saved version. Never part of a post, draft or publication payload."""
    __tablename__ = 'post_comments'
    __table_args__ = {'schema': 'research'}
    id: Mapped[uuid.UUID] = mapped_column(UUID, primary_key=True, server_default=text('gen_random_uuid()'))
    owner_id: Mapped[uuid.UUID] = mapped_column(UUID)
    post_id: Mapped[uuid.UUID] = mapped_column(UUID)
    version_id: Mapped[uuid.UUID] = mapped_column(UUID)
    version: Mapped[int] = mapped_column(Integer, server_default='1')
    anchor: Mapped[dict] = mapped_column(JSONB)
    body: Mapped[str] = mapped_column(String(2000))
    resolved_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    resolved_kind: Mapped[str | None] = mapped_column(String(16))
    resolved_credential_id: Mapped[uuid.UUID | None] = mapped_column(UUID)
    resolved_version_id: Mapped[uuid.UUID | None] = mapped_column(UUID)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=text('now()'))
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=text('now()'))


class PostCommentReply(Base):
    __tablename__ = 'post_comment_replies'
    __table_args__ = {'schema': 'research'}
    id: Mapped[uuid.UUID] = mapped_column(UUID, primary_key=True, server_default=text('gen_random_uuid()'))
    comment_id: Mapped[uuid.UUID] = mapped_column(UUID)
    author_kind: Mapped[str] = mapped_column(String(16))
    author_credential_id: Mapped[uuid.UUID | None] = mapped_column(UUID)
    body: Mapped[str] = mapped_column(String(2000))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=text('now()'))
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=text('now()'))
