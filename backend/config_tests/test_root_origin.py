"""HTTP/session origin boundary (the Codex personal-origin admission is gone with #124)."""
from app.main import session_digest

ORIGIN = "https://existing.example.invalid"


def test_http_session_cannot_be_adopted_by_https_origin():
    token = "disposable-existing-session"
    assert session_digest(token, ORIGIN) != session_digest(token, ORIGIN.replace("https:", "http:"))
