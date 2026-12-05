import { mysqlTable, varchar, int, text, boolean, datetime, date, float, timestamp, primaryKey, index, uniqueIndex } from 'drizzle-orm/mysql-core';
import { relations } from 'drizzle-orm';

// ─── Users ───────────────────────────────────────────────────────────────────
export const users = mysqlTable('users', {
  id: varchar('id', { length: 36 }).primaryKey(), // UUID
  email: varchar('email', { length: 255 }).notNull().unique(),
  username: varchar('username', { length: 100 }).notNull(),
  passwordHash: varchar('password_hash', { length: 255 }).notNull(),
  nativeLanguage: varchar('native_language', { length: 50 }).default('English'),
  // XP-derived JLPT rank (auto-updated by the progress routes). Display only.
  currentLevel: varchar('current_level', { length: 10 }).default('N5'),
  // Highest JLPT level whose content the user may open (N5 -> only N5, N3 -> N5+N4+N3).
  // Changed only by the user (Settings / level-up), never by XP.
  studyLevel: varchar('study_level', { length: 10 }).default('N5').notNull(),
  avatarUrl: text('avatar_url'),
  // JSON recipe for the customizable cartoon avatar (see services/avatarConfig.ts). TEXT keeps MariaDB/MySQL/TiDB behaviour identical.
  avatarConfig: text('avatar_config'),
  // Privacy: true = hidden from leagues and leaderboards.
  leagueOptOut: boolean('league_opt_out').default(false).notNull(),
  avatarId: varchar('avatar_id', { length: 100 }),
  xpPoints: int('xp_points').default(0).notNull(),
  streakDays: int('streak_days').default(0).notNull(),
  timezone: varchar('timezone', { length: 100 }).default('UTC'),
  timezoneUserSet: boolean('timezone_user_set').default(false).notNull(),
  googleId: varchar('google_id', { length: 255 }),  // For Google OAuth
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().onUpdateNow().notNull(),
});

// ─── Lesson Progress ─────────────────────────────────────────────────────────
export const userLessonProgress = mysqlTable('user_lesson_progress', {
  userId: varchar('user_id', { length: 36 }).notNull().references(() => users.id, { onDelete: 'cascade' }),
  lessonId: varchar('lesson_id', { length: 100 }).notNull(),
  status: varchar('status', { length: 20 }).default('in_progress').notNull(),
  score: int('score').default(0),
  timeSpentSeconds: int('time_spent_seconds').default(0),
  lastAccessedAt: timestamp('last_accessed_at').defaultNow(),
  completedAt: timestamp('completed_at'),
}, (table) => ({
  pk: primaryKey({ columns: [table.userId, table.lessonId] }),
}));

// ─── Kanji Progress ──────────────────────────────────────────────────────────
export const userKanjiProgress = mysqlTable('user_kanji_progress', {
  userId: varchar('user_id', { length: 36 }).notNull().references(() => users.id, { onDelete: 'cascade' }),
  kanjiId: varchar('kanji_id', { length: 100 }).notNull(),
  recognitionLevel: int('recognition_level').default(0).notNull(),
  mastered: boolean('mastered').default(false),
  reviewCount: int('review_count').default(0),
  lastReviewedAt: timestamp('last_reviewed_at'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => ({
  pk: primaryKey({ columns: [table.userId, table.kanjiId] }),
}));

// ─── Vocabulary Progress ─────────────────────────────────────────────────────
export const userVocabularyProgress = mysqlTable('user_vocabulary_progress', {
  userId: varchar('user_id', { length: 36 }).notNull().references(() => users.id, { onDelete: 'cascade' }),
  vocabularyId: varchar('vocabulary_id', { length: 100 }).notNull(),
  masteryLevel: int('mastery_level').default(0).notNull(),
  mastered: boolean('mastered').default(false),
  reviewCount: int('review_count').default(0),
  lastReviewedAt: timestamp('last_reviewed_at'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => ({
  pk: primaryKey({ columns: [table.userId, table.vocabularyId] }),
}));

// ─── Grammar Progress ────────────────────────────────────────────────────────
export const userGrammarProgress = mysqlTable('user_grammar_progress', {
  userId: varchar('user_id', { length: 36 }).notNull().references(() => users.id, { onDelete: 'cascade' }),
  grammarId: varchar('grammar_id', { length: 100 }).notNull(),
  status: varchar('status', { length: 20 }).default('studied').notNull(),
  mastered: boolean('mastered').default(false).notNull(),
  studyCount: int('study_count').default(1).notNull(),
  lastStudiedAt: timestamp('last_studied_at').defaultNow(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => ({
  pk: primaryKey({ columns: [table.userId, table.grammarId] }),
  userGrammarStatusIdx: index('user_grammar_status_idx').on(table.userId, table.status),
}));

// ─── Streaks ─────────────────────────────────────────────────────────────────
export const userStreaks = mysqlTable('user_streaks', {
  userId: varchar('user_id', { length: 36 }).notNull().references(() => users.id, { onDelete: 'cascade' }),
  date: date('date', { mode: 'string' }).notNull(),
  lessonsCompleted: int('lessons_completed').default(0),
  minutesStudied: int('minutes_studied').default(0),
  xp: int('xp').default(0),
}, (table) => ({
  pk: primaryKey({ columns: [table.userId, table.date] }),
}));

// XP ledger: append-only record of every XP award. users.xp_points stays the fast total;
// this table is the auditable source for weekly leagues, rival battles and anti-cheat.
export const xpEvents = mysqlTable('xp_events', {
  id: varchar('id', { length: 36 }).primaryKey(),
  userId: varchar('user_id', { length: 36 }).notNull().references(() => users.id, { onDelete: 'cascade' }),
  amount: int('amount').notNull(),
  source: varchar('source', { length: 32 }).notNull(),
  refId: varchar('ref_id', { length: 100 }),
  minutes: int('minutes').notNull().default(0),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => ({
  userTimeIdx: index('xp_events_user_time_idx').on(table.userId, table.createdAt),
  timeIdx: index('xp_events_time_idx').on(table.createdAt),
}));

// ─── Leagues ─────────────────────────────────────────────────────────────────
// Weekly leagues (see services/leagueRules.ts). A learner sits on one of 15 rungs; each week they
// are placed in a cohort of up to 30 learners on the same rung and ranked by league XP.

export const leagueMembership = mysqlTable('league_membership', {
  userId: varchar('user_id', { length: 36 }).primaryKey().references(() => users.id, { onDelete: 'cascade' }),
  rung: int('rung').notNull().default(0),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

export const leagueWeeks = mysqlTable('league_weeks', {
  /** IST Monday date, e.g. 2026-10-19 */
  id: varchar('id', { length: 10 }).primaryKey(),
  startsAt: timestamp('starts_at').notNull(),
  endsAt: timestamp('ends_at').notNull(),
  settledAt: timestamp('settled_at'),
});

export const leagueCohorts = mysqlTable('league_cohorts', {
  id: varchar('id', { length: 36 }).primaryKey(),
  weekId: varchar('week_id', { length: 10 }).notNull(),
  rung: int('rung').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => ({
  weekRungIdx: index('league_cohorts_week_rung_idx').on(table.weekId, table.rung),
}));

export const leagueEntries = mysqlTable('league_entries', {
  id: varchar('id', { length: 36 }).primaryKey(),
  cohortId: varchar('cohort_id', { length: 36 }).notNull(),
  weekId: varchar('week_id', { length: 10 }).notNull(),
  userId: varchar('user_id', { length: 36 }).notNull().references(() => users.id, { onDelete: 'cascade' }),
  rungStart: int('rung_start').notNull(),
  /** Final league XP, rank and outcome - filled in when the week is settled. */
  xp: int('xp'),
  rank: int('rank'),
  outcome: varchar('outcome', { length: 10 }),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => ({
  weekUserUnique: uniqueIndex('league_entries_week_user').on(table.weekId, table.userId),
  cohortIdx: index('league_entries_cohort_idx').on(table.cohortId),
  userIdx: index('league_entries_user_idx').on(table.userId, table.weekId),
}));

// ─── Badges ──────────────────────────────────────────────────────────────────
export const userBadges = mysqlTable('user_badges', {
  id: varchar('id', { length: 36 }).primaryKey(),
  userId: varchar('user_id', { length: 36 }).notNull().references(() => users.id, { onDelete: 'cascade' }),
  badgeType: varchar('badge_type', { length: 100 }).notNull(),
  badgeName: varchar('badge_name', { length: 200 }),
  awardedAt: timestamp('awarded_at').defaultNow().notNull(),
}, (table) => ({
  userBadgeUnique: uniqueIndex('user_badge_unique').on(table.userId, table.badgeType),
}));

// ─── SRS Cards ───────────────────────────────────────────────────────────────
export const srsCards = mysqlTable('srs_cards', {
  id: varchar('id', { length: 36 }).primaryKey(),
  userId: varchar('user_id', { length: 36 }).notNull().references(() => users.id, { onDelete: 'cascade' }),
  cardType: varchar('card_type', { length: 20 }).notNull(), // 'vocabulary' | 'kanji'
  cardRefId: varchar('card_ref_id', { length: 100 }).notNull(), // references vocab/kanji ID
  easeFactor: float('ease_factor').default(2.5).notNull(),
  intervalDays: int('interval_days').default(0).notNull(),
  repetitions: int('repetitions').default(0).notNull(),
  nextReviewDate: date('next_review_date').notNull(),
  lastReviewDate: date('last_review_date'),
  isMastered: boolean('is_mastered').default(false).notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => ({
  userCardUnique: uniqueIndex('user_card_unique').on(table.userId, table.cardType, table.cardRefId),
  dueCardsIdx: index('due_cards_idx').on(table.userId, table.isMastered, table.nextReviewDate),
}));

// ─── Sensei Conversations ──────────────────────────────────────────────────────
export const senseiConversations = mysqlTable('sensei_conversations', {
  id: varchar('id', { length: 36 }).primaryKey(),
  userId: varchar('user_id', { length: 36 }).notNull().references(() => users.id, { onDelete: 'cascade' }),
  role: varchar('role', { length: 20 }).notNull(), // 'user' | 'assistant'
  content: text('content').notNull(),
  intent: varchar('intent', { length: 50 }),
  emotion: varchar('emotion', { length: 30 }),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => ({
  userCreatedIdx: index('user_created_idx').on(table.userId, table.createdAt),
}));

// ─── Sensei Tour Progress ────────────────────────────────────────────────────
export const senseiTourProgress = mysqlTable('sensei_tour_progress', {
  userId: varchar('user_id', { length: 36 }).primaryKey().references(() => users.id, { onDelete: 'cascade' }),
  currentStep: int('current_step').default(0).notNull(),
  completed: boolean('completed').default(false).notNull(),
  skipped: boolean('skipped').default(false).notNull(),
  startedAt: timestamp('started_at').defaultNow(),
  completedAt: timestamp('completed_at'),
});

// ─── Reading Progress ────────────────────────────────────────────────────────
export const userReadingProgress = mysqlTable('user_reading_progress', {
  id: varchar('id', { length: 36 }).primaryKey(), // UUID
  userId: varchar('user_id', { length: 36 }).notNull().references(() => users.id, { onDelete: 'cascade' }),
  storyId: varchar('story_id', { length: 100 }).notNull(),
  status: varchar('status', { length: 20 }).default('in_progress').notNull(), // 'in_progress' | 'completed'
  lastSentenceIndex: int('last_sentence_index').default(0).notNull(),
  quizScore: int('quiz_score').default(0), // percentage
  completedAt: timestamp('completed_at'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().onUpdateNow().notNull(),
}, (table) => ({
  userStoryUnique: uniqueIndex('user_story_unique').on(table.userId, table.storyId),
  userReadingIdx: index('user_reading_idx').on(table.userId, table.status),
}));

// ─── Social graph ────────────────────────────────────────────────────────────
// Directed "follow" edges: follower_id follows following_id (no approval step).
export const userFollows = mysqlTable('user_follows', {
  followerId: varchar('follower_id', { length: 36 }).notNull().references(() => users.id, { onDelete: 'cascade' }),
  followingId: varchar('following_id', { length: 36 }).notNull().references(() => users.id, { onDelete: 'cascade' }),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => ({
  pk: primaryKey({ columns: [table.followerId, table.followingId] }),
  followingIdx: index('user_follows_following_idx').on(table.followingId, table.createdAt),
  followerIdx: index('user_follows_follower_idx').on(table.followerId, table.createdAt),
}));

// ─── Learning attempts ───────────────────────────────────────────────────────
// One row per answered item (SRS review, quiz answer...). Powers the adaptive
// "learning insights" (services/learningInsights.ts). Append-only.
export const learningAttempts = mysqlTable('learning_attempts', {
  id: varchar('id', { length: 36 }).primaryKey(),
  userId: varchar('user_id', { length: 36 }).notNull().references(() => users.id, { onDelete: 'cascade' }),
  itemType: varchar('item_type', { length: 20 }).notNull(), // kanji | vocabulary | grammar | reading | kana
  itemId: varchar('item_id', { length: 100 }).notNull(),
  correct: boolean('correct').notNull(),
  quality: int('quality'), // 0-5 self/auto grade when available
  responseMs: int('response_ms'),
  modality: varchar('modality', { length: 20 }).default('recall').notNull(), // recall | recognition | listening | writing | reading
  localHour: int('local_hour'), // 0-23 in the learner's timezone
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => ({
  userTimeIdx: index('learning_attempts_user_time_idx').on(table.userId, table.createdAt),
  userItemIdx: index('learning_attempts_user_item_idx').on(table.userId, table.itemType, table.itemId),
}));

// ─── Peer study alerts (canned messages only; no free text) ──────────────────
export const userAlerts = mysqlTable('user_alerts', {
  id: varchar('id', { length: 36 }).primaryKey(),
  recipientId: varchar('recipient_id', { length: 36 }).notNull().references(() => users.id, { onDelete: 'cascade' }),
  senderId: varchar('sender_id', { length: 36 }).notNull().references(() => users.id, { onDelete: 'cascade' }),
  alertType: varchar('alert_type', { length: 20 }).notNull(), // study | streak | cheer | league
  createdAt: timestamp('created_at').defaultNow().notNull(),
  readAt: timestamp('read_at'),
}, (table) => ({
  inboxIdx: index('user_alerts_inbox_idx').on(table.recipientId, table.readAt, table.createdAt),
  recipientCreatedIdx: index('user_alerts_recipient_created_idx').on(table.recipientId, table.createdAt),
  senderIdx: index('user_alerts_sender_idx').on(table.senderId, table.createdAt),
}));

// ─── Study Sessions (Verified Active Practice Hours) ─────────────────────────
export const userStudySessions = mysqlTable('user_study_sessions', {
  id: varchar('id', { length: 36 }).primaryKey(),
  userId: varchar('user_id', { length: 36 }).notNull().references(() => users.id, { onDelete: 'cascade' }),
  activityType: varchar('activity_type', { length: 32 }).notNull(), // 'listening' | 'reading' | 'grammar' | 'kanji' | 'conversation'
  level: varchar('level', { length: 10 }).notNull(), // 'N5' | 'N4' | 'N3' | 'N2' | 'N1'
  itemId: varchar('item_id', { length: 128 }).notNull(),
  durationSeconds: int('duration_seconds').default(0).notNull(),
  completed: boolean('completed').default(false).notNull(),
  score: int('score'),
  metadata: text('metadata'), // JSON string
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => ({
  userCreatedIdx: index('study_sessions_user_created_idx').on(table.userId, table.createdAt),
  userActivityIdx: index('study_sessions_user_activity_idx').on(table.userId, table.activityType, table.createdAt),
}));

// ─── Listening Progress ──────────────────────────────────────────────────────
export const userListeningProgress = mysqlTable('user_listening_progress', {
  id: varchar('id', { length: 36 }).primaryKey(),
  userId: varchar('user_id', { length: 36 }).notNull().references(() => users.id, { onDelete: 'cascade' }),
  scenarioId: varchar('scenario_id', { length: 64 }).notNull(),
  level: varchar('level', { length: 10 }).notNull(),
  listenedCount: int('listened_count').default(1).notNull(),
  bestScore: int('best_score'),
  totalSeconds: int('total_seconds').default(0).notNull(),
  lastListenedAt: timestamp('last_listened_at').defaultNow().notNull(),
}, (table) => ({
  userScenarioUnique: uniqueIndex('listening_progress_user_scenario_unique').on(table.userId, table.scenarioId),
  userLevelIdx: index('listening_progress_user_level_idx').on(table.userId, table.level),
}));

// ─── Auth Sessions & Rotating Refresh Tokens (Checkpoint A) ──────────────────
export const authSessions = mysqlTable('auth_sessions', {
  familyId: varchar('family_id', { length: 36 }).primaryKey(),
  userId: varchar('user_id', { length: 36 }).notNull().references(() => users.id, { onDelete: 'cascade' }),
  revokedAt: datetime('revoked_at'),
  revokeReason: varchar('revoke_reason', { length: 64 }),
  userAgent: varchar('user_agent', { length: 255 }),
  ipHash: varchar('ip_hash', { length: 64 }),
  lastUsedAt: timestamp('last_used_at').defaultNow().notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => ({
  userRevokedIdx: index('auth_sessions_user_revoked_idx').on(table.userId, table.revokedAt),
}));

export const authRefreshTokens = mysqlTable('auth_refresh_tokens', {
  id: varchar('id', { length: 36 }).primaryKey(),
  familyId: varchar('family_id', { length: 36 }).notNull().references(() => authSessions.familyId, { onDelete: 'cascade' }),
  userId: varchar('user_id', { length: 36 }).notNull().references(() => users.id, { onDelete: 'cascade' }),
  tokenHash: varchar('token_hash', { length: 64 }).notNull(),
  replacedById: varchar('replaced_by_id', { length: 36 }),
  expiresAt: datetime('expires_at').notNull(),
  usedAt: datetime('used_at'),
  revokedAt: datetime('revoked_at'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => ({
  tokenHashUnique: uniqueIndex('auth_refresh_token_hash_idx').on(table.tokenHash),
  familyIdx: index('auth_refresh_family_idx').on(table.familyId, table.revokedAt),
  userIdx: index('auth_refresh_user_idx').on(table.userId),
}));

// ─── Single-Use Password Reset Tokens (Checkpoint A) ─────────────────────────
export const passwordResetTokens = mysqlTable('password_reset_tokens', {
  id: varchar('id', { length: 36 }).primaryKey(),
  userId: varchar('user_id', { length: 36 }).notNull().references(() => users.id, { onDelete: 'cascade' }),
  tokenHash: varchar('token_hash', { length: 64 }).notNull(),
  expiresAt: datetime('expires_at').notNull(),
  usedAt: datetime('used_at'),
  invalidatedAt: datetime('invalidated_at'),
  invalidatedReason: varchar('invalidated_reason', { length: 64 }),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => ({
  tokenHashUnique: uniqueIndex('password_reset_token_hash_idx').on(table.tokenHash),
  userActiveIdx: index('password_reset_user_active_idx').on(table.userId, table.usedAt, table.invalidatedAt, table.expiresAt),
}));

// ─── Durable Auth Rate Limits & Exponential Backoff Lockouts ─────────────────
export const authRateLimits = mysqlTable('auth_rate_limits', {
  bucketKey: varchar('bucket_key', { length: 160 }).primaryKey(),
  scope: varchar('scope', { length: 32 }).notNull(),
  attempts: int('attempts').default(0).notNull(),
  windowStartedAt: datetime('window_started_at').notNull(),
  lockedUntil: datetime('locked_until'),
  updatedAt: timestamp('updated_at').defaultNow().onUpdateNow().notNull(),
}, (table) => ({
  scopeLockedIdx: index('auth_rate_limits_scope_locked_idx').on(table.scope, table.lockedUntil),
}));

// ─── Transactional Email Delivery Log & Retry Queue ──────────────────────────
export const emailDeliveryLogs = mysqlTable('email_delivery_logs', {
  id: varchar('id', { length: 36 }).primaryKey(),
  userId: varchar('user_id', { length: 36 }).references(() => users.id, { onDelete: 'set null' }),
  recipientHash: varchar('recipient_hash', { length: 64 }).notNull(),
  category: varchar('category', { length: 32 }).notNull(), // 'password_reset' | 'transactional'
  dayKey: varchar('day_key', { length: 10 }).notNull(), // UTC YYYY-MM-DD for quota accounting
  subject: varchar('subject', { length: 200 }).notNull(),
  provider: varchar('provider', { length: 32 }), // 'resend' | 'brevo' | 'outbox'
  providerMessageId: varchar('provider_message_id', { length: 160 }),
  status: varchar('status', { length: 32 }).notNull(), // 'pending' | 'sent' | 'failed' | 'deferred_quota' | 'expired'
  attempts: int('attempts').default(0).notNull(),
  maxAttempts: int('max_attempts').default(5).notNull(),
  lastError: varchar('last_error', { length: 255 }),
  encryptedPayload: text('encrypted_payload'), // AES-256-GCM envelope cleared upon sent/expired; never raw reset token columns
  expiresAt: datetime('expires_at'),
  nextRetryAt: datetime('next_retry_at'),
  sentAt: datetime('sent_at'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().onUpdateNow().notNull(),
}, (table) => ({
  retryQueueIdx: index('email_delivery_retry_idx').on(table.status, table.nextRetryAt, table.attempts),
  quotaDayIdx: index('email_delivery_quota_idx').on(table.dayKey, table.category, table.status),
  userIdx: index('email_delivery_user_idx').on(table.userId, table.createdAt),
}));

// ─── Server-Side Daily Goals (Checkpoint B1) ──────────────────────────────────
export const userDailyGoals = mysqlTable('user_daily_goals', {
  id: varchar('id', { length: 36 }).primaryKey(),
  userId: varchar('user_id', { length: 36 }).notNull().references(() => users.id, { onDelete: 'cascade' }),
  dayKey: varchar('day_key', { length: 10 }).notNull(),
  targetsJson: text('targets_json').notNull(),
  dismissedAt: datetime('dismissed_at'),
  updatedAt: timestamp('updated_at').defaultNow().onUpdateNow().notNull(),
}, (table) => ({
  userDayUnique: uniqueIndex('user_daily_goals_user_day_idx').on(table.userId, table.dayKey),
}));

// ─── Server-Graded Placement Questions & Attempts (Checkpoint B1) ────────────
export const placementQuestions = mysqlTable('placement_questions', {
  id: varchar('id', { length: 64 }).primaryKey(),
  targetLevel: varchar('target_level', { length: 8 }).notNull(),
  category: varchar('category', { length: 32 }).notNull(),
  question: text('question').notNull(),
  questionRomaji: text('question_romaji'),
  optionsJson: text('options_json').notNull(),
  correctOptionIndex: int('correct_option_index').notNull(),
  explanation: text('explanation').notNull(),
  isActive: boolean('is_active').default(true).notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => ({
  levelActiveIdx: index('placement_questions_level_active_idx').on(table.targetLevel, table.isActive),
}));

export const placementAttempts = mysqlTable('placement_attempts', {
  id: varchar('id', { length: 36 }).primaryKey(),
  userId: varchar('user_id', { length: 36 }).notNull().references(() => users.id, { onDelete: 'cascade' }),
  targetLevel: varchar('target_level', { length: 8 }).notNull(),
  localDayKey: varchar('local_day_key', { length: 10 }).notNull(),
  questionIdsJson: text('question_ids_json').notNull(),
  optionOrdersJson: text('option_orders_json').notNull(),
  answersJson: text('answers_json'),
  issuedAt: datetime('issued_at').notNull(),
  submittedAt: datetime('submitted_at'),
  score: int('score'),
  totalQuestions: int('total_questions').notNull(),
  passed: boolean('passed'),
}, (table) => ({
  userLevelIdx: index('placement_attempts_user_level_idx').on(table.userId, table.targetLevel, table.issuedAt),
  userDayIdx: index('placement_attempts_user_day_idx').on(table.userId, table.localDayKey),
}));

// ─── Idempotent XP Award Claims (Checkpoint B3) ──────────────────────────────
export const xpAwardClaims = mysqlTable('xp_award_claims', {
  claimKey: varchar('claim_key', { length: 160 }).primaryKey(),
  userId: varchar('user_id', { length: 36 }).notNull().references(() => users.id, { onDelete: 'cascade' }),
  source: varchar('source', { length: 32 }).notNull(),
  xpAwarded: int('xp_awarded').notNull(),
  dayKey: varchar('day_key', { length: 10 }).notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => ({
  userDayIdx: index('xp_award_claims_user_day_idx').on(table.userId, table.dayKey),
}));

// ─── Koe Lab Consent, Durable Quotas & Tough Words (Checkpoint G1) ───────────
export const userKoeConsents = mysqlTable('user_koe_consents', {
  userId: varchar('user_id', { length: 36 }).primaryKey().references(() => users.id, { onDelete: 'cascade' }),
  consentedAt: datetime('consented_at'),
  revokedAt: datetime('revoked_at'),
  updatedAt: timestamp('updated_at').defaultNow().onUpdateNow().notNull(),
});

export const koeAiQuotas = mysqlTable('koe_ai_quotas', {
  quotaKey: varchar('quota_key', { length: 120 }).primaryKey(),
  scope: varchar('scope', { length: 16 }).notNull(),
  dayKey: varchar('day_key', { length: 10 }).notNull(),
  usedCount: int('used_count').default(0).notNull(),
  updatedAt: timestamp('updated_at').defaultNow().onUpdateNow().notNull(),
}, (table) => ({
  dayIdx: index('koe_ai_quotas_day_idx').on(table.dayKey, table.scope),
}));

export const userKoeToughWords = mysqlTable('user_koe_tough_words', {
  id: varchar('id', { length: 36 }).primaryKey(),
  userId: varchar('user_id', { length: 36 }).notNull().references(() => users.id, { onDelete: 'cascade' }),
  wordKey: varchar('word_key', { length: 160 }).notNull(),
  japanese: varchar('japanese', { length: 120 }).notNull(),
  reading: varchar('reading', { length: 120 }).notNull(),
  romaji: varchar('romaji', { length: 160 }).default('').notNull(),
  meaning: varchar('meaning', { length: 255 }).default('').notNull(),
  lastScore: int('last_score').default(0).notNull(),
  attempts: int('attempts').default(1).notNull(),
  mastered: boolean('mastered').default(false).notNull(),
  updatedAt: timestamp('updated_at').defaultNow().onUpdateNow().notNull(),
}, (table) => ({
  userWordUq: uniqueIndex('user_koe_tough_words_user_word_uq').on(table.userId, table.wordKey),
  userMasteredIdx: index('user_koe_tough_words_user_mastered_idx').on(table.userId, table.mastered, table.lastScore),
}));

// ─── Relations ───────────────────────────────────────────────────────────────
export const usersRelations = relations(users, ({ many }) => ({
  lessonProgress: many(userLessonProgress),
  kanjiProgress: many(userKanjiProgress),
  vocabularyProgress: many(userVocabularyProgress),
  streaks: many(userStreaks),
  badges: many(userBadges),
  srsCards: many(srsCards),
  senseiConversations: many(senseiConversations),
  senseiTourProgress: many(senseiTourProgress),
  readingProgress: many(userReadingProgress),
  grammarProgress: many(userGrammarProgress),
  studySessions: many(userStudySessions),
  listeningProgress: many(userListeningProgress),
}));

export const userGrammarProgressRelations = relations(userGrammarProgress, ({ one }) => ({
  user: one(users, { fields: [userGrammarProgress.userId], references: [users.id] }),
}));

export const userReadingProgressRelations = relations(userReadingProgress, ({ one }) => ({
  user: one(users, { fields: [userReadingProgress.userId], references: [users.id] }),
}));

export const userLessonProgressRelations = relations(userLessonProgress, ({ one }) => ({
  user: one(users, { fields: [userLessonProgress.userId], references: [users.id] }),
}));

export const userKanjiProgressRelations = relations(userKanjiProgress, ({ one }) => ({
  user: one(users, { fields: [userKanjiProgress.userId], references: [users.id] }),
}));

export const userVocabularyProgressRelations = relations(userVocabularyProgress, ({ one }) => ({
  user: one(users, { fields: [userVocabularyProgress.userId], references: [users.id] }),
}));

export const userStreaksRelations = relations(userStreaks, ({ one }) => ({
  user: one(users, { fields: [userStreaks.userId], references: [users.id] }),
}));

export const userBadgesRelations = relations(userBadges, ({ one }) => ({
  user: one(users, { fields: [userBadges.userId], references: [users.id] }),
}));

export const srsCardsRelations = relations(srsCards, ({ one }) => ({
  user: one(users, { fields: [srsCards.userId], references: [users.id] }),
}));

export const senseiConversationsRelations = relations(senseiConversations, ({ one }) => ({
  user: one(users, { fields: [senseiConversations.userId], references: [users.id] }),
}));

export const senseiTourProgressRelations = relations(senseiTourProgress, ({ one }) => ({
  user: one(users, { fields: [senseiTourProgress.userId], references: [users.id] }),
}));

export const userStudySessionsRelations = relations(userStudySessions, ({ one }) => ({
  user: one(users, { fields: [userStudySessions.userId], references: [users.id] }),
}));

export const userListeningProgressRelations = relations(userListeningProgress, ({ one }) => ({
  user: one(users, { fields: [userListeningProgress.userId], references: [users.id] }),
}));
