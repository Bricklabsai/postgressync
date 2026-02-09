const { Pool } = require('pg');
const { exec } = require('child_process');
const { promisify } = require('util');
const path = require('path');
const fs = require('fs').promises;
const os = require('os');
const copyFrom = require('pg-copy-streams').from;
const copyTo = require('pg-copy-streams').to;

const execAsync = promisify(exec);

class DatabaseManager {
      // Fetch all enum definitions from the source DB (all user schemas)
      async getEnumDefinitions(sourceClient) {
        const sql = `
          SELECT n.nspname as schema_name, t.typname as type_name, e.enumlabel as value
          FROM pg_type t
          JOIN pg_enum e ON t.oid = e.enumtypid
          JOIN pg_namespace n ON n.oid = t.typnamespace
          WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
          ORDER BY n.nspname, t.typname, e.enumsortorder;
        `;
        const result = await sourceClient.query(sql);
        // Group by type_name (prefer public schema for lookup; unqualified refs use search_path)
        const byName = {};
        for (const row of result.rows) {
          const key = row.type_name;
          if (!byName[key]) byName[key] = [];
          byName[key].push(row.value);
        }
        return byName;
      }
    // Create a placeholder custom type (empty composite)
    async createPlaceholderType(config, typeName) {
      const pool = new Pool(config);
      let client;
      try {
        client = await pool.connect();
        // Check if type already exists
        const check = await client.query(
          `SELECT 1 FROM pg_type WHERE typname = $1 AND typnamespace = (SELECT oid FROM pg_namespace WHERE nspname = 'public')`,
          [typeName]
        );
        if (check.rows.length > 0) {
          throw new Error(`Type '${typeName}' already exists.`);
        }
        // Create as empty composite type
        await client.query(`CREATE TYPE "${typeName}" AS ();`);
        client.release();
        await pool.end();
        return { success: true, message: `Type '${typeName}' created as empty composite.` };
      } catch (error) {
        if (client) client.release();
        await pool.end();
        throw new Error(`Failed to create type '${typeName}': ${error.message}`);
      }
    }
  constructor() {
    this.connections = new Map();
    this.backupsDir = path.join(__dirname, 'backups');
    this.ensureBackupsDir();
  }

  async ensureBackupsDir() {
    try {
      await fs.mkdir(this.backupsDir, { recursive: true });
    } catch (error) {
      // Directory might already exist
    }
  }

  /**
   * Faithful copy via pg_dump | psql. One-to-one schema and/or data.
   * @param {object} sourceConfig - { host, port, database, user, password, ssl }
   * @param {object} destConfig - same shape
   * @param {object} options - { schemaOnly: bool, dataOnly: bool }
   *   - schemaOnly: true = schema only; dataOnly: true = data only (schema must exist); both false = full copy
   */
  async transferViaPgDump(sourceConfig, destConfig, options = {}) {
    const schemaOnly = options.schemaOnly === true;
    const dataOnly = options.dataOnly === true;
    const dropDatabaseFirst = options.dropDatabaseFirst === true;

    const tmpFile = path.join(os.tmpdir(), `pgtransfer-${Date.now()}.sql`);

    const runPgDump = async (cfg, outFile) => {
      const host = cfg.host || 'localhost';
      const port = cfg.port || 5432;
      const db = cfg.database || '';
      const user = cfg.user || '';
      const args = ['-h', host, '-p', String(port), '-U', user, '-d', db, '-f', outFile, '--no-owner', '--no-privileges'];
      if (schemaOnly) args.push('--schema-only', '--clean', '--if-exists');
      if (dataOnly) args.push('--data-only');
      if (!schemaOnly && !dataOnly) args.push('--clean', '--if-exists'); // full: drop objects before recreate
      const env = { ...process.env, PGPASSWORD: cfg.password || '' };
      if (cfg.ssl) env.PGSSLMODE = 'require';
      try {
        const { stdout, stderr } = await execAsync('pg_dump ' + args.map(a => `"${String(a).replace(/"/g, '\\"')}"`).join(' '), { env, maxBuffer: 100 * 1024 * 1024 });
        if (stderr) console.error('pg_dump stderr:', stderr);
      } catch (e) {
        const stderr = e.stderr || (e.killed ? '(process killed)' : '');
        throw new Error(`pg_dump failed: ${e.message}${stderr ? '\n' + stderr : ''}`);
      }
    };

    const runPsql = async (cfg, inFile, dbOverride) => {
      const host = cfg.host || 'localhost';
      const port = cfg.port || 5432;
      const db = dbOverride || cfg.database || '';
      const user = cfg.user || '';
      const args = ['-h', host, '-p', String(port), '-U', user, '-d', db, '-f', inFile];
      const env = { ...process.env, PGPASSWORD: cfg.password || '' };
      if (cfg.ssl) env.PGSSLMODE = 'require';
      let errors = '';
      try {
        const { stderr } = await execAsync('psql ' + args.map(a => `"${String(a).replace(/"/g, '\\"')}"`).join(' '), { env, maxBuffer: 100 * 1024 * 1024 });
        if (stderr) errors = stderr;
      } catch (e) {
        errors = (e.stderr || (e.killed ? '(process killed)' : '')) || e.message;
      }
      return { errors };
    };

    const dropAndRecreateDatabase = async (cfg) => {
      const pool = new Pool({
        ...cfg,
        database: 'postgres'
      });
      const client = await pool.connect();
      const dbName = cfg.database || '';
      if (!dbName) throw new Error('Database name required for drop/recreate');
      try {
        await client.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()', [dbName]);
        await client.query(`DROP DATABASE IF EXISTS "${dbName.replace(/"/g, '""')}"`);
        await client.query(`CREATE DATABASE "${dbName.replace(/"/g, '""')}"`);
      } finally {
        client.release();
        await pool.end();
      }
    };

    try {
      await runPgDump(sourceConfig, tmpFile);
      if (dropDatabaseFirst && !schemaOnly && !dataOnly) {
        await dropAndRecreateDatabase(destConfig);
      }
      const { errors } = await runPsql(destConfig, tmpFile);
      return { success: true, method: 'pg_dump', schemaOnly: !!schemaOnly, dataOnly: !!dataOnly, errors: errors || undefined };
    } finally {
      try {
        await fs.unlink(tmpFile);
      } catch (_) {}
    }
  }

  async testConnection(config) {
    const pool = new Pool(config);
    try {
      const client = await pool.connect();
      const result = await client.query('SELECT version()');
      client.release();
      await pool.end();
      return { success: true, version: result.rows[0].version };
    } catch (error) {
      await pool.end();
      throw new Error(`Connection failed: ${error.message}`);
    }
  }

  // NEW: Get custom types (ENUMs, etc.)
  async getCustomTypes(client) {
    // Get all user-defined types: enums, composite, domains
    const query = `
      SELECT n.nspname as type_schema,
             t.typname as type_name,
             t.typtype as type_kind,
             CASE WHEN t.typtype = 'e' THEN array_agg(e.enumlabel ORDER BY e.enumsortorder) END as enum_values,
             CASE WHEN t.typtype = 'c' THEN (
               SELECT string_agg(a.attname || ' ' || format_type(a.atttypid, a.atttypmod), ', ' ORDER BY a.attnum)
               FROM pg_attribute a
               WHERE a.attrelid = t.typrelid AND a.attnum > 0 AND NOT a.attisdropped
             ) END as composite_def,
             CASE WHEN t.typtype = 'd' THEN (
               SELECT pg_get_expr(t.typdefaultbin, 0)
             ) END as domain_default,
             CASE WHEN t.typtype = 'd' THEN (
               SELECT format_type(t.typbasetype, t.typtypmod)
             ) END as domain_base
      FROM pg_type t
      LEFT JOIN pg_enum e ON t.oid = e.enumtypid
      LEFT JOIN pg_namespace n ON n.oid = t.typnamespace
      WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
        AND t.typtype IN ('e', 'c', 'd')
      GROUP BY n.nspname, t.typname, t.typtype, t.typrelid, t.typdefaultbin, t.typbasetype, t.typtypmod
      ORDER BY n.nspname, t.typname;
    `;
    const result = await client.query(query);
    return result.rows;
  }

  // NEW: Get sequences
  async getSequences(client) {
    const query = `
      SELECT 
        sequence_schema,
        sequence_name,
        start_value,
        minimum_value,
        maximum_value,
        increment,
        cycle_option
      FROM information_schema.sequences
      WHERE sequence_schema NOT IN ('pg_catalog', 'information_schema')
      ORDER BY sequence_schema, sequence_name;
    `;
    const result = await client.query(query);
    return result.rows;
  }

  // NEW: Get extensions
  async getExtensions(client) {
    const query = `
      SELECT extname as extension_name
      FROM pg_extension
      WHERE extname NOT IN ('plpgsql');  -- Skip default extension
    `;
    const result = await client.query(query);
    return result.rows;
  }

  async getSchema(config) {
    const pool = new Pool(config);
    try {
      const client = await pool.connect();
      
      // Get extensions, types, sequences first
      const [extensions, customTypes, sequences] = await Promise.all([
        this.getExtensions(client),
        this.getCustomTypes(client),
        this.getSequences(client)
      ]);

      // Get all tables with their columns, types, and constraints (all user schemas)
      const schemaQuery = `
        SELECT 
          t.table_schema,
          t.table_name,
          c.column_name,
          c.data_type,
          c.udt_name,
          c.character_maximum_length,
          c.numeric_precision,
          c.numeric_scale,
          c.is_nullable,
          c.column_default,
          c.ordinal_position,
          c.is_identity,
          c.identity_generation
        FROM information_schema.tables t
        JOIN information_schema.columns c 
          ON t.table_name = c.table_name 
          AND t.table_schema = c.table_schema
        WHERE t.table_schema NOT IN ('pg_catalog', 'information_schema')
          AND t.table_type = 'BASE TABLE'
        ORDER BY t.table_schema, t.table_name, c.ordinal_position;
      `;

      const constraintsQuery = `
        SELECT
          tc.table_name,
          tc.constraint_name,
          tc.constraint_type,
          kcu.column_name,
          ccu.table_name AS foreign_table_name,
          ccu.column_name AS foreign_column_name,
          pg_get_constraintdef(pgc.oid) as constraint_def
        FROM information_schema.table_constraints tc
        LEFT JOIN information_schema.key_column_usage kcu
          ON tc.constraint_name = kcu.constraint_name
          AND tc.table_schema = kcu.table_schema
        LEFT JOIN information_schema.constraint_column_usage ccu
          ON ccu.constraint_name = tc.constraint_name
          AND ccu.table_schema = tc.table_schema
        LEFT JOIN pg_constraint pgc 
          ON pgc.conname = tc.constraint_name 
          AND pgc.connamespace = (SELECT oid FROM pg_namespace WHERE nspname = 'public')
        WHERE tc.table_schema = 'public'
        ORDER BY 
          CASE tc.constraint_type
            WHEN 'PRIMARY KEY' THEN 1
            WHEN 'UNIQUE' THEN 2
            WHEN 'FOREIGN KEY' THEN 3
            ELSE 4
          END,
          tc.table_name;
      `;

      const indexQuery = `
        SELECT
          tablename as table_name,
          indexname as index_name,
          indexdef as index_definition
        FROM pg_indexes
        WHERE schemaname = 'public'
          AND indexname NOT LIKE '%_pkey'
        ORDER BY tablename, indexname;
      `;

      const [schemaResult, constraintsResult, indexResult] = await Promise.all([
        client.query(schemaQuery),
        client.query(constraintsQuery),
        client.query(indexQuery)
      ]);

      client.release();
      await pool.end();

      return {
        extensions,
        customTypes,
        sequences,
        tables: this.organizeSchema(schemaResult.rows),
        constraints: constraintsResult.rows,
        indexes: indexResult.rows
      };
    } catch (error) {
      await pool.end();
      throw new Error(`Failed to get schema: ${error.message}`);
    }
  }

  organizeSchema(rows) {
    const tables = {};
    rows.forEach(row => {
      const fullTableName = row.table_schema === 'public' ? row.table_name : `${row.table_schema}.${row.table_name}`;
      if (!tables[fullTableName]) {
        tables[fullTableName] = [];
      }
      tables[fullTableName].push({
        name: row.column_name,
        type: row.data_type,
        udtName: row.udt_name,
        maxLength: row.character_maximum_length,
        precision: row.numeric_precision,
        scale: row.numeric_scale,
        nullable: row.is_nullable === 'YES',
        default: row.column_default,
        position: row.ordinal_position,
        isIdentity: row.is_identity === 'YES',
        identityGeneration: row.identity_generation
      });
    });
    return tables;
  }

  compareSchemas(sourceSchema, destSchema) {
    const differences = [];
    const warnings = [];
    
    // Compare extensions
    const sourceExts = new Set(sourceSchema.extensions?.map(e => e.extension_name) || []);
    const destExts = new Set(destSchema.extensions?.map(e => e.extension_name) || []);
    
    sourceExts.forEach(ext => {
      if (!destExts.has(ext)) {
        differences.push({
          type: 'missing_extension',
          message: `Extension "${ext}" exists in source but not in destination`,
          action: 'create_extension'
        });
      }
    });

    // Compare custom types
    const sourceTypes = new Set(sourceSchema.customTypes?.map(t => t.type_name) || []);
    const destTypes = new Set(destSchema.customTypes?.map(t => t.type_name) || []);
    
    sourceTypes.forEach(type => {
      if (!destTypes.has(type)) {
        differences.push({
          type: 'missing_custom_type',
          message: `Custom type "${type}" exists in source but not in destination`,
          action: 'create_type'
        });
      }
    });

    const sourceTables = Object.keys(sourceSchema.tables);
    const destTables = Object.keys(destSchema.tables);

    // Check for missing tables in destination
    sourceTables.forEach(tableName => {
      if (!destTables.includes(tableName)) {
        differences.push({
          type: 'missing_table',
          table: tableName,
          message: `Table "${tableName}" exists in source but not in destination`,
          action: 'create'
        });
      }
    });

    // Check for extra tables in destination
    destTables.forEach(tableName => {
      if (!sourceTables.includes(tableName)) {
        warnings.push({
          type: 'extra_table',
          table: tableName,
          message: `Table "${tableName}" exists in destination but not in source`,
          action: 'none'
        });
      }
    });

    // Compare columns for tables that exist in both; build columnDiffs for detailed display
    const columnDiffs = {};
    const typeStr = (c) => (c.udtName || c.type) + (c.nullable ? '' : ' NOT NULL');
    sourceTables.forEach(tableName => {
      if (destTables.includes(tableName)) {
        const sourceColumns = sourceSchema.tables[tableName];
        const destColumns = destSchema.tables[tableName];
        const tableDiffs = { missingInDest: [], missingInSource: [], typeMismatches: [] };

        sourceColumns.forEach(srcCol => {
          const destCol = destColumns.find(c => c.name === srcCol.name);

          if (!destCol) {
            differences.push({
              type: 'missing_column',
              table: tableName,
              column: srcCol.name,
              message: `Column "${srcCol.name}" in table "${tableName}" exists in source but not in destination`,
              action: 'add_column'
            });
            tableDiffs.missingInDest.push({ name: srcCol.name, type: typeStr(srcCol) });
          } else if (srcCol.type !== destCol.type || srcCol.udtName !== destCol.udtName) {
            differences.push({
              type: 'column_type_mismatch',
              table: tableName,
              column: srcCol.name,
              message: `Column "${srcCol.name}" in table "${tableName}" has different types: source(${srcCol.udtName || srcCol.type}) vs dest(${destCol.udtName || destCol.type})`,
              action: 'alter_column',
              destructive: true
            });
            tableDiffs.typeMismatches.push({
              name: srcCol.name,
              sourceType: typeStr(srcCol),
              destType: typeStr(destCol)
            });
          }
        });

        // Check for extra columns in destination
        destColumns.forEach(destCol => {
          const srcCol = sourceColumns.find(c => c.name === destCol.name);
          if (!srcCol) {
            warnings.push({
              type: 'extra_column',
              table: tableName,
              column: destCol.name,
              message: `Column "${destCol.name}" in table "${tableName}" exists in destination but not in source`,
              action: 'none'
            });
            tableDiffs.missingInSource.push({ name: destCol.name, type: typeStr(destCol) });
          }
        });

        if (tableDiffs.missingInDest.length || tableDiffs.missingInSource.length || tableDiffs.typeMismatches.length) {
          columnDiffs[tableName] = tableDiffs;
        }
      }
    });

    return {
      compatible: differences.length === 0,
      differences,
      warnings,
      hasDestructiveChanges: differences.some(d => d.destructive),
      columnDiffs
    };
  }

  async getRowCount(config, tableName) {
    const pool = new Pool(config);
    try {
      const client = await pool.connect();
      const result = await client.query(`SELECT COUNT(*) FROM "${tableName}"`);
      client.release();
      await pool.end();
      return parseInt(result.rows[0].count);
    } catch (error) {
      await pool.end();
      throw new Error(`Failed to get row count: ${error.message}`);
    }
  }

  /**
     * Fetch all user-defined types (enums, composites, domains) from ALL schemas
     */
    async getAllCustomTypes(client) {
        const sql = `
            SELECT t.typname as type_name, t.typtype, n.nspname as schema_name
            FROM pg_type t
            JOIN pg_namespace n ON n.oid = t.typnamespace
            WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
              AND t.typtype IN ('e', 'c', 'd')
            ORDER BY CASE WHEN n.nspname = 'public' THEN 0 ELSE 1 END, n.nspname, t.typname;
        `;
        const result = await client.query(sql);
        return result.rows;
    }

  /** Known Asterisk/PostgreSQL enum types when not found in source (e.g. extension types, different DB) */
  static KNOWN_ENUM_TYPES = {
    ast_bool_values: ['0', '1', 'off', 'on', 'false', 'true', 'no', 'yes'],
    yes_no_values: ['yes', 'no'],
    yesno_values: ['yes', 'no'],
    moh_mode_values: ['files', 'quiet', 'modes', 'all', 'custom'],
    queue_autopause_values: ['yes', 'no', 'all', 'strict'],
    type_values: ['friend', 'user', 'peer'],
    pjsip_auth_type_values_v2: ['md5', 'md5-realfake', 'gmdfive-realfake'],
    pjsip_transport_method_values_v2: ['default', 'tls', 'tlsv1', 'tlsv1_1', 'tlsv1_2', 'tlsv1_3'],
  };

  /** Fetch a type from source and create it in destination (for on-demand fix when table creation fails) */
  async createMissingTypeFromSource(sourceClient, destClient, typeName) {
    const typeNameClean = typeName.replace(/^[^.]+\./, ''); // strip schema prefix if any
    const r = await sourceClient.query(`
      SELECT t.typname, t.typtype, n.nspname
      FROM pg_type t
      JOIN pg_namespace n ON n.oid = t.typnamespace
      WHERE t.typname = $1 AND t.typtype IN ('e','c','d')
    `, [typeNameClean]);
    if (r.rows.length > 0) {
      const row = r.rows[0];
      try {
        if (row.typtype === 'e') {
          const enumRows = await sourceClient.query(
            `SELECT e.enumlabel FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid WHERE t.typname = $1 ORDER BY e.enumsortorder`,
            [typeNameClean]
          );
          const values = enumRows.rows.map(r => `'${r.enumlabel.replace(/'/g, "''")}'`).join(', ');
          await destClient.query(`CREATE TYPE IF NOT EXISTS public."${typeNameClean}" AS ENUM (${values})`);
        } else if (row.typtype === 'c') {
          await destClient.query(`CREATE TYPE IF NOT EXISTS public."${typeNameClean}" AS ();`);
        } else if (row.typtype === 'd') {
          await destClient.query(`CREATE DOMAIN IF NOT EXISTS public."${typeNameClean}" AS text;`);
        } else return false;
        return true;
      } catch (e) {
        // fall through to known types fallback
      }
    }
    // Fallback: create from known Asterisk/PostgreSQL enum definitions when type not in source
    const knownValues = this.constructor.KNOWN_ENUM_TYPES[typeNameClean];
    if (knownValues) {
      try {
        const valueString = knownValues.map(v => `'${String(v).replace(/'/g, "''")}'`).join(', ');
        await destClient.query(`CREATE TYPE IF NOT EXISTS public."${typeNameClean}" AS ENUM (${valueString})`);
        return true;
      } catch (e) {
        return false;
      }
    }
    // Last resort: create as minimal enum so table can be created
    try {
      await destClient.query(`CREATE TYPE IF NOT EXISTS public."${typeNameClean}" AS ENUM ('yes', 'no')`);
      return true;
    } catch (e) {
      return false;
    }
  }

  async transferSchema(sourceConfig, destConfig, options = {}) {
    const sourcePool = new Pool(sourceConfig);
    const destPool = new Pool(destConfig);
    const sourceClient = await sourcePool.connect();
    const destClient = await destPool.connect();

    try {
    try {
      console.log("\n🚀 Starting automated schema transfer...");
      // 1. SYNC CUSTOM TYPES (ENUMS, COMPOSITES, DOMAINS) - from ALL schemas
      console.log("🏷️  Phase 1: Syncing Custom Types...");
      const enums = await this.getEnumDefinitions(sourceClient);
      const allTypes = await this.getAllCustomTypes(sourceClient);
      // Create schemas first, then types. Dedupe by type_name (prefer public) so we create in public for search_path.
      const seen = new Set();
      for (const type of allTypes) {
        if (seen.has(type.type_name)) continue;
        seen.add(type.type_name);
        try {
          // Create in public so unqualified refs in tables work (search_path)
          if (type.typtype === 'e' && enums[type.type_name]) {
            const valueString = enums[type.type_name].map(v => `'${v.replace(/'/g, "''")}'`).join(', ');
            await destClient.query(`CREATE TYPE IF NOT EXISTS public."${type.type_name}" AS ENUM (${valueString})`);
            console.log(`  ✅ Created Enum: ${type.type_name}`);
          } else if (type.typtype === 'c') {
            await destClient.query(`CREATE TYPE IF NOT EXISTS public."${type.type_name}" AS ();`);
            console.log(`  ✅ Created Composite: ${type.type_name}`);
          } else if (type.typtype === 'd') {
            await destClient.query(`CREATE DOMAIN IF NOT EXISTS public."${type.type_name}" AS text;`);
            console.log(`  ✅ Created Domain: ${type.type_name}`);
          }
        } catch (e) {
          console.log(`  ⊘ Type ${type.type_name} already exists or failed: ${e.message}`);
        }
      }

      // PHASE 2: Sequences
      console.log("🔢 Phase 2: Creating sequences...");
      const sequences = await this.getSequences(sourceClient);
      for (const seq of sequences) {
        try {
          const seqSchema = seq.sequence_schema && seq.sequence_schema !== 'public' 
            ? `"${seq.sequence_schema}".` 
            : '';
          const fullSeqName = seq.sequence_schema && seq.sequence_schema !== 'public' 
            ? `${seq.sequence_schema}.${seq.sequence_name}` 
            : seq.sequence_name;

          const seqDef = `
            CREATE SEQUENCE IF NOT EXISTS ${seqSchema}"${seq.sequence_name}"
            START WITH ${seq.start_value}
            INCREMENT BY ${seq.increment}
            MINVALUE ${seq.minimum_value}
            MAXVALUE ${seq.maximum_value}
            ${seq.cycle_option === 'YES' ? 'CYCLE' : 'NO CYCLE'}
          `;
          await destClient.query(seqDef);
          console.log(`  ✓ Sequence: ${fullSeqName}`);
        } catch (error) {
          const fullSeqName = seq.sequence_schema && seq.sequence_schema !== 'public' 
            ? `${seq.sequence_schema}.${seq.sequence_name}` 
            : seq.sequence_name;
          console.log(`  ✗ Sequence ${fullSeqName}: ${error.message}`);
        }
      }

      // PHASE 3: Tables (without foreign keys)
      console.log("📊 Phase 3: Creating tables...");
      const tablesQuery = `
        SELECT schemaname, tablename 
        FROM pg_tables 
        WHERE schemaname NOT IN ('pg_catalog', 'information_schema')
        ORDER BY schemaname, tablename;
      `;
      
      const tablesResult = await sourceClient.query(tablesQuery);

      for (const row of tablesResult.rows) {
        const schemaName = row.schemaname;
        const tableName = row.tablename;
        const fullTableName = schemaName === 'public' ? tableName : `${schemaName}.${tableName}`;
        console.log(`\n  Processing: ${fullTableName}`);

        // Create schema if it doesn't exist (for non-public schemas)
        if (schemaName !== 'public') {
          try {
            await destClient.query(`CREATE SCHEMA IF NOT EXISTS "${schemaName}"`);
            console.log(`    ✓ Schema created/exists: ${schemaName}`);
          } catch (error) {
            console.log(`    ⊘ Schema ${schemaName}: ${error.message}`);
          }
        }

        const createQuery = `
          SELECT 
            column_name,
            data_type,
            udt_name,
            character_maximum_length,
            numeric_precision,
            numeric_scale,
            is_nullable,
            column_default,
            is_identity,
            identity_generation,
            ordinal_position
          FROM information_schema.columns
          WHERE table_schema = $1 AND table_name = $2
          ORDER BY ordinal_position;
        `;

        const columnsResult = await sourceClient.query(createQuery, [schemaName, tableName]);

        if (columnsResult.rows.length > 0) {
          const columnDefs = columnsResult.rows.map(col => {
            // Map array types: udt_name starting with '_' means array of base type
            let sqlType;
            if (col.udt_name && col.udt_name.startsWith('_')) {
              // Built-in or custom array type
              const baseType = col.udt_name.slice(1);
              sqlType = `${baseType}[]`;
            } else if (col.data_type === 'USER-DEFINED') {
              sqlType = col.udt_name;
            } else if (['character varying', 'character'].includes(col.data_type)) {
              sqlType = col.data_type + (col.character_maximum_length ? `(${col.character_maximum_length})` : '');
            } else if (['numeric', 'decimal'].includes(col.data_type)) {
              if (col.numeric_precision && col.numeric_scale !== null) {
                sqlType = `${col.data_type}(${col.numeric_precision},${col.numeric_scale})`;
              } else if (col.numeric_precision) {
                sqlType = `${col.data_type}(${col.numeric_precision})`;
              } else {
                sqlType = col.data_type;
              }
            } else if (col.data_type === 'timestamp without time zone') {
              sqlType = 'timestamp';
            } else if (col.data_type === 'timestamp with time zone') {
              sqlType = 'timestamptz';
            } else if (col.data_type === 'time without time zone') {
              sqlType = 'time';
            } else if (col.data_type === 'time with time zone') {
              sqlType = 'timetz';
            } else {
              sqlType = col.data_type;
            }

            let def = `"${col.column_name}" ${sqlType}`;

            // Handle IDENTITY columns (preferred over SERIAL)
            if (col.is_identity === 'YES') {
              def = `"${col.column_name}" ${sqlType} GENERATED ${col.identity_generation} AS IDENTITY`;
            } else if (col.column_default && col.column_default.includes('nextval')) {
              // Keep sequence-based defaults
              def += ` DEFAULT ${col.column_default}`;
            } else if (col.column_default) {
              def += ` DEFAULT ${col.column_default}`;
            }

            if (col.is_nullable === 'NO' && col.is_identity !== 'YES') {
              def += ' NOT NULL';
            }

            return def;
          });

          const createStatement = `CREATE TABLE IF NOT EXISTS "${schemaName}"."${tableName}" (\n  ${columnDefs.join(',\n  ')}\n);`;

          // Per-table transaction
          try {
            await destClient.query('BEGIN');
            try {
              await destClient.query(createStatement);
              await destClient.query('COMMIT');
              console.log(`    ✅ Table created: ${fullTableName}`);
            } catch (error) {
              // If error is missing type, fetch from source and create it, then retry
              if (/type .* does not exist/.test(error.message)) {
                const match = error.message.match(/type "?([\w\.]+)"? does not exist/);
                if (match) {
                  const missingType = match[1];
                  console.log(`    ⚠️  Table failed: ${fullTableName} - missing type ${missingType}. Fetching from source...`);
                  const created = await this.createMissingTypeFromSource(sourceClient, destClient, missingType);
                  if (created) {
                    console.log(`    ➕ Created type from source: ${missingType}`);
                    try {
                      await destClient.query(createStatement);
                      await destClient.query('COMMIT');
                      console.log(`    ✅ Table created: ${fullTableName} (after autofix)`);
                    } catch (err2) {
                      await destClient.query('ROLLBACK');
                      console.log(`    ❌ Table failed: ${fullTableName} (after autofix) - ${err2.message}`);
                    }
                  } else {
                    await destClient.query('ROLLBACK');
                    console.log(`    ❌ Table failed: ${fullTableName} - type ${missingType} not found in source`);
                  }
                } else {
                  await destClient.query('ROLLBACK');
                  console.log(`    ❌ Table failed: ${fullTableName} - ${error.message}`);
                }
              } else {
                await destClient.query('ROLLBACK');
                console.log(`    ❌ Table failed: ${fullTableName} - ${error.message}`);
              }
            }
          } catch (outerErr) {
            // Could not even start transaction for this table
            console.log(`    ❌ Table failed: ${fullTableName} - ${outerErr.message}`);
          }
        }
      }

      // PHASE 4: Constraints (Primary Keys, Unique, Foreign Keys)
      console.log("🔐 Phase 4: Creating constraints...");
      const constraintsQuery = `
        SELECT 
          tc.table_schema,
          tc.table_name,
          tc.constraint_name,
          tc.constraint_type,
          pg_get_constraintdef(pgc.oid) as constraint_def
        FROM information_schema.table_constraints tc
        JOIN pg_constraint pgc 
          ON pgc.conname = tc.constraint_name 
          AND pgc.connamespace = (SELECT oid FROM pg_namespace WHERE nspname = tc.table_schema)
        WHERE tc.table_schema NOT IN ('pg_catalog', 'information_schema')
          AND tc.constraint_type IN ('PRIMARY KEY', 'FOREIGN KEY', 'UNIQUE')
        ORDER BY 
          CASE tc.constraint_type
            WHEN 'PRIMARY KEY' THEN 1
            WHEN 'UNIQUE' THEN 2
            WHEN 'FOREIGN KEY' THEN 3
          END,
          tc.table_schema, tc.table_name;
      `;

      const constraintsResult = await sourceClient.query(constraintsQuery);
      for (const constraint of constraintsResult.rows) {
        const fullTableName = constraint.table_schema === 'public' 
          ? `"${constraint.table_name}"` 
          : `"${constraint.table_schema}"."${constraint.table_name}"`;
        try {
          await destClient.query(
            `ALTER TABLE ${fullTableName} ADD CONSTRAINT "${constraint.constraint_name}" ${constraint.constraint_def}`
          );
          console.log(`  ✓ Constraint: ${constraint.constraint_name} on ${fullTableName}`);
        } catch (error) {
          // Constraint might already exist, don't abort
          console.log(`  ⊘ Constraint ${constraint.constraint_name}: ${error.message}`);
        }
      }

      // PHASE 5: Indexes
      console.log("📇 Phase 5: Creating indexes...");
      const indexQuery = `
        SELECT 
          schemaname,
          tablename,
          indexname,
          indexdef
        FROM pg_indexes
        WHERE schemaname NOT IN ('pg_catalog', 'information_schema')
          AND indexname NOT LIKE '%_pkey'
          AND indexname NOT LIKE 'pg_%'
        ORDER BY schemaname, tablename, indexname;
      `;

      const indexResult = await sourceClient.query(indexQuery);
      for (const idx of indexResult.rows) {
        try {
          const indexDef = idx.indexdef.replace('CREATE INDEX', 'CREATE INDEX IF NOT EXISTS');
          await destClient.query(indexDef);
          console.log(`  ✓ Index: ${idx.indexname}`);
        } catch (error) {
          console.log(`  ⊘ Index ${idx.indexname}: ${error.message}`);
        }
      }

      // COMMIT transaction
      console.log('\n✅ COMMIT - Transaction completed successfully');
      console.log(`\n📊 Schema transfer completed`);

    } catch (error) {
      // ROLLBACK on any error
      await destClient.query('ROLLBACK');
      console.log('\n❌ ROLLBACK - Transaction aborted due to error');
      console.log(`Error: ${error.message}`);
      throw error;
    }

    sourceClient.release();
    destClient.release();
    await sourcePool.end();
    await destPool.end();

    return { success: true };
  } catch (error) {
    await sourcePool.end();
    await destPool.end();
    throw new Error(`Schema transfer failed: ${error.message}`);
  }
}

  async transferData(sourceConfig, destConfig, options = {}) {
    const sourcePool = new Pool(sourceConfig);
    const destPool = new Pool(destConfig);
    
    console.log('\n🚚 Starting data transfer...');
    console.log(`Source: ${sourceConfig.host}/${sourceConfig.database}`);
    console.log(`Destination: ${destConfig.host}/${destConfig.database}`);
    console.log(`Options: truncate=${options.truncateFirst || false}`);
    
    try {
      const sourceClient = await sourcePool.connect();
      const destClient = await destPool.connect();

      const tablesQuery = `
        SELECT tablename 
        FROM pg_tables 
        WHERE schemaname = 'public'
        ORDER BY tablename;
      `;
      
      const tablesResult = await sourceClient.query(tablesQuery);
      const results = [];
      console.log(`\nFound ${tablesResult.rows.length} tables to transfer data from`);

      // Start transaction for data transfer
      console.log('\n📦 BEGIN DATA TRANSFER TRANSACTION');
      await destClient.query('BEGIN');

      try {
        for (const row of tablesResult.rows) {
          const tableName = row.tablename;
          console.log(`\n  📋 Processing table: ${tableName}`);
          
          try {
            // Check if table exists in destination
            const checkTable = await destClient.query(
              `SELECT EXISTS (SELECT FROM pg_tables WHERE schemaname = 'public' AND tablename = $1)`,
              [tableName]
            );

            if (!checkTable.rows[0].exists) {
              results.push({ 
                table: tableName, 
                success: false, 
                error: 'Table does not exist in destination',
                rowsCopied: 0
              });
              continue;
            }

            // Get all data from source
            const data = await sourceClient.query(`SELECT * FROM "${tableName}"`);
            console.log(`    Source rows: ${data.rows.length}`);
            
            if (data.rows.length === 0) {
              console.log(`    ⊘ Skipping (no data)`);
              results.push({ table: tableName, success: true, rowsCopied: 0 });
              continue;
            }

            // Clear destination table if requested
            if (options.truncateFirst) {
              console.log(`    🗑️  Truncating table...`);
              await destClient.query(`TRUNCATE TABLE "${tableName}" CASCADE`);
            }

            // Get primary key for upsert
            const pkQuery = `
              SELECT a.attname
              FROM pg_index i
              JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
              WHERE i.indrelid = $1::regclass AND i.indisprimary
              ORDER BY a.attnum;
            `;
            
            let primaryKeys = [];
            try {
              const pkResult = await destClient.query(pkQuery, [`public.${tableName}`]);
              primaryKeys = pkResult.rows.map(r => r.attname);
            } catch (error) {
              // No primary key, will use INSERT only
            }

            // Get columns that exist in destination
            const destColumnsQuery = `
              SELECT column_name 
              FROM information_schema.columns 
              WHERE table_schema = 'public' AND table_name = $1
              ORDER BY ordinal_position;
            `;
            const destColumnsResult = await destClient.query(destColumnsQuery, [tableName]);
            const destColumnNames = new Set(destColumnsResult.rows.map(r => r.column_name));

            // Filter source columns to only those that exist in destination
            const sourceColumns = Object.keys(data.rows[0]);
            const columns = sourceColumns.filter(col => destColumnNames.has(col));

            if (columns.length === 0) {
              results.push({ 
                table: tableName, 
                success: false, 
                error: 'No matching columns between source and destination',
                rowsCopied: 0
              });
              continue;
            }

            const columnList = columns.map(c => `"${c}"`).join(', ');
            const valuePlaceholders = columns.map((_, i) => `$${i + 1}`).join(', ');

            // Build UPSERT if primary key exists, otherwise INSERT
            let insertQuery;
            if (primaryKeys.length > 0 && primaryKeys.every(pk => columns.includes(pk))) {
              console.log(`    🔑 Using UPSERT (Primary key: ${primaryKeys.join(', ')})`);
              const updateList = columns
                .filter(col => !primaryKeys.includes(col))
                .map(col => `"${col}" = EXCLUDED."${col}"`)
                .join(', ');
              
              const conflictColumns = primaryKeys.map(pk => `"${pk}"`).join(', ');
              
              if (updateList) {
                insertQuery = `
                  INSERT INTO "${tableName}" (${columnList}) 
                  VALUES (${valuePlaceholders})
                  ON CONFLICT (${conflictColumns}) 
                  DO UPDATE SET ${updateList}
                `;
              } else {
                insertQuery = `
                  INSERT INTO "${tableName}" (${columnList}) 
                  VALUES (${valuePlaceholders})
                  ON CONFLICT (${conflictColumns}) DO NOTHING
                `;
              }
            } else {
              console.log(`    ➕ Using INSERT (no primary key)`);
              insertQuery = `INSERT INTO "${tableName}" (${columnList}) VALUES (${valuePlaceholders})`;
            }

            // Insert data in batches
            const batchSize = 100;
            let copiedRows = 0;
            console.log(`    📊 Inserting ${data.rows.length} rows in batches of ${batchSize}...`);

            for (let i = 0; i < data.rows.length; i += batchSize) {
              const batch = data.rows.slice(i, i + batchSize);
              
              for (const row of batch) {
                try {
                  const values = columns.map(col => row[col]);
                  await destClient.query(insertQuery, values);
                  copiedRows++;
                } catch (error) {
                  if (!options.stopOnError) {
                    continue;
                  } else {
                    throw error;
                  }
                }
              }
            }

            console.log(`    ✅ Copied ${copiedRows} rows`);
            results.push({ table: tableName, success: true, rowsCopied: copiedRows });
          } catch (error) {
            console.log(`    ❌ Error: ${error.message}`);
            results.push({ 
              table: tableName, 
              success: false, 
              error: error.message,
              rowsCopied: 0
            });
            if (options.stopOnError) {
              throw error;
            }
          }
        }

        // Commit transaction
        console.log('\n✅ COMMIT - Data transfer completed successfully');
        const totalRows = results.reduce((sum, r) => sum + (r.rowsCopied || 0), 0);
        console.log(`📊 Summary: ${results.length} tables, ${totalRows} total rows transferred`);
        await destClient.query('COMMIT');

      } catch (error) {
        // Rollback on error
        await destClient.query('ROLLBACK');
        throw error;
      }

      sourceClient.release();
      destClient.release();
      await sourcePool.end();
      await destPool.end();

      return { success: true, results };
      return { success: true, results, orphanedTypes };
    } catch (error) {
      await sourcePool.end();
      await destPool.end();
      throw new Error(`Data transfer failed: ${error.message}`);
    }
  }

  // BACKUP AND RESTORE FUNCTIONALITY
  async createBackup(config, description = '') {
    await this.ensureBackupsDir();
    
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const fileName = `backup-${config.database}-${timestamp}.sql`;
    const filePath = path.join(this.backupsDir, fileName);
    
    // Build pg_dump command
    const cmd = `pg_dump -h ${config.host} -p ${config.port} -U ${config.user} -d ${config.database} -F p -f "${filePath}"`;
    
    try {
      await execAsync(cmd, {
        env: { ...process.env, PGPASSWORD: config.password },
        maxBuffer: 1024 * 1024 * 100 // 100MB buffer for large databases
      });

      // Get file size
      const stats = await fs.stat(filePath);
      const sizeInMB = (stats.size / (1024 * 1024)).toFixed(2);

      return {
        success: true,
        fileName,
        filePath,
        size: `${sizeInMB} MB`,
        timestamp: new Date().toISOString(),
        description,
        database: config.database
      };
    } catch (error) {
      throw new Error(`Backup failed: ${error.message}`);
    }
  }

  async listBackups() {
    await this.ensureBackupsDir();
    
    try {
      const files = await fs.readdir(this.backupsDir);
      const backups = [];

      for (const file of files) {
        if (file.endsWith('.sql')) {
          const filePath = path.join(this.backupsDir, file);
          const stats = await fs.stat(filePath);
          const sizeInMB = (stats.size / (1024 * 1024)).toFixed(2);

          backups.push({
            fileName: file,
            filePath,
            size: `${sizeInMB} MB`,
            created: stats.mtime.toISOString(),
            database: file.split('-')[1] || 'unknown'
          });
        }
      }

      return backups.sort((a, b) => new Date(b.created) - new Date(a.created));
    } catch (error) {
      throw new Error(`Failed to list backups: ${error.message}`);
    }
  }

  async restoreBackup(config, backupFilePath) {
    // Verify backup file exists
    try {
      await fs.access(backupFilePath);
    } catch (error) {
      throw new Error(`Backup file not found: ${backupFilePath}`);
    }

    // Build pg_restore command (for .sql files we use psql)
    const cmd = `psql -h ${config.host} -p ${config.port} -U ${config.user} -d ${config.database} -f "${backupFilePath}"`;
    
    try {
      const { stdout, stderr } = await execAsync(cmd, {
        env: { ...process.env, PGPASSWORD: config.password },
        maxBuffer: 1024 * 1024 * 100
      });

      return {
        success: true,
        message: 'Database restored successfully',
        output: stdout || stderr
      };
    } catch (error) {
      throw new Error(`Restore failed: ${error.message}`);
    }
  }

  async deleteBackup(filePath) {
    try {
      await fs.unlink(filePath);
      return { success: true, message: 'Backup deleted successfully' };
    } catch (error) {
      throw new Error(`Failed to delete backup: ${error.message}`);
    }
  }

  // DRY RUN MODE - Shows what would happen without executing
  async transferSchemaDryRun(sourceConfig, destConfig) {
    try {
      const [sourceSchema, destSchema] = await Promise.all([
        this.getSchema(sourceConfig),
        this.getSchema(destConfig)
      ]);

      const comparison = this.compareSchemas(sourceSchema, destSchema);
      const sourceTables = Object.keys(sourceSchema.tables);
      const destTables = Object.keys(destSchema.tables);

      const plan = {
        extensions: [],
        customTypes: [],
        sequences: [],
        tables: [],
        constraints: [],
        indexes: [],
        warnings: []
      };

      // Extensions
      const sourceExts = new Set(sourceSchema.extensions?.map(e => e.extension_name) || []);
      const destExts = new Set(destSchema.extensions?.map(e => e.extension_name) || []);
      sourceExts.forEach(ext => {
        plan.extensions.push({
          name: ext,
          action: destExts.has(ext) ? 'EXISTS' : 'CREATE'
        });
      });

      // Custom types
      const sourceTypes = new Set(sourceSchema.customTypes?.map(t => t.type_name) || []);
      const destTypes = new Set(destSchema.customTypes?.map(t => t.type_name) || []);
      sourceTypes.forEach(type => {
        plan.customTypes.push({
          name: type,
          action: destTypes.has(type) ? 'EXISTS' : 'CREATE'
        });
      });

      // Sequences
      const sourceSeqs = new Set((sourceSchema.sequences || []).map(s => s.sequence_name));
      const destSeqs = new Set((destSchema.sequences || []).map(s => s.sequence_name));
      sourceSeqs.forEach(seq => {
        plan.sequences.push({
          name: seq,
          action: destSeqs.has(seq) ? 'EXISTS' : 'CREATE'
        });
      });

      // Tables (from schema - all schemas)
      sourceTables.forEach(tableName => {
        const exists = destTables.includes(tableName);
        const tableDiffs = comparison.columnDiffs?.[tableName];
        const hasColumnDiffs = tableDiffs && (
          tableDiffs.missingInDest?.length > 0 ||
          tableDiffs.missingInSource?.length > 0 ||
          tableDiffs.typeMismatches?.length > 0
        );
        if (!exists) {
          const cols = sourceSchema.tables[tableName]?.length || 0;
          plan.tables.push({ name: tableName, action: 'CREATE', columns: cols });
        } else {
          plan.tables.push({ name: tableName, action: 'EXISTS', hasColumnDiffs: !!hasColumnDiffs });
          if (hasColumnDiffs) {
            plan.warnings.push(`Table "${tableName}" exists but has column differences - see below`);
          }
        }
      });

      return {
        success: true,
        plan,
        comparison,
        summary: {
          extensionsToCreate: plan.extensions.filter(e => e.action === 'CREATE').length,
          typesToCreate: plan.customTypes.filter(t => t.action === 'CREATE').length,
          sequencesToCreate: plan.sequences.filter(s => s.action === 'CREATE').length,
          tablesToCreate: plan.tables.filter(t => t.action === 'CREATE').length,
          totalWarnings: plan.warnings.length,
          columnDiffCount: Object.keys(comparison.columnDiffs || {}).length
        }
      };
    } catch (error) {
      throw new Error(`Dry run failed: ${error.message}`);
    }
  }

  async transferDataDryRun(sourceConfig, destConfig) {
    try {
      const [sourceSchema, destSchema] = await Promise.all([
        this.getSchema(sourceConfig),
        this.getSchema(destConfig)
      ]);

      const comparison = this.compareSchemas(sourceSchema, destSchema);
      const sourceTables = Object.keys(sourceSchema.tables);
      const destTables = Object.keys(destSchema.tables);

      const plan = {
        tables: [],
        totalRows: 0,
        estimatedTime: '0s',
        warnings: []
      };

      const pool = new Pool(sourceConfig);
      const destPool = new Pool(destConfig);
      let client;
      let destClient;
      try {
        client = await pool.connect();
        destClient = await destPool.connect();

      for (const tableName of sourceTables) {
        const exists = destTables.includes(tableName);
        const hasColumnDiffs = comparison.columnDiffs?.[tableName] &&
          (comparison.columnDiffs[tableName].missingInDest?.length > 0 ||
           comparison.columnDiffs[tableName].typeMismatches?.length > 0);

        if (!exists) {
          plan.warnings.push(`Table "${tableName}" does not exist in destination - will skip`);
          continue;
        }
        if (hasColumnDiffs) {
          plan.warnings.push(`Table "${tableName}" has column differences - data copy may fail`);
        }

        const [schema, table] = tableName.includes('.') ? tableName.split('.') : ['public', tableName];
        const quoted = schema === 'public' ? `"${table}"` : `"${schema}"."${table}"`;

        let sourceRows = 0;
        let destRows = 0;
        try {
          const [srcRes, dstRes] = await Promise.all([
            client.query(`SELECT COUNT(*) FROM ${quoted}`),
            destClient.query(`SELECT COUNT(*) FROM ${quoted}`)
          ]);
          sourceRows = parseInt(srcRes.rows[0]?.count || 0);
          destRows = parseInt(dstRes.rows[0]?.count || 0);
        } catch (_) {
          plan.warnings.push(`Could not count rows for "${tableName}"`);
        }

        plan.tables.push({
          name: tableName,
          sourceRows,
          destRows,
          action: sourceRows > 0 ? 'COPY' : 'SKIP',
          method: sourceRows > 100000 ? 'STREAM' : 'BATCH'
        });
        plan.totalRows += sourceRows;
      }

      } finally {
        if (client) client.release();
        if (destClient) destClient.release();
        await pool.end();
        await destPool.end();
      }

      const estimatedSeconds = Math.ceil(plan.totalRows / 1000);
      plan.estimatedTime = estimatedSeconds > 60
        ? `${Math.ceil(estimatedSeconds / 60)} min`
        : `${estimatedSeconds}s`;

      return {
        success: true,
        plan,
        summary: {
          tablesToCopy: plan.tables.filter(t => t.action === 'COPY').length,
          totalRows: plan.totalRows,
          estimatedTime: plan.estimatedTime,
          streamingTables: plan.tables.filter(t => t.method === 'STREAM').length
        }
      };
    } catch (error) {
      throw new Error(`Dry run failed: ${error.message}`);
    }
  }

  // STREAMING SUPPORT for large tables
  async transferDataStreaming(sourceConfig, destConfig, options = {}) {
    const sourcePool = new Pool(sourceConfig);
    const destPool = new Pool(destConfig);
    
    try {
      const sourceClient = await sourcePool.connect();
      const destClient = await destPool.connect();

      const tablesQuery = `
        SELECT tablename 
        FROM pg_tables 
        WHERE schemaname = 'public'
        ORDER BY tablename;
      `;
      
      const tablesResult = await sourceClient.query(tablesQuery);
      const results = [];

      // Start transaction
      await destClient.query('BEGIN');

      try {
        for (const row of tablesResult.rows) {
          const tableName = row.tablename;
          
          try {
            // Get row count to decide on streaming
            const countResult = await sourceClient.query(`SELECT COUNT(*) FROM "${tableName}"`);
            const rowCount = parseInt(countResult.rows[0].count);

            // Use streaming for tables with > 100,000 rows
            if (rowCount > 100000) {
              // Get columns
              const columnsQuery = `
                SELECT column_name 
                FROM information_schema.columns 
                WHERE table_schema = 'public' AND table_name = $1
                ORDER BY ordinal_position;
              `;
              const columnsResult = await sourceClient.query(columnsQuery, [tableName]);
              const columns = columnsResult.rows.map(r => `"${r.column_name}"`).join(', ');

              // Truncate if requested
              if (options.truncateFirst) {
                await destClient.query(`TRUNCATE TABLE "${tableName}" CASCADE`);
              }

              // Stream using COPY
              const copyToStream = sourceClient.query(copyTo(`COPY "${tableName}" TO STDOUT`));
              const copyFromStream = destClient.query(copyFrom(`COPY "${tableName}" FROM STDIN`));

              await new Promise((resolve, reject) => {
                copyToStream.on('error', reject);
                copyFromStream.on('error', reject);
                copyFromStream.on('finish', resolve);
                copyToStream.pipe(copyFromStream);
              });

              results.push({ 
                table: tableName, 
                success: true, 
                rowsCopied: rowCount,
                method: 'STREAM'
              });
            } else {
              // Use batch method for smaller tables
              const batchResult = await this.transferTableBatch(
                sourceClient, 
                destClient, 
                tableName, 
                options
              );
              results.push({ ...batchResult, method: 'BATCH' });
            }
          } catch (error) {
            results.push({ 
              table: tableName, 
              success: false, 
              error: error.message,
              rowsCopied: 0
            });
            if (options.stopOnError) {
              throw error;
            }
          }
        }

        await destClient.query('COMMIT');

      } catch (error) {
        await destClient.query('ROLLBACK');
        throw error;
      }

      sourceClient.release();
      destClient.release();
      await sourcePool.end();
      await destPool.end();

      return { success: true, results };
    } catch (error) {
      await sourcePool.end();
      await destPool.end();
      throw new Error(`Streaming transfer failed: ${error.message}`);
    }
  }

  async transferTableBatch(sourceClient, destClient, tableName, options = {}) {
    // Check if table exists in destination
    const checkTable = await destClient.query(
      `SELECT EXISTS (SELECT FROM pg_tables WHERE schemaname = 'public' AND tablename = $1)`,
      [tableName]
    );

    if (!checkTable.rows[0].exists) {
      return { 
        table: tableName, 
        success: false, 
        error: 'Table does not exist in destination',
        rowsCopied: 0
      };
    }

    // Get all data from source
    const data = await sourceClient.query(`SELECT * FROM "${tableName}"`);
    
    if (data.rows.length === 0) {
      return { table: tableName, success: true, rowsCopied: 0 };
    }

    // Clear destination table if requested
    if (options.truncateFirst) {
      await destClient.query(`TRUNCATE TABLE "${tableName}" CASCADE`);
    }

    // Get primary key for upsert
    const pkQuery = `
      SELECT a.attname
      FROM pg_index i
      JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
      WHERE i.indrelid = $1::regclass AND i.indisprimary
      ORDER BY a.attnum;
    `;
    
    let primaryKeys = [];
    try {
      const pkResult = await destClient.query(pkQuery, [`public.${tableName}`]);
      primaryKeys = pkResult.rows.map(r => r.attname);
    } catch (error) {
      // No primary key
    }

    // Get columns
    const destColumnsQuery = `
      SELECT column_name 
      FROM information_schema.columns 
      WHERE table_schema = 'public' AND table_name = $1
      ORDER BY ordinal_position;
    `;
    const destColumnsResult = await destClient.query(destColumnsQuery, [tableName]);
    const destColumnNames = new Set(destColumnsResult.rows.map(r => r.column_name));

    const sourceColumns = Object.keys(data.rows[0]);
    const columns = sourceColumns.filter(col => destColumnNames.has(col));

    if (columns.length === 0) {
      return { 
        table: tableName, 
        success: false, 
        error: 'No matching columns',
        rowsCopied: 0
      };
    }

    const columnList = columns.map(c => `"${c}"`).join(', ');
    const valuePlaceholders = columns.map((_, i) => `$${i + 1}`).join(', ');

    // Build UPSERT or INSERT
    let insertQuery;
    if (primaryKeys.length > 0 && primaryKeys.every(pk => columns.includes(pk))) {
      const updateList = columns
        .filter(col => !primaryKeys.includes(col))
        .map(col => `"${col}" = EXCLUDED."${col}"`)
        .join(', ');
      
      const conflictColumns = primaryKeys.map(pk => `"${pk}"`).join(', ');
      
      if (updateList) {
        insertQuery = `
          INSERT INTO "${tableName}" (${columnList}) 
          VALUES (${valuePlaceholders})
          ON CONFLICT (${conflictColumns}) 
          DO UPDATE SET ${updateList}
        `;
      } else {
        insertQuery = `
          INSERT INTO "${tableName}" (${columnList}) 
          VALUES (${valuePlaceholders})
          ON CONFLICT (${conflictColumns}) DO NOTHING
        `;
      }
    } else {
      insertQuery = `INSERT INTO "${tableName}" (${columnList}) VALUES (${valuePlaceholders})`;
    }

    // Insert in batches
    const batchSize = 100;
    let copiedRows = 0;

    for (let i = 0; i < data.rows.length; i += batchSize) {
      const batch = data.rows.slice(i, i + batchSize);
      
      for (const row of batch) {
        try {
          const values = columns.map(col => row[col]);
          await destClient.query(insertQuery, values);
          copiedRows++;
        } catch (error) {
          if (options.stopOnError) {
            throw error;
          }
        }
      }
    }

    return { table: tableName, success: true, rowsCopied: copiedRows };
  }
}

module.exports = DatabaseManager;
