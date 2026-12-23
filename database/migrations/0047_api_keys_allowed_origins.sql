-- Migration 0047: api_keys.allowed_origins (issue #1023)
--
-- A browser-shipped API key can be copied and used from any other site or
-- script. This mirrors the pattern several other browser-facing data APIs
-- (maps, analytics, RPC providers) use: let a key be restricted to a list
-- of allowed origins, so a copied key is useless from other websites. NULL
-- (the default) means unrestricted. Origin restriction limits casual
-- reuse; it is not authentication — a non-browser client can forge the
-- Origin header — see docs/threat-model.md.

ALTER TABLE api_keys
    ADD COLUMN IF NOT EXISTS allowed_origins TEXT[];
