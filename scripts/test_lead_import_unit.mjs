import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { processLeadImport, IMPORT_ROW_STATUS } from '../lib/services/leadImportService.js';

/**
 * Stateful in-memory Supabase double that enforces:
 * - Unique normalized email index on `leads` (code 23505 on collision)
 * - Foreign key / table persistence for `leads`, `email_campaigns`, `email_recipients`, `activity_logs`
 * - Optional failure hooks to simulate partial DB errors, concurrent inserts, and enrollment failures
 */
function createStatefulDb(initialLeads = [], hooks = {}) {
  const tables = {
    leads: initialLeads.map((l) => ({ ...l })),
    email_campaigns: [],
    email_recipients: [],
    activity_logs: [],
  };

  function makeQuery(tableName) {
    const state = {
      op: 'select',
      payload: null,
      filters: [],
      single: false,
      maybeSingle: false,
    };

    const execute = async () => {
      if (state.op === 'select') {
        let rows = [...tables[tableName]];
        for (const f of state.filters) {
          if (f.type === 'not_null') rows = rows.filter((r) => r[f.col] !== null && r[f.col] !== undefined);
          if (f.type === 'neq') rows = rows.filter((r) => r[f.col] !== f.val);
          if (f.type === 'eq') rows = rows.filter((r) => r[f.col] === f.val);
        }
        return { data: state.single || state.maybeSingle ? (rows[0] || null) : rows, error: null };
      }

      if (state.op === 'insert') {
        const items = Array.isArray(state.payload) ? state.payload : [state.payload];
        if (tableName === 'leads' && typeof hooks.beforeLeadInsert === 'function') {
          const hookErr = await hooks.beforeLeadInsert(items, tables);
          if (hookErr) return { data: null, error: hookErr };
        }
        if (tableName === 'email_campaigns' && typeof hooks.beforeCampaignInsert === 'function') {
          const hookErr = await hooks.beforeCampaignInsert(items, tables);
          if (hookErr) return { data: null, error: hookErr };
        }

        const inserted = [];
        for (const item of items) {
          if (tableName === 'leads') {
            const norm = String(item.email || '').trim().toLowerCase();
            if (norm) {
              const dup = tables.leads.find((l) => String(l.email || '').trim().toLowerCase() === norm);
              if (dup) {
                return { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint idx_leads_normalized_email_unique' } };
              }
            }
          }
          const row = { id: item.id || crypto.randomUUID(), ...item };
          tables[tableName].push(row);
          inserted.push(row);
        }
        return { data: state.single || state.maybeSingle ? inserted[0] : inserted, error: null };
      }

      if (state.op === 'upsert') {
        const items = Array.isArray(state.payload) ? state.payload : [state.payload];
        if (tableName === 'email_recipients' && typeof hooks.beforeRecipientUpsert === 'function') {
          const hookErr = await hooks.beforeRecipientUpsert(items, tables);
          if (hookErr) return { data: null, error: hookErr };
        }
        const inserted = [];
        for (const item of items) {
          const row = { id: item.id || crypto.randomUUID(), ...item };
          tables[tableName].push(row);
          inserted.push(row);
        }
        return { data: inserted, error: null };
      }

      if (state.op === 'delete') {
        tables[tableName] = tables[tableName].filter((r) => {
          return !state.filters.every((f) => f.type === 'eq' && r[f.col] === f.val);
        });
        return { data: null, error: null };
      }

      return { data: null, error: null };
    };

    const builder = {
      select() { return builder; },
      not(col, op) {
        if (op === 'is') state.filters.push({ type: 'not_null', col });
        return builder;
      },
      neq(col, val) { state.filters.push({ type: 'neq', col, val }); return builder; },
      eq(col, val) { state.filters.push({ type: 'eq', col, val }); return builder; },
      insert(payload) { state.op = 'insert'; state.payload = payload; return builder; },
      upsert(payload) { state.op = 'upsert'; state.payload = payload; return builder; },
      delete() { state.op = 'delete'; return builder; },
      single() { state.single = true; return execute(); },
      maybeSingle() { state.maybeSingle = true; return execute(); },
      then(resolve, reject) { return execute().then(resolve, reject); },
    };
    return builder;
  }

  return {
    tables,
    from(tableName) {
      return makeQuery(tableName);
    },
  };
}

const noOpScore = async (leads) => leads.map((l) => ({ ...l, score: 80 }));

let passed = 0;
async function test(name, fn) {
  await fn();
  console.log(`  ok  ${name}`);
  passed++;
}

async function run() {
  console.log('Running Lead Import & Duplicate Detection Test Suite (15 scenarios)...');

  const wave1Seed = [
    { id: 'lead-wave1-1', full_name: 'Alice Wave1', email: 'alice@acme.test', phone: '+32 2 555 0100', company: 'Acme Minerals' },
    { id: 'lead-wave1-2', full_name: 'Bob Wave1', email: 'bob@beta.test', phone: '+44 20 7946 0958', company: 'Beta Refining' },
  ];

  await test('1. Same company, different emails -> allow import', async () => {
    const db = createStatefulDb(wave1Seed);
    const res = await processLeadImport({
      rows: [{ name: 'Charlie Wave2', email: 'charlie@acme.test', phone: '+32 2 555 9999', company: 'Acme Minerals' }],
      db,
      scoreBatch: noOpScore,
    });
    assert.equal(res.data.imported, 1);
    assert.equal(res.data.duplicates, 0);
    assert.equal(db.tables.leads.length, 3);
  });

  await test('2. Same switchboard phone, different emails -> allow import', async () => {
    const db = createStatefulDb(wave1Seed);
    const res = await processLeadImport({
      rows: [{ name: 'Dana Wave2', email: 'dana@acme.test', phone: '+32 2 555 0100', company: 'Acme Minerals' }],
      db,
      scoreBatch: noOpScore,
    });
    assert.equal(res.data.imported, 1);
    assert.equal(res.data.duplicates, 0);
    assert.equal(res.data.results[0].status, IMPORT_ROW_STATUS.IMPORTED);
  });

  await test('3. Same normalized email with different capitalization -> reject as DUPLICATE_EMAIL', async () => {
    const db = createStatefulDb(wave1Seed);
    const res = await processLeadImport({
      rows: [{ name: 'Alice Copy', email: '  ALICE@ACME.TEST ', phone: '', company: 'Different Co' }],
      db,
      scoreBatch: noOpScore,
    });
    assert.equal(res.data.imported, 0);
    assert.equal(res.data.duplicates, 1);
    assert.equal(res.data.results[0].status, IMPORT_ROW_STATUS.DUPLICATE_EMAIL);
    assert.equal(res.data.results[0].matchedLeadId, 'lead-wave1-1');
    assert.equal(res.data.results[0].matchedField, 'email');
    assert.equal(db.tables.leads.length, 2);
  });

  await test('4. Missing email -> reject with MISSING_EMAIL and do not persist', async () => {
    const db = createStatefulDb(wave1Seed);
    const res = await processLeadImport({
      rows: [{ name: 'No Email Lead', email: '', phone: '+1 555 222 3333', company: 'NewCo' }],
      db,
      scoreBatch: noOpScore,
    });
    assert.equal(res.data.imported, 0);
    assert.equal(res.data.missingEmail, 1);
    assert.equal(res.data.results[0].status, IMPORT_ROW_STATUS.MISSING_EMAIL);
    assert.equal(res.data.results[0].rejectionReason, 'Missing email');
    assert.equal(db.tables.leads.length, 2);
  });

  await test('5. Empty email and empty phone -> reject with MISSING_EMAIL, never match each other', async () => {
    const db = createStatefulDb(wave1Seed);
    const res = await processLeadImport({
      rows: [
        { name: 'Empty One', email: '', phone: '', company: 'Alpha' },
        { name: 'Empty Two', email: '', phone: '', company: 'Beta' },
      ],
      db,
      scoreBatch: noOpScore,
    });
    assert.equal(res.data.imported, 0);
    assert.equal(res.data.duplicates, 0);
    assert.equal(res.data.missingEmail, 2);
    assert.equal(db.tables.leads.length, 2);
  });

  await test('6. Duplicate emails within one CSV -> import only first occurrence', async () => {
    const db = createStatefulDb(wave1Seed);
    const res = await processLeadImport({
      rows: [
        { name: 'First Eve', email: 'eve@gamma.test', phone: '', company: 'Gamma' },
        { name: 'Second Eve', email: 'EVE@gamma.test', phone: '', company: 'Gamma' },
      ],
      db,
      scoreBatch: noOpScore,
    });
    assert.equal(res.data.imported, 1);
    assert.equal(res.data.duplicates, 1);
    assert.equal(res.data.results[0].status, IMPORT_ROW_STATUS.IMPORTED);
    assert.equal(res.data.results[1].status, IMPORT_ROW_STATUS.DUPLICATE_EMAIL);
    assert.equal(db.tables.leads.length, 3);
  });

  await test('7. Previously imported contacts -> rejected and not duplicated', async () => {
    const db = createStatefulDb(wave1Seed);
    await processLeadImport({
      rows: [{ name: 'Frank', email: 'frank@delta.test', phone: '+32 2 555 0100', company: 'Delta' }],
      db,
      scoreBatch: noOpScore,
    });
    const retry = await processLeadImport({
      rows: [{ name: 'Frank', email: 'frank@delta.test', phone: '+32 2 555 0100', company: 'Delta' }],
      db,
      scoreBatch: noOpScore,
    });
    assert.equal(retry.data.imported, 0);
    assert.equal(retry.data.duplicates, 1);
    assert.equal(db.tables.leads.length, 3);
  });

  await test('8. Failed import followed by retry -> retry imports cleanly without duplicates', async () => {
    let failCalls = 0;
    const db = createStatefulDb(wave1Seed, {
      beforeLeadInsert: async () => {
        failCalls++;
        // Fail both batch insert and row-level recovery during first import attempt
        if (failCalls <= 2) {
          return { message: 'simulated transient db outage' };
        }
        return null;
      },
    });
    const first = await processLeadImport({
      rows: [{ name: 'Grace', email: 'grace@eps.test', phone: '', company: 'Eps' }],
      db,
      scoreBatch: noOpScore,
    });
    assert.equal(first.data.imported, 0);
    assert.equal(first.data.databaseErrors, 1);
    assert.equal(db.tables.leads.length, 2);
    assert.equal(db.tables.email_campaigns.length, 0);

    const retry = await processLeadImport({
      rows: [{ name: 'Grace', email: 'grace@eps.test', phone: '', company: 'Eps' }],
      db,
      scoreBatch: noOpScore,
    });
    assert.equal(retry.data.imported, 1);
    assert.equal(retry.data.databaseErrors, 0);
    assert.equal(db.tables.leads.length, 3);
  });

  await test('9. Database insertion failure -> sanitized error, zero campaigns/enrollments', async () => {
    const db = createStatefulDb(wave1Seed, {
      beforeLeadInsert: async () => ({ message: 'FATAL internal postgres constraint xyz' }),
    });
    const res = await processLeadImport({
      rows: [{ name: 'Hank', email: 'hank@zeta.test', phone: '', company: 'Zeta' }],
      db,
      scoreBatch: noOpScore,
    });
    assert.equal(res.data.databaseErrors, 1);
    assert.equal(res.data.results[0].status, IMPORT_ROW_STATUS.DATABASE_ERROR);
    assert.ok(!res.data.results[0].databaseError.includes('FATAL internal postgres'));
    assert.equal(db.tables.email_campaigns.length, 0);
    assert.equal(db.tables.email_recipients.length, 0);
  });

  await test('10 & 11. Campaign enrollment ONLY for newly imported leads (duplicates excluded)', async () => {
    const db = createStatefulDb(wave1Seed);
    const res = await processLeadImport({
      rows: [
        { name: 'Alice Dup', email: 'alice@acme.test', phone: '', company: 'Acme Minerals' },
        { name: 'Ivan New', email: 'ivan@acme.test', phone: '+32 2 555 0100', company: 'Acme Minerals' },
        { name: 'Missing Email', email: '', phone: '', company: 'NoMail' },
      ],
      db,
      scoreBatch: noOpScore,
      shouldCreateCampaign: true,
    });
    assert.equal(res.data.imported, 1);
    assert.equal(res.data.enrolledCount, 1);
    assert.equal(db.tables.email_campaigns.length, 1);
    assert.equal(db.tables.email_recipients.length, 1);
    assert.equal(db.tables.email_recipients[0].email, 'ivan@acme.test');
  });

  await test('12. Two concurrent imports of same email -> unique constraint prevents double-insert cleanly', async () => {
    const db = createStatefulDb(wave1Seed);
    const row = [{ name: 'Race Contact', email: 'race@theta.test', phone: '', company: 'Theta' }];
    const [r1, r2] = await Promise.all([
      processLeadImport({ rows: row, db, scoreBatch: noOpScore }),
      processLeadImport({ rows: row, db, scoreBatch: noOpScore }),
    ]);
    const totalImported = r1.data.imported + r2.data.imported;
    const totalDups = r1.data.duplicates + r2.data.duplicates;
    assert.equal(totalImported, 1);
    assert.equal(totalDups, 1);
    assert.equal(db.tables.leads.filter((l) => l.email === 'race@theta.test').length, 1);
  });

  await test('13. Invalid email formatting -> rejected with INVALID_EMAIL', async () => {
    const db = createStatefulDb(wave1Seed);
    const res = await processLeadImport({
      rows: [{ name: 'Bad Email', email: 'not-an-email', phone: '', company: 'BadCo' }],
      db,
      scoreBatch: noOpScore,
    });
    assert.equal(res.data.imported, 0);
    assert.equal(res.data.invalidEmail, 1);
    assert.equal(res.data.results[0].status, IMPORT_ROW_STATUS.INVALID_EMAIL);
    assert.equal(res.data.results[0].rejectionReason, 'Invalid email format');
  });

  await test('14. Whitespace-only email -> rejected with MISSING_EMAIL', async () => {
    const db = createStatefulDb(wave1Seed);
    const res = await processLeadImport({
      rows: [{ name: 'Space Email', email: '    \t  ', phone: '', company: 'SpaceCo' }],
      db,
      scoreBatch: noOpScore,
    });
    assert.equal(res.data.imported, 0);
    assert.equal(res.data.missingEmail, 1);
    assert.equal(res.data.results[0].status, IMPORT_ROW_STATUS.MISSING_EMAIL);
  });

  await test('15. Partial DB failure & enrollment rollback recovery -> no orphaned campaign, campaignError surfaced', async () => {
    const db = createStatefulDb(wave1Seed, {
      beforeRecipientUpsert: async () => ({ message: 'simulated enrollment failure' }),
    });
    const res = await processLeadImport({
      rows: [{ name: 'Rollback Lead', email: 'rollback@iota.test', phone: '', company: 'Iota' }],
      db,
      scoreBatch: noOpScore,
      shouldCreateCampaign: true,
    });
    assert.equal(res.data.imported, 1);
    assert.equal(res.data.campaignId, null);
    assert.ok(res.data.campaignError, 'campaignError should be surfaced on rollback');
    assert.equal(db.tables.email_campaigns.length, 0, 'Orphaned campaign must be rolled back');
    assert.equal(db.tables.email_recipients.length, 0);
  });

  await test('16. Null email & leading/trailing whitespace normalization', async () => {
    const db = createStatefulDb(wave1Seed);
    const res = await processLeadImport({
      rows: [
        { name: 'Null Email', email: null, phone: '', company: 'NullCo' },
        { name: 'Trimmed Email', email: '  trimmed@kappa.test  ', phone: '', company: 'Kappa' },
      ],
      db,
      scoreBatch: noOpScore,
      shouldCreateCampaign: false,
    });
    assert.equal(res.data.missingEmail, 1);
    assert.equal(res.data.imported, 1);
    assert.equal(db.tables.leads.find((l) => l.company === 'Kappa').email, 'trimmed@kappa.test');
  });

  await test('17. Campaign recipient email matches lead & campaign statistics are accurate', async () => {
    const db = createStatefulDb(wave1Seed);
    const res = await processLeadImport({
      rows: [
        { name: 'Stats Valid', email: '  STATS@lambda.test ', phone: '', company: 'Lambda' },
        { name: 'Stats Dup', email: 'alice@acme.test', phone: '', company: 'Acme' },
        { name: 'Stats Missing', email: '', phone: '', company: 'MissingCo' },
      ],
      db,
      scoreBatch: noOpScore,
      shouldCreateCampaign: true,
      submittedCampaignName: 'Lambda Wave',
    });
    assert.equal(res.data.imported, 1);
    assert.equal(db.tables.email_campaigns.length, 1);
    const camp = db.tables.email_campaigns[0];
    assert.equal(camp.stats.new_leads_count, 1);
    assert.equal(camp.stats.duplicate_count, 1);
    assert.equal(camp.stats.missing_email_count, 1);
    assert.equal(camp.stats.totalRecipients, 1);
    assert.equal(db.tables.email_recipients.length, 1);
    assert.equal(db.tables.email_recipients[0].email, 'stats@lambda.test');
  });

  await test('18. Partial batch DB failure -> valid row succeeds, failing row reported as DATABASE_ERROR', async () => {
    const db = createStatefulDb(wave1Seed, {
      beforeLeadInsert: async (items) => {
        if (items.some((i) => i.email === 'badrow@mu.test')) {
          return { message: 'simulated check constraint failure on badrow' };
        }
        return null;
      },
    });
    const res = await processLeadImport({
      rows: [
        { name: 'Good Row', email: 'goodrow@mu.test', phone: '', company: 'Mu' },
        { name: 'Bad Row', email: 'badrow@mu.test', phone: '', company: 'Mu' },
      ],
      db,
      scoreBatch: noOpScore,
      shouldCreateCampaign: true,
    });
    assert.equal(res.data.imported, 1);
    assert.equal(res.data.databaseErrors, 1);
    assert.equal(res.data.results[0].status, IMPORT_ROW_STATUS.IMPORTED);
    assert.equal(res.data.results[1].status, IMPORT_ROW_STATUS.DATABASE_ERROR);
    assert.equal(db.tables.email_recipients.length, 1);
    assert.equal(db.tables.email_recipients[0].email, 'goodrow@mu.test');
  });

  await test('19 & 20. Large CSV (1,000 rows) performance & accurate summary', async () => {
    const db = createStatefulDb(wave1Seed);
    const rows = Array.from({ length: 1000 }, (_, i) => ({
      name: `Bulk Contact ${i}`,
      email: i % 100 === 0 ? '' : `bulk.${i}@nu.test`,
      phone: '+32 2 555 0100',
      company: 'Acme Minerals',
    }));
    const start = Date.now();
    const res = await processLeadImport({
      rows,
      db,
      scoreBatch: noOpScore,
      shouldCreateCampaign: false,
    });
    const elapsedMs = Date.now() - start;
    assert.equal(res.data.totalRows, 1000);
    assert.equal(res.data.missingEmail, 10);
    assert.equal(res.data.imported, 990);
    assert.ok(elapsedMs < 3000, `1000-row import took too long: ${elapsedMs}ms`);
  });

  console.log(`\nAll ${passed} lead import test blocks (20 scenarios) passed!`);
}

run().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
