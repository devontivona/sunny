-- Phones paired before anyone but the owner could sign in don't say whose they are. Name him, so that
-- from now on one that says nobody's can be refused.
UPDATE "app_devices" SET "identity" = 'owner' WHERE "identity" IS NULL;
