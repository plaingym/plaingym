-- SPDX-License-Identifier: AGPL-3.0-only
CREATE INDEX "class_bookings_session_created_idx" ON "class_bookings" USING btree ("gym_id","session_id","created_at");
