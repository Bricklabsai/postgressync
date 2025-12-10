const { Pool } = require('pg');

class DatabaseManager {
  constructor() {
    this.connections = new Map();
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

  async getSchema(config) {
    const pool = new Pool(config);
    try {
      const client = await pool.connect();
      
      // Get all tables with their columns, types, and constraints
      const schemaQuery = `
        SELECT 
          t.table_name,
          c.column_name,
          c.data_type,
          c.character_maximum_length,
          c.numeric_precision,
          c.numeric_scale,
          c.is_nullable,
          c.column_default,
          c.ordinal_position
        FROM information_schema.tables t
        JOIN information_schema.columns c 
          ON t.table_name = c.table_name 
          AND t.table_schema = c.table_schema
        WHERE t.table_schema = 'public' 
          AND t.table_type = 'BASE TABLE'
        ORDER BY t.table_name, c.ordinal_position;
      `;

      const constraintsQuery = `
        SELECT
          tc.table_name,
          tc.constraint_name,
          tc.constraint_type,
          kcu.column_name,
          ccu.table_name AS foreign_table_name,
          ccu.column_name AS foreign_column_name
        FROM information_schema.table_constraints tc
        LEFT JOIN information_schema.key_column_usage kcu
          ON tc.constraint_name = kcu.constraint_name
          AND tc.table_schema = kcu.table_schema
        LEFT JOIN information_schema.constraint_column_usage ccu
          ON ccu.constraint_name = tc.constraint_name
          AND ccu.table_schema = tc.table_schema
        WHERE tc.table_schema = 'public'
        ORDER BY tc.table_name, tc.constraint_name;
      `;

      const indexQuery = `
        SELECT
          tablename as table_name,
          indexname as index_name,
          indexdef as index_definition
        FROM pg_indexes
        WHERE schemaname = 'public'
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
      if (!tables[row.table_name]) {
        tables[row.table_name] = [];
      }
      tables[row.table_name].push({
        name: row.column_name,
        type: row.data_type,
        maxLength: row.character_maximum_length,
        precision: row.numeric_precision,
        scale: row.numeric_scale,
        nullable: row.is_nullable === 'YES',
        default: row.column_default,
        position: row.ordinal_position
      });
    });
    return tables;
  }

  compareSchemas(sourceSchema, destSchema) {
    const differences = [];
    const warnings = [];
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

    // Compare columns for tables that exist in both
    sourceTables.forEach(tableName => {
      if (destTables.includes(tableName)) {
        const sourceColumns = sourceSchema.tables[tableName];
        const destColumns = destSchema.tables[tableName];
        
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
          } else if (srcCol.type !== destCol.type) {
            differences.push({
              type: 'column_type_mismatch',
              table: tableName,
              column: srcCol.name,
              message: `Column "${srcCol.name}" in table "${tableName}" has different types: source(${srcCol.type}) vs dest(${destCol.type})`,
              action: 'alter_column',
              destructive: true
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
          }
        });
      }
    });

    return {
      compatible: differences.length === 0,
      differences,
      warnings,
      hasDestructiveChanges: differences.some(d => d.destructive)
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

  async transferSchema(sourceConfig, destConfig, options = {}) {
    const sourcePool = new Pool(sourceConfig);
    const destPool = new Pool(destConfig);
    
    try {
      const sourceClient = await sourcePool.connect();
      const destClient = await destPool.connect();

      // Get CREATE TABLE statements
      const tablesQuery = `
        SELECT tablename 
        FROM pg_tables 
        WHERE schemaname = 'public'
        ORDER BY tablename;
      `;
      
      const tablesResult = await sourceClient.query(tablesQuery);
      const results = [];

      for (const row of tablesResult.rows) {
        const tableName = row.tablename;
        
        // Get proper column type with full definition
        const createQuery = `
          SELECT 
            column_name,
            CASE 
              WHEN data_type = 'ARRAY' THEN 
                udt_name || '[]'
              WHEN data_type = 'USER-DEFINED' THEN 
                udt_name
              WHEN data_type IN ('character varying', 'character') THEN
                data_type || CASE WHEN character_maximum_length IS NOT NULL 
                  THEN '(' || character_maximum_length || ')' 
                  ELSE '' 
                END
              WHEN data_type IN ('numeric', 'decimal') THEN
                data_type || CASE 
                  WHEN numeric_precision IS NOT NULL AND numeric_scale IS NOT NULL
                  THEN '(' || numeric_precision || ',' || numeric_scale || ')'
                  WHEN numeric_precision IS NOT NULL
                  THEN '(' || numeric_precision || ')'
                  ELSE ''
                END
              WHEN data_type IN ('timestamp without time zone') THEN 'timestamp'
              WHEN data_type IN ('timestamp with time zone') THEN 'timestamptz'
              WHEN data_type IN ('time without time zone') THEN 'time'
              WHEN data_type IN ('time with time zone') THEN 'timetz'
              ELSE data_type
            END as full_type,
            is_nullable,
            column_default,
            ordinal_position
          FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = $1
          ORDER BY ordinal_position;
        `;

        const columnsResult = await sourceClient.query(createQuery, [tableName]);
        
        if (columnsResult.rows.length > 0) {
          // Build CREATE TABLE statement manually
          const columnDefs = columnsResult.rows.map(col => {
            let def = `"${col.column_name}" ${col.full_type}`;
            
            if (col.is_nullable === 'NO') {
              def += ' NOT NULL';
            }
            
            if (col.column_default) {
              def += ` DEFAULT ${col.column_default}`;
            }
            
            return def;
          });
          
          const createStatement = `CREATE TABLE IF NOT EXISTS "${tableName}" (\n  ${columnDefs.join(',\n  ')}\n);`;
          
          try {
            await destClient.query(createStatement);
            results.push({ table: tableName, success: true });
          } catch (error) {
            results.push({ table: tableName, success: false, error: error.message });
          }
        }
      }

      // Copy constraints (primary keys, foreign keys, unique constraints)
      const constraintsQuery = `
        SELECT 
          tc.table_name,
          tc.constraint_name,
          tc.constraint_type,
          pg_get_constraintdef(pgc.oid) as constraint_def
        FROM information_schema.table_constraints tc
        JOIN pg_constraint pgc 
          ON pgc.conname = tc.constraint_name 
          AND pgc.connamespace = (SELECT oid FROM pg_namespace WHERE nspname = 'public')
        WHERE tc.table_schema = 'public'
          AND tc.constraint_type IN ('PRIMARY KEY', 'FOREIGN KEY', 'UNIQUE')
        ORDER BY 
          CASE tc.constraint_type
            WHEN 'PRIMARY KEY' THEN 1
            WHEN 'UNIQUE' THEN 2
            WHEN 'FOREIGN KEY' THEN 3
          END,
          tc.table_name;
      `;

      try {
        const constraintsResult = await sourceClient.query(constraintsQuery);
        for (const constraint of constraintsResult.rows) {
          try {
            await destClient.query(
              `ALTER TABLE "${constraint.table_name}" ADD CONSTRAINT "${constraint.constraint_name}" ${constraint.constraint_def}`
            );
          } catch (error) {
            // Constraint might already exist, continue silently
          }
        }
      } catch (error) {
        // Continue even if constraints fail
      }

      // Copy indexes
      const indexQuery = `
        SELECT 
          schemaname,
          tablename,
          indexname,
          indexdef
        FROM pg_indexes
        WHERE schemaname = 'public'
          AND indexname NOT LIKE '%_pkey'
          AND indexname NOT LIKE 'pg_%'
        ORDER BY tablename, indexname;
      `;

      try {
        const indexResult = await sourceClient.query(indexQuery);
        for (const idx of indexResult.rows) {
          try {
            // Replace CREATE INDEX with CREATE INDEX IF NOT EXISTS
            const indexDef = idx.indexdef.replace('CREATE INDEX', 'CREATE INDEX IF NOT EXISTS');
            await destClient.query(indexDef);
          } catch (error) {
            // Index might already exist, continue silently
          }
        }
      } catch (error) {
        // Continue even if indexes fail
      }

      sourceClient.release();
      destClient.release();
      await sourcePool.end();
      await destPool.end();

      return { success: true, results };
    } catch (error) {
      await sourcePool.end();
      await destPool.end();
      throw new Error(`Schema transfer failed: ${error.message}`);
    }
  }

  async transferData(sourceConfig, destConfig, options = {}) {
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

      for (const row of tablesResult.rows) {
        const tableName = row.tablename;
        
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
          
          if (data.rows.length === 0) {
            results.push({ table: tableName, success: true, rowsCopied: 0 });
            continue;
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
            // Use ON CONFLICT for upsert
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
              // All columns are primary keys, just skip duplicates
              insertQuery = `
                INSERT INTO "${tableName}" (${columnList}) 
                VALUES (${valuePlaceholders})
                ON CONFLICT (${conflictColumns}) DO NOTHING
              `;
            }
          } else {
            insertQuery = `INSERT INTO "${tableName}" (${columnList}) VALUES (${valuePlaceholders})`;
          }

          // Insert data in batches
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
                // If individual row fails, continue with next one
                if (!options.stopOnError) {
                  continue;
                } else {
                  throw error;
                }
              }
            }
          }

          results.push({ table: tableName, success: true, rowsCopied: copiedRows });
        } catch (error) {
          results.push({ 
            table: tableName, 
            success: false, 
            error: error.message,
            rowsCopied: 0
          });
        }
      }

      sourceClient.release();
      destClient.release();
      await sourcePool.end();
      await destPool.end();

      return { success: true, results };
    } catch (error) {
      await sourcePool.end();
      await destPool.end();
      throw new Error(`Data transfer failed: ${error.message}`);
    }
  }
}

module.exports = DatabaseManager;
