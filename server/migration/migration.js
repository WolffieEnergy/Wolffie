// migrate.js
//
// Migratiescript: MariaDB → SQLite
//
// Gebruik:
//   node migrate.js
//
// Vereisten:
//   npm install better-sqlite3 mysql2 dotenv
//
// Het script:
//   1. Maakt een lege SQLite database aan via schema.sql
//   2. Leest data tabel voor tabel uit MariaDB
//   3. Schrijft de data naar SQLite
//   4. Voor device_measurements: alleen de laatste 7 dagen
//   5. Slaat sessions, refresh_tokens en auth_audit_log over
//
// Draai dit script op de machine waar de huidige MariaDB draait.
// Kopieer daarna wolffie.db naar de NAS.

import Database  from 'better-sqlite3';
import mysql     from 'mysql2/promise';
import fs        from 'fs';
import path      from 'path';
import { fileURLToPath } from 'url';
import dotenv    from 'dotenv';

dotenv.config();

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ── Configuratie ──────────────────────────────────────────────────────────────

const MARIADB_CONFIG = {
  host:     process.env.DB_HOST     || 'localhost',
  user:     process.env.DB_USER     || 'root',
  password: process.env.DB_PASSWORD || '',
  database: process.env.DB_NAME     || 'alpha_ess',
  port:     parseInt(process.env.DB_PORT) || 3306,
};

const SQLITE_PATH  = process.env.DB_PATH
  || path.join(__dirname, 'data/wolffie_new.db');

const SCHEMA_PATH  = path.join(__dirname, 'schema.sql');

// Batch grootte voor grote tabellen — voorkomt geheugenoverloop
const BATCH_SIZE = 1000;

// ── Tabellen om te migreren ───────────────────────────────────────────────────
//
// Volgorde is belangrijk vanwege foreign key constraints.
// Tabellen met foreign keys komen na hun parent tabellen.

const TABLES = [
  // Gebruikers — altijd eerst
  { table: 'users' },

  // Auth — sessions en refresh_tokens overslaan (vervallen na herstart)
  // auth_audit_log overslaan (groot, niet kritiek)

  // Instellingen
  { table: 'system_settings' },
  { table: 'settings_history' },
  { table: 'system_configuration' },

  // Modules
  { table: 'module_registry' },

  // Omvormer / Modbus
  { table: 'register_categories' },
  { table: 'inverter_models' },
  { table: 'modbus_registers' },
  { table: 'register_aliases' },

  // Energie data
  { table: 'energy_snapshots' },
  { table: 'energy_minutes' },
  { table: 'energy_hours' },
  { table: 'energy_daily' },
  { table: 'energy_monthly' },

  // Apparaten
  { table: 'device_settings' },
  { table: 'device_daily_usage' },
  {
    table: 'device_measurements',
    // Alleen de laatste 7 dagen — de rest wordt sowieso gepurged
    where: `timestamp >= DATE_SUB(NOW(), INTERVAL 7 DAY)`,
  },

  // Prijzen en prognoses
  { table: 'day_ahead_prices' },
  { table: 'electricity_tariffs' },
  { table: 'solar_forecasts' },
  { table: 'solar_forecast_hourly' },

  // Strategie
  { table: 'strategy_config' },
  { table: 'strategy_day_plan' },
  { table: 'strategy_decisions' },

  // Systeem
  { table: 'system_events' },
  { table: 'system_components' },
  { table: 'events' },
  { table: 'app_alerts' },
  { table: 'app_alert_dismissals' },
  { table: 'collector_settings' },
  { table: 'scheduled_dispatch' },
  { table: 'energy_usage_profiles' },
];

// ── Helpers ───────────────────────────────────────────────────────────────────

function log(msg)  { console.log(`  ${msg}`); }
function ok(msg)   { console.log(`  \x1b[32m✓\x1b[0m ${msg}`); }
function warn(msg) { console.log(`  \x1b[33m⚠\x1b[0m ${msg}`); }
function err(msg)  { console.log(`  \x1b[31m✗\x1b[0m ${msg}`); }

// Converteer MariaDB waarden naar SQLite-compatibele waarden:
//   Date/Buffer objecten → ISO string
//   null blijft null
function convertValue(val) {
  if (val === null || val === undefined) return null;
  if (val instanceof Date)   return val.toISOString().replace('T', ' ').replace('Z', '');
  if (Buffer.isBuffer(val))  return val.toString('utf8');
  return val;
}

// Bouw een INSERT statement op basis van kolomnamen
function buildInsert(table, columns) {
  const cols        = columns.join(', ');
  const placeholders = columns.map(() => '?').join(', ');
  return `INSERT OR IGNORE INTO ${table} (${cols}) VALUES (${placeholders})`;
}

// ── Stap 1: SQLite database aanmaken ─────────────────────────────────────────

function initSQLite() {
  log(`SQLite database: ${SQLITE_PATH}`);

  const dir = path.dirname(SQLITE_PATH);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
    log(`Map aangemaakt: ${dir}`);
  }

  if (fs.existsSync(SQLITE_PATH)) {
    const backup = SQLITE_PATH + '.backup-' + Date.now();
    fs.renameSync(SQLITE_PATH, backup);
    warn(`Bestaande database hernoemd naar: ${path.basename(backup)}`);
  }

  const sqlite = new Database(SQLITE_PATH);

  sqlite.pragma('journal_mode = WAL');
  sqlite.pragma('foreign_keys = OFF'); // Tijdelijk uit tijdens import
  sqlite.pragma('synchronous = OFF');  // Sneller tijdens bulk import
  sqlite.pragma('cache_size = 10000');

  log('Schema inladen...');
  if (!fs.existsSync(SCHEMA_PATH)) {
    throw new Error(`schema.sql niet gevonden op: ${SCHEMA_PATH}`);
  }

  const schema = fs.readFileSync(SCHEMA_PATH, 'utf8');

  // Verwijder PRAGMA statements uit schema (al ingesteld hierboven)
  const cleanSchema = schema
    .split('\n')
    .filter(line => !line.trim().startsWith('PRAGMA'))
    .join('\n');

  sqlite.exec(cleanSchema);
  ok('Schema aangemaakt');

  return sqlite;
}

// ── Stap 2: Tabel migreren ────────────────────────────────────────────────────

async function migrateTable(mariadb, sqlite, tableConfig) {
  const { table, where } = tableConfig;

  try {
    // Tel het aantal rijen in MariaDB
    const whereClause = where ? ` WHERE ${where}` : '';
    const [[countRow]] = await mariadb.query(
      `SELECT COUNT(*) as count FROM \`${table}\`${whereClause}`
    );
    const totalRows = countRow.count;

    if (totalRows === 0) {
      warn(`${table}: leeg, overgeslagen`);
      return;
    }

    log(`${table}: ${totalRows.toLocaleString()} rijen migreren...`);

    // Haal de eerste batch op om kolomnamen te bepalen
    const [[firstRow]] = await mariadb.query(
      `SELECT * FROM \`${table}\`${whereClause} LIMIT 1`
    );
    if (!firstRow) {
      warn(`${table}: geen data gevonden`);
      return;
    }

    const columns = Object.keys(firstRow);
    const insertSql = buildInsert(table, columns);
    const insertStmt = sqlite.prepare(insertSql);

    // Voer alle inserts uit in één transactie per batch
    let offset    = 0;
    let imported  = 0;

    while (offset < totalRows) {
      const [rows] = await mariadb.query(
        `SELECT * FROM \`${table}\`${whereClause} LIMIT ${BATCH_SIZE} OFFSET ${offset}`
      );

      if (rows.length === 0) break;

      const insertBatch = sqlite.transaction((batch) => {
        for (const row of batch) {
          const values = columns.map(col => convertValue(row[col]));
          insertStmt.run(...values);
        }
      });

      insertBatch(rows);
      imported += rows.length;
      offset   += BATCH_SIZE;

      // Voortgang tonen bij grote tabellen
      if (totalRows > BATCH_SIZE) {
        const pct = Math.round((imported / totalRows) * 100);
        process.stdout.write(`\r  \x1b[36m→\x1b[0m ${table}: ${imported.toLocaleString()} / ${totalRows.toLocaleString()} (${pct}%)`);
      }
    }

    if (totalRows > BATCH_SIZE) process.stdout.write('\n');
    ok(`${table}: ${imported.toLocaleString()} rijen geïmporteerd`);

  } catch (error) {
    // Controleer of de tabel bestaat in SQLite schema
    const tableExists = sqlite.prepare(
      `SELECT name FROM sqlite_master WHERE type='table' AND name=?`
    ).get(table);

    if (!tableExists) {
      warn(`${table}: niet in SQLite schema, overgeslagen`);
    } else {
      err(`${table}: mislukt — ${error.message}`);
    }
  }
}

// ── Stap 3: Verificatie ───────────────────────────────────────────────────────

async function verify(mariadb, sqlite) {
  console.log('\n  Verificatie:');
  console.log('  ' + '─'.repeat(60));

  for (const tableConfig of TABLES) {
    const { table, where } = tableConfig;

    try {
      const whereClause = where ? ` WHERE ${where}` : '';
      const [[mariaRow]] = await mariadb.query(
        `SELECT COUNT(*) as count FROM \`${table}\`${whereClause}`
      );
      const mariaCount = mariaRow.count;

      const sqliteRow   = sqlite.prepare(`SELECT COUNT(*) as count FROM "${table}"`).get();
      const sqliteCount = sqliteRow.count;

      const match = mariaCount === sqliteCount;
      const icon  = match ? '\x1b[32m✓\x1b[0m' : '\x1b[33m≈\x1b[0m';
      const label = table.padEnd(30);

      console.log(`  ${icon} ${label} MariaDB: ${String(mariaCount).padStart(8)}  SQLite: ${String(sqliteCount).padStart(8)}`);
    } catch {
      console.log(`  \x1b[90m-\x1b[0m ${table.padEnd(30)} overgeslagen`);
    }
  }
}

// ── Hoofdproces ───────────────────────────────────────────────────────────────

async function main() {
  console.log('\n\x1b[1m  Wolffie — MariaDB → SQLite migratie\x1b[0m');
  console.log('  ' + '═'.repeat(60));
  console.log(`  Bron:    MariaDB @ ${MARIADB_CONFIG.host}/${MARIADB_CONFIG.database}`);
  console.log(`  Doel:    ${SQLITE_PATH}`);
  console.log('  ' + '═'.repeat(60) + '\n');

  // 1. SQLite initialiseren
  console.log('  \x1b[1mStap 1 — SQLite initialiseren\x1b[0m');
  const sqlite = initSQLite();

  // 2. MariaDB verbinding
  console.log('\n  \x1b[1mStap 2 — Verbinden met MariaDB\x1b[0m');
  let mariadb;
  try {
    mariadb = await mysql.createConnection(MARIADB_CONFIG);
    ok(`Verbonden met ${MARIADB_CONFIG.host}/${MARIADB_CONFIG.database}`);
  } catch (error) {
    err(`MariaDB verbinding mislukt: ${error.message}`);
    err('Controleer DB_HOST, DB_USER, DB_PASSWORD en DB_NAME in .env');
    process.exit(1);
  }

  // 3. Tabellen migreren
  console.log('\n  \x1b[1mStap 3 — Data migreren\x1b[0m');
  const startTime = Date.now();

  for (const tableConfig of TABLES) {
    await migrateTable(mariadb, sqlite, tableConfig);
  }

  // 4. Foreign keys en performance pragmas herstellen
  sqlite.pragma('foreign_keys = ON');
  sqlite.pragma('synchronous = NORMAL');

  // 5. VACUUM — comprimeer de database na bulk import
  log('Database optimaliseren (VACUUM)...');
  sqlite.exec('VACUUM');

  const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);

  // 6. Verificatie
  console.log('\n  \x1b[1mStap 4 — Verificatie\x1b[0m');
  await verify(mariadb, sqlite);

  // 7. Afsluiten
  await mariadb.end();
  sqlite.close();

  // 8. Bestandsgrootte tonen
  const stats    = fs.statSync(SQLITE_PATH);
  const sizeMb   = (stats.size / 1024 / 1024).toFixed(1);

  console.log('\n  ' + '═'.repeat(60));
  console.log(`\x1b[32m\n  Migratie voltooid in ${elapsed}s\x1b[0m`);
  console.log(`  Bestand: ${SQLITE_PATH}`);
  console.log(`  Grootte: ${sizeMb} MB`);
  console.log('\n  Volgende stap:');
  console.log('  Kopieer wolffie.db naar /volume1/docker/wolffie/data/ op de NAS\n');
}

main().catch(error => {
  err(`Onverwachte fout: ${error.message}`);
  console.error(error);
  process.exit(1);
});