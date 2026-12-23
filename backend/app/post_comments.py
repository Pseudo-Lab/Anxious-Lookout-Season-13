"""Comments on part of a saved post version (#137): owner-only, never part of a post or a publication.

People start, edit, delete, resolve and reopen comments; agents (PAT) read, reply and resolve. No
write here touches the post row, its versions or drafts, so saves and publishing never conflict with
comments. A comment belongs to the version it was made on and never moves to a later one (#139): people
get every version's comments in one list, agents read one version at a time. Idempotency records hold
only the comment's id (reference/replay): deleting a comment removes its text from the database, and an
identical retry returns the comment as it is now.
"""
from datetime import datetime, timezone
from typing import Literal
from uuid import UUID

from fastapi import Request
from pydantic import Field
from sqlalchemy import and_, delete, func, literal_column, select
from sqlalchemy.dialects.postgresql import JSONB, aggregate_order_by
from sqlalchemy.orm import aliased

from . import posts
from .post_comment_anchors import build, locator, quote_of, refuse
from .post_models import Post, PostComment, PostCommentReply, PostVersion
from .research import Expected, Input, encode_cursor, fail, page_query, parse_id, stamp
from .writing import conflict

# TEXT_LIMIT keeps the largest possible read of one post's comments, with the blocks a patch needs, under the
# 8,000,000 bytes pat-client.py accepts (config_tests/test_issue137_comments.py builds that read).
BODY_LIMIT, COMMENT_LIMIT, REPLY_LIMIT, TEXT_LIMIT = 2000, 200, 50, 500_000


class Point(Input):
    blockId: str = Field(max_length=36)
    offset: int = Field(ge=0)


class CommentText(Input):
    body: str


class CreateComment(CommentText):
    versionId: str
    start: Point
    end: Point
    quote: str


class ChangeComment(CommentText, Expected):
    pass


class CommentedPosts(Input):
    limit: int = Field(default=30, ge=1, le=100)
    cursor: str | None = None


class ReadComments(Input):
    postId: str
    versionNumber: int | None = Field(default=None, ge=1, le=2147483647, description=(
        'Read the comments made on this post version (1 for v1). Default: the latest version. Not post.version.'))
    state: Literal['open', 'all'] = 'open'


class ReplyComment(CommentText):
    mutationId: str
    commentId: str


class ResolveComment(Expected):
    mutationId: str
    commentId: str
    versionId: str | None = Field(default=None, description='The post version that applied this comment.')
    reply: str | None = Field(default=None, description='Optional reply saved together with the resolution.')


def ready(store):
    from .research_schema_contract import since
    if not since(posts.ready(store), '0013_post_comments'):
        fail('not_ready', 'Comments schema is not ready', 503)


def limited(reason, message, limit):
    refuse(reason, message, 'content_limit_exceeded', limit=limit)


def clean(body):
    body = body.strip()
    if not body: refuse('body_blank', 'Write a comment first')
    if len(body) > BODY_LIMIT: limited('body_too_long', 'The comment is too long', BODY_LIMIT)
    return body


def by(kind):
    """The public author label: no credential id or token name (#137 F5)."""
    return 'agent' if kind == 'pat' else 'human'


def replies_of(store, identities):
    result = {identity: [] for identity in identities}
    if identities:
        for row in store.db.scalars(select(PostCommentReply).where(PostCommentReply.comment_id.in_(identities))
                                    .order_by(PostCommentReply.created_at, PostCommentReply.id)):
            result[row.comment_id].append(row)
    return result


def numbers_of(store, identities):
    if not identities: return {}
    return dict(store.db.execute(select(PostVersion.id, PostVersion.number).where(PostVersion.id.in_(identities))).all())


def values(store, post, rows, head=None):
    head = head or posts.head(store, post)
    replies = replies_of(store, [row.id for row in rows])
    wanted = {row.version_id for row in rows} | {row.resolved_version_id for row in rows if row.resolved_version_id}
    numbers = numbers_of(store, wanted)
    locate = locator(head.payload['content'])
    return [{
        'id': str(row.id), 'postId': str(row.post_id), 'version': row.version,
        'state': 'resolved' if row.resolved_at else 'open', 'body': row.body,
        'createdAt': stamp(row.created_at), 'updatedAt': stamp(row.updated_at),
        'anchor': {'versionId': str(row.version_id), 'versionNumber': numbers[row.version_id],
                   'start': row.anchor['start'], 'end': row.anchor['end'], 'quote': quote_of(row.anchor)},
        'position': {'versionId': str(head.id), 'versionNumber': head.number, **locate(row.anchor)},
        'resolved': {'at': stamp(row.resolved_at), 'by': by(row.resolved_kind),
                     'versionId': str(row.resolved_version_id) if row.resolved_version_id else None,
                     'versionNumber': numbers.get(row.resolved_version_id)} if row.resolved_at else None,
        'replies': [{'id': str(reply.id), 'author': by(reply.author_kind), 'body': reply.body,
                     'createdAt': stamp(reply.created_at), 'updatedAt': stamp(reply.updated_at)} for reply in replies[row.id]],
    } for row in rows]


def comment_rows(store, post):
    return store.db.scalars(select(PostComment).where(PostComment.post_id == post.id, PostComment.owner_id == store.owner)
                            .order_by(PostComment.created_at, PostComment.id)).all()


def comment_value(store, row):
    return values(store, posts.owned(store, row.post_id), [row])[0]


def owned_comment(store, identity, post_id=None):
    query = select(PostComment).where(PostComment.id == parse_id(identity), PostComment.owner_id == store.owner)
    if post_id is not None: query = query.where(PostComment.post_id == parse_id(post_id))
    row = store.db.scalar(query)
    if row is None: fail('not_found', 'Not found', 404)
    return row


def writable(store, identity, post_id=None, expected=None):
    """The comment of an active post, under the owner's graph lock (which serializes all comment writes)."""
    row = owned_comment(store, identity, post_id)
    posts.owned(store, row.post_id, active=True)
    if expected is not None and row.version != expected: changed(store, row, 'comment_version')
    return row


def changed(store, row, reason):
    fail('conflict', 'The comment changed; reload before retrying', 409, {'reason': reason, 'current': comment_value(store, row)})


def check_text(store, post_id, added):
    """Bound what one read of a post's comments returns."""
    rows = store.db.execute(select(PostComment.body, PostComment.anchor).where(PostComment.post_id == post_id)).all()
    total = sum(len(body) + len(quote_of(anchor)) for body, anchor in rows)
    total += store.db.scalar(select(func.coalesce(func.sum(func.length(PostCommentReply.body)), 0))
                             .join(PostComment, PostComment.id == PostCommentReply.comment_id).where(PostComment.post_id == post_id))
    if total + added > TEXT_LIMIT: limited('text_limit', 'This post has too much comment text', TEXT_LIMIT)


def touch(store, row):
    row.version += 1
    row.updated_at = datetime.now(timezone.utc)
    store.db.flush()
    return comment_value(store, row)


def create(store, post_id, body):
    ready(store); store.graph_lock()
    text = clean(body.body)
    post = posts.owned(store, post_id, active=True)
    version = store.db.scalar(select(PostVersion).where(PostVersion.id == parse_id(body.versionId), PostVersion.post_id == post.id))
    if version is None: fail('not_found', 'Not found', 404)
    anchor = build(version.payload['content'], body.start.model_dump(), body.end.model_dump(), body.quote)
    if store.db.scalar(select(func.count()).select_from(PostComment).where(PostComment.post_id == post.id)) >= COMMENT_LIMIT:
        limited('comment_limit', 'This post has too many comments', COMMENT_LIMIT)
    check_text(store, post.id, len(text) + len(body.quote))
    now = datetime.now(timezone.utc)
    row = PostComment(owner_id=store.owner, post_id=post.id, version_id=version.id, version=1, anchor=anchor, body=text,
                      created_at=now, updated_at=now)
    store.db.add(row); store.db.flush()
    return comment_value(store, row)


def edit(store, post_id, identity, body):
    ready(store); store.graph_lock()
    text = clean(body.body)
    row = writable(store, identity, post_id, body.expectedVersion)
    check_text(store, row.post_id, len(text) - len(row.body))
    row.body = text
    return touch(store, row)


def remove(store, post_id, identity, body):
    ready(store); store.graph_lock()
    row = writable(store, identity, post_id, body.expectedVersion)
    store.db.execute(delete(PostCommentReply).where(PostCommentReply.comment_id == row.id))
    store.db.execute(delete(PostComment).where(PostComment.id == row.id))
    return {'id': str(parse_id(identity)), 'deleted': True}


def add_reply(store, row, text):
    if store.db.scalar(select(func.count()).select_from(PostCommentReply).where(PostCommentReply.comment_id == row.id)) >= REPLY_LIMIT:
        limited('reply_limit', 'This comment has too many replies', REPLY_LIMIT)
    check_text(store, row.post_id, len(text))
    now = datetime.now(timezone.utc)
    columns = store.author.columns()
    store.db.add(PostCommentReply(comment_id=row.id, author_kind=columns['author_kind'], body=text,
                                  author_credential_id=columns['author_credential_id'], created_at=now, updated_at=now))


def reply(store, identity, body, post_id=None):
    ready(store); store.graph_lock()
    text = clean(body.body)
    row = writable(store, identity, post_id)
    add_reply(store, row, text)
    return touch(store, row)


def change_reply(store, post_id, identity, reply_id, body, discard=False):
    ready(store); store.graph_lock()
    text = None if discard else clean(body.body)
    row = writable(store, identity, post_id, body.expectedVersion)
    found = store.db.scalar(select(PostCommentReply).where(PostCommentReply.id == parse_id(reply_id), PostCommentReply.comment_id == row.id))
    if found is None: fail('not_found', 'Not found', 404)
    if discard:
        store.db.execute(delete(PostCommentReply).where(PostCommentReply.id == found.id))
    else:
        if found.author_kind != 'human': refuse('agent_reply_not_editable', 'An agent reply can only be deleted')
        check_text(store, row.post_id, len(text) - len(found.body))
        found.body, found.updated_at = text, datetime.now(timezone.utc)
    return touch(store, row)


def resolve(store, identity, body, post_id=None):
    ready(store); store.graph_lock()
    text = getattr(body, 'reply', None)
    text = clean(text) if text is not None else None
    row = writable(store, identity, post_id, body.expectedVersion)
    if row.resolved_at: changed(store, row, 'comment_state')
    version_id = getattr(body, 'versionId', None)
    if version_id is not None:
        version_id = store.db.scalar(select(PostVersion.id).where(PostVersion.id == parse_id(version_id), PostVersion.post_id == row.post_id))
        if version_id is None: fail('not_found', 'Not found', 404)
    if text is not None: add_reply(store, row, text)
    columns = store.author.columns()
    row.resolved_at, row.resolved_version_id = datetime.now(timezone.utc), version_id
    row.resolved_kind, row.resolved_credential_id = columns['author_kind'], columns['author_credential_id']
    return touch(store, row)


def reopen(store, post_id, identity, body):
    ready(store); store.graph_lock()
    row = writable(store, identity, post_id, body.expectedVersion)
    if not row.resolved_at: changed(store, row, 'comment_state')
    row.resolved_at = row.resolved_kind = row.resolved_credential_id = row.resolved_version_id = None
    return touch(store, row)


def listing(store, post_id):
    ready(store)
    store.graph_lock()  # one point in time, see read_comments
    post = posts.owned(store, post_id)
    head = posts.head(store, post)
    return {'latestVersion': {'id': str(head.id), 'number': head.number}, 'items': values(store, post, comment_rows(store, post), head)}


# Idempotency without comment text ---------------------------------------------

def reference(result):
    """What research.idempotency keeps of a comment write: never a body, reply or quote."""
    return dict(result) if result.get('deleted') else {'commentId': result['id']}


def replay(store, stored):
    """An identical retry runs nothing: it returns the comment as it is now, or 404 once deleted."""
    return stored if stored.get('deleted') else comment_value(store, owned_comment(store, stored['commentId']))


# Agent (PAT) operations --------------------------------------------------------

def commented_posts(store, body):
    """One statement: page, counts and head come from one snapshot, and no post body is loaded.

    A post stays listed while any version has an open comment: saving again leaves them on the older version."""
    ready(store)
    counted = (select(PostComment.post_id, PostComment.version_id, func.count().label('total'), func.max(PostComment.updated_at).label('latest'))
               .where(PostComment.owner_id == store.owner, PostComment.resolved_at.is_(None))
               .group_by(PostComment.post_id, PostComment.version_id).subquery())
    made_on = aliased(PostVersion)
    entry = func.jsonb_build_object(literal_column("'id'"), made_on.id, literal_column("'number'"), made_on.number,
                                    literal_column("'openComments'"), counted.c.total)
    opened = (select(counted.c.post_id, func.max(counted.c.latest).label('latest'),
                     func.jsonb_agg(aggregate_order_by(entry, made_on.number.desc()), type_=JSONB).label('versions'))
              .select_from(counted).join(made_on, made_on.id == counted.c.version_id).group_by(counted.c.post_id).subquery())
    query = (select(Post.id, Post.updated_at, Post.version, PostVersion.id.label('head'), PostVersion.number,
                    PostVersion.payload['title'].astext.label('title'), opened.c.versions, opened.c.latest)
             .select_from(Post).join(opened, opened.c.post_id == Post.id)
             .join(PostVersion, and_(PostVersion.post_id == Post.id, PostVersion.number == Post.content_number))
             .where(Post.owner_id == store.owner, Post.archived.is_(False)))
    rows = store.db.execute(page_query(query, Post, body.limit, body.cursor)).all()
    return {'items': [{'id': str(row.id), 'title': row.title, 'version': row.version,
                       'latestVersion': {'id': str(row.head), 'number': row.number},
                       'openComments': sum(entry['openComments'] for entry in row.versions if entry['number'] == row.number),
                       'openVersions': row.versions, 'lastCommentAt': stamp(row.latest)} for row in rows[:body.limit]],
            'nextCursor': encode_cursor(rows[body.limit - 1]) if len(rows) > body.limit else None}


def read_comments(store, body):
    """The comments made on one version, with what a patch save of the latest version needs: the post's
    metadata, each comment's place there and the blocks at those places.

    Every save and every comment write takes the owner's graph lock, so under it the post, its latest
    version, the comments and their replies are from one point in time. Without it a version saved between
    these reads made a comment on another version look like one on the latest (#139 r1)."""
    from collections import Counter
    from .post_blocks import nodes
    ready(store)
    store.graph_lock()
    post = posts.owned(store, body.postId)
    head = posts.head(store, post)
    made_on = (head.id, head.number)
    if body.versionNumber not in (None, head.number):
        made_on = store.db.execute(select(PostVersion.id, PostVersion.number)
                                   .where(PostVersion.post_id == post.id, PostVersion.number == body.versionNumber)).one_or_none()
        if made_on is None: fail('not_found', 'Not found', 404)
    every = comment_rows(store, post)
    opened = Counter(row.version_id for row in every if row.resolved_at is None)
    numbers = numbers_of(store, set(opened))
    items = values(store, post, [row for row in every if row.version_id == made_on[0] and (body.state == 'all' or row.resolved_at is None)], head)
    wanted = {identity for item in items for identity in item['position']['blockIds']}
    payload = head.payload
    return {'post': {'id': str(post.id), 'version': post.version, 'archived': post.archived,
                     **{key: payload[key] for key in ('title', 'description', 'slug', 'tags', 'coverImageId', 'documentIds')},
                     'materialIds': payload.get('materialIds', [])},
            'latestVersion': {'id': str(head.id), 'number': head.number},
            'anchorVersion': {'id': str(made_on[0]), 'number': made_on[1]},
            'openVersions': [{'id': str(identity), 'number': numbers[identity], 'openComments': opened[identity]}
                             for identity in sorted(opened, key=numbers.get, reverse=True)],
            'items': items,
            'blocks': {node['id']: node for node in nodes(payload['content']) if node['id'] in wanted}}


ACTIONS = {'research_post_comment_reply': reply, 'research_post_comment_resolve': resolve}
READS = {'research_commented_posts': commented_posts, 'research_post_comments': read_comments}


def tool(store, name, body, arguments):
    ready(store)
    if name in READS: return READS[name](store, body)
    result, _ = store.mutate(body.mutationId, 'tool:' + name, arguments, lambda: ACTIONS[name](store, body.commentId, body),
                             reference=reference, replay=lambda stored: replay(store, stored))
    return result


def register(app, authorized, settings, response, write):
    root = settings.base_path + '/api/research/posts/{identity}/comments'

    def change(request, model, body, action, status=200):
        with authorized(request, True) as store:
            ready(store)
            return write(store, request, model, body, lambda parsed: action(store, parsed), status,
                         reference=reference, replay=lambda stored: replay(store, stored))

    @app.get(root)
    def comments(identity: UUID, request: Request):
        with authorized(request) as store:
            return response(listing(store, identity))

    @app.post(root)
    def add(identity: UUID, body: dict, request: Request):
        return change(request, CreateComment, body, lambda store, parsed: create(store, identity, parsed), 201)

    @app.patch(root + '/{comment_id}')
    def update(identity: UUID, comment_id: UUID, body: dict, request: Request):
        return change(request, ChangeComment, body, lambda store, parsed: edit(store, identity, comment_id, parsed))

    @app.delete(root + '/{comment_id}')
    def discard(identity: UUID, comment_id: UUID, body: dict, request: Request):
        return change(request, Expected, body, lambda store, parsed: remove(store, identity, comment_id, parsed))

    @app.post(root + '/{comment_id}/resolve')
    def close(identity: UUID, comment_id: UUID, body: dict, request: Request):
        return change(request, Expected, body, lambda store, parsed: resolve(store, comment_id, parsed, identity))

    @app.post(root + '/{comment_id}/reopen')
    def open_again(identity: UUID, comment_id: UUID, body: dict, request: Request):
        return change(request, Expected, body, lambda store, parsed: reopen(store, identity, comment_id, parsed))

    @app.post(root + '/{comment_id}/replies')
    def answer(identity: UUID, comment_id: UUID, body: dict, request: Request):
        return change(request, CommentText, body, lambda store, parsed: reply(store, comment_id, parsed, identity), 201)

    @app.patch(root + '/{comment_id}/replies/{reply_id}')
    def update_reply(identity: UUID, comment_id: UUID, reply_id: UUID, body: dict, request: Request):
        return change(request, ChangeComment, body, lambda store, parsed: change_reply(store, identity, comment_id, reply_id, parsed))

    @app.delete(root + '/{comment_id}/replies/{reply_id}')
    def discard_reply(identity: UUID, comment_id: UUID, reply_id: UUID, body: dict, request: Request):
        return change(request, Expected, body, lambda store, parsed: change_reply(store, identity, comment_id, reply_id, parsed, True))
