-- A message a handler has committed to publishing. published_at stays NULL until the
-- queue accepts it; the outbox cron publishes rows left unpublished.
CREATE TABLE outbox (
  id              bigserial PRIMARY KEY,
  topic           text NOT NULL,
  payload         text NOT NULL,
  idempotency_key text NOT NULL,
  created_at      bigint NOT NULL,
  published_at    bigint,
  attempts        integer NOT NULL DEFAULT 0,
  last_error      text,
  UNIQUE (idempotency_key)
);
CREATE INDEX outbox_unpublished_idx ON outbox (created_at) WHERE published_at IS NULL;
