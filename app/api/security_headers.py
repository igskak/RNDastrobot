"""CSP sources come exclusively from trusted build artifacts, never request data."""
import base64
import hashlib
from functools import lru_cache
from html.parser import HTMLParser
from pathlib import Path

from fastapi.openapi.docs import get_swagger_ui_html, get_swagger_ui_oauth2_redirect_html


DEFAULT_HEADERS = {
    "X-Frame-Options": "DENY",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "Strict-Transport-Security": "max-age=31536000",
    "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
}


def _hash(source):
    digest = hashlib.sha256(source.encode()).digest()
    return "'sha256-" + base64.b64encode(digest).decode() + "'"


class _Scripts(HTMLParser):
    def __init__(self):
        super().__init__()
        self.hashes = set()
        self.inline = False

    def handle_starttag(self, tag, attrs):
        attributes = dict(attrs)
        self.inline = tag == "script" and "src" not in attributes and "json" not in attributes.get("type", "")

    def handle_data(self, data):
        if self.inline and data.strip():
            self.hashes.add(_hash(data))

    def handle_endtag(self, tag):
        self.inline = False


@lru_cache(maxsize=1)
def docs_policy(openapi_url, redirect_url):
    scripts = _Scripts()
    swagger = get_swagger_ui_html(openapi_url=openapi_url, title="API", oauth2_redirect_url=redirect_url)
    for page in (swagger, get_swagger_ui_oauth2_redirect_html()):
        scripts.feed(page.body.decode())
    return (
        "default-src 'self'; base-uri 'self'; object-src 'none'; frame-ancestors 'none'; "
        "script-src 'self' https://cdn.jsdelivr.net/npm/swagger-ui-dist@5/swagger-ui-bundle.js "
        "https://cdn.jsdelivr.net/npm/redoc@next/bundles/redoc.standalone.js "
        + " ".join(sorted(scripts.hashes))
        + "; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://cdn.jsdelivr.net; "
        "font-src 'self' data: https://fonts.gstatic.com; img-src 'self' data: https:; worker-src 'self' blob:"
    )


@lru_cache(maxsize=1)
def document_policy(frontend):
    scripts = _Scripts()
    for path in Path(frontend).rglob("*.html"):
        scripts.feed(path.read_text(encoding="utf-8"))
        scripts.close()
        scripts.reset()
    return (
        "default-src 'self'; base-uri 'self'; object-src 'none'; frame-ancestors 'none'; "
        "script-src 'self' https://www.googletagmanager.com https://eu-assets.i.posthog.com "
        "https://static.cloudflareinsights.com https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.119.0/dist/umd/supabase.js "
        "https://cdn.jsdelivr.net/npm/livekit-client/dist/livekit-client.umd.min.js "
        "https://cdn.jsdelivr.net/npm/fullcalendar@6.1.15/index.global.min.js "
        + " ".join(sorted(scripts.hashes))
        + "; script-src-attr 'unsafe-hashes' " + _hash("this.media='all'")
        + "; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://cdn.jsdelivr.net; "
        "font-src 'self' data: https://fonts.gstatic.com; img-src 'self' data: blob: https:; "
        "connect-src 'self' https: wss:; media-src 'self' blob: https:; worker-src 'self' blob:; "
        "frame-src 'self' https://www.googletagmanager.com"
    )
