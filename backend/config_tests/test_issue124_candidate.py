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


def api_settings(**changes):
    from app.settings import Settings
    value = dict(database_url='postgresql+psycopg://unused:unused@127.0.0.1:1/unused', origin='https://m2.example.invalid',
                 oauth_mode='github', client_id='unused', client_secret='unused', transaction_key='A' * 43 + '=',
                 authorize_url='https://github.invalid/authorize', token_url='https://github.invalid/token',
                 user_url='https://github.invalid/user', trusted_proxy_cidrs=('10.42.0.0/16',))
    value.update(changes)
    return Settings(**value)


@pytest.mark.parametrize('base_path', ['', '/m2'])
def test_removed_routes_are_404_through_the_real_transport(base_path):
    """review B5 r2 blocker: GitHub OAuth mode, HTTPS origin; the transport check is passed, not disabled."""
    from app.main import create_app
    from app.serve import gate
    from ops.issue124_candidate import CONTROL_ROUTES, asgi_status, route_problems
    config = api_settings(base_path=base_path)
    app = create_app(config)
    assert route_problems(app, gate(app, base_path), base_path, config.origin) == []
    # A plain-HTTP origin, as 127.0.0.1:8080 is, is refused by the transport check: every research path is 503.
    assert asgi_status(app, 'GET', base_path + CONTROL_ROUTES[0][1], 'http://127.0.0.1:8080') == 503


def test_route_check_names_a_surviving_route_and_the_gate_masking():
    from app.main import create_app
    from app.serve import gate
    from ops.issue124_candidate import route_problems
    config = api_settings()
    app = create_app(config)

    @app.post('/api/research/sessions')
    def survivor():
        return {}

    @app.post('/api/internal/research/tools')
    def callback():
        return {}
    problems = route_problems(app, gate(app, ''), '', config.origin)
    assert 'gated POST /api/research/sessions 200' in problems and 'app POST /api/research/sessions 200' in problems
    # The gate hides the internal route; only the bare app shows it.
    assert 'app POST /api/internal/research/tools 200' in problems
    assert not any(p.startswith('gated POST /api/internal') for p in problems)


def test_old_methods_and_paths_from_b326d38():
    """review B5 r2/r3 majors: every route the pre-#124 app registered for the chatbot and proposals, with its method
    (b326d38: conversations.py 597-904, post_proposals.py 254-284, document_proposals.py 61-80, writing.py 288-307)."""
    i = '{i}'
    expected = {
        ('GET', '/api/research/codex/status'),
        ('GET', '/api/research/sessions'), ('POST', '/api/research/sessions'),
        ('GET', f'/api/research/sessions/{i}'), ('DELETE', f'/api/research/sessions/{i}'),
        ('GET', f'/api/research/sessions/{i}/items/{i}'), ('POST', f'/api/research/sessions/{i}/messages'),
        ('GET', f'/api/research/sessions/{i}/events'), ('POST', f'/api/research/sessions/{i}/interrupt'),
        ('POST', f'/api/research/sessions/{i}/restore'), ('GET', f'/api/research/sessions/{i}/research-calls'),
        ('POST', '/api/internal/research/tools'),
        ('GET', '/api/research/post-proposals'), ('GET', f'/api/research/post-proposals/{i}'),
        ('POST', f'/api/research/post-proposals/{i}/accept'), ('POST', f'/api/research/post-proposals/{i}/comparison'),
        ('POST', f'/api/research/post-proposals/{i}/discard'),
        ('GET', '/api/research/document-proposals'), ('GET', f'/api/research/document-proposals/{i}'),
        ('POST', f'/api/research/document-proposals/{i}/accept'), ('POST', f'/api/research/document-proposals/{i}/discard'),
        ('GET', f'/api/research/documents/{i}/proposals'), ('GET', f'/api/research/documents/{i}/proposals/{i}'),
        ('POST', f'/api/research/documents/{i}/proposals/{i}/accept'),
        ('POST', f'/api/research/documents/{i}/proposals/{i}/discard'),
    }
    from ops.issue124_candidate import ID
    got = {(method, path.replace(ID, i)) for method, path in REMOVED_ROUTES}
    assert len(REMOVED_ROUTES) == len(got) == 25
    assert got == expected


def test_listening_ports(tmp_path):
    from ops.issue124_candidate import listening_ports
    header = '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n'
    tcp = tmp_path / 'tcp'
    tcp.write_text(header + '   0: 00000000:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000 10001 0 1\n'
                            '   1: 0100007F:1F91 0100007F:9C40 01 00000000:00000000 00:00000000 00000000 10001 0 2\n')
    tcp6 = tmp_path / 'tcp6'
    tcp6.write_text(header + '   0: 00000000000000000000000000000000:1F91 00000000000000000000000000000000:0000 0A 0 0 0 0 0 0\n')
    assert listening_ports((str(tcp),)) == {8080}  # 8081 there is an established connection, not a listener
    assert listening_ports((str(tcp), str(tcp6))) == {8080, 8081}
    assert listening_ports((str(tcp), str(tmp_path / 'missing6'))) == {8080}
    with pytest.raises(OSError):
        listening_ports((str(tmp_path / 'missing'),))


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
