// src/components/placement/LevelPlacementModal.jsx
// ─────────────────────────────────────────────────────────────────────────────
// Checkpoint A fail-closed placement modal:
// Client-side placement grading has been paused while server-graded verification
// (server question bank + signed challenge attempts) is rolled out in Checkpoint B.
// Keeps UI non-crashing and clearly communicates current availability.
// ─────────────────────────────────────────────────────────────────────────────

import React from 'react';
import { motion } from 'framer-motion';
import { X, ShieldAlert, GraduationCap } from 'lucide-react';
import { useI18n } from '../../i18n';

export default function LevelPlacementModal({
  isOpen,
  targetLevel = 'N4',
  onClose,
}) {
  const { t } = useI18n();

  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/65 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-labelledby="placement-unavailable-title"
    >
      <motion.div
        initial={{ opacity: 0, scale: 0.95, y: 20 }}
        animate={{ opacity: 1, scale: 1, y: 0 }}
        exit={{ opacity: 0, scale: 0.95, y: 20 }}
        className="w-full max-w-md bg-surface border border-border rounded-3xl shadow-2xl overflow-hidden flex flex-col"
      >
        <div className="px-6 py-5 bg-gradient-to-r from-amber-600 to-orange-600 text-white flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <div className="p-2 rounded-xl bg-white/20 backdrop-blur-md">
              <ShieldAlert className="w-5 h-5 text-white" />
            </div>
            <div>
              <h2 id="placement-unavailable-title" className="text-base font-bold text-white">
                {t('placement.unavailable_title', `JLPT ${targetLevel} Placement Test`)}
              </h2>
              <p className="text-xs text-white/85">
                {t('placement.unavailable_badge', 'Placement test temporarily unavailable')}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="p-1.5 rounded-lg bg-black/20 hover:bg-black/35 text-white transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-6 space-y-4">
          <div className="p-4 rounded-2xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/60 flex items-start gap-3">
            <GraduationCap className="w-5 h-5 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
            <div className="space-y-1.5 text-sm">
              <p className="font-semibold text-foreground">
                {t('placement.temporarily_unavailable', 'Placement test temporarily unavailable')}
              </p>
              <p className="text-xs text-muted-foreground leading-relaxed">
                {t(
                  'placement.server_grading_notice',
                  'We are upgrading level qualification to secure server-side verification. Your unlocked curriculum and saved progress remain completely safe while this upgrade finishes.',
                )}
              </p>
            </div>
          </div>
        </div>

        <div className="p-4 bg-muted/40 border-t border-border flex justify-end">
          <button
            type="button"
            onClick={onClose}
            className="px-5 py-2.5 rounded-xl text-xs font-bold bg-purple-600 text-white hover:bg-purple-700 transition-colors shadow-sm"
          >
            {t('common.close', 'Got it')}
          </button>
        </div>
      </motion.div>
    </div>
  );
}
