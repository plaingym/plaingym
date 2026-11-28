-- SPDX-License-Identifier: AGPL-3.0-only
CREATE INDEX "class_credit_entries_lot_idx" ON "class_credit_entries" USING btree ("gym_id","lot_id") WHERE "class_credit_entries"."lot_id" is not null;
