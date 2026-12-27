-- What kind of Ledger+ account this is: a PARTNERSHIP (two people sharing a group ledger) or an
-- INDIVIDUAL one (private records about people who have no account here).
--
-- Until now the two were the same account wearing different screens. Every account has a group,
-- because that is what authentication is built on, so an individual user was handed the
-- partnership dashboard - business profit, partner cards, and an invitation to share their group
-- code with a partner they do not have. The group behind an individual account is an
-- implementation detail of sign-in and must never be shown to them.
--
-- Recorded on the Ledger+ membership rather than on public."Group":
--   * public."Group" is shared with the Trackmarg transport app; this is a Ledger+ concept and
--     belongs in the schema Ledger+ owns.
--   * It is the answer to "what did this person sign up for", which is a property of their
--     membership.
--
-- Existing accounts default to 'partnership', which is exactly what they have been getting, so
-- nothing anyone is already using changes.
--
-- The effective mode is NOT this column alone: see modeOf() in services/serializers.ts. A group
-- that has two members is a partnership whatever anyone signed up as, because the second person
-- is real and both of them need the partner screens.

ALTER TABLE "ledger"."LedgerMember"
    ADD COLUMN "mode" TEXT NOT NULL DEFAULT 'partnership';

ALTER TABLE "ledger"."LedgerMember"
    ADD CONSTRAINT "LedgerMember_mode_valid" CHECK ("mode" IN ('partnership', 'individual'));

-- An individual account is a party of one by definition. This does not enforce that (a joiner
-- is handled by flipping both members to the partnership screens, not by refusing the join), but
-- it does make the common query cheap.
CREATE INDEX "LedgerMember_mode_idx" ON "ledger"."LedgerMember"("mode") WHERE "mode" = 'individual';
