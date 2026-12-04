-- Checkpoint A: Session Families, Rotating Refresh Tokens, Single-Use Password Resets,
-- Durable Atomic Auth Rate Limits, and Transactional Email Delivery Logs.
-- Review carefully on staging before production apply.
--
-- Rollback Note (run only after backup if reverting Checkpoint A):
--   DROP TABLE IF EXISTS `email_delivery_logs`;
--   DROP TABLE IF EXISTS `auth_rate_limits`;
--   DROP TABLE IF EXISTS `password_reset_tokens`;
--   DROP TABLE IF EXISTS `auth_refresh_tokens`;
--   DROP TABLE IF EXISTS `auth_sessions`;

CREATE TABLE `auth_sessions` (
	`family_id` varchar(36) NOT NULL,
	`user_id` varchar(36) NOT NULL,
	`revoked_at` datetime NULL,
	`revoke_reason` varchar(64) NULL,
	`user_agent` varchar(255) NULL,
	`ip_hash` varchar(64) NULL,
	`last_used_at` timestamp NOT NULL DEFAULT (now()),
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `auth_sessions_family_id` PRIMARY KEY(`family_id`),
	CONSTRAINT `fk_auth_sessions_user` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE CASCADE
);
CREATE INDEX `auth_sessions_user_revoked_idx` ON `auth_sessions` (`user_id`, `revoked_at`);

CREATE TABLE `auth_refresh_tokens` (
	`id` varchar(36) NOT NULL,
	`family_id` varchar(36) NOT NULL,
	`user_id` varchar(36) NOT NULL,
	`token_hash` varchar(64) NOT NULL,
	`replaced_by_id` varchar(36) NULL,
	`expires_at` datetime NOT NULL,
	`used_at` datetime NULL,
	`revoked_at` datetime NULL,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `auth_refresh_tokens_id` PRIMARY KEY(`id`),
	CONSTRAINT `fk_auth_refresh_tokens_family` FOREIGN KEY (`family_id`) REFERENCES `auth_sessions`(`family_id`) ON DELETE CASCADE,
	CONSTRAINT `fk_auth_refresh_tokens_user` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE CASCADE
);
CREATE UNIQUE INDEX `auth_refresh_token_hash_idx` ON `auth_refresh_tokens` (`token_hash`);
CREATE INDEX `auth_refresh_family_idx` ON `auth_refresh_tokens` (`family_id`, `revoked_at`);
CREATE INDEX `auth_refresh_user_idx` ON `auth_refresh_tokens` (`user_id`);

CREATE TABLE `password_reset_tokens` (
	`id` varchar(36) NOT NULL,
	`user_id` varchar(36) NOT NULL,
	`token_hash` varchar(64) NOT NULL,
	`expires_at` datetime NOT NULL,
	`used_at` datetime NULL,
	`invalidated_at` datetime NULL,
	`invalidated_reason` varchar(64) NULL,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `password_reset_tokens_id` PRIMARY KEY(`id`),
	CONSTRAINT `fk_password_reset_tokens_user` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE CASCADE
);
CREATE UNIQUE INDEX `password_reset_token_hash_idx` ON `password_reset_tokens` (`token_hash`);
CREATE INDEX `password_reset_user_active_idx` ON `password_reset_tokens` (`user_id`, `used_at`, `invalidated_at`, `expires_at`);

CREATE TABLE `auth_rate_limits` (
	`bucket_key` varchar(160) NOT NULL,
	`scope` varchar(32) NOT NULL,
	`attempts` int NOT NULL DEFAULT 0,
	`window_started_at` datetime NOT NULL,
	`locked_until` datetime NULL,
	`updated_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `auth_rate_limits_bucket_key` PRIMARY KEY(`bucket_key`)
);
CREATE INDEX `auth_rate_limits_scope_locked_idx` ON `auth_rate_limits` (`scope`, `locked_until`);

CREATE TABLE `email_delivery_logs` (
	`id` varchar(36) NOT NULL,
	`user_id` varchar(36) NULL,
	`recipient_hash` varchar(64) NOT NULL,
	`category` varchar(32) NOT NULL,
	`day_key` varchar(10) NOT NULL,
	`subject` varchar(200) NOT NULL,
	`provider` varchar(32) NULL,
	`provider_message_id` varchar(160) NULL,
	`status` varchar(32) NOT NULL,
	`attempts` int NOT NULL DEFAULT 0,
	`max_attempts` int NOT NULL DEFAULT 5,
	`last_error` varchar(255) NULL,
	`encrypted_payload` text NULL,
	`expires_at` datetime NULL,
	`next_retry_at` datetime NULL,
	`sent_at` datetime NULL,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	`updated_at` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `email_delivery_logs_id` PRIMARY KEY(`id`),
	CONSTRAINT `fk_email_delivery_logs_user` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE SET NULL
);
CREATE INDEX `email_delivery_retry_idx` ON `email_delivery_logs` (`status`, `next_retry_at`, `attempts`);
CREATE INDEX `email_delivery_quota_idx` ON `email_delivery_logs` (`day_key`, `category`, `status`);
CREATE INDEX `email_delivery_user_idx` ON `email_delivery_logs` (`user_id`, `created_at`);
