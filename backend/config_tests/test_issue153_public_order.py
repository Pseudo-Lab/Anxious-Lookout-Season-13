"""#153 B1 without a DB: the public list is ordered and paged by (first publication time, post id)."""
import base64
import json
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from uuid import UUID

import pytest
from fastapi import FastAPI
from fastapi.responses import JSONResponse
from fastapi.testclient import TestClient
from sqlalchemy.dialects import postgresql

from app import post_publications as pp
from app.research import ResearchError, encode_cursor

POST = UUID('00000000-0000-4000-8000-0000000000aa')
RELEASE = UUID('00000000-0000-4000-8000-0000000000ff')
WHEN = datetime(2026, 11, 1, 9, 30, 0, 123456, tzinfo=timezone.utc)
CAST = "CAST((research.post_publications.snapshot ->> 'publishedAt') AS TIMESTAMP WITH TIME ZONE)"
SORT = CAST.replace("((", "(").replace("')", "'")  # SQLAlchemy leaves the inner parentheses out in ORDER BY
ORDER = f"ORDER BY {SORT} DESC, research.post_publications.post_id DESC"


def sql(statement):
    return str(statement.compile(dialect=postgresql.dialect(), compile_kwargs={'literal_binds': True}))


def raw(value):
    return base64.urlsafe_b64encode(json.dumps(value).encode()).decode().rstrip('=')


def release(when='2026-11-01T09:30:00.123456Z', post_id=POST):
    # updated_at is the row's own (re)publish time: it must not reach the order or the cursor.
    return SimpleNamespace(id=RELEASE, post_id=post_id, updated_at=WHEN + timedelta(days=30), snapshot={
        'id': str(RELEASE), 'postId': str(post_id), 'versionId': str(RELEASE), 'slug': 's', 'title': 'T', 'publishedAt': when,
        'updatedAt': '2026-12-01T00:00:00Z', 'tags': [], 'author': {'login': 'octo', 'name': 'octo'}, 'documents': [],
        'content': {'format': 'post-blocks', 'version': 1, 'blocks': []}, 'textProjection': ''})


class FakeDB:
    def __init__(self, rows):
        self.rows, self.statements = rows, []

    def scalars(self, statement):
        self.statements.append(statement)
        return SimpleNamespace(all=lambda: self.rows)

    def scalar(self, statement):
        return len(self.rows)


@pytest.fixture
def api(monkeypatch):
    monkeypatch.setattr(pp, 'ready', lambda db: None)
    monkeypatch.setenv('APP_BASE_PATH', '')
    db = FakeDB([release()])

    @contextmanager
    def sessions():
        yield db
    app = FastAPI()
    app.add_exception_handler(ResearchError, lambda request, error: JSONResponse({'error': {'code': error.args[0]}}, status_code=error.args[2]))
    pp.register(app, None, sessions, SimpleNamespace(base_path=''), None, None)
    return TestClient(app), db


@pytest.mark.parametrize('params', [{}, {'tag': 'AI'}, {'q': 'x'}, {'author': 'octo'}])
def test_every_list_is_ordered_by_first_publication(api, params):
    client, db = api
    assert client.get('/api/public/posts', params=params).status_code == 200
    order = db.statements[0]._order_by_clauses  # the tag filter's JSONB value has no literal form, so only the order is rendered
    assert 'ORDER BY ' + ', '.join(sql(clause) for clause in order) == ORDER


def test_next_cursor_continues_after_the_last_shown_post(api):
    client, db = api
    db.rows = [release(), release('2026-10-01T00:00:00Z', RELEASE)]
    cursor = client.get('/api/public/posts', params={'limit': 1}).json()['nextCursor']
    assert client.get('/api/public/posts', params={'limit': 1, 'cursor': cursor}).status_code == 200
    rendered = sql(db.statements[-1])
    time = "'2026-11-01 09:30:00.123456+00:00'"
    assert f"{CAST} < {time} OR {CAST} = {time} AND research.post_publications.post_id < '{POST}'" in rendered
    assert ORDER in rendered


def test_last_page_has_no_cursor(api):
    client, _ = api
    assert client.get('/api/public/posts', params={'limit': 1}).json()['nextCursor'] is None


@pytest.mark.parametrize('cursor', [
    encode_cursor(release()),  # what the list handed out before #153
    raw(['created', '2026-11-01T00:00:00Z', str(POST)]), raw(['published', '2026-11-01T00:00:00', str(POST)]),
    raw(['published', '0001-01-01T00:00:00+14:00', str(POST)]), raw(['published', '2026-11-01T00:00:00Z', 'x']),
    raw({'published': 1}), 'bad', '한글', '[' * 400, 'W' + '1tb' * 600])
def test_old_and_broken_cursors_are_422(api, cursor):
    client, db = api
    reply = client.get('/api/public/posts', params={'cursor': cursor})
    assert reply.status_code == 422 and reply.json() == {'error': {'code': 'validation_error'}} and db.statements == []


@pytest.mark.parametrize('limit', [0, 101])
def test_limit_is_still_bounded(api, limit):
    client, _ = api
    assert client.get('/api/public/posts', params={'limit': limit}).status_code == 422


def test_neighbours_use_the_list_order():
    previous, following, _ = pp.related_queries(release())
    assert ORDER in sql(previous) and f"research.post_publications.post_id < '{POST}'" in sql(previous)
    assert f'ORDER BY {SORT} ASC, research.post_publications.post_id ASC' in sql(following)
    assert f"research.post_publications.post_id > '{POST}'" in sql(following)
