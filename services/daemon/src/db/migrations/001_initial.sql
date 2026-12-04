CREATE TABLE domains (
  domain        text PRIMARY KEY,
  first_seen_at bigint NOT NULL,
  last_seen_at  bigint NOT NULL,
  seen_count    integer NOT NULL DEFAULT 1
);
CREATE INDEX domains_last_seen_at_idx ON domains (last_seen_at);

CREATE TABLE scans (
  domain             text PRIMARY KEY,
  scanned_at         bigint NOT NULL,
  is_nuxt            integer NOT NULL,
  nuxt_version       text,
  confidence         integer NOT NULL,
  signals            text NOT NULL,
  final_url          text,
  title              text,
  og_image           text,
  redirected_to      text,
  error              text,
  screenshot_key     text,
  og_image_key       text,
  nsfw_label         text,
  nsfw_score         double precision,
  nsfw_categories    text,
  nsfw_classified_at bigint,
  outcome            text,
  block_signal       text,
  http_status        integer,
  hosting_platform   text,
  hosting_cdn        text,
  alt_text           text,
  capture_quality    text,
  site_category      text,
  vision_model       text
);
CREATE INDEX scans_is_nuxt_scanned_at_idx ON scans (is_nuxt, scanned_at DESC);
CREATE INDEX scans_scanned_at_idx ON scans (scanned_at);
CREATE INDEX scans_outcome_idx ON scans (outcome);

-- A row is a claim. posted_at stays NULL until the post succeeds; a failed post deletes
-- the claim. Readers that mean "posted" must filter on posted_at IS NOT NULL.
CREATE TABLE notifications (
  domain     text NOT NULL,
  channel    text NOT NULL,
  claimed_at bigint NOT NULL,
  posted_at  bigint,
  PRIMARY KEY (domain, channel)
);

CREATE TABLE reply_requests (
  post_uri     text NOT NULL,
  post_cid     text NOT NULL,
  root_uri     text NOT NULL,
  root_cid     text NOT NULL,
  author_did   text NOT NULL,
  domain       text NOT NULL,
  requested_at bigint NOT NULL,
  replied_at   bigint,
  PRIMARY KEY (post_uri, domain)
);
CREATE INDEX reply_requests_pending_idx ON reply_requests (domain) WHERE replied_at IS NULL;

CREATE TABLE version_checks (
  id                bigserial PRIMARY KEY,
  domain            text NOT NULL,
  checked_at        bigint NOT NULL,
  is_nuxt           integer NOT NULL,
  nuxt_version      text,
  outcome           text NOT NULL,
  block_signal      text,
  last_confirmed_at bigint,
  observations      integer NOT NULL DEFAULT 1,
  UNIQUE (domain, checked_at)
);
CREATE INDEX version_checks_checked_at_idx ON version_checks (checked_at);

CREATE TABLE version_snapshots (
  taken_at bigint NOT NULL,
  label    text NOT NULL,
  count    integer NOT NULL,
  PRIMARY KEY (taken_at, label)
);

CREATE TABLE domain_events (
  domain       text NOT NULL,
  at           bigint NOT NULL,
  kind         text NOT NULL,
  from_version text,
  to_version   text,
  PRIMARY KEY (domain, at, kind)
);
CREATE INDEX domain_events_at_kind_idx ON domain_events (at, kind);

-- Only ranks for domains present in `scans` (both the domain and its `www.`-stripped
-- form), not the full Tranco top-1M list.
CREATE TABLE tranco_rank (
  domain     text PRIMARY KEY,
  rank       integer NOT NULL,
  updated_at bigint NOT NULL
);
CREATE INDEX tranco_rank_rank_idx ON tranco_rank (rank);

CREATE TABLE nuxt_versions (
  version    text PRIMARY KEY,
  updated_at bigint NOT NULL
);

-- Small key/value state: 'jetstream_cursor', 'tranco_ingested_at', 'nuxt_versions_ingested_at'.
CREATE TABLE meta (
  key        text PRIMARY KEY,
  value      text NOT NULL,
  updated_at bigint NOT NULL
);
