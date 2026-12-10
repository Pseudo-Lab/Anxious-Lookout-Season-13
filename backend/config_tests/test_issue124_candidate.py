"""#124 B5: the candidate check derives only the candidate URLs and refuses the live database."""
import pytest

import os

from ops.issue124_candidate import API_ROLE, REMOVED_ROUTES, candidate_urls, compare_images, main, manifest, rowdiff

ADMIN = 'postgresql+psycopg://postgres:adminsecret@postgres:5432/hosting'
PASSWORD = 'p' * 24


def test_only_the_database_name_changes_and_the_api_role_is_fixed():
    restore, api = candidate_urls(ADMIN, PASSWORD, 'restore_124_20261211')
    assert restore.render_as_string(hide_password=False) == \
        'postgresql+psycopg://postgres:adminsecret@postgres:5432/restore_124_20261211'
    assert (api.username, api.password, api.database, api.host, api.port) == \
        (API_ROLE, PASSWORD, 'restore_124_20261211', 'postgres', 5432)


@pytest.mark.parametrize('admin,database,password', [
    (ADMIN, 'hosting', PASSWORD),                      # not a restore_* name
    (ADMIN, 'restore_124; DROP', PASSWORD),
    (ADMIN.replace('/hosting', '/restore_124'), 'restore_124', PASSWORD),  # admin URL already on the candidate
    (ADMIN.replace('/hosting', '/restore_old'), 'restore_124', PASSWORD),  # admin URL on another candidate
    (ADMIN.replace('/hosting', ''), 'restore_124', PASSWORD),            # no live database named
    (ADMIN, 'restore_124', 'short'),
])
def test_unsafe_inputs_refuse(admin, database, password):
    with pytest.raises(ValueError):
        candidate_urls(admin, password, database)


def test_image_inventory_must_match_exactly():
    images = [{'id': 'a', 'size': 3, 'sha256': '0' * 64}]
    assert compare_images({'images': images, 'orphans': []}, {'images': images, 'orphans': ['x']}) == 1
    for other in ([], [{'id': 'a', 'size': 4, 'sha256': '0' * 64}], images + images):
        with pytest.raises(RuntimeError):
            compare_images({'images': images}, {'images': other})


def test_confirmation_flag_is_required(capsys):
    with pytest.raises(SystemExit):
        main(['check', '--database', 'restore_124', '--marker', '0011_ui_feedback', '--inventory', '/x'])


def test_manifest_records_every_entry_without_following_links(tmp_path):
    """review B5 r1 blocker: one process, no find|sort pipeline; the data directory only, links never followed."""
    root = tmp_path / 'data'
    root.mkdir()
    (root / 'b').write_bytes(b'image bytes')
    (root / 'a').mkdir()
    (root / 'a' / 'c').write_bytes(b'')
    os.chmod(root / 'b', 0o600)
    (root / 'link').symlink_to('/etc/passwd')
    lines = manifest(str(root))
    uid_gid = f'{os.getuid()}:{os.getgid()}'
    assert [line.split('\t')[:2] for line in lines] == [['a', 'd'], ['a/c', 'f'], ['b', 'f'], ['link', 'l']]
    assert lines[2] == f'b\tf\t{uid_gid}\t0600\t11\t' + __import__('hashlib').sha256(b'image bytes').hexdigest()
    assert lines[3].endswith('\t/etc/passwd')
    assert manifest(str(root)) == lines  # deterministic
    (root / 'b').write_bytes(b'image bytez')
    assert manifest(str(root)) != lines
    with pytest.raises(RuntimeError):
        manifest(str(root / 'b'))
    with pytest.raises(OSError):
        manifest(str(tmp_path / 'missing'))


def test_rowdiff_counts_deletions_and_untimestamped_changes(tmp_path):
    before, after = tmp_path / 'before.txt', tmp_path / 'after.txt'
    before.write_text('research.items|k1|v1\nresearch.items|k2|v2\nauth.accounts|a1|x\nresearch.tags|t1|y\n')
    after.write_text('research.items|k1|v1\nresearch.items|k3|v3\nauth.accounts|a1|CHANGED\nresearch.tags|t1|y\nresearch.new|n|1\n')
    assert rowdiff(str(before), str(after)) == {
        'auth.accounts': {'added': 0, 'removed': 0, 'changed': 1},
        'research.items': {'added': 1, 'removed': 1, 'changed': 0},
        'research.new': {'added': 1, 'removed': 0, 'changed': 0}}
    assert rowdiff(str(before), str(before)) == {}
    for bad in ('research.items|k1\n', 'research.items|k1|v1\nresearch.items|k1|v2\n', 'research.items||v\n'):
        after.write_text(bad)
        with pytest.raises(RuntimeError):
            rowdiff(str(before), str(after))


def test_removed_routes_are_the_paths_before_124():
    """review B5 r1 major: the proposal and chatbot paths the pre-#124 app served (b326d38)."""
    assert set(REMOVED_ROUTES) == {
        '/api/research/sessions', '/api/research/codex/status', '/api/research/post-proposals',
        '/api/research/document-proposals', '/api/research/documents/00000000-0000-4000-8000-000000000000/proposals',
        '/api/internal/research/tools'}


def test_cli_subcommands(tmp_path, capsys):
    rows = tmp_path / 'rows.txt'
    rows.write_text('research.items|k1|v1\n')
    assert main(['rowdiff', str(rows), str(rows)]) == 0
    assert capsys.readouterr().out.strip() == '{}'
    (tmp_path / 'data').mkdir()
    assert main(['manifest', str(tmp_path / 'data')]) == 0
    with pytest.raises(SystemExit):
        main(['verify-live', '--marker', '0012_remove_chatbot', '--inventory', '/x'])  # --release is required
    with pytest.raises(ValueError):
        main(['verify-live', '--marker', '0012_remove_chatbot', '--inventory', '/x', '--release', 'b326d38'])
