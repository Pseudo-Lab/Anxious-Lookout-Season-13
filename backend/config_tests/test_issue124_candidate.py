"""#124 B5: the candidate check derives only the candidate URLs and refuses the live database."""
import pytest

from ops.issue124_candidate import API_ROLE, candidate_urls, compare_images, main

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
        main(['--database', 'restore_124', '--marker', '0011_ui_feedback', '--inventory', '/x'])
