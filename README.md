# PostgreSQL Sync Tool

**A production-ready database synchronization tool for small teams** - Now with backup/restore, dry-run mode, and streaming support!

## 🎯 What Makes This Tool Different

This isn't just a "cool script" - it's a **reliable, team-friendly tool** that handles the complex dependency hierarchy of PostgreSQL (types, sequences, constraints) in the correct order, with safety features that prevent disasters.

## ✨ Features

### Core Synchronization
- ✅ **Schema-only transfer** - Copy table structures, types, and constraints
- ✅ **Data-only transfer** - Copy rows between matching schemas
- ✅ **Schema + Data transfer** - Complete database replication
- ✅ **Structure validation** before transfer
- ✅ **Proper dependency ordering** (Extensions → Types → Sequences → Tables → Constraints → Indexes)

### 🛡️ Safety Features
- ✅ **Automatic backups** using native `pg_dump`
- ✅ **One-click restore** if something goes wrong
- ✅ **Dry-run mode** - Preview changes before execution
- ✅ **Transaction safety** - Automatic rollback on errors
- ✅ **Destructive action warnings**
- ✅ **Operation logs** showing exactly what was created/modified

### ⚡ Performance
- ✅ **Streaming for large tables** (100K+ rows) using `COPY` protocol
- ✅ **Batch processing** for smaller datasets
- ✅ **Automatic method selection** based on table size

### 🔧 Database Management
- ✅ **Save and manage connections**
- ✅ **Auto-detect cloud providers** (AWS RDS, Azure, Supabase, etc.)
- ✅ **SSL/TLS auto-configuration**
- ✅ **Schema comparison** with detailed diff reports

## 📋 Installation

```bash
# Install dependencies
pnpm install

# Or use npm
npm install
```

## 🚀 Usage

### 1. Start the Server

```bash
npm start
```

### 2. Open the UI

Navigate to `http://localhost:3000` in your browser.

### 3. The "Safety First" Workflow

**ALWAYS follow this workflow for production databases:**

1. **Test Connections** - Verify both source and destination are reachable
2. **Create Backup** - Click "Backup Destination DB" (stored in `/backups`)
3. **Dry Run** - Enable "Dry Run Mode" and preview what will happen
4. **Execute** - If the plan looks good, uncheck dry-run and execute
5. **Verify** - Check the operation logs to confirm success

### 4. Understanding Your Options

#### 🏗️ Schema Transfer
**What it does:** Copies the "blueprints" of your database (tables, columns, types, constraints).

**Use when:** You've added new features that require new tables or columns.

**The danger:** If structures already exist, it may fail. It doesn't move data.

#### 📋 Data-Only Transfer
**What it does:** Copies the actual rows from source to destination.

**Use when:** You have seed data or configuration that needs to match.

**The danger:** Requires matching schemas. Will fail if columns don't exist.

#### 🌪️ Truncate & Sync
**What it does:** **DESTRUCTIVE** - Empties destination tables and replaces with source data.

**Use when:** You want a 1:1 mirror and don't care about existing data.

**The danger:** HIGH - Deletes all existing data. **Always backup first!**

#### 🔄 Upsert Mode (Default)
**What it does:** Smart sync - updates existing records by primary key, inserts new ones.

**Use when:** Merging data without destroying what's already there.

**The danger:** LOW - Safest option, preserves existing records.

#### 🔍 Dry Run Mode
**What it does:** Shows a detailed plan of what **would** happen without executing.

**Use when:** **ALWAYS use this first** before any production operation.

**The danger:** NONE - This is read-only.

## 🛠️ Architecture

### Dependency Hierarchy Fix

The tool correctly handles PostgreSQL's strict creation order:

1. **Extensions** (`uuid-ossp`, `postgis`, etc.)
2. **Custom Types** (ENUMs like `status_type`)
3. **Sequences** (for `SERIAL` and `IDENTITY` columns)
4. **Tables** (structure only, no foreign keys)
5. **Constraints** (Primary Keys, Foreign Keys, Unique)
6. **Indexes**

This solves the common errors:
- ❌ `type "ast_bool_values" does not exist`
- ❌ `relation "api_key_usage_id_seq" does not exist`

### Transaction Safety

All operations are wrapped in PostgreSQL transactions:

```javascript
BEGIN;
  -- Create extensions, types, sequences, tables, constraints...
  -- If ANY step fails, the entire operation is rolled back
COMMIT;
```

**Result:** Your destination database is never left in a "half-synced" broken state.

### Streaming for Large Tables

For tables with 100,000+ rows, the tool automatically uses PostgreSQL's native `COPY` protocol:

```javascript
// Streams data without loading into Node.js memory
COPY table_name TO STDOUT  // Source
  |
  V
COPY table_name FROM STDIN // Destination
```

This is **10-100x faster** than batch inserts for large datasets.

## 📁 Project Structure

```
postgressync/
├── database-manager.js    # Core sync logic with backup/restore
├── server.js              # Express API server
├── connection-store.js    # Saved connections manager
├── backups/               # Automatic backup storage
├── public/
│   ├── index.html        # UI with safety features
│   └── app.js            # Frontend logic
└── package.json
```

## 🔐 Security Notes

- **Passwords** are stored in plain text in `saved-connections.json`
- For production use, consider encrypting this file or using environment variables
- SSL/TLS is auto-enabled for cloud providers
- Backup files in `/backups` contain your full database - protect them!

## 🚨 Troubleshooting

### "Type does not exist" errors
✅ **Fixed** - The tool now creates custom types before tables

### "Relation does not exist" (sequences)
✅ **Fixed** - Sequences are created in Phase 3 before tables

### "Half-synced" database after failure
✅ **Fixed** - All operations use transactions with automatic rollback

### Out of memory on large tables
✅ **Fixed** - Enable "Use streaming" checkbox for 100K+ row tables

### Lost data after transfer
✅ **Prevented** - Always create a backup first! Use the restore button if needed.

## 📊 Example Dry Run Output

```
📋 Schema Changes Plan:
• Extensions to create: 1 (uuid-ossp)
• Custom types to create: 3 (status_type, user_role, ast_bool_values)
• Sequences to create: 5
• Tables to create: 12
• Warnings: 2

📦 Data Transfer Plan:
• Tables to copy: 12
• Total rows: 250,000
• Estimated time: 4 min
• Streaming tables (100K+ rows): 2
```

## 🎓 For Interns/Junior Developers

If you're new to the team:

1. **Never** run anything on production without a backup
2. **Always** use dry-run mode first
3. **Read** the operation logs to understand what happened
4. **Ask** if you see warnings you don't understand
5. **Keep** backups until you're 100% sure the sync worked

## 📝 Development

```bash
# Development mode with auto-reload
npm run dev

# Production mode
npm start
```

## 🤝 Contributing

This tool is designed to be simple and focused. Before adding features, ask:
- Does this make it safer?
- Does this make it faster?
- Does this make it easier for teams to use?

If yes to any, it's probably a good addition!

## 📄 License

MIT - Use it, modify it, ship it to production (with backups!)

## 🙏 Acknowledgments

Built with:
- PostgreSQL's native `pg_dump` and `pg_restore`
- Node.js `pg` library
- `pg-copy-streams` for high-performance data transfer

---

**Remember:** The "Undo" button (restore backup) is your best friend. Use it! 🛡️
