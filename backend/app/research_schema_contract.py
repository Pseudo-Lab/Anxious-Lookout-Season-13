"""Frozen structural and application-grant checks for research readiness."""
import json
from pathlib import Path

from sqlalchemy import inspect, text

from .schema_contract import normalize

# Reviewed research Alembic revisions in upgrade order. Older markers are recognized for
# migration/restore; the application image serves SERVED.
REVISIONS = ("0002_research", "0003_sessions", "0004_publication", "0005_writing", "0006_posts",
             "0007_post_blocks", "0008_version_authors", "0009_research_pats", "0010_research_wiki", "0011_ui_feedback",
             "0012_remove_chatbot", "0013_post_comments", "0014_material_attachments")
CURRENT = REVISIONS[-1]
# #124: one image serves 0011 (before the chatbot data migration) and 0012 (after it). #137: also 0013, so the
# image is deployed first and the comments migration follows; until then only the comment routes are 503.
# #106: 0014 the same way; until then attachments are off (`enabled: false`).
SERVED = ("0011_ui_feedback", "0012_remove_chatbot", "0013_post_comments", "0014_material_attachments")
# #124 0012 drops these research tables, the runner schemas (applied outside Alembic) and the
# chatbot-only NOLOGIN roles. A 0012 marker requires all of them absent; before 0012 the tables
# are still part of the reviewed structure.
REMOVED_TABLES = ("conversations", "document_proposals", "post_proposals")
RUNNER_SCHEMAS = ("runner_runtime", "runner_bindings", "runner_termination", "runner_rollout")
RUNNER_ROLES = ("anxious_runner_controller", "anxious_runner_observer", "anxious_runner_binding_writer")
AUDIT_FUNCTION = "research.membership_audit(text,text,uuid,timestamptz,uuid,integer)"


def reviewed_function(connection, signature, filename, tag):
    """A SECURITY DEFINER function must be the frozen reviewed body, superuser-owned, with a pinned search_path."""
    function = connection.execute(text("SELECT p.oid,p.prosrc,p.prosecdef,p.proconfig,r.rolsuper FROM pg_proc p "
                                       "JOIN pg_roles r ON r.oid=p.proowner WHERE p.oid=to_regprocedure(:signature)"),
                                  {"signature": signature}).one_or_none()
    frozen = (Path(__file__).resolve().parent.parent / "db" / filename).read_text().split(tag)[1].strip()
    if not function or function.prosrc.strip() != frozen or not function.prosecdef or not function.rolsuper \
            or function.proconfig != ["search_path=pg_catalog"]:
        raise RuntimeError("Definer function does not match the reviewed function")
    return function


def executable_by_api_only(connection, function, label):
    if not connection.execute(text("SELECT has_function_privilege('anxious_api',:oid,'EXECUTE')"), {"oid": function.oid}).scalar_one():
        raise RuntimeError(label + " execute grant is missing")
    if connection.execute(text("SELECT count(*) FROM pg_proc p, LATERAL aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a "
                               "WHERE p.oid=:oid AND a.grantee=0 AND a.privilege_type='EXECUTE'"), {"oid": function.oid}).scalar_one():
        raise RuntimeError(label + " function must not be public")


def since(marker, revision):
    return marker in REVISIONS and REVISIONS.index(marker) >= REVISIONS.index(revision)


def proposals_retained(marker):
    """The proposal tables exist from 0005/0006 until 0012 drops them (#124); image references and
    inventories follow the marker, never a table probe, so they agree with validate_research.
    An unknown marker is refused, never read as "no proposals"."""
    if marker not in REVISIONS:
        raise RuntimeError("Research revision is unsupported")
    return since(marker, "0006_posts") and not since(marker, "0012_remove_chatbot")


def table_contract(connection, name):
    return table_contracts(connection, [name])[name]


def table_contracts(connection, names, schema="research"):
    inspector = inspect(connection)
    options = {"schema": schema, "filter_names": list(names)}
    columns = inspector.get_multi_columns(**options)
    primary = inspector.get_multi_pk_constraint(**options)
    checks = inspector.get_multi_check_constraints(**options)
    foreign = inspector.get_multi_foreign_keys(**options)
    unique = inspector.get_multi_unique_constraints(**options)
    indexes = inspector.get_multi_indexes(**options)
    return {name: {
        "columns": {column["name"]: [str(column["type"].compile(dialect=connection.dialect)), column["nullable"], column["default"]]
                    for column in columns[(schema, name)]},
        "primary": primary[(schema, name)]["constrained_columns"],
        "checks": {value["name"]: value["sqltext"] for value in checks[(schema, name)]},
        "foreign": [{key: value[key] for key in ("constrained_columns", "referred_schema", "referred_table", "referred_columns")}
                    for value in foreign[(schema, name)]],
        "unique": {value["name"]: value["column_names"] for value in unique[(schema, name)]},
        "indexes": {value["name"]: {"columns": value["column_names"], "unique": value["unique"],
                    "where": value.get("dialect_options", {}).get("postgresql_where")}
                    for value in indexes[(schema, name)]},
    } for name in names}


def canonical(contract):
    result = dict(contract)
    result["columns"] = {name: [kind, nullable, normalize(default) if default else None]
                         for name, (kind, nullable, default) in contract["columns"].items()}
    result["checks"] = {name: normalize(value) for name, value in contract["checks"].items()}
    result["foreign"] = sorted(contract["foreign"], key=lambda value: json.dumps(value, sort_keys=True))
    result["indexes"] = {name: {**value, "where": normalize(value["where"]) if value["where"] else None}
                         for name, value in contract["indexes"].items()}
    return result


def validate_research(connection, check_privileges=True):
    tables = set(inspect(connection).get_table_names(schema="research"))
    expected = json.loads((Path(__file__).resolve().parent.parent / "db" / "002_research_contract.json").read_text())
    if not {"alembic_version", *expected}.issubset(tables):
        raise RuntimeError("Research schema is incomplete")
    marker = connection.execute(text("SELECT version_num FROM research.alembic_version")).scalar_one()
    if marker not in REVISIONS:
        raise RuntimeError("Research revision is unsupported")
    # #124: a 0012 marker drops these tables from every stage below, before each stage's presence
    # check; before 0012 a missing one is drift (refused).
    removed = set(REMOVED_TABLES) if since(marker, '0012_remove_chatbot') else set()

    def present():
        return (set(expected) - removed).issubset(tables)

    if since(marker, '0003_sessions'):
        expected.update(json.loads((Path(__file__).resolve().parent.parent / "db" / "003_sessions_contract.json").read_text()))
        if not present():
            raise RuntimeError("Conversation schema is incomplete")
    if since(marker, '0004_publication'):
        expected.update(json.loads((Path(__file__).resolve().parent.parent / "db" / "004_publication_contract.json").read_text()))
        if not present():
            raise RuntimeError("Publication schema is incomplete")
        function = connection.execute(text("SELECT p.oid,p.prosrc,p.prosecdef,p.proconfig,r.rolsuper FROM pg_proc p JOIN pg_roles r ON r.oid=p.proowner WHERE p.oid=to_regprocedure('research.set_membership(text,text,uuid,boolean,text,timestamptz,text)')")).one_or_none()
        frozen = (Path(__file__).resolve().parent.parent / "db" / "004_publication.sql").read_text().split("$membership$")[1].strip()
        if not function or function.prosrc.strip() != frozen or not function.prosecdef or not function.rolsuper or function.proconfig != ["search_path=pg_catalog"]:
            raise RuntimeError("Membership authority does not match the reviewed function")
    if since(marker, '0005_writing'):
        expected.update(json.loads((Path(__file__).resolve().parent.parent / 'db/005_writing_contract.json').read_text()))
        if not present():
            raise RuntimeError('Writing schema is incomplete')
    if since(marker, '0006_posts'):
        expected.update(json.loads((Path(__file__).resolve().parent.parent / 'db/006_posts_contract.json').read_text()))
        if not present():
            raise RuntimeError('Posts schema is incomplete')
    if since(marker, '0007_post_blocks'):
        expected.update(json.loads((Path(__file__).resolve().parent.parent / 'db/007_post_blocks_contract.json').read_text()))
        if not present():
            raise RuntimeError('Block preservation schema is incomplete')
    if since(marker, '0008_version_authors'):
        additions = json.loads((Path(__file__).resolve().parent.parent / 'db/008_version_authors_contract.json').read_text())
        for name, changes in additions.items():
            for field, values in changes.items():
                expected[name][field].update(values)
    if since(marker, '0009_research_pats'):
        additions = json.loads((Path(__file__).resolve().parent.parent / 'db/009_research_pats_contract.json').read_text())
        for name, changes in additions.items():
            if name in expected:
                for field, values in changes.items():
                    expected[name][field].update(values)
            else:
                expected[name] = changes
        if not present():
            raise RuntimeError('PAT schema is incomplete')
    if since(marker, '0010_research_wiki'):
        additions = json.loads((Path(__file__).resolve().parent.parent / 'db/research_0010_wiki_contract.json').read_text())
        for name, changes in additions.items():
            for field, values in changes.items():
                expected[name][field].update(values)
    if since(marker, '0013_post_comments'):
        expected.update(json.loads((Path(__file__).resolve().parent.parent / 'db/research_0013_post_comments_contract.json').read_text()))
        if not present():
            raise RuntimeError('Post comments schema is incomplete')
    if since(marker, '0014_material_attachments'):
        expected.update(json.loads((Path(__file__).resolve().parent.parent / 'db/research_0014_material_attachments_contract.json').read_text()))
        if not present():
            raise RuntimeError('Attachments schema is incomplete')
    if removed:
        if removed & tables:
            raise RuntimeError("Removed chatbot tables remain")
        if connection.execute(text("SELECT count(*) FROM pg_namespace WHERE nspname = ANY(:names)"),
                              {"names": list(RUNNER_SCHEMAS)}).scalar_one():
            raise RuntimeError("Runner schemas remain")
        if connection.execute(text("SELECT count(*) FROM pg_roles WHERE rolname = ANY(:names)"),
                              {"names": list(RUNNER_ROLES)}).scalar_one():
            raise RuntimeError("Runner roles remain")
        for name in removed:
            expected.pop(name)
    audit = None
    if since(marker, '0011_ui_feedback'):
        # #119 R2: 0011 changes no table (credentials stays as #104 D2 left it); it adds only the audit function.
        audit =reviewed_function(connection, AUDIT_FUNCTION, 'research_0011_ui_feedback.sql', '$audit$')
    actual = table_contracts(connection, expected)
    for name, contract in expected.items():
        if canonical(actual[name]) != canonical(contract):
            raise RuntimeError("Research structure does not match reviewed migration")
    if connection.execute(text("""
        SELECT count(*) FROM pg_constraint c JOIN pg_namespace n ON n.oid=c.connamespace
        WHERE n.nspname='research' AND (NOT c.convalidated OR c.condeferrable)
    """)).scalar_one():
        raise RuntimeError("Research constraints must be validated and immediate")
    if connection.execute(text("""
        SELECT count(*) FROM pg_index i JOIN pg_class c ON c.oid=i.indrelid
        JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname='research' AND (NOT i.indisvalid OR NOT i.indisready OR NOT i.indimmediate)
    """)).scalar_one():
        raise RuntimeError("Research indexes must be valid and immediate")
    if not check_privileges:
        return marker  # Explicit isolated restore operator only; runtime callers always check grants.
    if not connection.execute(text("SELECT has_schema_privilege('anxious_api','research','USAGE')")).scalar_one():
        raise RuntimeError("Research schema grant is missing")
    required = {"items": {"SELECT", "INSERT", "UPDATE"}, "relations": {"SELECT", "INSERT", "UPDATE"},
                "versions": {"SELECT", "INSERT"}, "idempotency": {"SELECT", "INSERT"}, "alembic_version": {"SELECT"}}
    if since(marker, '0003_sessions') and "conversations" not in removed:
        if "conversations" not in tables:
            raise RuntimeError("Conversation schema is incomplete")
        required["conversations"] = {"SELECT", "INSERT", "UPDATE"}
    if since(marker, '0004_publication'):
        required.update(publications={"SELECT", "INSERT"}, publication_heads={"SELECT", "INSERT", "UPDATE"})
        if not connection.execute(text("SELECT has_function_privilege('anxious_api',:oid,'EXECUTE')"), {"oid": function.oid}).scalar_one():
            raise RuntimeError("Membership execute grant is missing")
        if connection.execute(text("SELECT count(*) FROM pg_proc p, LATERAL aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a WHERE p.oid=:oid AND a.grantee=0 AND a.privilege_type='EXECUTE'"), {"oid": function.oid}).scalar_one():
            raise RuntimeError("Membership function must not be public")
        for column in ("role", "is_approved"):
            if connection.execute(text("SELECT has_column_privilege('anxious_api','auth.accounts',:column,'UPDATE')"), {"column": column}).scalar_one():
                raise RuntimeError("API role must not bypass membership authority")
    if since(marker, '0005_writing'):
        required.update(document_drafts={'SELECT', 'INSERT', 'UPDATE'}, document_proposals={'SELECT', 'INSERT', 'UPDATE'})
    if since(marker, '0006_posts'):
        required.update(post_images={'SELECT', 'INSERT', 'UPDATE'}, posts={'SELECT', 'INSERT', 'UPDATE'}, post_drafts={'SELECT', 'INSERT', 'UPDATE'},
                        post_versions={'SELECT', 'INSERT'}, post_proposals={'SELECT', 'INSERT', 'UPDATE'},
                        post_publications={'SELECT', 'INSERT'}, post_publication_heads={'SELECT', 'INSERT', 'UPDATE'})
    for name in removed:
        required.pop(name, None)  # #124: dropped by 0012 with their grants
    if since(marker, '0007_post_blocks'):
        required['post_markdown_backups'] = set()
    if since(marker, '0009_research_pats'):
        required.update(credentials={'SELECT', 'INSERT', 'UPDATE'}, pat_issuances={'SELECT', 'INSERT'}, pat_audit={'SELECT', 'INSERT'})
    if since(marker, '0013_post_comments'):
        # #137: rows a person deletes for good; every other table but 0014's two keeps its history.
        required.update({name: {'SELECT', 'INSERT', 'UPDATE', 'DELETE'} for name in ('post_comments', 'post_comment_replies')})
    if since(marker, '0014_material_attachments'):
        # #106: a deleted attachment stays as a tombstone; its ledger row and page texts really go.
        required.update({name: {'SELECT', 'INSERT', 'UPDATE', 'DELETE'} for name in ('attachment_objects', 'attachment_pages')},
                        attachments={'SELECT', 'INSERT', 'UPDATE'})
    if audit is not None:
        executable_by_api_only(connection, audit, "Membership audit")
    # Check effective table AND column privileges (including inherited grants).
    # Batch the matrix rather than issuing a separate query for every cell.
    privileges = connection.execute(text("""
        SELECT c.relname, p.permission,
               has_table_privilege('anxious_api',c.oid,p.permission) AS table_granted,
               CASE WHEN p.permission IN ('SELECT','INSERT','UPDATE')
                    THEN has_any_column_privilege('anxious_api',c.oid,p.permission)
                    ELSE false END AS column_granted
        FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
        CROSS JOIN (VALUES ('SELECT'),('INSERT'),('UPDATE'),('DELETE'),('TRUNCATE')) p(permission)
        WHERE n.nspname='research' AND c.relname = ANY(:tables)
    """), {"tables": list(required)}).all()
    if len(privileges) != 5 * len(required):
        raise RuntimeError("Research privilege matrix is incomplete")
    for row in privileges:
        allowed = row.permission in required[row.relname]
        if row.table_granted != allowed or (not allowed and row.column_granted):
            raise RuntimeError("Research application privileges do not match reviewed grants")
    return marker
