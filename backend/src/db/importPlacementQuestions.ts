import { importPlacementQuestionsToDb, parseAndValidatePlacementFile } from '../services/placementImporter.js';
import { pool } from './index.js';

async function main() {
  const filePath = process.argv[2];
  if (!filePath) {
    console.error('Usage: npm run import:placement -- <path-to-questions.json|csv>');
    process.exit(1);
  }

  try {
    const rows = await parseAndValidatePlacementFile(filePath);
    const result = await importPlacementQuestionsToDb(rows);
    console.log(`Successfully imported/updated ${result.imported} placement questions.`);
  } catch (err) {
    console.error('Placement import failed:', err instanceof Error ? err.message : err);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

main();
