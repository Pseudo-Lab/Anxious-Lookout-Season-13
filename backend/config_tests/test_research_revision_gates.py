"""Every feature gate accepts every served research revision, and no file keeps its own copy of the list (#137 r1)."""
import ast
from pathlib import Path
from types import SimpleNamespace
import uuid

import pytest

from app import migrate, publications, research_schema_contract, writing
from app.research import ResearchError
from app.research_schema_contract import REVISIONS, SERVED, since

ROOT = Path(__file__).resolve().parents[1]


def store(marker, scalar=None):
    result = SimpleNamespace(scalar_one=lambda: marker)
    return SimpleNamespace(owner=uuid.uuid4(), db=SimpleNamespace(execute=lambda *_: result, scalar=scalar, connection=lambda: None))


def test_only_the_schema_contract_lists_revisions():
    copies = []
    for path in [*(ROOT / 'app').rglob('*.py'), *(ROOT / 'ops').rglob('*.py')]:
        if path.name == 'research_schema_contract.py': continue
        for node in ast.walk(ast.parse(path.read_text())):
            if isinstance(node, (ast.Set, ast.Tuple, ast.List)):
                values = {item.value for item in node.elts if isinstance(item, ast.Constant)}
                if len(values & set(REVISIONS)) > 1: copies.append(f'{path.relative_to(ROOT)}:{node.lineno}')
    assert copies == []
    assert migrate.RESEARCH_REVISIONS == REVISIONS and SERVED == REVISIONS[-len(SERVED):]


@pytest.mark.parametrize('marker', SERVED)
def test_document_publication_and_drafts_work_on_every_served_revision(marker, monkeypatch):
    monkeypatch.setattr(research_schema_contract, 'validate_research', lambda connection: marker)
    publications.require_publication_schema(store(marker).db)
    writing.ready(store(marker))
    version = uuid.uuid4()
    row = SimpleNamespace(id=uuid.uuid4(), version_id=version, snapshot={'publishedAt': 'now', 'materials': []})
    assert publications.owned_publication_info(store(marker, lambda query: row), SimpleNamespace(id=uuid.uuid4()))['versionId'] == str(version)


def test_gates_still_refuse_older_and_unknown_revisions(monkeypatch):
    for marker in ('0003_sessions', 'unreviewed'):
        assert not since(marker, '0004_publication')
        monkeypatch.setattr(research_schema_contract, 'validate_research', lambda connection: marker)
        with pytest.raises(ResearchError): publications.require_publication_schema(store(marker).db)
        with pytest.raises(ResearchError): writing.ready(store(marker))
        assert publications.owned_publication_info(store(marker), SimpleNamespace(id=uuid.uuid4())) is None
