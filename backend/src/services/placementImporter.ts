import fs from 'node:fs/promises';
import path from 'node:path';
import { db } from '../db/index.js';
import { placementQuestions } from '../db/schema.js';

const VALID_LEVELS = new Set(['N4', 'N3', 'N2', 'N1']);
const VALID_CATEGORIES = new Set(['kanji', 'vocabulary', 'grammar', 'reading']);

export interface PlacementQuestionImportRow {
  id: string;
  targetLevel: 'N4' | 'N3' | 'N2' | 'N1';
  category: 'kanji' | 'vocabulary' | 'grammar' | 'reading';
  question: string;
  questionRomaji: string;
  options: string[];
  correctOptionIndex: number;
  explanation: string;
  isActive: boolean;
}

/** RFC-4180 CSV parser supporting quoted fields, escaped quotes (""), and CRLF/LF. */
export function parseCsv(raw: string): Record<string, string>[] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    const next = raw[i + 1];

    if (inQuotes) {
      if (ch === '"' && next === '"') {
        field += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r' && next === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      i += 1;
    } else if (ch === '\n' || ch === '\r') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  const nonEmpty = rows.filter((r) => r.some((cell) => cell.trim() !== ''));
  if (nonEmpty.length < 2) {
    throw new Error('CSV must include a header row and at least one question row');
  }

  const headers = nonEmpty[0].map((h) => h.trim());
  return nonEmpty.slice(1).map((cells) => {
    const obj: Record<string, string> = {};
    headers.forEach((h, idx) => {
      obj[h] = (cells[idx] ?? '').trim();
    });
    return obj;
  });
}

export function validatePlacementImportRows(rawRows: unknown[]): PlacementQuestionImportRow[] {
  if (!Array.isArray(rawRows) || rawRows.length === 0) {
    throw new Error('Input must contain at least one placement question');
  }

  const seenIds = new Set<string>();
  const seenPromptsByLevel = new Set<string>();
  const validated: PlacementQuestionImportRow[] = [];

  rawRows.forEach((raw, idx) => {
    const rowNum = idx + 1;
    if (!raw || typeof raw !== 'object') {
      throw new Error(`Row ${rowNum}: expected an object`);
    }
    const r = raw as Record<string, unknown>;

    const id = String(r.id ?? '').trim();
    if (!id || id.length > 64) {
      throw new Error(`Row ${rowNum}: "id" is required and must be <= 64 characters`);
    }
    if (seenIds.has(id)) {
      throw new Error(`Row ${rowNum}: duplicate question id "${id}"`);
    }
    seenIds.add(id);

    const targetLevel = String(r.targetLevel ?? r.target_level ?? r.level ?? '').trim().toUpperCase();
    if (!VALID_LEVELS.has(targetLevel)) {
      throw new Error(`Row ${rowNum} (${id}): "level"/"targetLevel" must be one of N4, N3, N2, N1`);
    }

    const category = String(r.category ?? '').trim().toLowerCase();
    if (!VALID_CATEGORIES.has(category)) {
      throw new Error(`Row ${rowNum} (${id}): "category" must be kanji, vocabulary, grammar, or reading`);
    }

    const question = String(r.question ?? '').trim();
    if (!question) {
      throw new Error(`Row ${rowNum} (${id}): "question" is required`);
    }
    const promptKey = `${targetLevel}::${question.normalize('NFKC').trim().toLowerCase()}`;
    if (seenPromptsByLevel.has(promptKey)) {
      throw new Error(`Row ${rowNum} (${id}): duplicate question prompt within level ${targetLevel}`);
    }
    seenPromptsByLevel.add(promptKey);

    const questionRomaji = String(r.questionRomaji ?? r.question_romaji ?? '').trim();

    let options: string[];
    if (Array.isArray(r.options)) {
      options = r.options.map((o) => String(o ?? '').trim()).filter(Boolean);
    } else {
      options = [r.option_0, r.option_1, r.option_2, r.option_3]
        .map((o) => String(o ?? '').trim())
        .filter(Boolean);
    }

    if (options.length < 4) {
      throw new Error(`Row ${rowNum} (${id}): at least 4 non-empty options are required (found ${options.length})`);
    }

    const rawAnswer = r.correctOptionIndex ?? r.correct_option_index ?? r.correctAnswer ?? r.answerIndex;
    if (
      rawAnswer === undefined ||
      rawAnswer === null ||
      typeof rawAnswer === 'boolean' ||
      Array.isArray(rawAnswer) ||
      String(rawAnswer).trim() === ''
    ) {
      throw new Error(`Row ${rowNum} (${id}): a single answer index is required`);
    }
    const answerNum = Number(rawAnswer);
    if (!Number.isInteger(answerNum) || answerNum < 0 || answerNum >= options.length) {
      throw new Error(`Row ${rowNum} (${id}): answer index must be an integer between 0 and ${options.length - 1}`);
    }

    const explanation = String(r.explanation ?? '').trim();
    if (!explanation) {
      throw new Error(`Row ${rowNum} (${id}): "explanation" is required`);
    }

    const rawActive = r.isActive ?? r.is_active;
    const isActive =
      rawActive === undefined || rawActive === ''
        ? true
        : typeof rawActive === 'boolean'
          ? rawActive
          : String(rawActive).toLowerCase() !== 'false' && String(rawActive) !== '0';

    validated.push({
      id,
      targetLevel: targetLevel as PlacementQuestionImportRow['targetLevel'],
      category: category as PlacementQuestionImportRow['category'],
      question,
      questionRomaji,
      options,
      correctOptionIndex: answerNum,
      explanation,
      isActive,
    });
  });

  return validated;
}

export async function parseAndValidatePlacementFile(filePath: string): Promise<PlacementQuestionImportRow[]> {
  const abs = path.resolve(filePath);
  const rawText = await fs.readFile(abs, 'utf8');
  const ext = path.extname(abs).toLowerCase();

  if (ext === '.json') {
    const parsed = JSON.parse(rawText);
    const arr = Array.isArray(parsed) ? parsed : parsed?.questions;
    if (!Array.isArray(arr)) {
      throw new Error('JSON file must be an array of questions or { "questions": [...] }');
    }
    return validatePlacementImportRows(arr);
  }

  if (ext === '.csv') {
    const rows = parseCsv(rawText);
    return validatePlacementImportRows(rows);
  }

  throw new Error(`Unsupported file extension "${ext}". Use .json or .csv.`);
}

export async function importPlacementQuestionsToDb(rows: PlacementQuestionImportRow[]): Promise<{ imported: number }> {
  await db.transaction(async (tx) => {
    for (const q of rows) {
      await tx
        .insert(placementQuestions)
        .values({
          id: q.id,
          targetLevel: q.targetLevel,
          category: q.category,
          question: q.question,
          questionRomaji: q.questionRomaji,
          optionsJson: JSON.stringify(q.options),
          correctOptionIndex: q.correctOptionIndex,
          explanation: q.explanation,
          isActive: q.isActive,
        })
        .onDuplicateKeyUpdate({
          set: {
            targetLevel: q.targetLevel,
            category: q.category,
            question: q.question,
            questionRomaji: q.questionRomaji,
            optionsJson: JSON.stringify(q.options),
            correctOptionIndex: q.correctOptionIndex,
            explanation: q.explanation,
            isActive: q.isActive,
          },
        });
    }
  });

  return { imported: rows.length };
}
