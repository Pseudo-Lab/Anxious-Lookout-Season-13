FROM python:3.13-slim-bookworm@sha256:a1165e272e578941b84abc79e4ab38a0305cd12803a5c4247979ac7655f4d641 AS runtime
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
WORKDIR /app
COPY backend/requirements.lock /tmp/requirements.lock
RUN pip install --no-cache-dir --disable-pip-version-check -r /tmp/requirements.lock
COPY backend/app /app/app
COPY backend/ops /app/ops
COPY backend/client /app/client
COPY backend/db /app/db
COPY backend/alembic /app/alembic
COPY backend/research_alembic /app/research_alembic
ARG APP_GIT_SHA
ARG APP_BUILT_AT
RUN APP_GIT_SHA="$APP_GIT_SHA" APP_BUILT_AT="$APP_BUILT_AT" python -m app.write_release
RUN mkdir -p /var/lib/posts/images && chown 10001:10001 /var/lib/posts/images && chmod 700 /var/lib/posts/images
USER 10001:10001
# One public listener (app/serve.py); the internal runner-callback listener 8081 is gone (#124).
EXPOSE 8080
CMD ["python", "-m", "app.serve"]

FROM runtime AS test
USER root
COPY backend/requirements-test.lock /tmp/requirements-test.lock
RUN pip install --no-cache-dir --disable-pip-version-check -r /tmp/requirements-test.lock
COPY backend/tests /app/tests
COPY backend/contracts /app/contracts
COPY infra/hosting/db-backup.sh /app/ops/db-backup.sh
COPY --chmod=755 backend/tests/fixtures/docker /usr/local/bin/docker
USER 10001:10001
CMD ["pytest", "-q", "-p", "no:cacheprovider", "/app/tests"]
