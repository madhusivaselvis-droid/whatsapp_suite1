import 'dotenv/config';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { initDb, pool, queryAll, queryOne, withTransaction } from '../db.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const sqlitePath = path.resolve(process.env.DB_FILE || path.join(ROOT, 'data', 'suite.db'));

const TABLES = [
  {
    name: 'settings',
    cols: ['key', 'value'],
    quotedCols: ['`key`', 'value'],
    autoInc: false,
  },
  {
    name: 'contacts',
    cols: ['phone', 'name', 'wa_status', 'wa_mode', 'wa_checked_at', 'consent', 'consent_source', 'consent_at', 'created_at'],
    autoInc: false,
  },
  {
    name: 'uploads',
    cols: ['id', 'file', 'mime', 'size', 'original_name', 'meta_media_id', 'meta_media_at', 'created_at'],
    autoInc: false,
  },
  {
    name: 'templates',
    cols: ['id', 'name', 'language', 'category', 'kind', 'status', 'meta_id', 'def_json', 'meta_json', 'uploads_json', 'created_at'],
    autoInc: true,
  },
  {
    name: 'campaigns',
    cols: [
      'id', 'name', 'template_name', 'template_lang', 'template_json', 'mapping_json', 'click_url',
      'send_rate', 'require_verified', 'require_optin', 'status', 'info', 'last_error', 'demo',
      'created_at', 'started_at', 'finished_at',
    ],
    autoInc: true,
  },
  {
    name: 'recipients',
    cols: [
      'id', 'campaign_id', 'phone', 'name', 'vars_json', 'wa_status', 'status', 'wamid',
      'error_code', 'error_text', 'sent_at', 'delivered_at', 'read_at', 'failed_at',
      'track_token', 'clicked_at', 'click_count', 'replied_at', 'reply_text', 'opted_in_at', 'opted_out_at',
    ],
    autoInc: true,
  },
  {
    name: 'consent_events',
    cols: ['id', 'phone', 'action', 'source', 'campaign_id', 'created_at'],
    autoInc: true,
  },
  {
    name: 'inbound',
    cols: ['id', 'wamid', 'phone', 'profile_name', 'type', 'text', 'payload', 'context_wamid', 'campaign_id', 'received_at'],
    autoInc: true,
  },
  {
    name: 'check_log',
    cols: ['ts', 'mode'],
    autoInc: false,
    dedupeByMatch: true,
  },
];

async function mysqlCounts() {
  const out = {};
  for (const t of TABLES) {
    const r = await queryOne(`SELECT COUNT(*) AS n FROM \`${t.name}\``);
    out[t.name] = r?.n ?? 0;
  }
  return out;
}

function sqliteCounts(sqlite) {
  const out = {};
  for (const t of TABLES) {
    const r = sqlite.prepare(`SELECT COUNT(*) AS n FROM "${t.name}"`).get();
    out[t.name] = r?.n ?? 0;
  }
  return out;
}

async function main() {
  console.log(`Opening SQLite (read-only): ${sqlitePath}`);
  const sqlite = new DatabaseSync(sqlitePath, { readOnly: true });

  try {
    await initDb();

    const srcCounts = sqliteCounts(sqlite);
    const beforeCounts = await mysqlCounts();

    await withTransaction(async (conn) => {
      for (const t of TABLES) {
        const rows = sqlite.prepare(`SELECT * FROM "${t.name}"`).all();
        if (!rows.length) continue;

        if (t.dedupeByMatch) {
          // check_log has no primary key; insert only missing occurrences per (ts, mode) so re-runs stay idempotent.
          const sqliteGrouped = new Map();
          for (const r of rows) {
            const k = `${r.ts}|${r.mode}`;
            sqliteGrouped.set(k, (sqliteGrouped.get(k) || 0) + 1);
          }
          const existingRows = await queryAll('SELECT ts, mode, COUNT(*) AS n FROM check_log GROUP BY ts, mode', [], conn);
          const mysqlGrouped = new Map(existingRows.map((r) => [`${r.ts}|${r.mode}`, r.n]));
          for (const [k, targetCount] of sqliteGrouped.entries()) {
            const have = mysqlGrouped.get(k) || 0;
            const sep = k.indexOf('|');
            const ts = Number(k.slice(0, sep));
            const mode = k.slice(sep + 1);
            for (let i = have; i < targetCount; i++) {
              await conn.query('INSERT INTO check_log (ts, mode) VALUES (?, ?)', [ts, mode]);
            }
          }
          continue;
        }

        const colsSql = (t.quotedCols || t.cols).join(', ');
        const placeholders = t.cols.map(() => '?').join(', ');
        const sql = `INSERT IGNORE INTO \`${t.name}\` (${colsSql}) VALUES (${placeholders})`;
        for (const r of rows) {
          const vals = t.cols.map((c) => (r[c] === undefined ? null : r[c]));
          await conn.query(sql, vals);
        }
      }
    });

    for (const t of TABLES) {
      if (!t.autoInc) continue;
      const r = await queryOne(`SELECT COALESCE(MAX(id), 0) + 1 AS nextId FROM \`${t.name}\``);
      const nextId = Math.max(1, Number(r?.nextId || 1));
      await pool.query(`ALTER TABLE \`${t.name}\` AUTO_INCREMENT = ${nextId}`);
    }

    const afterCounts = await mysqlCounts();

    console.log('\nRow counts:');
    console.table(
      TABLES.map((t) => ({
        table: t.name,
        sqlite: srcCounts[t.name],
        mysql_before: beforeCounts[t.name],
        mysql_after: afterCounts[t.name],
      }))
    );
  } finally {
    sqlite.close();
    await pool.end();
  }
}

main().catch((err) => {
  console.error('Migration failed:', err);
  process.exit(1);
});
