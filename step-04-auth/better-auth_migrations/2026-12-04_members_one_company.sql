-- Keep the Step 04 rule of one company per user true even if two invitations
-- are accepted at the same time. Existing duplicate memberships must be
-- reviewed before applying this migration to a database with legacy data.
CREATE UNIQUE INDEX IF NOT EXISTS "member_userId_unique_idx" ON "member" ("userId");
