-- Checkpoint C: Paginated inbox index for user_alerts
-- Additive migration compatible with MySQL 8.0 and TiDB Cloud.

CREATE INDEX `user_alerts_recipient_created_idx` ON `user_alerts` (`recipient_id`, `created_at`);

-- Rollback SQL (run manually only if reverting Checkpoint C):
-- DROP INDEX `user_alerts_recipient_created_idx` ON `user_alerts`;
