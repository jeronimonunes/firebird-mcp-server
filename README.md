# Firebird MCP Server

MCP server for communicating with **Firebird 2.5** (and later) databases, using the `@jeronimonunes/firebirdsql` library for queries and the native Firebird executables (`gbak.exe`, `gstat.exe`) for administrative operations.

## Installation

```bash
cd firebird-mcp-server
npm install
npm run build
```

## Environment Variables

| Variable        | Description                                            | Default                                                         |
|-----------------|--------------------------------------------------------|-----------------------------------------------------------------|
| `FB_DATABASE`   | Full path to the database (`.fdb`)                     | —                                                               |
| `FB_HOST`       | Firebird server host (empty = local connection)        | `""` (local)                                                    |
| `FB_PORT`       | Server TCP port                                        | `3050`                                                          |
| `FB_USER`       | User                                                   | `SYSDBA`                                                        |
| `FB_PASSWORD`   | Password                                               | `masterkey`                                                     |
| `FB_GBAK_PATH`  | Path to `gbak.exe`                                     | `C:\Program Files\Firebird\Firebird_2_5\bin\gbak.exe`           |
| `FB_GSTAT_PATH` | Path to `gstat.exe`                                    | `C:\Program Files\Firebird\Firebird_2_5\bin\gstat.exe`          |
| `FB_READONLY`   | `true` enables read-only mode                          | `false`                                                         |
| `ENVIRONMENT`   | Environment name shown in the server instructions      | `development`                                                   |

### Read-only mode (optional)

With `FB_READONLY=true`, only `SELECT` and `WITH` queries are accepted. They run in a read-only snapshot transaction that is always rolled back, and `restore_database` is not available.

Generators are outside transaction control: `NEXT VALUE FOR` and `GEN_ID(name, n)` are rejected (`GEN_ID(name, 0)` is allowed), but a selectable procedure or view that advances a generator internally is not detected. For a stronger guarantee, also use a database user that only has `SELECT`.

### SSH Tunnel (optional)

When `SSH_HOST` is set, the server opens its own SSH tunnel and connects to Firebird through it. In that case, `FB_HOST`/`FB_PORT` are the address of Firebird **as seen from the SSH server** (an empty `FB_HOST` means `127.0.0.1`, i.e. Firebird runs on the SSH server itself), and `FB_DATABASE` is still the path on the Firebird server. The tunnel is reopened automatically on the next query if the SSH connection drops.

| Variable               | Description                                                                   | Default                  |
|------------------------|-------------------------------------------------------------------------------|--------------------------|
| `SSH_HOST`             | SSH server host; enables the tunnel                                           | —                        |
| `SSH_PORT`             | SSH port                                                                      | `22`                     |
| `SSH_USER`             | SSH user                                                                      | — (required with tunnel) |
| `SSH_PRIVATE_KEY_PATH` | Path to the private key (OpenSSH or PEM)                                      | —                        |
| `SSH_PASSPHRASE`       | Passphrase of the private key                                                 | —                        |
| `SSH_PASSWORD`         | SSH password, as an alternative to the key                                    | —                        |
| `SSH_HOST_FINGERPRINT` | Expected host fingerprint (`SHA256:...`); without it, any host key is accepted | —                        |

To get the fingerprint: `ssh-keyscan -t ed25519 bastion.example.com | ssh-keygen -lf -`.

```json
"env": {
  "FB_HOST": "127.0.0.1",
  "FB_DATABASE": "/var/db/company.fdb",
  "FB_USER": "SYSDBA",
  "FB_PASSWORD": "<your-password>",
  "SSH_HOST": "bastion.example.com",
  "SSH_USER": "deploy",
  "SSH_PRIVATE_KEY_PATH": "C:/Users/you/.ssh/id_ed25519",
  "SSH_HOST_FINGERPRINT": "SHA256:..."
}
```

`backup_database`, `restore_database` and `get_database_stats` run local executables, so they are not available with a tunnel.

## Available Tools

| Tool                 | Description                                                   |
|----------------------|---------------------------------------------------------------|
| `execute_query`      | Executes any SQL (SELECT, DML, DDL, EXECUTE PROCEDURE)        |
| `list_tables`        | Lists user tables and views                                   |
| `describe_table`     | Structure of a table (columns, types, nullability)            |
| `list_procedures`    | Lists user stored procedures                                  |
| `list_triggers`      | Lists triggers with type and status                           |
| `get_connection_info`| Shows the current connection settings                         |
| `backup_database`    | Backup via `gbak.exe` to a `.fbk` file (not with SSH)         |
| `restore_database`   | Restore via `gbak.exe` from a `.fbk` file (not with SSH)      |
| `get_database_stats` | Header statistics via `gstat.exe` (not with SSH)              |

## Configuration in Claude Desktop / VS Code

### Claude Desktop (`claude_desktop_config.json`)

```json
{
  "mcpServers": {
    "firebird": {
      "command": "node",
      "args": ["C:/codigos/firebird-mcp-server/dist/index.js"],
      "env": {
        "FB_DATABASE": "C:\\data\\company.fdb",
        "FB_HOST": "localhost",
        "FB_USER": "SYSDBA",
        "FB_PASSWORD": "<your-password>"
      }
    }
  }
}
```

To keep the password out of the client's config file, launch the server through [mcp-vault](https://github.com/jeronimonunes/mcp-vault), which reads it from the OS keyring.

### VS Code (`.vscode/mcp.json`)

```json
{
  "servers": {
    "firebird": {
      "type": "stdio",
      "command": "node",
      "args": ["${workspaceFolder}/../firebird-mcp-server/dist/index.js"],
      "env": {
        "FB_DATABASE": "C:\\data\\company.fdb",
        "FB_USER": "SYSDBA",
        "FB_PASSWORD": "<your-password>"
      }
    }
  }
}
```

## Remote Connection

To connect to a remote Firebird server, set `FB_HOST`:

```
FB_HOST=192.168.1.10
FB_PORT=3050
FB_DATABASE=/var/db/company.fdb
```

The generated connection string will be: `192.168.1.10/3050:/var/db/company.fdb`

## Notes

- Queries use `@jeronimonunes/firebirdsql`, opening one connection per operation and closing it at the end.
- `backup_database`, `restore_database` and `get_database_stats` still depend on `gbak.exe` and `gstat.exe` being installed on the system, or on the paths set by `FB_GBAK_PATH` and `FB_GSTAT_PATH`.

## License

[MIT](LICENSE)
