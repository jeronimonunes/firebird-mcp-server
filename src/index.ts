#!/usr/bin/env node

import "./bigint-json";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  Tool,
} from "@modelcontextprotocol/sdk/types.js";
import type { Database } from "@jeronimonunes/firebirdsql";
import { spawn } from "child_process";
import { withFirebirdSession } from "./firebird-session";
import { settleQuery } from "./query-result";
import { assertReadOnlySql, queryInReadOnlyTransaction } from "./readonly-query";
import { openSshTunnel, type SshTunnel } from "./ssh-tunnel";

// ---------------------------------------------------------------------------
// Paths to Firebird tools (overridable via env vars)
// ---------------------------------------------------------------------------

const GBAK_PATH  = process.env.FB_GBAK_PATH  ?? "C:\\Program Files\\Firebird\\Firebird_2_5\\bin\\gbak.exe";
const GSTAT_PATH = process.env.FB_GSTAT_PATH ?? "C:\\Program Files\\Firebird\\Firebird_2_5\\bin\\gstat.exe";

const ENVIRONMENT = process.env.ENVIRONMENT ?? "development";
const READONLY = process.env.FB_READONLY === "true";

// ---------------------------------------------------------------------------
// SSH tunnel (enabled by SSH_HOST)
// ---------------------------------------------------------------------------

const SSH_HOST = process.env.SSH_HOST;
const SSH_PORT = process.env.SSH_PORT ?? "22";
const SSH_USER = process.env.SSH_USER;

let sshTunnel: SshTunnel | undefined;

function parsePort(variableName: string, value: string): number {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${variableName} must be an integer between 1 and 65535.`);
  }
  return port;
}

async function openSshTunnelFromEnv(sshHost: string): Promise<SshTunnel> {
  if (!SSH_USER) {
    throw new Error("SSH_USER environment variable is required when SSH_HOST is set.");
  }

  return openSshTunnel({
    sshHost,
    sshPort: parsePort("SSH_PORT", SSH_PORT),
    sshUser: SSH_USER,
    privateKeyPath: process.env.SSH_PRIVATE_KEY_PATH,
    passphrase: process.env.SSH_PASSPHRASE,
    password: process.env.SSH_PASSWORD,
    expectedHostFingerprint: process.env.SSH_HOST_FINGERPRINT,
    targetHost: process.env.FB_HOST || "127.0.0.1",
    targetPort: parsePort("FB_PORT", process.env.FB_PORT ?? "3050"),
  });
}

// ---------------------------------------------------------------------------
// Connection helpers
// ---------------------------------------------------------------------------

interface ConnectionConfig {
  host: string;
  port: number;
  user: string;
  password: string;
  db: string;
}

function getConfig(database?: string): ConnectionConfig {
  const host     = process.env.FB_HOST     ?? "";
  const port     = Number.parseInt(process.env.FB_PORT ?? "3050", 10);
  const user     = process.env.FB_USER     ?? "SYSDBA";
  const password = process.env.FB_PASSWORD ?? "masterkey";
  const db       = database ?? process.env.FB_DATABASE ?? "";

  if (!db) {
    throw new Error(
      "No database specified. " +
      "Set FB_DATABASE or pass the 'database' parameter."
    );
  }

  return { host, port, user, password, db };
}

async function queryDatabase(conn: Database, sql: string, params: readonly unknown[] = []): Promise<unknown> {
  return await new Promise((resolve, reject) => {
    conn.query(sql, params, settleQuery(resolve, reject));
  });
}

// ---------------------------------------------------------------------------
// Process runner
// ---------------------------------------------------------------------------

interface ProcResult { stdout: string; stderr: string; code: number }

function runProcess(exe: string, args: string[]): Promise<ProcResult> {
  return new Promise((resolve) => {
    const child = spawn(exe, args);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => { stdout += d.toString("latin1"); });
    child.stderr.on("data", (d: Buffer) => { stderr += d.toString("latin1"); });
    child.on("close", (code: number | null) => resolve({ stdout, stderr, code: code ?? 1 }));
    child.on("error", (err: Error)          => resolve({ stdout, stderr: err.message, code: 1 }));
  });
}

// ---------------------------------------------------------------------------
// Output parser
// ---------------------------------------------------------------------------

export interface FirebirdRow { [col: string]: unknown }

export interface ResultSet {
  rows: FirebirdRow[];
  rowCount: number;
}

export type QueryOutput =
  | { type: "resultsets"; resultSets: ResultSet[] }
  | { type: "dml";        success: true; message: string };

function normalizeResult(result: unknown): QueryOutput {
  if (Array.isArray(result)) {
    return {
      type: "resultsets",
      resultSets: [{ rows: result as FirebirdRow[], rowCount: result.length }],
    };
  }

  if (result && typeof result === "object") {
    return {
      type: "resultsets",
      resultSets: [{ rows: [result as FirebirdRow], rowCount: 1 }],
    };
  }

  return {
    type: "dml",
    success: true,
    message: "Query executed successfully.",
  };
}

function formatOutput(output: QueryOutput): string {
  if (output.type === "resultsets") {
    const { resultSets } = output;
    if (resultSets.length === 1) {
      return JSON.stringify(resultSets[0], null, 2);
    }
    return JSON.stringify({ resultSets }, null, 2);
  }

  return JSON.stringify({ success: true, message: output.message }, null, 2);
}

// ---------------------------------------------------------------------------
// Tool implementations
// ---------------------------------------------------------------------------

async function executeQuery(sql: string, database?: string): Promise<string> {
  const config = getConfig(database);
  const { user, password, db } = config;

  if (READONLY) assertReadOnlySql(sql);

  const result = await withFirebirdSession(
    sshTunnel?.localHost ?? (config.host || "127.0.0.1"),
    sshTunnel?.localPort ?? config.port,
    { database: db, user, password },
    (connection) => (READONLY ? queryInReadOnlyTransaction(connection, sql) : queryDatabase(connection, sql))
  );
  return formatOutput(normalizeResult(result));
}

async function listTables(database?: string): Promise<string> {
  const sql = `
    SELECT
      TRIM(RDB$RELATION_NAME) AS TABLE_NAME,
      CASE WHEN RDB$VIEW_SOURCE IS NOT NULL THEN 'VIEW' ELSE 'TABLE' END AS TABLE_TYPE
    FROM RDB$RELATIONS
    WHERE RDB$SYSTEM_FLAG = 0
    ORDER BY TABLE_TYPE, TABLE_NAME`;
  return executeQuery(sql, database);
}

async function describeTable(table: string, database?: string): Promise<string> {
  const tbl = table.toUpperCase().replace(/'/g, "''");
  const sql = `
    SELECT
      TRIM(RF.RDB$FIELD_NAME)                                 AS COLUMN_NAME,
      CASE F.RDB$FIELD_TYPE
        WHEN 7   THEN 'SMALLINT'
        WHEN 8   THEN 'INTEGER'
        WHEN 10  THEN 'FLOAT'
        WHEN 12  THEN 'DATE'
        WHEN 13  THEN 'TIME'
        WHEN 14  THEN 'CHAR'
        WHEN 16  THEN CASE F.RDB$FIELD_SCALE WHEN 0 THEN 'BIGINT' ELSE 'NUMERIC' END
        WHEN 23  THEN 'BOOLEAN'
        WHEN 27  THEN 'DOUBLE PRECISION'
        WHEN 35  THEN 'TIMESTAMP'
        WHEN 37  THEN 'VARCHAR'
        WHEN 261 THEN CASE F.RDB$FIELD_SUB_TYPE WHEN 1 THEN 'BLOB TEXT' ELSE 'BLOB' END
        ELSE          'TYPE(' || F.RDB$FIELD_TYPE || ')'
      END                                                     AS DATA_TYPE,
      F.RDB$FIELD_LENGTH                                      AS FIELD_LENGTH,
      F.RDB$FIELD_PRECISION                                   AS PRECISION_VAL,
      ABS(F.RDB$FIELD_SCALE)                                  AS SCALE_VAL,
      CASE RF.RDB$NULL_FLAG WHEN 1 THEN 'NOT NULL' ELSE 'NULL' END AS NULLABLE,
      RF.RDB$FIELD_POSITION                                   AS FIELD_POSITION
    FROM RDB$RELATION_FIELDS RF
    JOIN RDB$FIELDS F ON F.RDB$FIELD_NAME = RF.RDB$FIELD_SOURCE
    WHERE TRIM(RF.RDB$RELATION_NAME) = '${tbl}'
    ORDER BY RF.RDB$FIELD_POSITION`;
  return executeQuery(sql, database);
}

async function listProcedures(database?: string): Promise<string> {
  const sql = `
    SELECT
      TRIM(RDB$PROCEDURE_NAME) AS PROCEDURE_NAME,
      RDB$PROCEDURE_INPUTS     AS INPUT_PARAMS,
      RDB$PROCEDURE_OUTPUTS    AS OUTPUT_PARAMS
    FROM RDB$PROCEDURES
    WHERE RDB$SYSTEM_FLAG = 0
    ORDER BY RDB$PROCEDURE_NAME`;
  return executeQuery(sql, database);
}

async function listTriggers(database?: string): Promise<string> {
  const sql = `
    SELECT
      TRIM(RDB$TRIGGER_NAME)    AS TRIGGER_NAME,
      TRIM(RDB$RELATION_NAME)   AS TABLE_NAME,
      RDB$TRIGGER_SEQUENCE      AS SEQUENCE,
      CASE RDB$TRIGGER_TYPE
        WHEN 1 THEN 'BEFORE INSERT'
        WHEN 2 THEN 'AFTER INSERT'
        WHEN 3 THEN 'BEFORE UPDATE'
        WHEN 4 THEN 'AFTER UPDATE'
        WHEN 5 THEN 'BEFORE DELETE'
        WHEN 6 THEN 'AFTER DELETE'
        ELSE        'OTHER'
      END                       AS TRIGGER_TYPE,
      CASE RDB$TRIGGER_INACTIVE WHEN 1 THEN 'INACTIVE' ELSE 'ACTIVE' END AS STATUS
    FROM RDB$TRIGGERS
    WHERE RDB$SYSTEM_FLAG = 0
    ORDER BY RDB$RELATION_NAME, RDB$TRIGGER_SEQUENCE`;
  return executeQuery(sql, database);
}

function getConnectionInfo(): string {
  return JSON.stringify(
    {
      host:      process.env.FB_HOST     || (SSH_HOST ? "127.0.0.1" : "(local)"),
      port:      process.env.FB_PORT     ?? "3050",
      database:  process.env.FB_DATABASE ?? "(not set)",
      user:      process.env.FB_USER     ?? "SYSDBA",
      password:  process.env.FB_PASSWORD ? "***" : "(empty)",
      environment: ENVIRONMENT,
      readonly:  READONLY,
      ...(SSH_HOST
        ? { sshTunnel: `${SSH_USER}@${SSH_HOST}:${SSH_PORT}` }
        : { gbakPath: GBAK_PATH, gstatPath: GSTAT_PATH }),
    },
    null,
    2
  );
}

async function backupDatabase(backupFile: string, database?: string): Promise<string> {
  const { host, port, user, password, db } = getConfig(database);
  const connStr = host ? `${host}/${port}:${db}` : db;
  const { stdout, stderr, code } = await runProcess(GBAK_PATH, [
    "-b",
    "-user",     user,
    "-password", password,
    connStr,
    backupFile,
  ]);
  if (code !== 0) throw new Error(stderr || stdout || `gbak exited with code ${code}`);
  return JSON.stringify(
    { success: true, message: `Backup created at: ${backupFile}`, output: stdout.trim() || undefined },
    null, 2
  );
}

async function restoreDatabase(backupFile: string, targetDatabase: string): Promise<string> {
  const host     = process.env.FB_HOST     ?? "";
  const port     = Number.parseInt(process.env.FB_PORT ?? "3050", 10);
  const user     = process.env.FB_USER     ?? "SYSDBA";
  const password = process.env.FB_PASSWORD ?? "masterkey";
  const connStr  = host ? `${host}/${port}:${targetDatabase}` : targetDatabase;

  const { stdout, stderr, code } = await runProcess(GBAK_PATH, [
    "-r",
    "-user",     user,
    "-password", password,
    backupFile,
    connStr,
  ]);
  if (code !== 0) throw new Error(stderr || stdout || `gbak exited with code ${code}`);
  return JSON.stringify(
    { success: true, message: `Database restored to: ${connStr}`, output: stdout.trim() || undefined },
    null, 2
  );
}

async function getDatabaseStats(database?: string): Promise<string> {
  const { host, port, user, password, db } = getConfig(database);
  const connStr = host ? `${host}/${port}:${db}` : db;
  const { stdout, stderr, code } = await runProcess(GSTAT_PATH, [
    "-h",
    "-user",     user,
    "-password", password,
    connStr,
  ]);
  if (code !== 0 && !stdout.trim()) throw new Error(stderr || `gstat exited with code ${code}`);
  return JSON.stringify({ stats: stdout.trim() }, null, 2);
}

// ---------------------------------------------------------------------------
// Tool definitions
// ---------------------------------------------------------------------------

const TOOLS: Tool[] = [
  {
    name: "execute_query",
    description: READONLY
      ? "Executes a read-only SQL query (SELECT or WITH) on Firebird and returns the rows as JSON."
      : "Executes any SQL statement on Firebird (SELECT, INSERT, UPDATE, DELETE, DDL, EXECUTE PROCEDURE, etc.). " +
        "For SELECT returns the rows as JSON. For DML returns a success confirmation.",
    inputSchema: {
      type: "object",
      properties: {
        query:    { type: "string", description: "SQL statement to execute." },
        database: { type: "string", description: "Database path (e.g. C:\\data\\company.fdb). Optional if FB_DATABASE is set." },
      },
      required: ["query"],
    },
  },
  {
    name: "list_tables",
    description: "Lists all user tables and views in the Firebird database.",
    inputSchema: {
      type: "object",
      properties: {
        database: { type: "string", description: "Database path. Optional if FB_DATABASE is set." },
      },
      required: [],
    },
  },
  {
    name: "describe_table",
    description: "Returns the structure (columns, types, nullability, position) of a table or view.",
    inputSchema: {
      type: "object",
      properties: {
        table:    { type: "string", description: "Table name (case-insensitive)." },
        database: { type: "string", description: "Database path. Optional if FB_DATABASE is set." },
      },
      required: ["table"],
    },
  },
  {
    name: "list_procedures",
    description: "Lists all user stored procedures in the database.",
    inputSchema: {
      type: "object",
      properties: {
        database: { type: "string", description: "Database path. Optional if FB_DATABASE is set." },
      },
      required: [],
    },
  },
  {
    name: "list_triggers",
    description: "Lists all user triggers with their table, type and status.",
    inputSchema: {
      type: "object",
      properties: {
        database: { type: "string", description: "Database path. Optional if FB_DATABASE is set." },
      },
      required: [],
    },
  },
  {
    name: "get_connection_info",
    description: "Returns the current connection settings (without exposing the password).",
    inputSchema: { type: "object", properties: {}, required: [] },
  },
  {
    name: "backup_database",
    description: "Backs up the database to a .fbk file using gbak.exe.",
    inputSchema: {
      type: "object",
      properties: {
        backup_file: { type: "string", description: "Full path of the destination backup file (e.g. C:\\backups\\company.fbk)." },
        database:    { type: "string", description: "Source database path. Optional if FB_DATABASE is set." },
      },
      required: ["backup_file"],
    },
  },
  {
    name: "restore_database",
    description: "Restores a database from a .fbk file using gbak.exe.",
    inputSchema: {
      type: "object",
      properties: {
        backup_file:     { type: "string", description: "Path of the backup file (.fbk) to restore." },
        target_database: { type: "string", description: "Target database path (new .fdb to create)." },
      },
      required: ["backup_file", "target_database"],
    },
  },
  {
    name: "get_database_stats",
    description: "Returns database header statistics using gstat.exe (version, page size, ODS version, etc.).",
    inputSchema: {
      type: "object",
      properties: {
        database: { type: "string", description: "Database path. Optional if FB_DATABASE is set." },
      },
      required: [],
    },
  },
];

const TOOLS_RUNNING_LOCAL_EXECUTABLES = new Set(["backup_database", "restore_database", "get_database_stats"]);

const AVAILABLE_TOOLS = TOOLS.filter(({ name }) =>
  !(SSH_HOST && TOOLS_RUNNING_LOCAL_EXECUTABLES.has(name)) &&
  !(READONLY && name === "restore_database")
);

// ---------------------------------------------------------------------------
// MCP Server
// ---------------------------------------------------------------------------

const server = new Server(
  { name: "firebird-mcp-server", version: "1.0.0" },
  {
    capabilities: { tools: {} },
    instructions: READONLY
      ? `This server is connected to a Firebird database on environment "${ENVIRONMENT}" in READ-ONLY mode. Only SELECT and WITH queries are allowed. Do not attempt any write operation.`
      : `This server is connected to a Firebird database on environment "${ENVIRONMENT}" with full read-write access.`,
  }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: AVAILABLE_TOOLS }));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args = {} } = request.params;

  try {
    if (SSH_HOST && TOOLS_RUNNING_LOCAL_EXECUTABLES.has(name)) {
      throw new Error(`${name} is not available through an SSH tunnel.`);
    }

    if (READONLY && name === "restore_database") {
      throw new Error("restore_database is not available in read-only mode.");
    }

    let text: string;

    switch (name) {
      case "execute_query":
        text = await executeQuery(args.query as string, args.database as string | undefined);
        break;

      case "list_tables":
        text = await listTables(args.database as string | undefined);
        break;

      case "describe_table":
        text = await describeTable(args.table as string, args.database as string | undefined);
        break;

      case "list_procedures":
        text = await listProcedures(args.database as string | undefined);
        break;

      case "list_triggers":
        text = await listTriggers(args.database as string | undefined);
        break;

      case "get_connection_info":
        text = getConnectionInfo();
        break;

      case "backup_database":
        text = await backupDatabase(args.backup_file as string, args.database as string | undefined);
        break;

      case "restore_database":
        text = await restoreDatabase(args.backup_file as string, args.target_database as string);
        break;

      case "get_database_stats":
        text = await getDatabaseStats(args.database as string | undefined);
        break;

      default:
        throw new Error(`Unknown tool: ${name}`);
    }

    return { content: [{ type: "text", text }] };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { content: [{ type: "text", text: `Error: ${message}` }], isError: true };
  }
});

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

async function main() {
  if (SSH_HOST) {
    sshTunnel = await openSshTunnelFromEnv(SSH_HOST);
    // The open tunnel would otherwise keep the process alive after the client disconnects.
    process.stdin.once("end", () => void sshTunnel?.close());
  }

  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stderr.write("Firebird MCP Server started.\n");
}

main().catch((err) => {
  process.stderr.write(`Failed to start: ${err}\n`);
  process.exit(1);
});
