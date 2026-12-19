import { EventEmitter, once } from "node:events";
import type net from "node:net";
import Firebird, { type AttachOptions, type Connection, type Database } from "@jeronimonunes/firebirdsql";

interface ConnectionInternals {
  _socket: net.Socket;
  _isDetach: boolean;
}

/**
 * Runs the operation on a connection of its own, which is always closed afterwards.
 *
 * When its socket closes, firebirdsql reconnects in an endless loop and never calls the pending
 * callbacks. Over an SSH tunnel that means hanging while hammering the SSH server, so here a lost
 * socket disables the reconnection and rejects the operation.
 */
export async function withFirebirdSession<T>(
  host: string,
  port: number,
  options: AttachOptions,
  operation: (database: Database) => Promise<T>
): Promise<T> {
  // firebirdsql reports socket errors on the database object, which does not exist before attaching.
  const databaseBeforeAttach = new EventEmitter().on("error", () => {}) as Database;
  const connection = new Firebird.Connection(host, port, () => {}, options, databaseBeforeAttach) as Connection &
    ConnectionInternals;
  const socket = connection._socket;

  const socketLost = new Promise<never>((_, reject) => {
    socket.once("error", reject);
    socket.prependListener("close", () => {
      connection._isDetach = true;
      reject(new Error("The connection to Firebird was closed unexpectedly."));
    });
  });

  async function attach(): Promise<Database> {
    await once(socket, "connect");
    await new Promise<void>((resolve, reject) => {
      connection.connect(options.database, (err) => (err ? reject(err) : resolve()));
    });
    return new Promise((resolve, reject) => {
      connection.attach(options, (err, database) => (err ? reject(err) : resolve(database!)));
    });
  }

  try {
    const database = await Promise.race([socketLost, attach()]);
    try {
      return await Promise.race([socketLost, operation(database)]);
    } finally {
      const detached = new Promise<void>((resolve) => database.detach(() => resolve()));
      // Ignore detach failures so the outcome of the operation wins.
      await Promise.race([socketLost, detached]).catch(() => {});
    }
  } finally {
    socket.destroy();
  }
}
