-- Checkpoint G1: Koe Lab AI pronunciation consent, durable quotas, and My Tough Words
-- Idempotent, additive migration compatible with MySQL 8.0 and TiDB Cloud.

CREATE TABLE IF NOT EXISTS `user_koe_consents` (
  `user_id` varchar(36) NOT NULL PRIMARY KEY,
  `consented_at` datetime NULL,
  `revoked_at` datetime NULL,
  `updated_at` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT `fk_koe_consents_user` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS `koe_ai_quotas` (
  `quota_key` varchar(120) NOT NULL PRIMARY KEY,
  `scope` varchar(16) NOT NULL,
  `day_key` varchar(10) NOT NULL,
  `used_count` int NOT NULL DEFAULT 0,
  `updated_at` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
  INDEX `koe_ai_quotas_day_idx` (`day_key`, `scope`)
);

CREATE TABLE IF NOT EXISTS `user_koe_tough_words` (
  `id` varchar(36) NOT NULL PRIMARY KEY,
  `user_id` varchar(36) NOT NULL,
  `word_key` varchar(160) NOT NULL,
  `japanese` varchar(120) NOT NULL,
  `reading` varchar(120) NOT NULL,
  `romaji` varchar(160) NOT NULL DEFAULT '',
  `meaning` varchar(255) NOT NULL DEFAULT '',
  `last_score` int NOT NULL DEFAULT 0,
  `attempts` int NOT NULL DEFAULT 1,
  `mastered` boolean NOT NULL DEFAULT false,
  `updated_at` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE INDEX `user_koe_tough_words_user_word_uq` (`user_id`, `word_key`),
  INDEX `user_koe_tough_words_user_mastered_idx` (`user_id`, `mastered`, `last_score`),
  CONSTRAINT `fk_koe_tough_words_user` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE CASCADE
);

-- Rollback SQL (run manually only if reverting Checkpoint G1):
-- DROP TABLE IF EXISTS `user_koe_tough_words`;
-- DROP TABLE IF EXISTS `koe_ai_quotas`;
-- DROP TABLE IF EXISTS `user_koe_consents`;
