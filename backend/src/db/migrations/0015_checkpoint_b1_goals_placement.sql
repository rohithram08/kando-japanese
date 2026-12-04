-- Checkpoint B1: Server-side daily goals & server-graded JLPT placement
-- Additive migration compatible with MySQL 8.0 and TiDB Cloud.

ALTER TABLE `users`
  ADD COLUMN `timezone_user_set` boolean NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS `user_daily_goals` (
  `id` varchar(36) NOT NULL,
  `user_id` varchar(36) NOT NULL,
  `day_key` varchar(10) NOT NULL,
  `targets_json` text NOT NULL,
  `dismissed_at` datetime DEFAULT NULL,
  `updated_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `user_daily_goals_user_day_idx` (`user_id`, `day_key`),
  CONSTRAINT `fk_user_daily_goals_user` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS `placement_questions` (
  `id` varchar(64) NOT NULL,
  `target_level` varchar(8) NOT NULL,
  `category` varchar(32) NOT NULL,
  `question` text NOT NULL,
  `question_romaji` text,
  `options_json` text NOT NULL,
  `correct_option_index` int NOT NULL,
  `explanation` text NOT NULL,
  `is_active` boolean NOT NULL DEFAULT true,
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `placement_questions_level_active_idx` (`target_level`, `is_active`)
);

CREATE TABLE IF NOT EXISTS `placement_attempts` (
  `id` varchar(36) NOT NULL,
  `user_id` varchar(36) NOT NULL,
  `target_level` varchar(8) NOT NULL,
  `local_day_key` varchar(10) NOT NULL,
  `question_ids_json` text NOT NULL,
  `option_orders_json` text NOT NULL,
  `answers_json` text,
  `issued_at` datetime NOT NULL,
  `submitted_at` datetime DEFAULT NULL,
  `score` int DEFAULT NULL,
  `total_questions` int NOT NULL,
  `passed` boolean DEFAULT NULL,
  PRIMARY KEY (`id`),
  KEY `placement_attempts_user_level_idx` (`user_id`, `target_level`, `issued_at`),
  KEY `placement_attempts_user_day_idx` (`user_id`, `local_day_key`),
  CONSTRAINT `fk_placement_attempts_user` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE
);

-- Rollback SQL (run manually only if reverting Checkpoint B1):
-- DROP TABLE IF EXISTS `placement_attempts`;
-- DROP TABLE IF EXISTS `placement_questions`;
-- DROP TABLE IF EXISTS `user_daily_goals`;
-- ALTER TABLE `users` DROP COLUMN `timezone_user_set`;
