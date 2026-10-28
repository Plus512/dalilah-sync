import { runSalesETL } from './api-helpers/gcs-sales-etl.js';
try {
  const r = await runSalesETL();
  console.log('DONE', JSON.stringify(r).slice(0, 500));
} catch (e) {
  console.error('FAILED:', e.message);
}
process.exit(0);
