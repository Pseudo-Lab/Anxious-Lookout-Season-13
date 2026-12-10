from concurrent.futures import ThreadPoolExecutor

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError

from app.main import create_app
from app.migrate import migrate
from tests.test_research import identity, headers, create, material


@pytest.fixture(scope="module", autouse=True)
def publication_schema(schema):
    migrate("0004_publication")


def connect(client, auth, source, target):
    result = client.post("/api/research/relations", json={"source": {"type": source["type"], "id": source["id"]},
                        "target": {"type": target["type"], "id": target["id"]}, "kind": "supports", "description": "Reference", "directed": True}, headers=headers(auth))
    assert result.status_code == 201, result.text
    return result.json()


def publish(client, auth, document):
    root = "/api/research/documents/" + document["id"]
    shown = client.get(root + "/publication-preview").json()
    body = {key: shown[key] for key in ("versionId", "expectedVersion", "previewToken")}
    reply = client.post(root + "/publications", json=body, headers=headers(auth))
    assert reply.status_code == 201, reply.text
    return reply.json()


def test_invalid_preview_token_returns_validation_error_without_publication_or_retry_reservation(client, admin):
    _, auth = identity(client, admin)
    doc = create(client, auth, "documents")
    root = "/api/research/documents/" + doc["id"]
    shown = client.get(root + "/publication-preview").json()
    body = {key: shown[key] for key in ("versionId", "expectedVersion", "previewToken")}
    retry_headers = headers(auth)
    for token in ("가" * 64, "é" * 64, "g" * 64, "A" * 64, "a" * 63, "a" * 65):
        rejected = client.post(root + "/publications", json={**body, "previewToken": token}, headers=retry_headers)
        assert rejected.status_code == 422, rejected.text
        assert rejected.json()["error"]["code"] == "validation_error"
        assert rejected.headers["cache-control"] == "no-store"
    assert client.get(root).json()["version"] == 1
    assert client.get("/api/public/documents/" + doc["id"]).status_code == 404
    # A well-formed but stale token remains a conflict, rather than a format error.
    stale = client.post(root + "/publications", json={**body, "previewToken": "0" * 64}, headers=retry_headers)
    assert stale.status_code == 409 and stale.json()["error"]["code"] == "conflict"
    # Rejected inputs did not reserve the key or make any public/private change.
    accepted = client.post(root + "/publications", json=body, headers=retry_headers)
    assert accepted.status_code == 201, accepted.text
    assert client.post(root + "/publications", json=body, headers=retry_headers).json() == accepted.json()
    assert client.get(root).json()["version"] == 2
    with admin.connect() as db:
        assert db.execute(text("SELECT count(*) FROM research.publications WHERE document_id=:id"), {"id": doc["id"]}).scalar_one() == 1


def test_direct_reference_snapshot_latest_only_and_withdrawal_preserve_private(client, admin):
    _, auth = identity(client, admin)
    doc = create(client, auth, "documents", content="Original [source](https://example.com)")
    a, b, indirect = create(client, auth), create(client, auth, content="second source"), create(client, auth, content="private indirect")
    connect(client, auth, doc, a)
    connect(client, auth, doc, b)
    connect(client, auth, a, indirect)
    first = publish(client, auth, doc)
    assert {entry["id"] for entry in first["materials"]} == {a["id"], b["id"]}
    assert all(entry["content"] and entry["sourceUrl"] and entry["contentKind"] for entry in first["materials"])
    root = "/api/research/documents/" + doc["id"]
    public = "/api/public/documents/" + doc["id"]
    with TestClient(create_app(), base_url=auth["Origin"]) as anonymous:
        assert anonymous.get(public).json() == first
        assert anonymous.get(public + "/materials/" + indirect["id"]).status_code == 404
        assert anonymous.get(root).status_code == 401
        assert "ownerId" not in anonymous.get(public).text
    assert client.patch(root, json={"title": "Updated draft", "content": "New content", "expectedVersion": 2}, headers=headers(auth)).status_code == 200
    assert client.patch("/api/research/materials/" + a["id"], json={**material(content="New source"), "expectedVersion": 1}, headers=headers(auth)).status_code == 200
    assert client.get(public).json() == first
    second = publish(client, auth, doc)
    assert client.get(public).json() == second
    assert client.get("/api/public/releases/" + first["id"]).status_code == 404
    assert client.get(public + "/materials/" + a["id"], params={"publicationId": first["id"]}).status_code == 404
    assert client.get("/api/public/releases/" + second["id"]).status_code == 200
    assert client.get(root).json()["publication"]["materials"][0]["versionId"]
    before_versions = client.get(root + "/versions").json()
    assert client.request("DELETE", root + "/publication", json={"expectedVersion": 4}, headers=headers(auth)).status_code == 200
    assert client.get(public).status_code == 404 and client.get("/api/public/releases/" + second["id"]).status_code == 404
    assert client.get(root + "/versions").json() == before_versions
    assert len(client.get(root + "/relations").json()["items"]) == 2


def test_preview_detects_reference_changes_and_archived_target_is_visible_and_removable(client, admin):
    _, auth = identity(client, admin)
    doc, ref = create(client, auth, "documents"), create(client, auth)
    relation = connect(client, auth, doc, ref)
    root = "/api/research/documents/" + doc["id"]
    shown = client.get(root + "/publication-preview").json()
    stale = {key: shown[key] for key in ("versionId", "expectedVersion", "previewToken")}
    assert client.patch("/api/research/materials/" + ref["id"], json={**material(content="Changed reference"), "expectedVersion": 1}, headers=headers(auth)).status_code == 200
    assert client.post(root + "/publications", json=stale, headers=headers(auth)).status_code == 409
    assert client.request("DELETE", "/api/research/materials/" + ref["id"], json={"expectedVersion": 2}, headers=headers(auth)).status_code == 200
    shown = client.get(root + "/publication-preview").json()
    assert not shown["publishable"] and shown["materials"][0]["archived"] is True
    assert client.post(root + "/publications", json={key: shown[key] for key in ("versionId", "expectedVersion", "previewToken")}, headers=headers(auth)).status_code == 422
    assert client.request("DELETE", "/api/research/relations/" + relation["id"], json={"expectedVersion": 1}, headers=headers(auth)).status_code == 200
    assert publish(client, auth, doc)["materials"] == []


def test_db_membership_requires_raw_live_admin_cookie_and_publications_are_immutable(client, admin):
    actor, auth = identity(client, admin, role="admin")
    target, _ = identity(client, admin, "222222", approved=False, role="commenter")
    with admin.connect() as db:
        actor_hash = db.execute(text("SELECT token_hash FROM auth.sessions WHERE account_id=:id"), {"id": actor}).scalar_one()
        version = db.execute(text("SELECT updated_at FROM auth.accounts WHERE id=:id"), {"id": target}).scalar_one()
    with client.app.state.engine.begin() as db:
        result = db.execute(text("SELECT research.set_membership(:proof,:origin,:id,true,'editor',:version,'forged proof')"),
                            {"proof": actor_hash, "origin": auth["Origin"], "id": target, "version": version}).scalar_one()
        assert result == "forbidden"
    for statement in ("UPDATE research.publications SET snapshot='{}'", "DELETE FROM research.publications", "UPDATE auth.accounts SET role='admin'"):
        with pytest.raises(DBAPIError) as denied:
            with client.app.state.engine.begin() as db:
                db.execute(text(statement))
        assert denied.value.orig.sqlstate == "42501"


def test_admin_grants_existing_pending_member_and_concurrent_change_has_one_audit(client, admin):
    manager, auth = identity(client, admin, role="admin")
    cookies = dict(client.cookies)
    target, target_auth = identity(client, admin, "222222", approved=False, role="commenter")
    with TestClient(create_app(), base_url=auth["Origin"], cookies=cookies) as actor:
        listing = actor.get("/api/admin/accounts?limit=1").json()
        assert listing["nextCursor"]
        detail = next(value for value in actor.get("/api/admin/accounts").json()["items"] if value["accountId"] == str(target))
        body = {"role": "editor", "isApproved": True, "reason": "Approved fixture identity", "expectedVersion": detail["version"]}
        path = "/api/admin/accounts/" + str(target) + "/membership"
        assert actor.put(path, json={**body, "role": "admin"}, headers=headers(auth)).status_code == 403
        assert actor.put(path, json=body).status_code == 403
        assert actor.put(path, json=body, headers={"Origin": auth["Origin"]}).status_code == 403
        def grant(_):
            with TestClient(create_app(), base_url=auth["Origin"], cookies=cookies) as other:
                return other.put(path, json=body, headers=headers(auth))
        with ThreadPoolExecutor(max_workers=2) as pool:
            replies = list(pool.map(grant, range(2)))
        assert sorted(reply.status_code for reply in replies) == [200, 409]
    assert client.get("/api/auth/me").status_code == 401
    with admin.connect() as db:
        assert db.execute(text("SELECT role,is_approved FROM auth.accounts WHERE id=:id"), {"id": target}).one() == ("editor", True)
        assert db.execute(text("SELECT count(*) FROM auth.permission_audit WHERE account_id=:id"), {"id": target}).scalar_one() == 1


def test_concurrent_publications_from_same_preview_one_wins_and_replay_is_private(client, admin):
    _, auth = identity(client, admin)
    doc = create(client, auth, "documents")
    path = "/api/research/documents/" + doc["id"]
    shown = client.get(path + "/publication-preview").json()
    body = {key: shown[key] for key in ("versionId", "expectedVersion", "previewToken")}
    cookies = dict(client.cookies)
    def send(_):
        with TestClient(create_app(), base_url=auth["Origin"], cookies=cookies) as other:
            return other.post(path + "/publications", json=body, headers=headers(auth))
    with ThreadPoolExecutor(max_workers=2) as pool:
        replies = list(pool.map(send, range(2)))
    assert sorted(reply.status_code for reply in replies) == [201, 409]
    assert client.get("/api/public/documents").json()["items"][0]["documentId"] == doc["id"]


@pytest.mark.parametrize("fault,repair", [
    ("REVOKE EXECUTE", "GRANT EXECUTE"),
    ("PUBLIC EXECUTE", "PRIVATE EXECUTE"),
    ("SECURITY INVOKER", "SECURITY DEFINER"),
    ("SET search_path=public", "SET search_path=pg_catalog"),
])
def test_missing_publication_grant_or_tampered_membership_authority_fails_closed(client, admin, fault, repair):
    _, auth = identity(client, admin)
    function = "research.set_membership(text,text,uuid,boolean,text,timestamptz,text)"
    def statement(action):
        if action in {"REVOKE EXECUTE", "GRANT EXECUTE"}:
            return action + " ON FUNCTION " + function + (" FROM " if action.startswith("REVOKE") else " TO ") + "anxious_api"
        if action in {"PUBLIC EXECUTE", "PRIVATE EXECUTE"}:
            return ("GRANT EXECUTE ON FUNCTION " + function + " TO PUBLIC") if action.startswith("PUBLIC") else ("REVOKE EXECUTE ON FUNCTION " + function + " FROM PUBLIC")
        return "ALTER FUNCTION " + function + " " + action
    with admin.begin() as db:
        db.execute(text(statement(fault)))
    try:
        assert client.get("/api/public/documents").status_code == 503
        with pytest.raises(RuntimeError):
            migrate("0004_publication")
    finally:
        with admin.begin() as db:
            db.execute(text(statement(repair)))
    assert client.get("/api/research/health").status_code == 200
