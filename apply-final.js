const fs = require('fs');
const { Client } = require('pg');
const s = fs.readFileSync('.env', 'utf8');
const url = s.match(/^DATABASE_URL=(.*)$/m)[1];
(async () => {
  const c = new Client({ connectionString: url, ssl: { rejectUnauthorized: false } });
  await c.connect();
  // Apply the two remaining migrations (constraints + schema-sync) individually.
  for (const dir of ['20260901000000_check_constraints', '20260902000000_schema_sync']) {
    const sql = fs.readFileSync(`prisma/migrations/${dir}/migration.sql`, 'utf8');
    try {
      await c.query('BEGIN');
      await c.query(sql);
      await c.query('COMMIT');
      console.log(`Applied ${dir}`);
    } catch (e) {
      await c.query('ROLLBACK');
      console.error(`FAILED ${dir}: ${e.message}`);
    }
  }
  // Show the check constraints now present on TicketTier and Event.
  const r = await c.query(
    `SELECT conname, pg_get_constraintdef(oid) AS def
       FROM pg_constraint
      WHERE conrelid IN ('"TicketTier"'::regclass, '"Event"'::regclass, '"Payment"'::regclass)
        AND contype = 'c' ORDER BY conname`
  );
  console.log('\ncheck constraints:');
  console.log((r.rows || []).map((x) => `${x.conname} => ${x.def}`).join('\n') || '(none)');
  await c.end();
})().catch((e) => { console.error('ERR', e.message); process.exit(1); });