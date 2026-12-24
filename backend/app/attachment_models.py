"""Attachments of a material (#106): finished files, the object ledger behind them, and registered page texts."""
import uuid
from datetime import datetime

from sqlalchemy import DateTime, Integer, String, Text, text
from sqlalchemy.dialects.postgresql import UUID
from sqlalchemy.orm import Mapped, mapped_column

from .models import Base


class AttachmentObject(Base):
    """Every object that may exist in the store. `reserved` rows are uploads without a known result."""
    __tablename__ = 'attachment_objects'
    __table_args__ = {'schema': 'research'}
    id: Mapped[uuid.UUID] = mapped_column(UUID, primary_key=True)
    owner_id: Mapped[uuid.UUID] = mapped_column(UUID)
    size: Mapped[int] = mapped_column(Integer)
    state: Mapped[str] = mapped_column(String(16), server_default='reserved')
    request_key: Mapped[uuid.UUID | None] = mapped_column(UUID)
    request_hash: Mapped[str | None] = mapped_column(String(64))
    attempt: Mapped[int] = mapped_column(Integer, server_default='1')
    busy_until: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    attempted_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=text('now()'))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=text('now()'))


class Attachment(Base):
    """One file of a material. Name, source and content never change; a deleted one stays as a tombstone."""
    __tablename__ = 'attachments'
    __table_args__ = {'schema': 'research'}
    id: Mapped[uuid.UUID] = mapped_column(UUID, primary_key=True)
    owner_id: Mapped[uuid.UUID] = mapped_column(UUID)
    material_id: Mapped[uuid.UUID] = mapped_column(UUID)
    material_kind: Mapped[str] = mapped_column(String(16), server_default='material')
    file_name: Mapped[str] = mapped_column(String(200))
    version: Mapped[int] = mapped_column(Integer)
    size: Mapped[int] = mapped_column(Integer)
    sha256: Mapped[str] = mapped_column(String(64))
    source: Mapped[str | None] = mapped_column(String(4096))
    author_kind: Mapped[str] = mapped_column(String(16))
    author_credential_id: Mapped[uuid.UUID | None] = mapped_column(UUID)
    author_name: Mapped[str | None] = mapped_column(String(80))
    page_count: Mapped[int | None] = mapped_column(Integer)
    text_pages: Mapped[int] = mapped_column(Integer, server_default='0')
    text_characters: Mapped[int] = mapped_column(Integer, server_default='0')
    text_bytes: Mapped[int] = mapped_column(Integer, server_default='0')
    deleted_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=text('now()'))


class AttachmentPage(Base):
    __tablename__ = 'attachment_pages'
    __table_args__ = {'schema': 'research'}
    attachment_id: Mapped[uuid.UUID] = mapped_column(UUID, primary_key=True)
    page: Mapped[int] = mapped_column(Integer, primary_key=True)
    text: Mapped[str] = mapped_column(Text)
