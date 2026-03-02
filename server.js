const express = require('express');
const cors = require('cors');
const path = require('path');
require('dotenv').config();

const DatabaseManager = require('./database-manager');
const ConnectionStore = require('./connection-store');

const app = express();
const PORT = process.env.PORT || 3000;
const dbManager = new DatabaseManager();
const connectionStore = new ConnectionStore();

app.use(cors());
app.use(express.json({ limit: '2mb' }));
app.use(express.static('public'));

/** Validate source/destination for transfer endpoints; returns error string or null */
function validateTransferBody(body) {
  if (!body || typeof body !== 'object') return 'Missing request body';
  const { source, destination } = body;
  if (!source || typeof source !== 'object') return 'Missing source connection';
  if (!destination || typeof destination !== 'object') return 'Missing destination connection';
  if (!source.host || !source.database) return 'Source must have host and database';
  if (!destination.host || !destination.database) return 'Destination must have host and database';
  return null;
}

/** Safe filename for backup: no path traversal, alphanumeric + safe chars only */
function safeBackupFileName(fileName) {
  if (!fileName || typeof fileName !== 'string') return null;
  const base = path.basename(fileName);
  if (base !== fileName || /[^a-zA-Z0-9._-]/.test(base)) return null;
  return base;
}

// Helper function to clean hostname
function cleanHostname(host) {
  if (!host) return host;
  // Remove protocol prefixes
  return host.replace(/^(https?:\/\/|postgresql:\/\/|postgres:\/\/)/, '').replace(/\/$/, '');
}

// Helper function to determine if SSL is needed (auto-detect cloud providers)
function shouldUseSSL(host) {
  if (!host) return false;
  const cloudProviders = [
    'rds.amazonaws.com',
    'azure.com',
    'database.windows.net',
    'digitalocean.com',
    'supabase.co',
    'neon.tech',
    'railway.app',
    'render.com'
  ];
  return cloudProviders.some(provider => host.includes(provider));
}

// Helper function to build database config with SSL support
function buildDbConfig(host, port, database, user, password, ssl) {
  host = cleanHostname(host);
  
  const config = {
    host,
    port: parseInt(port),
    database,
    user,
    password,
  };

  // Auto-enable SSL for cloud providers or if explicitly requested
  if (ssl === true || (ssl !== false && shouldUseSSL(host))) {
    config.ssl = {
      rejectUnauthorized: false // Accept self-signed certificates (like pgAdmin)
    };
  }

  return config;
}

// Test database connection
app.post('/api/test-connection', async (req, res) => {
  try {
    const { host, port, database, user, password, ssl } = req.body;
    const config = buildDbConfig(host, port, database, user, password, ssl);

    const result = await dbManager.testConnection(config);
    res.json({ success: true, ...result });
  } catch (error) {
    res.status(400).json({ success: false, error: error.message });
  }
});

// Get schema from database
app.post('/api/get-schema', async (req, res) => {
  try {
    const { host, port, database, user, password, ssl } = req.body;
    const config = buildDbConfig(host, port, database, user, password, ssl);

    const schema = await dbManager.getSchema(config);
    res.json({ success: true, schema });
  } catch (error) {
    res.status(400).json({ success: false, error: error.message });
  }
});

// Compare two database schemas
app.post('/api/compare-schemas', async (req, res) => {
  try {
    const err = validateTransferBody(req.body);
    if (err) return res.status(400).json({ success: false, error: err });
    const { source, destination } = req.body;
    const sourceConfig = buildDbConfig(
      source.host, source.port, source.database, source.user, source.password, source.ssl
    );
    const destConfig = buildDbConfig(
      destination.host, destination.port, destination.database, destination.user, destination.password, destination.ssl
    );
    const [sourceSchema, destSchema] = await Promise.all([
      dbManager.getSchema(sourceConfig),
      dbManager.getSchema(destConfig)
    ]);
    const comparison = dbManager.compareSchemas(sourceSchema, destSchema);
    res.json({
      success: true,
      comparison,
      sourceTableCount: Object.keys(sourceSchema.tables).length,
      destTableCount: Object.keys(destSchema.tables).length
    });
  } catch (error) {
    res.status(400).json({ success: false, error: error.message || 'Comparison failed' });
  }
});

// Transfer schema (via pg_dump - faithful one-to-one copy)
app.post('/api/transfer/schema', async (req, res) => {
  try {
    const err = validateTransferBody(req.body);
    if (err) return res.status(400).json({ success: false, error: err });
    const { source, destination } = req.body;
    const sourceConfig = buildDbConfig(
      source.host, source.port, source.database, source.user, source.password, source.ssl
    );
    const destConfig = buildDbConfig(
      destination.host, destination.port, destination.database, destination.user, destination.password, destination.ssl
    );
    const result = await dbManager.transferViaPgDump(sourceConfig, destConfig, { schemaOnly: true });
    res.json({ success: true, ...result });
  } catch (error) {
    res.status(400).json({ success: false, error: error.message || 'Schema transfer failed' });
  }
});

// Transfer data (via pg_dump --data-only; schema must exist in destination)
app.post('/api/transfer-data', async (req, res) => {
  try {
    const err = validateTransferBody(req.body);
    if (err) return res.status(400).json({ success: false, error: err });
    const { source, destination, options } = req.body;
    const sourceConfig = buildDbConfig(
      source.host, source.port, source.database, source.user, source.password, source.ssl
    );
    const destConfig = buildDbConfig(
      destination.host, destination.port, destination.database, destination.user, destination.password, destination.ssl
    );
    if (options?.truncateFirst && !options?.iHaveALawyer) {
      return res.status(403).json({ success: false, error: "☢️ Nuclear option aborted: You didn't confirm you have a lawyer or a supervisor. This is for your own good." });
    }
    const result = await dbManager.transferViaPgDump(sourceConfig, destConfig, { dataOnly: true });
    res.json({ success: true, ...result });
  } catch (error) {
    res.status(400).json({ success: false, error: error.message || 'Data transfer failed' });
  }
});

// Alias for transfer data (with slash)
app.post('/api/transfer/data', async (req, res) => {
  try {
    const err = validateTransferBody(req.body);
    if (err) return res.status(400).json({ success: false, error: err });
    const { source, destination, options } = req.body;
    const sourceConfig = buildDbConfig(
      source.host, source.port, source.database, source.user, source.password, source.ssl
    );
    const destConfig = buildDbConfig(
      destination.host, destination.port, destination.database, destination.user, destination.password, destination.ssl
    );
    if (options?.truncateFirst && !options?.iHaveALawyer) {
      return res.status(403).json({ success: false, error: "☢️ Nuclear option aborted: You didn't confirm you have a lawyer or a supervisor. This is for your own good." });
    }
    const result = await dbManager.transferViaPgDump(sourceConfig, destConfig, { dataOnly: true });
    res.json({ success: true, ...result });
  } catch (error) {
    res.status(400).json({ success: false, error: error.message || 'Data transfer failed' });
  }
});

// Full copy (schema + data in one pg_dump) - faithful one-to-one
app.post('/api/transfer/full', async (req, res) => {
  try {
    const err = validateTransferBody(req.body);
    if (err) return res.status(400).json({ success: false, error: err });
    const { source, destination, options } = req.body;
    const sourceConfig = buildDbConfig(
      source.host, source.port, source.database, source.user, source.password, source.ssl
    );
    const destConfig = buildDbConfig(
      destination.host, destination.port, destination.database, destination.user, destination.password, destination.ssl
    );
    const result = await dbManager.transferViaPgDump(sourceConfig, destConfig, {
      schemaOnly: false,
      dataOnly: false,
      dropDatabaseFirst: options?.dropDatabaseFirst === true
    });
    res.json({ success: true, ...result });
  } catch (error) {
    res.status(400).json({ success: false, error: error.message || 'Full transfer failed' });
  }
});

// Get row count for a table
app.post('/api/row-count', async (req, res) => {
  try {
    const { host, port, database, user, password, ssl, tableName } = req.body;
    const config = buildDbConfig(host, port, database, user, password, ssl);

    const count = await dbManager.getRowCount(config, tableName);
    res.json({ success: true, count });
  } catch (error) {
    res.status(400).json({ success: false, error: error.message });
  }
});

// Connection management endpoints
app.get('/api/connections', async (req, res) => {
  try {
    const connections = await connectionStore.loadConnections();
    // Don't send passwords to frontend
    const safe = connections.map(c => ({
      name: c.name,
      host: c.host,
      port: c.port,
      database: c.database,
      user: c.user,
      createdAt: c.createdAt,
      updatedAt: c.updatedAt
    }));
    res.json({ success: true, connections: safe });
  } catch (error) {
    res.status(400).json({ success: false, error: error.message });
  }
});

app.post('/api/connections', async (req, res) => {
  try {
    const connection = req.body;
    const connections = await connectionStore.saveConnection(connection);
    res.json({ success: true, connections });
  } catch (error) {
    res.status(400).json({ success: false, error: error.message });
  }
});

app.delete('/api/connections/:name', async (req, res) => {
  try {
    const connections = await connectionStore.deleteConnection(req.params.name);
    res.json({ success: true, connections });
  } catch (error) {
    res.status(400).json({ success: false, error: error.message });
  }
});

app.get('/api/connections/:name', async (req, res) => {
  try {
    const connection = await connectionStore.getConnection(req.params.name);
    if (!connection) {
      return res.status(404).json({ success: false, error: 'Connection not found' });
    }
    res.json({ success: true, connection });
  } catch (error) {
    res.status(400).json({ success: false, error: error.message });
  }
});

// BACKUP AND RESTORE ENDPOINTS
app.post('/api/backup', async (req, res) => {
  try {
    const { host, port, database, user, password, ssl, description } = req.body;
    const config = buildDbConfig(host, port, database, user, password, ssl);
    
    const result = await dbManager.createBackup(config, description);
    res.json({ success: true, backup: result });
  } catch (error) {
    res.status(400).json({ success: false, error: error.message });
  }
});

app.get('/api/backups', async (req, res) => {
  try {
    const backups = await dbManager.listBackups();
    res.json({ success: true, backups });
  } catch (error) {
    res.status(400).json({ success: false, error: error.message });
  }
});

app.post('/api/restore', async (req, res) => {
  try {
    const { host, port, database, user, password, ssl, backupFilePath } = req.body;
    const safeName = safeBackupFileName(backupFilePath);
    if (!safeName) return res.status(400).json({ success: false, error: 'Invalid backup file name' });
    const backupsDir = path.join(__dirname, 'backups');
    const fullPath = path.join(backupsDir, safeName);
    const config = buildDbConfig(host, port, database, user, password, ssl);
    const result = await dbManager.restoreBackup(config, fullPath);
    res.json({ success: true, result });
  } catch (error) {
    res.status(400).json({ success: false, error: error.message || 'Restore failed' });
  }
});

app.delete('/api/backups/:fileName', async (req, res) => {
  try {
    const safeName = safeBackupFileName(req.params.fileName);
    if (!safeName) return res.status(400).json({ success: false, error: 'Invalid backup file name' });
    const backupsDir = path.join(__dirname, 'backups');
    const filePath = path.join(backupsDir, safeName);
    if (!filePath.startsWith(path.resolve(backupsDir))) return res.status(400).json({ success: false, error: 'Invalid path' });
    const result = await dbManager.deleteBackup(filePath);
    res.json({ success: true, result });
  } catch (error) {
    res.status(400).json({ success: false, error: error.message || 'Delete failed' });
  }
});

// DRY RUN ENDPOINTS
app.post('/api/transfer/schema/dry-run', async (req, res) => {
  try {
    const err = validateTransferBody(req.body);
    if (err) return res.status(400).json({ success: false, error: err });
    const { source, destination } = req.body;
    const sourceConfig = buildDbConfig(source.host, source.port, source.database, source.user, source.password, source.ssl);
    const destConfig = buildDbConfig(destination.host, destination.port, destination.database, destination.user, destination.password, destination.ssl);
    const result = await dbManager.transferSchemaDryRun(sourceConfig, destConfig);
    res.json({ success: true, ...result });
  } catch (error) {
    res.status(400).json({ success: false, error: error.message || 'Dry run failed' });
  }
});

app.post('/api/transfer/data/dry-run', async (req, res) => {
  try {
    const err = validateTransferBody(req.body);
    if (err) return res.status(400).json({ success: false, error: err });
    const { source, destination } = req.body;
    const sourceConfig = buildDbConfig(source.host, source.port, source.database, source.user, source.password, source.ssl);
    const destConfig = buildDbConfig(destination.host, destination.port, destination.database, destination.user, destination.password, destination.ssl);
    const result = await dbManager.transferDataDryRun(sourceConfig, destConfig);
    res.json({ success: true, ...result });
  } catch (error) {
    res.status(400).json({ success: false, error: error.message || 'Dry run failed' });
  }
});

// STREAMING DATA TRANSFER
app.post('/api/transfer/data-streaming', async (req, res) => {
  try {
    const err = validateTransferBody(req.body);
    if (err) return res.status(400).json({ success: false, error: err });
    const { source, destination, options } = req.body;
    const sourceConfig = buildDbConfig(source.host, source.port, source.database, source.user, source.password, source.ssl);
    const destConfig = buildDbConfig(destination.host, destination.port, destination.database, destination.user, destination.password, destination.ssl);
    if (options?.truncateFirst && !options?.iHaveALawyer) {
      return res.status(403).json({
        success: false,
        error: "☢️ Nuclear option aborted: You didn't confirm you have a lawyer or a supervisor. This is for your own good."
      });
    }
    const result = await dbManager.transferDataStreaming(sourceConfig, destConfig, options);
    res.json({ success: true, ...result });
  } catch (error) {
    res.status(400).json({ success: false, error: error.message || 'Streaming transfer failed' });
  }
});

app.listen(PORT, () => {
  console.log(`🚀 PostgreSQL Sync Tool running on http://localhost:${PORT}`);
});
