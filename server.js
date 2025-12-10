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
app.use(express.json());
app.use(express.static('public'));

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
    res.status(400).json({ success: false, error: error.message });
  }
});

// Transfer schema
app.post('/api/transfer-schema', async (req, res) => {
  try {
    const { source, destination, options } = req.body;
    
    const sourceConfig = buildDbConfig(
      source.host, source.port, source.database, source.user, source.password, source.ssl
    );

    const destConfig = buildDbConfig(
      destination.host, destination.port, destination.database, destination.user, destination.password, destination.ssl
    );

    const result = await dbManager.transferSchema(sourceConfig, destConfig, options);
    res.json({ success: true, ...result });
  } catch (error) {
    res.status(400).json({ success: false, error: error.message });
  }
});

// Transfer data
app.post('/api/transfer-data', async (req, res) => {
  try {
    const { source, destination, options } = req.body;
    
    const sourceConfig = buildDbConfig(
      source.host, source.port, source.database, source.user, source.password, source.ssl
    );

    const destConfig = buildDbConfig(
      destination.host, destination.port, destination.database, destination.user, destination.password, destination.ssl
    );

    const result = await dbManager.transferData(sourceConfig, destConfig, options);
    res.json({ success: true, ...result });
  } catch (error) {
    res.status(400).json({ success: false, error: error.message });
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

app.listen(PORT, () => {
  console.log(`🚀 PostgreSQL Sync Tool running on http://localhost:${PORT}`);
});
