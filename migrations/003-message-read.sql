BEGIN;
ALTER TABLE access_grants ADD COLUMN read_messages boolean NOT NULL DEFAULT false;
ALTER TABLE disclosures ADD COLUMN operation text NOT NULL DEFAULT 'search'
  CHECK (operation IN ('search','messages.read'));
COMMIT;
