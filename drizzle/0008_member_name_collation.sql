-- Sorts members by name as gdgoc-web does (Intl.Collator "id-ID", base sensitivity, numeric): case and accents ignored,
-- "Adi 9" before "Adi 10". Not deterministic, so names equal under it fall through to the next ORDER BY key.
CREATE COLLATION IF NOT EXISTS "member_name" (provider = icu, locale = 'id-u-kn-true-ks-level1', deterministic = false);
