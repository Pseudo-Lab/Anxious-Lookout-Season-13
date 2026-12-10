"""#124 B5: check a restored DB candidate and its image PVC copy together, inside the operator Pod.

python -B -m ops.issue124_candidate --database restore_124_YYYYMMDD --marker 0011_ui_feedback \
    --inventory /run/backup/inventory.json --confirm-isolated-candidate

Inputs: ADMIN_DATABASE_URL(_FILE) and API_DATABASE_PASSWORD(_FILE) from the hosting-ops Secret, and
POST_IMAGE_ROOT pointing at the mounted candidate PVC copy. The candidate URL is the admin URL with only
the database name replaced; the live database name is refused. Steps, all on the candidate:
  1. app.restore_research.restore_candidate (reviewed grants; the existing procedure, unchanged);
  2. as the API role: validate_research equals --marker and check_ready passes;
  3. as the API role: ops.post_image_inventory over the candidate copy equals the saved live inventory
     (active IDs, sizes, hashes; missing or corrupt bytes fail).
Prints one JSON line with names and counts only; any failure exits non-zero. Never touches the live DB.
"""
import argparse
import json
import re
import sys

from sqlalchemy import create_engine
from sqlalchemy.engine import make_url
from sqlalchemy.orm import Session
from sqlalchemy.pool import NullPool

API_ROLE = 'anxious_api'


def candidate_urls(admin_url, password, database):
    if not re.fullmatch(r'restore_[a-z0-9_]+', database):
        raise ValueError('An explicit restore_* candidate name is required')
    admin = make_url(admin_url)
    if not admin.database or admin.database == database or admin.database.startswith('restore_'):
        raise ValueError('The admin URL must name the live database, and the candidate must differ from it')
    if len(password) < 16:
        raise ValueError('The API role password is required')
    restore = admin.set(database=database)
    return restore, restore.set(username=API_ROLE, password=password)


def compare_images(expected, result):
    if expected.get('images') != result.get('images'):
        raise RuntimeError('Image inventory mismatch')
    return len(result['images'])


def run(database, marker, inventory_path):
    from app.database import check_ready
    from app.research_schema_contract import SERVED, validate_research
    from app.restore_research import restore_candidate
    from app.settings import secret
    from ops.post_image_inventory import inventory
    if marker not in SERVED:
        raise ValueError('The marker must be a revision this image serves')
    password = secret('API_DATABASE_PASSWORD')
    restore, api_url = candidate_urls(secret('ADMIN_DATABASE_URL'), password, database)
    with open(inventory_path) as source:
        expected = json.load(source)
    restored = restore_candidate(restore.render_as_string(hide_password=False), password, database)
    if restored != marker:
        raise RuntimeError('Candidate marker differs from the backup marker')
    api = create_engine(api_url, poolclass=NullPool, hide_parameters=True, connect_args={'connect_timeout': 3})
    try:
        with api.connect() as connection:
            if connection.exec_driver_sql('SELECT current_database(), current_user').one() != (database, API_ROLE):
                raise RuntimeError('Not connected to the candidate as the API role')
            if validate_research(connection) != marker:
                raise RuntimeError('Candidate schema check failed')
        check_ready(api)
        with Session(api) as db:
            images = compare_images(expected, inventory(db))
    finally:
        api.dispose()
    return {'pass': True, 'database': database, 'marker': marker, 'images': images}


def main(argv=None):
    parser = argparse.ArgumentParser(description='#124: restore and check an isolated DB candidate with its image copy')
    parser.add_argument('--database', required=True)
    parser.add_argument('--marker', required=True)
    parser.add_argument('--inventory', required=True)
    parser.add_argument('--confirm-isolated-candidate', action='store_true', required=True)
    args = parser.parse_args(argv)
    print(json.dumps(run(args.database, args.marker, args.inventory), sort_keys=True))
    return 0


if __name__ == '__main__':
    sys.exit(main())
