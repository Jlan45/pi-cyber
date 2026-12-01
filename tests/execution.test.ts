import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  createFindToolDefinition,
  createLsToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
  closeAllSshConnections,
  createSshBashOperations,
  expandRemoteTilde,
  formatExecutionPromptSection,
  globToRegExp,
  normalizeExecutionFile,
  previewRemoteEnvironmentInfo,
  quoteRemotePath,
  readExecutionFile,
  resolveRemoteToolPath,
  resolveRemoteWorkspaceCwd,
  rewriteLocalPathsForRemoteCommand,
  stripLeadingLocalCd,
  testSshConnection,
  withRemoteCwdContext,
  type SshExecutionEnv,
} from "../src/shared/execution.ts";
import {
  createCyberWorkspace,
  formatWorkspacePromptSection,
} from "../src/shared/workspace.ts";

test("remote paths keep ~ working and cannot inject shell", () => {
  assert.equal(quoteRemotePath("/srv/scan"), "'/srv/scan'");
  assert.equal(quoteRemotePath("~/work dir"), `"$HOME"/'work dir'`);
  assert.equal(quoteRemotePath("~"), `"$HOME"`);
  assert.equal(quoteRemotePath("/x$(id)'; rm -rf /"), `'/x$(id)'\\''; rm -rf /'`);
});

test("an invalid execution file is an error, never a silent fallback to local", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-cyber-exec-"));
  const broken = join(dir, "broken.json");
  writeFileSync(broken, "{ not json");
  assert.throws(() => readExecutionFile(broken), /不是有效的 JSON/);

  const dup = join(dir, "dup.json");
  writeFileSync(
    dup,
    JSON.stringify({
      environments: [
        { name: "a", type: "ssh", target: "h1" },
        { name: "a", type: "ssh", target: "h2" },
      ],
    }),
  );
  assert.throws(() => readExecutionFile(dup), /重复/);
  assert.equal(readExecutionFile(join(dir, "missing.json")), null);
});

test("hostKeyCheck is kept only for valid values", () => {
  const file = normalizeExecutionFile({
    environments: [
      { name: "a", type: "ssh", target: "h", hostKeyCheck: "strict" },
      { name: "b", type: "ssh", target: "h", hostKeyCheck: "whatever" },
    ],
  });
  const byName = Object.fromEntries(file.environments.map((e) => [e.name, e]));
  assert.equal((byName.a as { hostKeyCheck?: string }).hostKeyCheck, "strict");
  assert.equal((byName.b as { hostKeyCheck?: string }).hostKeyCheck, undefined);
});

test("the local cd added by the core redirect is stripped for remote runs", () => {
  assert.equal(stripLeadingLocalCd("cd '/w/ws' && nmap x", ["/w/ws"]), "nmap x");
  assert.equal(stripLeadingLocalCd("cd /other && nmap x", ["/w/ws"]), "cd /other && nmap x");
});

test("remote tilde expansion and glob matching", () => {
  assert.equal(expandRemoteTilde("~", "/home/kali"), "/home/kali");
  assert.equal(expandRemoteTilde("~/scans/out.txt", "/home/kali"), "/home/kali/scans/out.txt");
  assert.equal(expandRemoteTilde("/etc/hosts", "/home/kali"), "/etc/hosts");

  const re = globToRegExp("*.nmap");
  assert.equal(re.test("scan.nmap"), true);
  assert.equal(re.test("scan.txt"), false);

  const deep = globToRegExp("evidence/**/*.json");
  assert.equal(deep.test("evidence/a/b.json"), true);
  assert.equal(deep.test("evidence/b.json"), true);
  assert.equal(deep.test("other/b.json"), false);
});

async function withMockTcpServer(
  onConnection: (socket: Socket) => void,
  fn: (port: number) => Promise<void>,
): Promise<void> {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    onConnection(socket);
  });
  await new Promise<void>((resolvePromise) => {
    server.listen(0, "127.0.0.1", () => resolvePromise());
  });
  const port = (server.address() as AddressInfo).port;
  try {
    await fn(port);
  } finally {
    closeAllSshConnections();
    for (const sock of sockets) sock.destroy();
    await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
  }
}

async function captureUnhandled(fn: () => Promise<void>): Promise<{ uncaught: Error[]; rejections: unknown[] }> {
  const uncaught: Error[] = [];
  const rejections: unknown[] = [];
  const onUncaught = (err: Error) => uncaught.push(err);
  const onRejection = (reason: unknown) => rejections.push(reason);
  process.on("uncaughtException", onUncaught);
  process.on("unhandledRejection", onRejection);
  try {
    await fn();
    // Wait a tick so trailing socket 'close' -> 'Connection lost before handshake' callbacks fire.
    await new Promise((r) => setTimeout(r, 50));
  } finally {
    process.off("uncaughtException", onUncaught);
    process.off("unhandledRejection", onRejection);
  }
  return { uncaught, rejections };
}

test("ssh double-error before handshake (non-SSH banner + reset) never throws uncaughtException", async () => {
  await withMockTcpServer(
    (socket) => {
      socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
      setTimeout(() => {
        if ("resetAndDestroy" in socket && typeof socket.resetAndDestroy === "function") {
          socket.resetAndDestroy();
        } else {
          socket.destroy();
        }
      }, 5);
    },
    async (port) => {
      const env: SshExecutionEnv = {
        name: "test-double-error",
        type: "ssh",
        target: "test@127.0.0.1",
        port,
        hostKeyCheck: "off",
        auth: { method: "password", password: "dummy" },
      };

      const { uncaught, rejections } = await captureUnhandled(async () => {
        const res = await testSshConnection(env);
        assert.equal(res.ok, false);
        assert.ok(res.detail.length > 0);

        const ops = createSshBashOperations(env);
        await assert.rejects(() => ops.exec("id", "/tmp", { onData: () => {} }));
      });

      assert.deepEqual(uncaught, []);
      assert.deepEqual(rejections, []);
    },
  );
});

test("ssh immediate pre-banner EOF and mid-handshake closeAllSshConnections never crash", async () => {
  await withMockTcpServer(
    (socket) => {
      socket.end();
    },
    async (port) => {
      const env: SshExecutionEnv = {
        name: "test-pre-banner-eof",
        type: "ssh",
        target: "test@127.0.0.1",
        port,
        hostKeyCheck: "off",
        auth: { method: "password", password: "dummy" },
      };

      const { uncaught, rejections } = await captureUnhandled(async () => {
        const res = await testSshConnection(env);
        assert.equal(res.ok, false);
        assert.match(res.detail, /Connection lost before handshake|握手|关闭|结束/i);
      });

      assert.deepEqual(uncaught, []);
      assert.deepEqual(rejections, []);
    },
  );

  await withMockTcpServer(
    (_socket) => {
      // Hold TCP connection open without sending SSH banner
    },
    async (port) => {
      const env: SshExecutionEnv = {
        name: "test-mid-handshake-close",
        type: "ssh",
        target: "test@127.0.0.1",
        port,
        hostKeyCheck: "off",
        auth: { method: "password", password: "dummy" },
      };

      const { uncaught, rejections } = await captureUnhandled(async () => {
        const ops = createSshBashOperations(env);
        const pendingExec = ops.exec("id", "/tmp", { onData: () => {} });
        setTimeout(() => closeAllSshConnections(), 20);
        await assert.rejects(() => pendingExec);
      });

      assert.deepEqual(uncaught, []);
      assert.deepEqual(rejections, []);
    },
  );
});

test("remote workspace CWD derivation and zero-IO preview handle remoteCwd and workspace slugs", () => {
  assert.equal(
    resolveRemoteWorkspaceCwd(undefined, "/home/kali", "20261201-acme"),
    "/home/kali/.pi-cyber/workspaces/20261201-acme",
  );
  assert.equal(
    resolveRemoteWorkspaceCwd("~/lab/ws", "/home/kali", "20261201-acme"),
    "/home/kali/lab/ws",
  );
  assert.equal(
    resolveRemoteWorkspaceCwd("work/scan", "/root", "20261201-acme"),
    "/root/work/scan",
  );
  assert.equal(resolveRemoteWorkspaceCwd(undefined, "/home/kali"), "/home/kali");

  const kaliPreview = previewRemoteEnvironmentInfo(
    { name: "kali", type: "ssh", target: "kali@10.10.10.2" },
    "20261201-acme",
  );
  assert.equal(kaliPreview.home, "/home/kali");
  assert.equal(kaliPreview.cwd, "/home/kali/.pi-cyber/workspaces/20261201-acme");
  assert.equal(kaliPreview.probed, false);

  const rootPreview = previewRemoteEnvironmentInfo(
    { name: "box", type: "ssh", target: "root@10.10.10.3", remoteCwd: "~/eng" },
    "ignored-slug",
  );
  assert.equal(rootPreview.home, "/root");
  assert.equal(rootPreview.cwd, "/root/eng");
});

test("resolveRemoteToolPath and rewriteLocalPathsForRemoteCommand translate local workspace paths safely", () => {
  const localWs = "/Users/alice/.pi/agent/pi-cyber/workspaces/20261201-acme";
  const remoteBase = {
    home: "/home/kali",
    cwd: "/home/kali/.pi-cyber/workspaces/20261201-acme",
  };

  assert.equal(resolveRemoteToolPath(undefined, remoteBase, [localWs]), remoteBase.cwd);
  assert.equal(resolveRemoteToolPath(".", remoteBase, [localWs]), remoteBase.cwd);
  assert.equal(resolveRemoteToolPath("@~/notes/a.txt", remoteBase, [localWs]), "/home/kali/notes/a.txt");
  assert.equal(
    resolveRemoteToolPath("evidence/nmap.xml", remoteBase, [localWs]),
    `${remoteBase.cwd}/evidence/nmap.xml`,
  );
  assert.equal(
    resolveRemoteToolPath(`${localWs}/evidence/raw/out.log`, remoteBase, [localWs]),
    `${remoteBase.cwd}/evidence/raw/out.log`,
  );
  assert.equal(resolveRemoteToolPath("/etc/hosts", remoteBase, [localWs]), "/etc/hosts");

  const cmd = `cd '${localWs}' && nmap -oA ${localWs}/evidence/scan 10.0.0.1 && ls "${localWs}" && cat /etc/hosts`;
  assert.equal(
    rewriteLocalPathsForRemoteCommand(cmd, [localWs], remoteBase.cwd),
    `nmap -oA ${remoteBase.cwd}/evidence/scan 10.0.0.1 && ls "${remoteBase.cwd}" && cat /etc/hosts`,
  );
});

test("withRemoteCwdContext overrides ctx.cwd in pi-coding-agent tools so operations receive remote CWD paths", async () => {
  const remoteCwd = "/home/kali/.pi-cyber/workspaces/20261201-acme";
  const protoCtx = {
    cwd: "/Users/local/host-dir",
    getLabel() {
      return "preserved";
    },
  };
  const wrappedCtx = withRemoteCwdContext(protoCtx, remoteCwd) as unknown as Parameters<
    ReturnType<typeof createReadToolDefinition>["execute"]
  >[4];
  assert.equal((wrappedCtx as unknown as { cwd: string }).cwd, remoteCwd);
  assert.equal((wrappedCtx as unknown as { getLabel: () => string }).getLabel(), "preserved");

  const seenReadPaths: string[] = [];
  await createReadToolDefinition(remoteCwd, {
    operations: {
      access: async (p) => {
        seenReadPaths.push(`access:${p}`);
      },
      readFile: async (p) => {
        seenReadPaths.push(`read:${p}`);
        return Buffer.from("ok");
      },
    },
  }).execute("tc-read", { path: "evidence/out.txt" }, undefined, undefined, wrappedCtx);
  assert.deepEqual(seenReadPaths, [
    `access:${remoteCwd}/evidence/out.txt`,
    `read:${remoteCwd}/evidence/out.txt`,
  ]);

  const seenWriteDirs: string[] = [];
  const seenWriteFiles: string[] = [];
  await createWriteToolDefinition(remoteCwd, {
    operations: {
      mkdir: async (d) => {
        seenWriteDirs.push(d);
      },
      writeFile: async (p) => {
        seenWriteFiles.push(p);
      },
    },
  }).execute("tc-write", { path: "notes/recon.md", content: "hi" }, undefined, undefined, wrappedCtx);
  assert.deepEqual(seenWriteDirs, [`${remoteCwd}/notes`]);
  assert.deepEqual(seenWriteFiles, [`${remoteCwd}/notes/recon.md`]);

  const seenLsPaths: string[] = [];
  await createLsToolDefinition(remoteCwd, {
    operations: {
      exists: async (p) => {
        seenLsPaths.push(p);
        return true;
      },
      stat: async () => ({ isDirectory: () => true }),
      readdir: async () => [],
    },
  }).execute("tc-ls", {}, undefined, undefined, wrappedCtx);
  assert.deepEqual(seenLsPaths, [remoteCwd]);

  const seenFindRoots: string[] = [];
  await createFindToolDefinition(remoteCwd, {
    operations: {
      exists: async () => true,
      glob: async (_pattern, cwd) => {
        seenFindRoots.push(cwd);
        return [];
      },
    },
  }).execute("tc-find", { pattern: "*.txt" }, undefined, undefined, wrappedCtx);
  assert.deepEqual(seenFindRoots, [remoteCwd]);
});

test("formatWorkspacePromptSection and formatExecutionPromptSection inject remote CWD instead of local workspace path", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-cyber-ws-remote-"));
  const wsRoot = join(root, "workspaces");
  mkdirSync(wsRoot, { recursive: true });
  const ws = createCyberWorkspace(wsRoot, "acme");

  const wsPrompt = formatWorkspacePromptSection(ws, {
    remoteCwd: "/home/kali/.pi-cyber/workspaces/acme",
    remoteHostLabel: "kali@10.0.0.5",
  });
  assert.ok(wsPrompt.includes("/home/kali/.pi-cyber/workspaces/acme"));
  assert.equal(wsPrompt.includes(ws.workspaceDir), false);

  const execPrompt = formatExecutionPromptSection(
    {
      active: "kali",
      env: { name: "kali", type: "ssh", target: "kali@10.0.0.5" },
      environments: [
        { name: "local", type: "local" },
        { name: "kali", type: "ssh", target: "kali@10.0.0.5" },
      ],
      source: "workspace",
    },
    {
      home: "/home/kali",
      cwd: "/home/kali/.pi-cyber/workspaces/acme",
      user: "kali",
      osSummary: "Linux 6.6.15 x86_64",
      shell: "/bin/bash",
      probed: true,
    },
  );
  assert.ok(execPrompt.includes("Remote CWD: /home/kali/.pi-cyber/workspaces/acme"));
  assert.ok(execPrompt.includes("Linux 6.6.15 x86_64"));
  assert.ok(execPrompt.includes("Remote Shell: /bin/bash"));
});
