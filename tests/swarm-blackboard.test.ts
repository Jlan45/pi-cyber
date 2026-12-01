import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  BlackboardStore,
  createBlackboardTools,
  MAX_INLINE_PAYLOAD_BYTES,
  sanitizeWorkerId,
} from "../src/shared/swarm/blackboard.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-cyber-swarm-bb-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("BlackboardStore", () => {
  it("appends events, deduplicates identical facts, and flags conflicts on diverging values", () => {
    const ws = makeTempDir();
    const store = new BlackboardStore(ws, "run-001");

    const f1 = store.postFact({
      author: "recon-1",
      role: "recon-web",
      topic: "web",
      key: "svc:443/https",
      summary: "nginx 1.24 on example.com:443",
      data: { server: "nginx", tls: true },
      confidence: "high",
    });
    assert.equal(f1.deduplicated, false);
    assert.equal(f1.conflict, false);
    assert.equal(f1.fact.seq, 1);

    // Same key + semantically identical data (reordered object keys) => deduplicate
    const f2 = store.postFact({
      author: "recon-2",
      role: "surface-analyst",
      topic: "web",
      key: "  SVC:443/HTTPS ",
      summary: "nginx 1.24 on example.com:443",
      data: { tls: true, server: "nginx" },
    });
    assert.equal(f2.deduplicated, true);
    assert.equal(f2.conflict, false);
    assert.equal(f2.fact.confirmations, 2);
    assert.deepEqual(f2.fact.confirmedBy, ["recon-1", "recon-2"]);

    // Different conclusion on same key => conflict flagged!
    const f3 = store.postFact({
      author: "auditor-1",
      role: "evidence-auditor",
      topic: "web",
      key: "svc:443/https",
      summary: "apache 2.4 behind cloudflare",
      data: { server: "apache" },
    });
    assert.equal(f3.deduplicated, false);
    assert.equal(f3.conflict, true);
    assert.equal(f3.fact.conflictWithSeq, 1);

    const snap = store.getSnapshot();
    assert.equal(snap.conflicts.length, 1);
    assert.equal(snap.conflicts[0]!.key, "svc:443/https");
    assert.deepEqual(snap.conflicts[0]!.seqs, [1, 3]);

    const lines = readFileSync(store.eventsPath, "utf8").trim().split("\n");
    assert.equal(lines.length, 3);
  });

  it("spills oversized payloads > 2KB to workers/<id>/raw/ with inline pointer", () => {
    const ws = makeTempDir();
    const store = new BlackboardStore(ws, "run-spill");
    const bigText = "A".repeat(MAX_INLINE_PAYLOAD_BYTES + 500);

    const res = store.postFact({
      author: "Recon Worker!",
      role: "recon-network",
      topic: "network",
      key: "scan:nmap",
      summary: "full port sweep",
      data: bigText,
    });

    assert.equal(sanitizeWorkerId("Recon Worker!"), "recon-worker");
    const payload = res.fact.data as { _spilled: boolean; path: string; bytes: number };
    assert.equal(payload._spilled, true);
    assert.ok(payload.path.startsWith(".cyber/swarm/run-spill/workers/recon-worker/raw/"));
    assert.ok(existsSync(join(ws, payload.path)));
  });

  it("enforces First-Writer-Wins claim locks, TTL expiry, and auto-release on worker exit", () => {
    const ws = makeTempDir();
    const store = new BlackboardStore(ws, "run-claims");
    const t0 = new Date("2026-11-27T00:00:00.000Z");

    const c1 = store.claim({
      author: "worker-a",
      role: "vuln-verifier",
      resourceKey: "endpoint:https://a.test/login",
      ttlMs: 15_000,
      now: t0,
    });
    assert.equal(c1.acquired, true);
    assert.equal(c1.renewed, false);

    // Competing worker blocked before expiry
    const c2 = store.claim({
      author: "worker-b",
      role: "vuln-verifier",
      resourceKey: "endpoint:https://a.test/login",
      now: new Date(t0.getTime() + 5_000),
    });
    assert.equal(c2.acquired, false);
    assert.equal(c2.owner, "worker-a");

    // Same worker renews cleanly
    const cRenew = store.claim({
      author: "worker-a",
      role: "vuln-verifier",
      resourceKey: "endpoint:https://a.test/login",
      ttlMs: 20_000,
      now: new Date(t0.getTime() + 6_000),
    });
    assert.equal(cRenew.acquired, true);
    assert.equal(cRenew.renewed, true);

    // After TTL expires, worker-b can claim it
    const cExpired = store.claim({
      author: "worker-b",
      role: "vuln-verifier",
      resourceKey: "endpoint:https://a.test/login",
      ttlMs: 30_000,
      now: new Date(t0.getTime() + 27_000),
    });
    assert.equal(cExpired.acquired, true);
    assert.equal(cExpired.owner, "worker-b");

    // Worker exit releases all active claims
    const released = store.releaseAllForWorker("worker-b", "worker_completed", new Date(t0.getTime() + 28_000));
    assert.deepEqual(released, ["endpoint:https://a.test/login"]);
    assert.equal(store.getSnapshot(t0.getTime() + 28_000).activeClaims.length, 0);
  });

  it("delivers topic-filtered passive deltas with 0-token idle fast path", async () => {
    const ws = makeTempDir();
    const store = new BlackboardStore(ws, "run-delta");

    // Initially nothing
    assert.equal(store.getDeltaForWorker("w-web", "recon-web", ["web"]), null);

    // Irrelevant topic fact + self-authored directive
    store.postFact({
      author: "w-net",
      role: "recon-network",
      topic: "crypto",
      key: "algo:aes",
      summary: "AES-CBC detected",
    });
    store.postDirective({
      author: "coordinator",
      targetWorker: "w-other",
      message: "for w-other only",
    });

    // Neither matches w-web's ["web"] subscription nor targets w-web
    assert.equal(store.getDeltaForWorker("w-web", "recon-web", ["web"]), null);
    // Calling again immediately stays null
    assert.equal(store.getDeltaForWorker("w-web", "recon-web", ["web"]), null);

    // Now post a matching fact, a high-priority lead, and a broadcast directive
    store.postFact({
      author: "w-net",
      role: "recon-network",
      topic: "web",
      key: "vhost:admin.example.com",
      summary: "Found admin vhost",
    });
    store.postLead({
      author: "w-net",
      role: "recon-network",
      topic: "network",
      priority: "high",
      summary: "Open admin port 8443",
      nextAction: "Probe /actuator on 8443",
    });
    store.postDirective({
      author: "coordinator",
      message: "Prioritize auth bypass checks",
    });

    const delta = store.getDeltaForWorker("w-web", "recon-web", ["web"]);
    assert.ok(delta);
    assert.equal(delta.count, 3);
    assert.match(delta.text, /Found admin vhost/);
    assert.match(delta.text, /HIGH LEAD/);
    assert.match(delta.text, /DIRECTIVE @all/);

    // Subsequent poll returns null
    assert.equal(store.getDeltaForWorker("w-web", "recon-web", ["web"]), null);

    // Worker tools roundtrip + snapshot load
    const tools = createBlackboardTools(store, { workerId: "w-web", role: "recon-web" });
    assert.deepEqual(
      tools.map((t) => t.name),
      ["board_post", "board_claim", "board_query"],
    );

    store.saveSnapshot();
    const loaded = BlackboardStore.loadSnapshot(store.runDir);
    assert.ok(loaded);
    assert.equal(loaded.facts.length, 2);
    assert.equal(loaded.leads.length, 1);
    assert.equal(loaded.directives.length, 2);
  });
});
