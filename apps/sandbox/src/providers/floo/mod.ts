import BaseProvider, { BaseSandbox, SandboxOptions } from "../mod.ts";
import consola from "consola";
import path from "node:path";
import { env } from "node:process";
import { Buffer } from "node:buffer";
import { images } from "../../images.ts";

// Floo (https://getfloo.com) runs isolated sandboxes through its API. There
// is no TypeScript SDK yet, so this provider speaks the same wire protocol
// as the official Python SDK (floo-sandbox on PyPI): one POST per call to
// /v1/sandbox/<call>, the body a line of JSON arguments followed by any
// payload bytes, the answer in the same shape. Auth is a Floo API key as a
// Bearer token; a person's key also needs the org it acts in.
const API_URL = env.FLOO_API_URL || "https://api.getfloo.com";
const WIRE_VERSION = "1"; // the protocol floo-sandbox 0.2.0 speaks
const DEFAULT_IMAGE = "ghcr.io/pocketenv-io/daytona-openclaw:0.6.0";

interface FlooClient {
  call(
    name: string,
    args: Record<string, unknown>,
    payload?: Uint8Array,
  ): Promise<{ fields: Record<string, any>; data: Uint8Array }>;
}

function flooClient(apiKey?: string, orgId?: string): FlooClient {
  const key = apiKey || env.FLOO_API_KEY || env.FLOO_KEY;
  if (!key) {
    throw new Error(
      "Floo API key is required for Floo provider: pass flooApiKey or set FLOO_API_KEY",
    );
  }
  const org = orgId || env.FLOO_ORG_ID;
  return {
    async call(name, args, payload = new Uint8Array()) {
      const head = new TextEncoder().encode(JSON.stringify(args) + "\n");
      const body = new Uint8Array(head.length + payload.length);
      body.set(head);
      body.set(payload, head.length);
      const response = await fetch(`${API_URL}/v1/sandbox/${name}`, {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${key}`,
          "Content-Type": "application/octet-stream",
          "Floo-Sandbox-Wire": WIRE_VERSION,
          ...(org ? { "X-Floo-Org-Id": org } : {}),
        },
        body,
      });
      const answer = new Uint8Array(await response.arrayBuffer());
      if (!response.ok) {
        const told = new TextDecoder().decode(answer.slice(0, 300));
        throw new Error(`Floo answered ${response.status}: ${told}`);
      }
      const newline = answer.indexOf(0x0a);
      const fields = JSON.parse(
        new TextDecoder().decode(answer.slice(0, newline)),
      );
      if (fields.error) {
        throw new Error(
          `Floo ${name} failed: ${fields.error.message || fields.error}`,
        );
      }
      return { fields, data: answer.slice(newline + 1) };
    },
  };
}

export class FlooSandbox implements BaseSandbox {
  constructor(
    private client: FlooClient,
    private sandboxId: string,
  ) {}

  private call(name: string, args: Record<string, unknown> = {}) {
    return this.client.call(name, { sandbox_id: this.sandboxId, ...args });
  }

  async start(): Promise<void> {
    // A Floo sandbox's machine attaches when a command runs, so there is
    // nothing to start; resume only matters after stop() paused it.
    try {
      await this.call("resume");
    } catch {
      // Not paused: already running.
    }
  }

  async stop(): Promise<void> {
    try {
      consola.info("Stopping Floo sandbox with ID:", await this.id());
      await this.call("pause");
    } catch (error) {
      consola.error("Error stopping Floo sandbox:", error);
    }
  }

  async delete(): Promise<void> {
    await this.call("terminate");
  }

  async sh(
    strings: TemplateStringsArray,
    ...values: any[]
  ): Promise<{
    stdout?: string | Buffer<ArrayBufferLike>;
    stderr?: string | Buffer<ArrayBufferLike>;
    exitCode: number;
  }> {
    const command = strings.reduce((acc, str, i) => {
      return acc + str + (values[i] || "");
    }, "");
    let { fields, data } = await this.call("run", {
      args: ["sh", "-c", command],
      workdir: null,
      env: {},
      timeout: null,
    });
    const processId = fields.process_id;
    const stdout: Uint8Array[] = [];
    const stderr: Uint8Array[] = [];
    let taken = 0;
    while (true) {
      let offset = 0;
      for (const [descriptor, size] of fields.chunks as [number, number][]) {
        const chunk = data.slice(offset, offset + size);
        (descriptor === 2 ? stderr : stdout).push(chunk);
        offset += size;
        taken++;
      }
      if (fields.ended) break;
      ({ fields, data } = await this.call("output", {
        process_id: processId,
        after: taken,
        seconds: 20,
      }));
    }
    const decoder = new TextDecoder();
    const join = (chunks: Uint8Array[]) =>
      decoder.decode(
        chunks.reduce((acc, chunk) => {
          const next = new Uint8Array(acc.length + chunk.length);
          next.set(acc);
          next.set(chunk, acc.length);
          return next;
        }, new Uint8Array()),
      );
    return {
      stdout: join(stdout),
      stderr: join(stderr),
      exitCode: fields.returncode ?? 0,
    };
  }

  id(): Promise<string | null> {
    return Promise.resolve(this.sandboxId);
  }

  async ssh(): Promise<any> {}

  async mkdir(dir: string): Promise<void> {
    if (dir.startsWith("/")) {
      await this.call("mkdir", { path: dir, parents: true });
    } else {
      await this.sh`mkdir -p ${dir}`;
    }
  }

  async writeFile(absolutePath: string, content: string): Promise<void> {
    if (!absolutePath.startsWith("/")) {
      const basePath = path.dirname(absolutePath);
      if (basePath !== ".") {
        await this.mkdir(basePath);
      }
      await this.sh`echo '${content}' > ${absolutePath}`;
      return;
    }
    const basePath = path.dirname(absolutePath);
    if (basePath !== "/") {
      await this.mkdir(basePath);
    }
    await this.client.call(
      "write",
      { sandbox_id: this.sandboxId, path: absolutePath, mode: null },
      new TextEncoder().encode(content),
    );
  }

  async setupSshKeys(privateKey: string, publicKey: string): Promise<void> {
    await this.writeFile("~/.ssh/id_ed25519", privateKey);
    await this.writeFile("~/.ssh/id_ed25519.pub", publicKey);
    await this.sh`chmod 600 ~/.ssh/id_ed25519`;
    await this.sh`chmod 644 ~/.ssh/id_ed25519.pub`;
    await this.sh`ssh-keyscan -t rsa tangled.org >> $HOME/.ssh/known_hosts`;
    await this.sh`ssh-keyscan -t rsa github.com >> $HOME/.ssh/known_hosts`;
  }

  async setupDefaultSshKeys(): Promise<void> {
    await this
      .sh`[ -f ~/.ssh/id_ed25519 ] || ssh-keygen -t ed25519 -f ~/.ssh/id_ed25519 -q -N "" || true`;
  }

  async setupTailscale(authKey: string): Promise<void> {
    await this
      .sh`type tailscaled || curl -fsSL https://tailscale.com/install.sh | sh || true`;
    await this.sh`pm2 start tailscaled || true`;
    await this.sh`tailscale up --auth-key=${authKey} || true`;
  }

  clone(repoUrl: string): Promise<any> {
    const dir = repoUrl.split("/").pop()?.replace(".git", "");
    return this.sh`git clone ${repoUrl} || git -C ${dir} pull`;
  }

  async mount(path: string, prefix?: string): Promise<void> {
    const VERSION = "v1.2.1";
    const ARCH = "amd64";
    await this.sh`mkdir -p $HOME/.local/bin`;
    await this
      .sh`command -v tigrisfs || ARCH=amd64 && curl -L "https://github.com/tigrisdata/tigrisfs/releases/download/${VERSION}/tigrisfs_${VERSION.replace("v", "")}_linux_${ARCH}.tar.gz" -o /tmp/tigrisfs.tar.gz`;
    await this
      .sh`command -v tigrisfs || tar -xzf /tmp/tigrisfs.tar.gz -C $HOME/.local/bin`;
    await this.sh`command -v tigrisfs || rm -rf /tmp/tigrisfs.tar.gz`;
    await this.sh`command -v tigrisfs || chmod +x $HOME/.local/bin/tigrisfs`;
    await this
      .sh`cp $HOME/.local/bin/tigrisfs /usr/bin || sudo cp $HOME/.local/bin/tigrisfs /usr/bin || true`;
    await this.sh`mkdir -p ${path} || sudo mkdir -p ${path}`;

    const bucketPath = prefix
      ? `${env.VOLUME_BUCKET}:${prefix}`
      : env.VOLUME_BUCKET;

    await this
      .sh`AWS_ACCESS_KEY_ID=${env.R2_ACCESS_KEY_ID} AWS_SECRET_ACCESS_KEY=${env.R2_SECRET_ACCESS_KEY} nohup tigrisfs --endpoint "https://${env.ACCOUNT_ID}.r2.cloudflarestorage.com" -o allow_other,default_permissions ${bucketPath} ${path} || true`;
  }

  async unmount(path: string): Promise<void> {
    await this
      .sh`fusermount -u ${path} || sudo fusermount -u ${path} || umount ${path}`;
  }
}

class FlooProvider implements BaseProvider {
  async create(options: SandboxOptions): Promise<BaseSandbox> {
    const client = flooClient(options.flooApiKey, options.flooOrgId);
    const appName = options.flooAppName || env.FLOO_APP_NAME || "pocketenv";
    const { fields: app } = await client.call("app", {
      name: appName,
      create_if_missing: true,
    });
    const image = options.image
      ? images[options.image] || options.image
      : DEFAULT_IMAGE;
    const dockerfile = `FROM ${image}\n`;
    // The first sandbox on an image waits for Floo to build it.
    while (
      !(await client.call("image", { dockerfile, seconds: 20 })).fields.built
    ) {
      // keep asking until built
    }
    const { fields } = await client.call("create", {
      app_id: app.app_id,
      timeout: null,
      dockerfile,
      persistent: true,
      ...(options.envVars ? { env: options.envVars } : {}),
      ...(options.ports ? { ports: options.ports } : {}),
    });
    return new FlooSandbox(client, fields.sandbox_id);
  }

  async get(id: string, options: SandboxOptions = {}): Promise<BaseSandbox> {
    const client = flooClient(options.flooApiKey, options.flooOrgId);
    await client.call("session", { sandbox_id: id });
    return new FlooSandbox(client, id);
  }
}

export default FlooProvider;
