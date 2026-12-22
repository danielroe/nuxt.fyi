-- Known Nuxt modules read from the page markup on a confirmed hit, e.g. '@nuxt/ui'. NULL
-- until a scan reads the markup; an empty array means it was read and nothing matched.
ALTER TABLE scans ADD COLUMN modules text[];
