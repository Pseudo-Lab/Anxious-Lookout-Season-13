"""Agent post-save inputs shared by the PAT path (#124: split from the removed post_proposals).

Class names are part of the published operation schema (model_json_schema titles); keep them.
"""
from typing import Annotated, Literal, Union
from pydantic import Discriminator, Field, SkipValidation, Tag, model_validator
from . import posts
from .post_block_contract import Document
from .research import Input


class DraftPair(Input):
    draftId: str | None = None
    expectedDraftRevision: int | None = Field(default=None, ge=1)

    @model_validator(mode='after')
    def pair(self):
        if (self.draftId is None) != (self.expectedDraftRevision is None):
            raise ValueError('Draft identity and revision must be paired')
        return self


class MarkdownInput(Input):
    format: Literal['markdown']
    text: str = Field(max_length=200000)
    allowFormatLoss: bool = Field(default=False, description=(
        'Existing posts whose formatting Markdown cannot keep are rejected with formatting_would_be_lost '
        'unless this is true. Prefer post-block-patch for formatted posts.'))

    @model_validator(mode='before')
    @classmethod
    def safe_text_boundary(cls, value):
        from .post_blocks import invalid
        raw = value.get('text') if isinstance(value,dict) else None
        if not isinstance(raw,str): invalid(('contentInput','text'),'unsupported_content')
        try: size=len(raw.encode('utf-8'))
        except UnicodeError: invalid(('contentInput','text'),'unsupported_content')
        if size>1048576: invalid(('contentInput','text'),'payload_too_large',413)
        if len(raw)>200000: invalid(('contentInput','text'),'content_limit_exceeded')
        if '\x00' in raw: invalid(('contentInput','text'),'unsupported_content')
        return value


class BlocksInput(Input):
    """Whole post-blocks document, validated like a human editor save."""
    format: Literal['post-blocks']
    # canonicalize (below) is the only validation; Document supplies the published schema.
    document: SkipValidation[Document]

    @model_validator(mode='before')
    @classmethod
    def canonical(cls, value):
        from .post_blocks import canonicalize
        if isinstance(value, dict):
            # Missing or malformed documents fail here with argument paths, never as
            # path-less model errors. Strict re-validation would reject canonical lists as tuples.
            value = {**value, 'document': canonicalize(value.get('document'), ('contentInput', 'document'))}
        return value

    def content(self):
        return self.document


class PatchOperation(Input):
    op: Literal['replace', 'insert', 'remove']
    id: str | None = Field(default=None, description='replace/remove: target node id at any depth.')
    afterId: str | None = Field(default=None, description='insert: exactly one of afterId/beforeId, a sibling id.')
    beforeId: str | None = None
    block: dict | None = Field(default=None, description=(
        'replace/insert: a node fitting the target container (Paragraph, Heading, ListBlock, ListItem, Row, Cell, '
        'Column, ... in $defs). The whole result is validated after all operations.'))


class PatchInput(Input):
    """Id-addressed edits of the post's head version; untouched nodes keep formatting and ids."""
    format: Literal['post-block-patch']
    operations: list[PatchOperation] = Field(min_length=1, max_length=200)

    @model_validator(mode='before')
    @classmethod
    def shapes(cls, value):
        from .post_block_patch import check
        if isinstance(value, dict): check(value.get('operations'))
        return value

    def raw(self):
        return [operation.model_dump(exclude_none=True) for operation in self.operations]


FORMATS = {'markdown', 'post-blocks', 'post-block-patch'}


def content_format(value):
    found = value.get('format') if isinstance(value, dict) else getattr(value, 'format', None)
    return found if isinstance(found, str) else None


class Propose(posts.PostMetadata, DraftPair):
    # Callable discriminator: Input's field-wide before validator rules out discriminator='format'.
    contentInput: Annotated[Union[Annotated[MarkdownInput, Tag('markdown')], Annotated[BlocksInput, Tag('post-blocks')],
                                  Annotated[PatchInput, Tag('post-block-patch')]], Discriminator(content_format)]
    mutationId: str
    postId: str | None = None
    expectedVersion: int | None = Field(default=None, ge=1)

    @model_validator(mode='before')
    @classmethod
    def check_content_input(cls, value):
        from .post_blocks import invalid
        if isinstance(value, dict):
            content = value.get('contentInput')
            if not isinstance(content, dict): invalid(('contentInput',), 'validation_error')
            # Arrays/objects are unhashable: check the type before set membership (review 7e44e7a blocker).
            if not isinstance(content.get('format'), str) or content['format'] not in FORMATS:
                invalid(('contentInput', 'format'), 'validation_error')
            if content['format'] == 'post-block-patch' and value.get('postId') is None:
                invalid(('contentInput', 'format'), 'validation_error')
        return value

    @model_validator(mode='after')
    def post_pair(self):
        if (self.postId is None) != (self.expectedVersion is None):
            raise ValueError('Post identity and version must be paired')
        return self



class DraftLookup(Input):
    postId: str | None = None
    draftId: str | None = None

    @model_validator(mode='after')
    def one(self):
        if (self.postId is None) == (self.draftId is None):
            raise ValueError('Provide exactly one draftId or postId')
        return self


def read_draft(store, body):
    posts.ready(store)
    if body.postId:
        post = posts.owned(store, body.postId)
        row = posts.current_draft(store, post.id)
    else:
        row = posts.draft(store, body.draftId)
    return {'draft': posts.draft_value(row) if row else None}
