-- A person may now belong to more than one company: accepting an invitation
-- adds a membership, and the company picker chooses which one each connection
-- works in. The one-company index from 2026-12-04 is therefore dropped.
--
-- Review existing data before applying this to a database that relied on the
-- index: no duplicates exist, because the index prevented them. The rule that
-- made the index necessary is now replaced by an explicit choice per
-- connection, recorded in the session and frozen into the OAuth grant.
DROP INDEX IF EXISTS "member_userId_unique_idx";
