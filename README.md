# PostgreSQL Sync Tool

A simple database synchronization tool for PostgreSQL databases.

## Features

- ✅ Schema-only transfer
- ✅ Data-only transfer
- ✅ Schema + Data transfer
- ✅ Structure validation before transfer
- ✅ Destructive action warnings
- ✅ Save and manage database connections
- ✅ Simple, focused UI

## Installation

```bash
npm install
```

## Usage

1. Start the server:
```bash
npm start
```

2. Open your browser to `http://localhost:3000`

3. Add your source and destination database credentials

4. Choose transfer mode (schema, data, or both)

5. Review validation results and execute transfer

## Development

```bash
npm run dev
```

## Safety Features

- Pre-transfer validation
- Destructive action warnings
- Schema comparison
- Rollback recommendations
