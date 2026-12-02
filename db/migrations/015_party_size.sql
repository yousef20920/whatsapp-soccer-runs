-- Bring friends: one player can hold and pay for up to 4 spots on a game (themselves plus 3 friends).
ALTER TABLE registrations ADD COLUMN IF NOT EXISTS party_size INT NOT NULL DEFAULT 1;
ALTER TABLE registrations DROP CONSTRAINT IF EXISTS registrations_party_size_check;
ALTER TABLE registrations ADD CONSTRAINT registrations_party_size_check CHECK (party_size BETWEEN 1 AND 4);
-- How many spots each payment covered, for payout and roster counts.
ALTER TABLE payments ADD COLUMN IF NOT EXISTS spots INT NOT NULL DEFAULT 1;
