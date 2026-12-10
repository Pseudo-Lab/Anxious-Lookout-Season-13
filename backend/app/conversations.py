"""Owned conversation records and a broker for isolated per-account runners."""
import hashlib
import json
import logging
import os
import secrets
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import urlsplit

import httpx
from fastapi import BackgroundTasks, Request
from fastapi.responses import StreamingResponse
from starlette.concurrency import run_in_threadpool
from pydantic import Field
from sqlalchemy import select, text

from .models import Account, LoginSession
from .research import Expected, Input, Store, ResearchError, fail, page_query, encode_cursor, parse_id, stamp
from .research_models import Conversation
from .research_tools import public_context_definitions, dispatch
from .codex_policy import MODEL, REASONS, ERRORS, RUNNER_PREFLIGHT_ERRORS, personal_origin_enabled
from .page_scope import Page, resolve_scope, scope_summary, request_metadata, tool_allowed
from . import research_credentials as credentials
from . import research_receipts as receipts


class NewConversation(Input):
    title: str = Field(min_length=1, max_length=300)
    publicDocumentId: str | None = None


class Message(Expected):
    text: str = Field(min_length=1, max_length=50000)
    page: Page | None = None


class Interrupt(Input):
    requestId: str = Field(min_length=36, max_length=36)


class ToolRequest(Input):
    sessionId: str
    requestId: str
    name: str
    arguments: dict


def record_omitted_grant(sessions, owner, identity, request_id):
    """#101 D2: the runner Pod had no research flag, so the turn went without its research grant
    (user_runner_runtime.without_unsupported_grant). A fixed reason in the log (PM condition 2) and the
    issued credential is revoked. Never fails the accepted turn: the token only ever left in the payload
    that was not sent."""
    log = logging.getLogger("uvicorn.error")
    log.info("research_grant_omitted %s", json.dumps({"reason": "runner_flag_absent"}))
    try:
        with sessions.begin() as db:
            row = db.scalar(select(Conversation).where(Conversation.id == identity, Conversation.owner_id == owner).with_for_update())
            if row is not None and row.request_id == request_id:
                credentials.revoke(row)
    except Exception:
        log.warning("research_grant_omitted %s", json.dumps({"reason": "revoke_failed"}))


def submit_turn(sessions, runner, owner, identity, request_id, payload):
    """Send one turn; a transport that had to leave out the research grant says so (#101 D2)."""
    accepted = runner.submit(identity, payload)
    if isinstance(accepted, dict) and accepted.get("researchGrantOmitted") is True:
        record_omitted_grant(sessions, owner, identity, request_id)
    return accepted


class Runner:
    """Trusted mapping selected using the service account, never a client URL."""
    def __init__(self, url, token, owner, state_id=None):
        self.url, self.token, self.owner, self.state_id = url, token, owner, state_id

    def call(self, method, path, body=None):
        from . import runner_http_budget
        import time
        research = path.endswith('/research-authorize')
        marker = runner_http_budget.begin(time.monotonic() + 2, time.monotonic) if research else None
        try:
            # #114: a caller's outer budget (the pre-stop sync) bounds any call made inside it.
            return self._call(method, path, body, research or runner_http_budget.active())
        finally:
            if marker is not None:
                runner_http_budget.finish(marker)

    def _call(self, method, path, body, research):
        from . import runner_http_budget
        import ssl
        with httpx.Client(timeout=2 if research else 5, trust_env=False, follow_redirects=False,
                          **({'transport': runner_http_budget.Transport(ssl.create_default_context())} if research else {})) as client:
            headers = {"Authorization": "Bearer " + self.token}
            if self.state_id:
                headers["X-Runner-State-Id"] = self.state_id
            reply = client.request(method, self.url + path, json=body, headers=headers)
            reply.raise_for_status()
            result = reply.json()
            if not isinstance(result, dict) or result.get("ownerId") != str(self.owner):
                raise ValueError("Runner ownership mismatch")
            if self.state_id and result.get("stateId") != self.state_id:
                raise ValueError("Runner state binding mismatch")
            return result

    def read(self, identity):
        return self.call("GET", "/sessions/" + str(identity))

    def health(self):
        return self.call("GET", "/health")

    def submit(self, identity, body):
        return self.call("POST", "/sessions/" + str(identity) + "/turn", body)

    def interrupt(self, identity, request_id):
        return self.call("POST", "/sessions/" + str(identity) + "/interrupt", {"requestId": str(request_id)})

    def stream_target(self, identity):
        """#90: where the API opens this session's runner event stream, and what its hello must say."""
        headers = {"Authorization": "Bearer " + self.token, "Accept": "text/event-stream"}
        if self.state_id:
            headers["X-Runner-State-Id"] = self.state_id
        return {"url": self.url + "/sessions/" + str(identity) + "/events", "headers": headers,
                "ownerId": str(self.owner), "stateId": self.state_id, "podUid": None}


def runners_from_file():
    filename = os.getenv("CODEX_RUNNERS_FILE", "")
    if not filename:
        return {}
    def unique_keys(pairs):
        result = {}
        for key, value in pairs:
            if key in result:
                raise ValueError("Duplicate runner configuration key")
            result[key] = value
        return result
    entries = json.loads(Path(filename).read_text(), object_pairs_hook=unique_keys)
    if not isinstance(entries, dict):
        raise ValueError("Invalid runner configuration")
    result, destinations, states = {}, set(), set()
    for identity, entry in entries.items():
        owner = uuid.UUID(identity)
        if str(owner) != identity or owner in result:
            raise ValueError("Each account requires a canonical isolated owner identity")
        if not isinstance(entry, dict) or entry.keys() - {"url", "tokenFile", "stateId"}:
            raise ValueError("Invalid runner configuration")
        state_id = entry.get("stateId")
        if state_id is None and os.getenv("APP_ENV") != "test":
            raise ValueError("A verified durable state binding is required")
        if state_id is not None:
            if not isinstance(state_id, str) or str(uuid.UUID(state_id)) != state_id or state_id in states:
                raise ValueError("Each account requires a canonical isolated state identity")
            states.add(state_id)
        url = entry["url"].rstrip("/")
        parsed = urlsplit(url)
        if parsed.scheme not in {"http", "https"} or not parsed.hostname or parsed.path or parsed.query or parsed.fragment or parsed.username or parsed.password:
            raise ValueError("Each account requires an isolated runner URL")
        destination = (parsed.scheme.lower(), parsed.hostname.lower(), parsed.port or (443 if parsed.scheme == "https" else 80))
        if destination in destinations:
            raise ValueError("Each account requires an isolated runner URL")
        token = Path(entry["tokenFile"]).read_text().strip()
        if len(token) < 32 or any(r.token == token for r in result.values()):
            raise ValueError("Each runner requires a separate secret")
        destinations.add(destination)
        result[owner] = Runner(url, token, owner, state_id)
    return result


def owned(store, identity, lock=False):
    statement = select(Conversation).where(Conversation.id == parse_id(identity),
                Conversation.owner_id == store.owner, Conversation.archived.is_(False))
    row = store.db.scalar(statement.with_for_update() if lock else statement)
    if row is None:
        fail("not_found", "Not found", 404)
    return row


class RunnerHistoryInvalid(Exception):
    """The runner's read names this request but carries no usable record."""


def checked_runner_read(row, result):
    """The runner's read of this row's own request, else ValueError (keep accepted uncertainty)."""
    if result.get("requestId") != str(row.request_id) or result.get("state") not in {"running", "idle", "failed"}:
        raise ValueError()
    thread_id = result.get("threadId")
    if thread_id is not None and (not isinstance(thread_id, str) or not 1 <= len(thread_id) <= 200):
        raise ValueError()
    expected_thread = row.native_record.get("nativeThreadId")
    if expected_thread is not None and thread_id != expected_thread:
        raise ValueError()
    return result


def apply_runner_read(row, result):
    """Record a checked runner read on a running row: the native record, and the runner's own end state
    once the turn is no longer running. Shared by the conversation read (refresh) and the pre-stop
    sync (#114 ①), so both record the same actual result."""
    record = result.get("record")
    if not isinstance(record, dict) or not isinstance(record.get("turns", []), list):
        raise RunnerHistoryInvalid()
    # Native snapshots cannot overwrite platform-retained failed inputs.
    scopes = row.native_record.get("platformRequests", [])
    turn_id = result.get("turnId")
    if isinstance(turn_id, str) and any(turn.get("id") == turn_id for turn in record.get("turns", [])):
        scopes = [{**entry, "turnId": turn_id} if entry["requestId"] == str(row.request_id) and not entry.get("turnId") else entry for entry in scopes]
    thread_id = result.get("threadId")
    row.native_record = {**credentials.redact(record),
                         "unrecordedInputs": row.native_record.get("unrecordedInputs", []),
                         "platformRequests": scopes,
                         'researchCalls': row.native_record.get('researchCalls', [])}
    if thread_id is not None:
        row.native_record["nativeThreadId"] = thread_id  # Server-only mapping, excluded from browser summaries/items.
    if result["state"] != row.state:
        row.state = result["state"]
        safe_errors = {*ERRORS.values(), "codex_failed", "codex_rejected", "codex_unavailable"}
        row.error_code = result.get("errorCode") if row.state == "failed" and result.get("errorCode") in safe_errors else "codex_failed" if row.state == "failed" else None
        row.version += 1
        row.updated_at = datetime.now(timezone.utc)
        row.tool_token_hash = None
        credentials.revoke(row)
        # A failed later turn can repeat earlier text. Only its own native
        # turn, not an older matching message, proves the input was recorded.
        if result.get("turnId") and any(item.get("type") == "userMessage"
               for turn in record.get("turns", []) if turn.get("id") == result["turnId"]
               for item in turn.get("items", [])):
            row.pending_text = None


SYNC_SECONDS = 3


def sync_running(sessions, runner, owner, *, seconds=SYNC_SECONDS, clock=None):
    """#114 ①: before a stop fences the runner, record each running conversation's actual runner result,
    as a conversation read would. Best effort, one row and one runner read at a time: a read that fails
    or still says `running` leaves the row as it is; the controller closes only what is still running
    after the runner's own drain receipt. Returns how many rows left `running`.

    It runs inside logout, so it is bounded: every runner HTTP call shares one `seconds` budget; no
    read starts after it; the first runner, Kubernetes or database failure ends the sync (the rest
    would wait the same way); a row another request holds is skipped, not waited for.

    No conversation row is locked while the runner is asked: the runner call takes the registry owner
    lock on its own connection, and runner-controller holds that lock while it fails leftover running
    rows. The row is read, the runner asked, then the row locked again and updated only if it is still
    the same running request at the same version.

    PostgreSQL waits share the same budget: every statement inside, on an engine where `sql_budget` was
    installed at startup (app.main: the API engine, which the runner runtime shares), sets
    lock_timeout/statement_timeout to the time left, so an owner lock held by the controller ends the
    sync at the deadline instead of holding logout (#114, reviews 70c4a60 and 77faa81)."""
    import time
    from . import runner_http_budget, sql_budget
    clock = clock or time.monotonic
    end = clock() + seconds
    marker = runner_http_budget.begin(end, clock)
    database = sql_budget.bounded(time.monotonic() + seconds)
    database.__enter__()
    settled = 0
    try:
        with sessions.begin() as db:
            identities = db.scalars(select(Conversation.id).where(
                Conversation.owner_id == owner, Conversation.state == "running")).all()
        for identity in identities:
            if clock() >= end:
                break
            find = select(Conversation).where(Conversation.id == identity, Conversation.owner_id == owner)
            try:
                with sessions.begin() as db:  # Snapshot only; committed before the runner call.
                    row = db.scalar(find)
                    if row is None or row.state != "running":
                        continue
                    seen = (row.request_id, row.version)
                result = runner.read(identity)
                with sessions.begin() as db:
                    row = db.scalar(find.with_for_update(skip_locked=True))
                    if row is None or row.state != "running" or (row.request_id, row.version) != seen:
                        continue  # Held by another request, or changed since the read: leave it.
                    apply_runner_read(row, checked_runner_read(row, result))
                    settled += row.state != "running"
            except (ValueError, KeyError, RunnerHistoryInvalid):
                continue  # This row's answer only (another request id or thread, no history).
            except httpx.HTTPStatusError as failure:
                if failure.response.status_code == 404:
                    continue  # The runner has no such session: this row only, the next one may answer.
                break
            except Exception:
                break  # Runner, Kubernetes or database not answering. Never blocks the stop.
    except Exception:
        pass
    finally:
        database.__exit__(None, None, None)
        runner_http_budget.finish(marker)
    return settled


def summary(row):
    metadata = request_metadata(row)
    return {"id": str(row.id), "title": row.title, "state": row.state, "version": row.version, "archived": bool(row.archived),
            "createdAt": stamp(row.created_at), "updatedAt": stamp(row.updated_at),
            **scope_summary(metadata["scope"] if metadata else None),
            "context": {"documentId": row.context["documentId"], "publicationId": row.context["id"], "title": row.context["title"]} if row.context else None}


def native_items(row):
    return [item for turn in row.native_record.get("turns", []) for item in turn.get("items", [])]


def display_items(row):
    result = []
    unrecorded = row.native_record.get("unrecordedInputs", [])
    turns = row.native_record.get("turns", [])
    scopes = row.native_record.get("platformRequests", [])
    def applied(request_id):
        metadata = request_metadata(row, request_id)
        return scope_summary(metadata["scope"]) if metadata else {}
    def add_unrecorded(index):
        for item in unrecorded:
            if item["beforeTurn"] == index or (index == len(turns) and item["beforeTurn"] > index):
                result.append({"id": item["id"], "type": "message", "role": "user", "text": item["text"],
                               "source": "platform", "status": "not_recorded", **applied(item["requestId"])})
    display_only = row.native_record.get("displayOnly") or {}
    removed = set(row.native_record.get("displayOnlyDropped") or [])
    for index, turn in enumerate(turns):
        add_unrecorded(index)
        metadata = next((entry for entry in scopes if entry.get("turnId") == turn.get("id")), None)
        # #90: a stopped turn's items say so; its unrecorded partial answer is display only (not in the Codex thread).
        stopped = {"turnStatus": "interrupted"} if turn.get("status") == "interrupted" else {}
        for item in turn.get("items", []):
            projected = display_native_item(item)
            if metadata and item.get("type") == "userMessage":
                for value in projected:
                    value.update(text=metadata["text"], **scope_summary(metadata["scope"]))
            if item.get("type") != "userMessage":
                for value in projected:
                    value.update(stopped)
            result.extend(projected)
        for item in display_only.get(turn.get("id"), []) if not turn.get("modelMismatch") else []:
            if isinstance(item, dict) and isinstance(item.get("id"), str) and isinstance(item.get("text"), str):
                result.append({"id": item["id"], "type": "message", "role": "assistant", "text": item["text"],
                               "partial": True, "displayOnly": True, "turnStatus": "interrupted"})
        if turn.get("id") in removed:
            result.append({"id": "partial-removed-" + str(index), "type": "notice", "code": "partial_removed",
                           "turnStatus": "interrupted"})
    add_unrecorded(len(turns))
    if row.pending_text:
        result.append({"id": "pending-" + str(row.request_id), "type": "message", "role": "user", "text": row.pending_text,
                       "source": "platform", "status": "pending" if row.state == "running" else "not_recorded", **applied(row.request_id)})
    return result


def display_native_item(item):
    result = []
    if item:
        kind, identity = item.get("type"), item.get("id")
        if kind == "userMessage":
            value = "\n".join(part.get("text", "") for part in item.get("content", []) if part.get("type") == "text")
            result.append({"id": identity, "type": "message", "role": "user", "text": value})
        elif kind == "agentMessage":
            result.append({"id": identity, "type": "message", "role": "assistant", "text": item.get("text", "")})
        elif kind in {"dynamicToolCall", "mcpToolCall"}:
            result.append({"id": identity, "type": "tool_call", "name": item.get("tool", ""),
                           "input": item.get("arguments"), "output": item.get("contentItems", item.get("result")),
                           "status": item.get("status", "unknown")})
            if kind == 'mcpToolCall' and item.get('server') == 'shell' and item.get('tool') == 'shell':
                native_result = item.get('result') or {}
                parts = native_result.get('content', []) if isinstance(native_result, dict) else []
                for part in parts:
                    try:
                        output = json.loads(part.get('text', ''))
                        if isinstance(output, dict) and output.get('status') in {'completed', 'failed', 'timed_out', 'rejected'}:
                            result[-1].update(output=output, status=output['status'])
                            if isinstance(output.get('error'), dict):
                                result[-1]['error'] = output['error']
                    except (ValueError, AttributeError):
                        pass
            # Native calls begin without a result, serialized as explicit null;
            # interrupted/old history can retain that state permanently.
            for part in item.get("contentItems") or []:
                if isinstance(part, dict) and isinstance(part.get("text"), str):
                    try:
                        output = json.loads(part["text"])
                        if isinstance(output, dict) and output.get("error", {}).get("code") == "tool_not_allowed":
                            result[-1].update(status="rejected", error={"code": "tool_not_allowed"})
                    except (ValueError, AttributeError):
                        pass
        elif kind == "commandExecution":
            # #68 native shell, shown in the #23 shell shape (api-contracts/issue68-native-shell-history.md).
            status = NATIVE_STATUS.get(item.get("status"), item.get("status", "unknown"))
            result.append({"id": identity, "type": "tool_call", "name": "shell",
                           "input": {"command": item.get("command"), "cwd": workspace_path(item.get("cwd"))},
                           "output": {"status": status, "stdout": item.get("aggregatedOutput"), "stderr": None,
                                      "combinedOutput": True, "exitCode": item.get("exitCode"),
                                      "durationMs": item.get("durationMs")},
                           "status": status, **({"error": {"code": "shell_declined"}} if status == "rejected" else {})})
        elif kind == "fileChange":
            status = NATIVE_STATUS.get(item.get("status"), item.get("status", "unknown"))
            changes = []
            for change in item.get("changes") or []:
                if isinstance(change, dict):
                    change_kind = change.get("kind") if isinstance(change.get("kind"), dict) else {}
                    changes.append({"path": workspace_path(change.get("path")), "kind": change_kind.get("type"),
                                    "movePath": workspace_path(change_kind.get("move_path")), "diff": change.get("diff")})
            result.append({"id": identity, "type": "tool_call", "name": "apply_patch", "input": {"changes": changes},
                           "output": {"status": status}, "status": status,
                           **({"error": {"code": "shell_declined"}} if status == "rejected" else {})})
        if item.get("modelMismatch") is True:
            for projected in result:
                projected["modelMismatch"] = True
    return result


NATIVE_STATUS = {"declined": "rejected"}  # inProgress, completed and failed pass through unchanged.
WORKSPACE = "/state/workspace"  # runner/app.py: RUNNER_STATE_DIR (/state) / "workspace", the native shell cwd.


def workspace_path(path):
    """Workspace-relative display path; anything outside the workspace is shown as given."""
    if path == WORKSPACE:
        return "."
    if isinstance(path, str) and path.startswith(WORKSPACE + "/"):
        return path[len(WORKSPACE) + 1:]
    return path


def register_conversations(app, authorized, sessions, settings, response, write, current_session):
    prefix = settings.base_path + "/api/research"
    app.state.research_runners = runners_from_file()
    app.state.codex_verification = "unverified"
    personal = os.getenv("CODEX_PERSONAL_ACCOUNT_ID", "")
    app.state.codex_personal_owner = uuid.UUID(personal) if personal else None
    app.state.codex_personal_enabled = personal_origin_enabled(settings)
    from .user_runners import register, preflight, selected, runtime_runner
    runner_status = register(app, sessions, settings, current_session)

    def connection_status(owner):
        result = {"available": False, "reason": "not_configured", "verification": "unverified", "model": MODEL}
        runner = app.state.research_runners.get(owner)
        fixture = app.state.codex_verification == "fixture"
        if not fixture and app.state.codex_personal_owner:
            if owner != app.state.codex_personal_owner:
                return {**result, "reason": "not_enabled_for_account"}
            if not app.state.codex_personal_enabled:
                return {**result, "reason": "policy_refused"}
        if not runner:
            return result
        if not fixture and not app.state.codex_personal_owner:
            return {**result, "reason": "policy_refused"}
        try:
            health = runner.health()
            if health.get("model") != MODEL:
                return {**result, "reason": "model_unavailable"}
            reason = health.get("reason")
            verified = health.get("verification")
            if (reason is not None and (not isinstance(reason, str) or reason not in REASONS)) or not isinstance(verified, str) or verified not in {"fixture", "unverified", "real"} or type(health.get("available")) is not bool:
                raise ValueError()
            if verified == "fixture" and not fixture:
                raise ValueError()
            available = health["available"] and reason is None
            extra = {}
            if 'accessExpiresAt' in health:
                expiry = health['accessExpiresAt']
                if expiry is not None:
                    if not isinstance(expiry, str) or len(expiry) > 40 or datetime.fromisoformat(expiry.replace('Z', '+00:00')).tzinfo is None:
                        raise ValueError()
                extra['accessExpiresAt'] = expiry
            if 'remainingAdmissions' in health:
                remaining = health['remainingAdmissions']
                if remaining is not None and (type(remaining) is not int or not 0 <= remaining <= 3):
                    raise ValueError()
                extra['remainingAdmissions'] = remaining
            return {**result, **extra, "available": available, "reason": None if available else reason or "unavailable", "verification": verified}
        except (httpx.HTTPError, ValueError, KeyError):
            return {**result, "reason": "unavailable"}

    def require_schema(store):
        if store.db.execute(text("SELECT version_num FROM research.alembic_version")).scalar_one() not in {"0003_sessions", "0004_publication", "0005_writing", "0006_posts", "0007_post_blocks", "0008_version_authors", "0009_research_pats", "0010_research_wiki", "0011_ui_feedback"}:
            fail("not_ready", "Conversation schema is not ready", 503)

    def runner_for(owner, store=None):
        if app.state.user_runners_enabled and not selected(app, owner):
            fail('codex_not_enabled_for_account', 'Runner is not enabled for this account', 503)
        if selected(app, owner):
            if store is not None:
                from .user_runners import registry_status, checked_registry
                lifecycle = registry_status(checked_registry(store.db), owner)
                if lifecycle['reason'] != 'runner_unreachable':
                    preflight(store)
            if app.state.user_runner_runtime:
                return runtime_runner(app, owner)
            if store is not None:
                preflight(store)
            fail("codex_runner_unreachable", "Codex transport is not ready", 503)
        runner = app.state.research_runners.get(owner)
        status = connection_status(owner)
        if not status["available"]:
            fail(ERRORS.get(status["reason"], "codex_unavailable"), "Codex cannot accept this request", 503)
        return runner

    def refresh(store, row):
        if row.state != "running":
            return
        # Serialize API-owned grant/receipt metadata with native snapshot refresh.
        store.db.refresh(row, with_for_update=True)
        if row.state != 'running':
            return
        if app.state.user_runners_enabled and not selected(app, store.owner):
            return
        if selected(app, store.owner):
            # Without the bound service transport, preserve accepted uncertainty;
            # legacy static mappings cannot reconcile new runtimes.
            if not app.state.user_runner_runtime:
                return
            runner = app.state.user_runner_runtime.runner(store.owner)
        else:
            runner = app.state.research_runners.get(store.owner)
        try:
            if not runner:
                raise ValueError()
            result = checked_runner_read(row, runner.read(row.id))
        except (httpx.HTTPError, ValueError, KeyError):
            # Tool-token expiry is not proof of turn termination, including
            # during feature-off recovery. Keep accepted uncertainty intact.
            return
        try:
            apply_runner_read(row, result)
        except RunnerHistoryInvalid:
            fail("codex_unavailable", "Codex history is unavailable", 503)
        if store.db.is_modified(row):
            # #90 M5: refresh UPDATEs counted apart (fallback polling vs the stream path, which writes nothing).
            logging.getLogger("uvicorn.error").info("conversation_refresh_write %s", json.dumps({"state": row.state}))
        store.db.flush()

    def launch(owner, identity, request_id, token, research_grant=None):
        # A post-response background dispatch. A crash never auto-replays a turn.
        submitting = False
        try:
            with sessions() as db:
                row = db.scalar(select(Conversation).where(Conversation.id == identity, Conversation.owner_id == owner))
                if not row or row.state != "running" or row.request_id != request_id:
                    return
                metadata = request_metadata(row, request_id)
                payload = {"requestId": str(request_id), "text": row.pending_text,
                           "tools": public_context_definitions(), "toolToken": token,
                           "scope": metadata["scope"] if metadata else {"page": {"kind": "general"}, "context": None}}
                if research_grant is not None:
                    if not app.state.research_agent_api_enabled:
                        fail('not_ready', 'Research API is unavailable', 503)
                    credentials.resolve(row, research_grant['token'], metadata)
                    payload['researchGrant'] = research_grant
                if row.native_record.get("nativeThreadId") is not None:
                    payload["expectedThreadId"] = row.native_record["nativeThreadId"]
            runner = runner_for(owner)
            submitting = True
            submit_turn(sessions, runner, owner, identity, request_id, payload)
        except Exception as exc:
            with sessions.begin() as db:
                row = db.scalar(select(Conversation).where(Conversation.id == identity, Conversation.owner_id == owner).with_for_update())
                if row and row.request_id == request_id and row.state == "running":
                    definite = isinstance(exc, httpx.HTTPStatusError) and exc.response.status_code in {400, 401, 403, 404, 409, 413, 422, 429}
                    safe_codes = {*ERRORS.values(), *RUNNER_PREFLIGHT_ERRORS.values(), "codex_unavailable"}
                    if not submitting:
                        # No submit call was made. A local preflight failure is
                        # definitive even if its health probe had a network error.
                        code = exc.code if isinstance(exc, ResearchError) and exc.code in safe_codes else "codex_unavailable"
                        row.state, row.error_code = "failed", code
                        row.version += 1
                        row.updated_at = datetime.now(timezone.utc)
                        row.tool_token_hash, row.tool_expires_at = None, None
                        credentials.revoke(row)
                    elif definite:
                        # Explicit rejection means this turn was not accepted.
                        row.state, row.error_code = "failed", "codex_rejected"
                        row.version += 1
                        row.updated_at = datetime.now(timezone.utc)
                        row.tool_token_hash, row.tool_expires_at = None, None
                        credentials.revoke(row)
                    elif isinstance(exc, httpx.HTTPStatusError) and exc.response.status_code == 503:
                        try:
                            code = exc.response.json().get("error")
                        except ValueError:
                            code = None
                        if code in ERRORS.values():
                            row.state, row.error_code = "failed", code
                            row.version += 1
                            row.tool_token_hash, row.tool_expires_at = None, None
                            credentials.revoke(row)
                        else:
                            row.error_code = "codex_unavailable"
                    else:
                        # Ambiguous network/5xx failure must never be auto-replayed.
                        row.error_code = "codex_unavailable"

    @app.get(prefix + "/codex/status")
    def status(request: Request):
        if app.state.user_runners_enabled:
            return runner_status(request)
        with authorized(request) as store:
            return response(connection_status(store.owner))

    @app.get(prefix + "/sessions")
    def listing(request: Request, limit: int = 30, cursor: str | None = None, archived: bool = False):
        with authorized(request) as store:
            require_schema(store)
            query = select(Conversation).where(Conversation.owner_id == store.owner, Conversation.archived.is_(archived))
            rows = store.db.scalars(page_query(query, Conversation, limit, cursor)).all()
            return response({"items": [summary(row) for row in rows[:limit]],
                             "nextCursor": encode_cursor(rows[limit - 1]) if len(rows) > limit else None})

    @app.post(prefix + "/sessions")
    def create(body: dict, request: Request):
        with authorized(request, True) as store:
            require_schema(store)
            def action(parsed):
                if not parsed.title.strip():
                    fail("validation_error", "Title is required", 422)
                context = None
                if parsed.publicDocumentId is not None:
                    parse_id(parsed.publicDocumentId)
                    from .publications import require_publication_schema, current_publication
                    require_publication_schema(store.db)
                    context = current_publication(store.db, document_id=parsed.publicDocumentId, lock=True).snapshot
                row = Conversation(owner_id=store.owner, title=parsed.title.strip(), context=context)
                store.db.add(row)
                store.db.flush()
                return summary(row)
            return write(store, request, NewConversation, body, action, 201)

    @app.get(prefix + "/sessions/{identity}")
    def detail(identity: uuid.UUID, request: Request):
        with authorized(request) as store:
            require_schema(store)
            row = owned(store, identity, lock=True)
            refresh(store, row)
            return response({**summary(row), "items": display_items(row),
                             "error": {"code": row.error_code, "message": "Codex did not confirm a successful turn"} if row.error_code else None})

    @app.get(prefix + "/sessions/{identity}/items/{item_id}")
    def item(identity: uuid.UUID, item_id: str, request: Request):
        with authorized(request) as store:
            require_schema(store)
            row = owned(store, identity, lock=True)
            refresh(store, row)
            for raw in native_items(row):
                if raw.get("id") == item_id and raw.get("type") in {"userMessage", "agentMessage", "dynamicToolCall", "mcpToolCall"}:
                    return response({"id": item_id, "format": "json", "raw": raw})
            for turn_id, extra in (row.native_record.get("displayOnly") or {}).items():
                for raw in extra if isinstance(extra, list) else []:
                    if isinstance(raw, dict) and raw.get("id") == item_id:
                        return response({"id": item_id, "format": "json", "raw": {**raw, "type": "displayOnlyAgentMessage"}})
            for raw in row.native_record.get("unrecordedInputs", []):
                if raw["id"] == item_id:
                    return response({"id": item_id, "format": "json", "raw": {**raw, "type": "platformInput", "status": "not_recorded"}})
            if row.pending_text and item_id == "pending-" + str(row.request_id):
                return response({"id": item_id, "format": "json", "raw": {"type": "platformInput", "source": "platform",
                                 "text": row.pending_text, "status": "pending" if row.state == "running" else "not_recorded"}})
            fail("not_found", "Not found", 404)

    @app.post(prefix + "/sessions/{identity}/messages")
    def message(identity: uuid.UUID, body: dict, request: Request, background: BackgroundTasks):
        credentials.reject_token_input(body)
        with authorized(request, True) as store:
            require_schema(store)
            def action(parsed):
                row = owned(store, identity, lock=True)
                refresh(store, row)
                Store.expect(row, parsed.expectedVersion)
                if row.state == "running":
                    fail("conflict", "A turn is already running", 409)
                scope = resolve_scope(store, parsed.page)
                if row.native_record.get("turns") and not row.native_record.get("nativeThreadId") and app.state.codex_verification != "fixture":
                    fail("codex_policy_refused", "Existing conversation binding requires reconciliation", 503)
                runner_for(store.owner, store)
                if row.pending_text:
                    prior = {"id": "unrecorded-" + str(row.request_id), "requestId": str(row.request_id),
                             "text": row.pending_text, "beforeTurn": len(row.native_record.get("turns", [])),
                             "source": "platform", "errorCode": row.error_code or "codex_failed"}
                    row.native_record = {**row.native_record, "unrecordedInputs": row.native_record.get("unrecordedInputs", []) + [prior]}
                from .main import session_digest
                token = secrets.token_urlsafe(32)
                row.login_hash = session_digest(request.cookies["anxious_session"], settings.origin)
                row.tool_token_hash = hashlib.sha256(token.encode()).hexdigest()
                row.tool_expires_at = datetime.now(timezone.utc) + timedelta(minutes=30)
                row.pending_text, row.request_id, row.state = parsed.text, uuid.uuid4(), "running"
                credentials.revoke(row)
                grant = research_grant = None
                from .page_scope import shell_allowed
                if app.state.research_agent_api_enabled and shell_allowed(scope):
                    if not app.state.user_runners_enabled or not selected(app, store.owner):
                        fail('not_ready', 'Research runner transport is unavailable', 503)
                    login = store.db.scalar(select(LoginSession).where(LoginSession.token_hash == row.login_hash))
                    if login is None:
                        fail('unauthenticated', 'Research authentication required', 401)
                    raw_token, grant = credentials.issue(row.id, row.request_id, scope, login.expires_at, owner=row.owner_id)
                    research_grant = {'token': raw_token, 'sessionId': str(row.id), 'requestId': str(row.request_id),
                                      'apiOrigin': settings.origin, 'basePath': settings.base_path,
                                      'expiresAt': grant['expiresAt']}
                row.native_record = {**row.native_record, "platformRequests": row.native_record.get("platformRequests", []) +
                                     [{"requestId": str(row.request_id), "text": parsed.text, "scope": scope,
                                       **({'researchGrant': grant} if grant else {})}]}
                row.version += 1
                row.updated_at, row.error_code = datetime.now(timezone.utc), None
                store.db.flush()
                background.add_task(launch, store.owner, row.id, row.request_id, token, research_grant)
                # #90: the Stop target, known from the 202 on (additive field; an idempotent replay returns the same)
                return {**summary(row), "requestId": str(row.request_id)}
            return write(store, request, Message, body, action, 202)

    # --- #90 chat stream (api-contracts/issue90-chat-stream.md) -------------------------------------------------------
    from . import chat_stream
    chat_stream.enabled()  # an invalid RESEARCH_STREAM_ENABLE refuses startup
    app.state.chat_stream_limits = chat_stream.Limits()
    app.state.chat_stream_client = None

    def stream_client():
        if app.state.chat_stream_client is None:
            app.state.chat_stream_client = httpx.AsyncClient(
                trust_env=False, follow_redirects=False,
                limits=httpx.Limits(max_connections=chat_stream.GLOBAL, max_keepalive_connections=0))
        return app.state.chat_stream_client

    def status_value(request, owner):
        if app.state.user_runners_enabled:
            return json.loads(runner_status(request).body)
        return connection_status(owner)

    @app.get(prefix + "/sessions/{identity}/events")
    async def events(identity: uuid.UUID, request: Request, after: str | None = None):
        if not chat_stream.enabled():
            fail("stream_disabled", "Streaming is not enabled", 404)
        try:
            cursor = chat_stream.parse_cursor(after if after is not None else request.headers.get("last-event-id"))
        except ValueError:
            fail("validation_error", "Invalid stream cursor", 400)

        def row_check():
            # Login, approval, role and ownership again (authorized + owned), read only, bounded.
            with authorized(request) as store:
                store.db.execute(text("SET LOCAL statement_timeout = '2s'"))
                require_schema(store)
                row = owned(store, identity)
                return store.owner, {"requestId": str(row.request_id) if row.request_id else None, "state": row.state}

        owner, row = await run_in_threadpool(row_check)
        limits = app.state.chat_stream_limits
        if not limits.acquire(owner):
            fail("stream_limit", "Too many open streams", 429)
        released = []

        def release():
            if not released:
                released.append(True)
                limits.release(owner)
        stats = {}
        deps = {"target": lambda: runner_for(owner).stream_target(identity),
                "row": lambda: row_check()[1],
                "status": lambda: status_value(request, owner)}
        relay = chat_stream.Relay(str(identity), cursor, deps, stream_client(), stats,
                                  getattr(app.state, "chat_stream_shutdown", None))

        body = lambda: chat_stream.relay_body(relay, row, release)  # noqa: E731 (closes the relay before release)

        def closed():
            release()  # also when the body never started (early disconnect)
            logging.getLogger("uvicorn.error").info("api_stream_summary %s", json.dumps(
                {"session": str(identity), **stats}, sort_keys=True))
        # Raced against the API shutdown event: a response stuck sending to a slow browser still ends on SIGTERM
        # (review 8debb4f); the body generator is then closed (upstream reader cancelled) and the slot released.
        from runner.stream import StoppableStreamingResponse
        return StoppableStreamingResponse(body(), getattr(app.state, "chat_stream_shutdown", None), on_close=closed,
                                          media_type="text/event-stream", headers={"X-Accel-Buffering": "no"})

    @app.post(prefix + "/sessions/{identity}/interrupt")
    def interrupt(identity: uuid.UUID, body: dict, request: Request):
        if not chat_stream.enabled():
            fail("stream_disabled", "Streaming is not enabled", 404)
        with authorized(request, True) as store:
            require_schema(store)
            parsed = Interrupt.model_validate(body)
            row = owned(store, identity, lock=True)
            request_id = parse_id(parsed.requestId)
            if str(request_id) != parsed.requestId:
                fail("validation_error", "A canonical UUID is required", 422)
            if row.state != "running" or row.request_id != request_id:
                fail("conflict", "This turn is not running", 409)
            credentials.revoke(row)  # r2 grant only; native state/version stay unchanged.
            owner = store.owner
        try:
            result = runner_for(owner).interrupt(identity, request_id)
            if result.get("state") not in {"interrupting", "not_running"} or result.get("requestId") != str(parsed.requestId):
                raise ValueError()
        except ResearchError:
            raise
        except Exception:
            fail("codex_unavailable", "Codex did not confirm the stop", 503)
        return response({"requestId": str(parsed.requestId), "state": result["state"]})

    @app.delete(prefix + "/sessions/{identity}")
    def archive(identity: uuid.UUID, body: dict, request: Request):
        with authorized(request, True) as store:
            require_schema(store)
            def action(parsed):
                row = owned(store, identity, lock=True)
                refresh(store, row)
                Store.expect(row, parsed.expectedVersion)
                if row.state == "running":
                    fail("conflict", "Wait for the current turn before archiving", 409)
                row.archived, row.version, row.tool_token_hash = True, row.version + 1, None
                credentials.revoke(row)
                row.updated_at = datetime.now(timezone.utc)
                store.db.flush()
                return {"id": str(row.id), "archived": True, "version": row.version}
            return write(store, request, Expected, body, action)

    @app.post(prefix + "/sessions/{identity}/restore")
    def restore(identity: uuid.UUID, body: dict, request: Request):
        """#119 N4: undo an archive. No grant comes back: archive cleared the tool token and revoked the research
        grants, and every later message issues its own."""
        with authorized(request, True) as store:
            require_schema(store)
            def action(parsed):
                row = store.db.scalar(select(Conversation).where(Conversation.id == identity, Conversation.owner_id == store.owner,
                                      Conversation.archived.is_(True)).with_for_update())
                if row is None:
                    fail("not_found", "Not found", 404)
                Store.expect(row, parsed.expectedVersion)
                row.archived, row.version, row.updated_at = False, row.version + 1, datetime.now(timezone.utc)
                store.db.flush()
                return summary(row)
            return write(store, request, Expected, body, action)

    @app.post(settings.base_path + "/api/internal/research/tools")
    def tool(body: ToolRequest, request: Request):
        bearer = request.headers.get("authorization", "")
        if not bearer.startswith("Bearer ") or len(bearer) > 200:
            fail("unauthenticated", "Tool authentication required", 401)
        token_hash = hashlib.sha256(bearer[7:].encode()).hexdigest()
        with sessions.begin() as db:
            row = db.scalar(select(Conversation).where(Conversation.id == parse_id(body.sessionId),
                         Conversation.tool_token_hash == token_hash, Conversation.archived.is_(False),
                         Conversation.state == "running", Conversation.request_id == parse_id(body.requestId),
                         Conversation.tool_expires_at > datetime.now(timezone.utc)))
            if not row:
                fail("not_found", "Not found", 404)
            account = db.scalar(select(Account).where(Account.id == row.owner_id).with_for_update(read=True))
            # Re-read under the same row lock used by public API receipts/refresh.
            db.refresh(row, with_for_update=True)
            if (row.tool_token_hash != token_hash or row.request_id != parse_id(body.requestId)
                    or row.state != 'running' or row.archived or row.tool_expires_at is None
                    or row.tool_expires_at <= datetime.now(timezone.utc)):
                fail('unauthenticated', 'Tool authentication required', 401)
            login = db.scalar(select(LoginSession).where(LoginSession.token_hash == row.login_hash,
                        LoginSession.account_id == row.owner_id, LoginSession.expires_at > datetime.now(timezone.utc)))
            if not login or not account.is_approved or app.state.research_policy == "pending" or account.role not in {"editor", "admin"}:
                fail("forbidden", "Storage tool permission was revoked", 403)
            from .research_schema_contract import validate_research
            try:
                if validate_research(db.connection()) != '0011_ui_feedback':
                    raise RuntimeError('Version provenance schema is required')
            except RuntimeError:
                fail("not_ready", "Research schema is not ready", 503)
            metadata = request_metadata(row)
            scope = metadata["scope"] if metadata else None
            if body.name == 'runner_shell_authorize':
                from .page_scope import shell_allowed
                if body.arguments != {} or not shell_allowed(scope):
                    fail('tool_not_allowed', 'Shell is unavailable in this request mode', 403)
                return response({'authorized': True})
            if body.name != 'research_page_context' or not tool_allowed(scope, body.name, body.arguments):
                fail("tool_not_allowed", "Tool is unavailable in this request's research mode", 403)
            from .version_authors import VersionAuthor
            store = Store(db, row.owner_id, author=VersionAuthor(row.id))
            credentials.reject_token_input(body.arguments)
            receipts.ensure_capacity(row, body.requestId)
            result = dispatch(store, body.name, body.arguments, context=scope.get("context"))
            value = receipts.receipt(body.name, result, body.arguments, body.requestId)
            if body.arguments.get('materialId') is not None and isinstance(result.get('versionId'), str):
                value['target']['versionId'] = credentials.canonical(result['versionId'])
            elif isinstance(result.get('materials'), list):
                value['count'] = len(result['materials'])
            value['snapshot'] = {'type': scope['page']['kind'], 'resourceId': scope['page']['resourceId']}
            for key in ('id', 'versionId'):
                candidate = (scope.get('context') or {}).get(key)
                if isinstance(candidate, str):
                    try:
                        value['snapshot']['snapshotId' if key == 'id' else key] = credentials.canonical(candidate)
                    except ValueError:
                        pass
            receipts.append(row, value)
            return response(result)

    from .research_turn_api import handler as turn_handler
    def research_runner_for(owner):
        # No extra health RPC: this request's live research-authorize is the
        # auth check and uses the verified bound transport directly.
        if not selected(app, owner) or app.state.user_runner_runtime is None:
            fail('not_ready', 'Research runner transport is unavailable', 503)
        return app.state.user_runner_runtime.runner(owner)
    # The router is registered by research.register_research (#124 B1); turns plug in here.
    app.state.research_turn_call = turn_handler(app, sessions, response, research_runner_for)

    @app.get(prefix + '/sessions/{identity}/research-calls')
    def research_calls(identity: uuid.UUID, request: Request):
        with authorized(request) as store:
            require_schema(store)
            row = owned(store, identity)
            return response({'items': receipts.display(row)})
