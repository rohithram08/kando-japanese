-- Checkpoint B3: Idempotent XP award claims & daily XP cap
-- Additive migration compatible with MySQL 8.0 and TiDB Cloud.

CREATE TABLE IF NOT EXISTS `xp_award_claims` (
  `claim_key` varchar(160) NOT NULL,
  `user_id` varchar(36) NOT NULL,
  `source` varchar(32) NOT NULL,
  `xp_awarded` int NOT NULL,
  `day_key` varchar(10) NOT NULL,
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`claim_key`),
  KEY `xp_award_claims_user_day_idx` (`user_id`, `day_key`),
  CONSTRAINT `fk_xp_award_claims_user` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE
);

-- Rollback SQL (run manually only if reverting Checkpoint B3):
-- DROP TABLE IF EXISTS `xp_award_claims`;
