import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import net from "node:net";
import { Client, type ConnectConfig } from "ssh2";

export interface SshTunnelOptions {
  sshHost: string;
  sshPort: number;
  sshUser: string;
  privateKeyPath?: string;
  passphrase?: string;
  password?: string;
  expectedHostFingerprint?: string;
  targetHost: string;
  targetPort: number;
}

export interface SshTunnel {
  localHost: string;
  localPort: number;

  close(): Promise<void>;
}

function toOpenSshSha256Fingerprint(hostKey: Buffer): string {
  return "SHA256:" + createHash("sha256").update(hostKey).digest("base64").replace(/=+$/, "");
}

function buildConnectConfig(options: SshTunnelOptions): ConnectConfig {
  if (!options.privateKeyPath && !options.password) {
    throw new Error("SSH tunnel requires SSH_PRIVATE_KEY_PATH or SSH_PASSWORD.");
  }

  const config: ConnectConfig = {
    host: options.sshHost,
    port: options.sshPort,
    username: options.sshUser,
    password: options.password,
    passphrase: options.passphrase,
    privateKey: options.privateKeyPath ? readFileSync(options.privateKeyPath) : undefined,
    keepaliveInterval: 15_000,
    keepaliveCountMax: 3,
    readyTimeout: 20_000,
  };

  const expectedFingerprint = options.expectedHostFingerprint;
  if (expectedFingerprint) {
    config.hostVerifier = (hostKey: Buffer) =>
      toOpenSshSha256Fingerprint(hostKey) === expectedFingerprint;
  }

  return config;
}

/**
 * Opens a local TCP listener on 127.0.0.1 whose connections are forwarded through SSH
 * to the target. The SSH session is opened lazily and reopened after it drops, so a
 * long-lived MCP process survives network interruptions.
 */
export async function openSshTunnel(options: SshTunnelOptions): Promise<SshTunnel> {
  const connectConfig = buildConnectConfig(options);
  let readyClient: Promise<Client> | undefined;

  function getReadyClient(): Promise<Client> {
    if (readyClient) {
      return readyClient;
    }
    const pendingClient = new Promise<Client>((resolve, reject) => {
      const client = new Client();
      const forgetClient = () => {
        if (readyClient === pendingClient) {
          readyClient = undefined;
        }
      };
      client
        .once("ready", () => resolve(client))
        .on("error", (error) => {
          forgetClient();
          reject(error);
          process.stderr.write(`SSH tunnel error: ${error.message}\n`);
        })
        .once("close", forgetClient)
        .connect(connectConfig);
    });
    readyClient = pendingClient;
    return pendingClient;
  }

  function forwardThroughSsh(localSocket: net.Socket): void {
    localSocket.on("error", () => localSocket.destroy());
    getReadyClient()
      .then((client) => {
        client.forwardOut(
          localSocket.remoteAddress ?? "127.0.0.1",
          localSocket.remotePort ?? 0,
          options.targetHost,
          options.targetPort,
          (error, sshChannel) => {
            if (error) {
              process.stderr.write(`SSH forward error: ${error.message}\n`);
              localSocket.destroy();
              return;
            }
            sshChannel.on("error", () => sshChannel.close());
            localSocket.pipe(sshChannel).pipe(localSocket);
            localSocket.once("close", () => sshChannel.close());
            sshChannel.once("close", () => localSocket.destroy());
          }
        );
      })
      .catch(() => localSocket.destroy());
  }

  await getReadyClient();

  const localServer = net.createServer(forwardThroughSsh);
  await new Promise<void>((resolve, reject) => {
    localServer.once("error", reject);
    localServer.listen(0, "127.0.0.1", () => resolve());
  });

  const { address, port } = localServer.address() as net.AddressInfo;

  return {
    localHost: address,
    localPort: port,
    async close() {
      await new Promise<void>((resolve) => localServer.close(() => resolve()));
      const client = await readyClient?.catch(() => undefined);
      client?.end();
    },
  };
}
