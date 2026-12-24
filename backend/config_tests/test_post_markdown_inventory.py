import json
import pytest
from ops.post_markdown_inventory import inspect_markdown, summarize, database_inventory


def test_conflicting_shapes_and_no_source_echo():
    source = '> # PRIVATE_TITLE\n\n- first\n\n  second\n\n```unknown\nSECRET\tCODE\n```\n\n<script>SECRET</script>\n\n![SECRET](https://private.invalid/secret)'
    counts = inspect_markdown(source)
    assert counts['quote_heading'] == 1
    assert counts['multi_paragraph_list_item'] == 1
    assert counts['code_language_downgrade'] == 1
    assert counts['control_character_documents'] == 1
    assert counts['raw_html'] == 1
    assert counts['noncanonical_image'] == 1
    output = json.dumps(summarize([source]))
    assert 'SECRET' not in output and 'private.invalid' not in output and 'PRIVATE_TITLE' not in output


def test_counts_not_unique_documents_and_invalid_content():
    result = summarize(['hello', 'hello', None])
    assert result['counts']['documents'] == 2
    assert result['counts']['non_string_content_rows'] == 1
    assert result['counts']['utf8_bytes'] == 10
    assert result['maxima']['utf8_bytes'] == 5


@pytest.mark.parametrize('marker,tables', [
    ('0011_ui_feedback', {'post_versions', 'post_drafts', 'post_proposals', 'post_publications'}),
    ('0012_remove_chatbot', {'post_versions', 'post_drafts', 'post_publications'}),  # #124: 0012 dropped post_proposals
    ('0013_post_comments', {'post_versions', 'post_drafts', 'post_publications'}),  # #137
    ('0014_material_attachments', {'post_versions', 'post_drafts', 'post_publications'}),  # #106
])
def test_database_read_only_snapshot_and_all_retained_states(marker, tables):
    calls = []
    class Rows(list):
        def scalar_one(self): return marker
    class Connection:
        def __enter__(self): return self
        def __exit__(self, *args): pass
        def begin(self): return self
        def execution_options(self, **kwargs): return self
        def execute(self, query):
            calls.append(str(query))
            return Rows([('secret',)]) if str(query).startswith('SELECT') else Rows()
    class Engine:
        def connect(self): return Connection()
    result = database_inventory(Engine())
    assert calls[0] == 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY'
    assert set(result) == tables
    assert [call for call in calls if call.startswith('SELECT')][0] == 'SELECT version_num FROM research.alembic_version'
    assert len([call for call in calls if call.startswith('SELECT')]) == 1 + len(tables)
    assert all('WHERE' not in call for call in calls)
    assert 'secret' not in json.dumps(result)



def test_table_bounds_and_canonical_image_candidate(monkeypatch):
    monkeypatch.setenv('APP_BASE_PATH', '/view')
    counts = inspect_markdown('| a | b |\n|---|---|\n| c | d |\n\n![x](/view/api/media/post-images/00000000-0000-0000-0000-000000000001)')
    assert counts['max_table_columns'] == 2
    assert counts['max_table_rows'] == 2
    assert counts['internal_image_candidate'] == 1
    assert counts['estimated_ids'] >= 11


@pytest.mark.parametrize('marker', ['9999_unknown', '0013_future', '0005_writing'])
def test_database_inventory_refuses_unknown_or_pre_post_markers(marker):
    """#124 review B4 r1: an unsupported marker must fail, not silently drop post_proposals from the counts."""
    calls = []
    class Rows(list):
        def scalar_one(self): return marker
    class Connection:
        def __enter__(self): return self
        def __exit__(self, *args): pass
        def begin(self): return self
        def execution_options(self, **kwargs): return self
        def execute(self, query):
            calls.append(str(query))
            return Rows()
    class Engine:
        def connect(self): return Connection()
    with pytest.raises(RuntimeError):
        database_inventory(Engine())
    assert not [call for call in calls if 'FROM research.post' in call]
