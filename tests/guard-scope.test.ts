import assert from "node:assert/strict";
import { test } from "node:test";
import { detectNoisyCommandInQuietMode } from "../src/shared/pentest-guard.ts";
import {
  analyzeCommandTargets,
  checkCommandScope,
  type CyberScope,
  extractHostsFromCommand,
  formatScopePromptSection,
} from "../src/shared/scope-core.ts";
import { buildRoamWorkerPrompt, evaluatePentestWorkerBashGuard } from "../src/shared/swarm/role-core.ts";

const baseScope: CyberScope = {
  engagement: "t",
  authorization: "explicit",
  in_scope: ["10.0.0.5", "10.1.0.0/16", "app.example.com"],
  out_of_scope: ["10.1.9.0/24"],
  notes: "",
};

const blockScope: CyberScope = { ...baseScope, enforcement: "block" };
const confirmScope: CyberScope = { ...baseScope, enforcement: "confirm" };
const offScope: CyberScope = { ...baseScope, enforcement: "off" };

// Commands that name no host but may still get targets from a place the guard cannot read.
const UNVERIFIABLE: Record<string, RegExp> = {
  "nmap -iL hosts.txt": /-iL/,
  "nmap -iL /tmp/hosts -oA evidence/scan": /-iL/,
  "nmap --excludelist exclude.txt": /--excludelist/,
  "httpx --targets list.txt": /--targets/,
  // Targets added from a file count even when a host is written out.
  "nmap -sV 10.0.0.5 -iL hosts.txt": /-iL/,
  "curl -K cfg.txt https://app.example.com/": /-K/,
  "nmap $IP": /\$IP/,
  "nmap ${TARGETS}": /\$\{TARGETS\}/,
  "nmap -sV $TARGET": /\$TARGET/,
  'nmap $(cat hosts.txt)': /命令替换/,
  "nmap `cat hosts.txt`": /命令替换/,
  "python3 exploit.py": /python3/,
  "python3 -c 'import requests'": /python3/,
  "bash run.sh": /bash/,
  "curl -K cfg.txt": /-K/,
  "curl --config cfg.txt": /--config/,
  "cat hosts.txt | xargs nmap -sV": /标准输入/,
  "cat hosts.txt | xargs -I{} nmap -sV {}": /标准输入/,
  "nmap -sV -": /标准输入/,
  "./exploit -t $IP": /\$IP/,
  "find . -name '*.txt' -exec nmap $IP {} ;": /-exec/,
};

// Commands with no host that stay allowed: local tools only, or a network tool without any indirection.
const LOCAL_OR_PLAIN = [
  "ls -la",
  "echo $HOME",
  "cat hosts.txt",
  "cat evidence/hosts.txt | sort | uniq | tee evidence/all.txt",
  "echo 1700000000",
  "date -r 1700000000",
  "pip install -r requirements.txt",
  "nmap --version",
  "nmap -sV -p- --min-rate 1000 -T4",
  "sqlmap --help",
  "[ -f notes.md ] && cat notes.md",
  "FOO=bar",
];

test("integer, hex and octal IPv4 spellings are normalised to dotted quad", () => {
  assert.deepEqual(extractHostsFromCommand("nmap -sV 0xc0a80105"), ["192.168.1.5"]);
  assert.deepEqual(extractHostsFromCommand("nmap -sV 0xC0A80105"), ["192.168.1.5"]);
  assert.deepEqual(extractHostsFromCommand("nmap -sV 3232235781"), ["192.168.1.5"]);
  assert.deepEqual(extractHostsFromCommand("curl http://3232235781/"), ["192.168.1.5"]);
  assert.deepEqual(extractHostsFromCommand("nmap 0xc0.0xa8.0x1.0x5"), ["192.168.1.5"]);
  assert.deepEqual(extractHostsFromCommand("nmap 0300.0250.0001.0005"), ["192.168.1.5"]);
  assert.deepEqual(extractHostsFromCommand("nmap -sV 010.0.0.1"), ["8.0.0.1"]);
  // Plain dotted-decimal and ranges/CIDR keep working next to the new spellings.
  assert.deepEqual(extractHostsFromCommand("nmap -sV 10.0.0.5"), ["10.0.0.5"]);
  assert.deepEqual(
    extractHostsFromCommand("nmap -sV 0xc0a80105 10.1.0.0/24").sort(),
    ["10.1.0.0/24", "192.168.1.5"],
  );
  // A bare integer is only an address for a target-taking tool; sizes, timestamps and limits are not.
  assert.deepEqual(extractHostsFromCommand("echo 1700000000"), []);
  assert.deepEqual(extractHostsFromCommand("sleep 60"), []);
  assert.deepEqual(extractHostsFromCommand("nmap -p 8080 10.0.0.5"), ["10.0.0.5"]);
  assert.deepEqual(extractHostsFromCommand("date -d @1700000000"), []);
  assert.deepEqual(extractHostsFromCommand("objdump -d --start-address=0x08048000 a.out"), ["8.4.128.0"]);
});

test("enforcement=block is default-deny for commands whose targets cannot be read", () => {
  for (const [command, why] of Object.entries(UNVERIFIABLE)) {
    const analysis = analyzeCommandTargets(command);
    assert.equal(analysis.unverifiable, true, `${command} should be unverifiable`);
    assert.match(analysis.unverifiableReason ?? "", why, `${command} reason`);
    assert.match(analysis.unverifiableReason ?? "", /显式写出/, "reason tells the model to pass targets explicitly");

    const decision = checkCommandScope(blockScope, command);
    assert.equal(decision.ok, false, `${command} should be denied under block`);
    assert.equal(decision.ok === false && decision.unverifiable, true, `${command} denied as unverifiable`);

    const worker = evaluatePentestWorkerBashGuard({ command, scope: blockScope });
    assert.equal(worker.allowed, false, `${command} blocked for workers`);
    assert.match(worker.reason ?? "", /无法核验/);
  }
});

test("unverifiable commands are allowed under off and reported as unverifiable under confirm", () => {
  for (const command of Object.keys(UNVERIFIABLE)) {
    assert.equal(analyzeCommandTargets(command).unverifiable, true, command);
    assert.equal(evaluatePentestWorkerBashGuard({ command, scope: offScope }).allowed, true, `${command} under off`);
    // Workers cannot ask the user, so confirm denies for them as well; the main session asks.
    const worker = evaluatePentestWorkerBashGuard({ command, scope: confirmScope });
    assert.equal(worker.allowed, false, `${command} under confirm (worker)`);
    assert.match(worker.reason ?? "", /无法核验/);
    assert.equal(checkCommandScope(confirmScope, command).ok, false, `${command} under confirm`);
  }
});

test("commands without a host that are plainly local stay allowed under block", () => {
  for (const command of LOCAL_OR_PLAIN) {
    const analysis = analyzeCommandTargets(command);
    assert.equal(analysis.unverifiable, false, `${command} should be verifiable: ${analysis.unverifiableReason}`);
    assert.equal(checkCommandScope(blockScope, command).ok, true, `${command} under block`);
    assert.equal(evaluatePentestWorkerBashGuard({ command, scope: blockScope }).allowed, true, `${command} worker`);
  }
});

test("plain in-scope and out-of-scope commands with explicit hosts keep their behaviour", () => {
  for (const command of [
    "nmap -sV 10.0.0.5",
    "nmap -sV -p- 10.1.2.3 --script vuln",
    "curl https://app.example.com/x",
    "curl -sS -H 'X: y' https://app.example.com/x -o evidence/page.html",
    "curl -k https://app.example.com/",
    "nmap -oA evidence/scan-$(date +%F) 10.0.0.5",
    "python3 exploit.py -t 10.0.0.5",
    "sudo nmap -sV 10.0.0.5",
    "cat hosts.txt | nmap -sV 10.0.0.5",
  ]) {
    assert.equal(checkCommandScope(blockScope, command).ok, true, `${command} in scope`);
    assert.equal(evaluatePentestWorkerBashGuard({ command, scope: blockScope }).allowed, true, `${command} worker`);
  }
  for (const command of [
    "nmap -sV 10.9.9.9",
    "nmap -sV 0xc0a80105",
    "curl https://evil.example.org/",
    "nmap -sV 10.1.9.7",
    "nmap -sV 192.168.1.5 -oA evidence/scan",
  ]) {
    const decision = checkCommandScope(blockScope, command);
    assert.equal(decision.ok, false, `${command} out of scope`);
    assert.equal(decision.ok === false && decision.unverifiable, false, `${command} is an out-of-scope denial`);
    const worker = evaluatePentestWorkerBashGuard({ command, scope: blockScope });
    assert.equal(worker.allowed, false, `${command} worker`);
    assert.match(worker.reason ?? "", /越界/);
  }
});

test("out-of-scope hosts are reported before the unverifiable-target rule", () => {
  const decision = checkCommandScope(blockScope, "nmap -sV 10.9.9.9 -iL hosts.txt");
  assert.equal(decision.ok, false);
  assert.equal(decision.ok === false && decision.unverifiable, false);
  assert.deepEqual(decision.ok === false && !decision.unverifiable ? decision.offending : [], ["10.9.9.9"]);
});

test("scope prompt text documents the explicit-target rule for confirm and block", () => {
  for (const scope of [blockScope, confirmScope]) {
    const text = formatScopePromptSection(scope);
    assert.match(text, /enforcement=(block|confirm)/);
    assert.match(text, /nmap \$IP/);
    assert.match(text, /nmap -iL hosts\.txt/);
    assert.match(text, /显式写出/);
  }
  assert.doesNotMatch(formatScopePromptSection(offScope), /命令目标核验规则/);

  const workerPrompt = buildRoamWorkerPrompt({
    mode: "pentest",
    role: "recon-network",
    workspaceDir: "/tmp/ws",
    scopeText: formatScopePromptSection(blockScope),
    enforcement: "block",
  });
  assert.match(workerPrompt, /命令目标核验规则/);
  assert.match(workerPrompt, /直接拒绝/);
  const fallbackPrompt = buildRoamWorkerPrompt({
    mode: "pentest",
    role: "recon-network",
    workspaceDir: "/tmp/ws",
    enforcement: "confirm",
  });
  assert.match(fallbackPrompt, /需要用户人工确认/);
  assert.match(fallbackPrompt, /没有交互确认权/);
});

test("quiet-mode detection sees scanners behind wrappers and inside interpreter code", () => {
  const flagged: Record<string, string> = {
    "env sqlmap -u http://x": "sqlmap",
    "env -i FOO=1 sqlmap -u http://x": "sqlmap",
    "xargs -I{} nikto -h {}": "nikto",
    "cat urls.txt | xargs nuclei -u": "nuclei",
    "time ffuf -u http://x": "ffuf",
    "nice -n 10 gobuster u http://x -w w.txt": "gobuster",
    "nohup hydra -l a -p b 10.0.0.5 &": "hydra",
    "sudo -u root masscan -p1-65535 10.0.0.5": "masscan",
    "timeout 300 zmap -p 80 10.0.0.5": "zmap",
    "bash -c 'sqlmap -u http://x'": "sqlmap",
    "sh -lc 'wfuzz -u http://x -w w.txt'": "wfuzz",
    'python3 -c \'import os; os.system("sqlmap -u http://x")\'': "sqlmap",
    "node -e 'require(\"child_process\").execSync(\"nuclei -u http://x\")'": "nuclei",
    "bash -c \"bash -c 'wpscan --url http://x'\"": "wpscan",
  };
  for (const [command, bin] of Object.entries(flagged)) {
    const result = detectNoisyCommandInQuietMode(command);
    assert.equal(result.risky, true, `${command} should be noisy`);
    assert.equal(result.binary, bin, `${command} binary`);
  }

  for (const command of [
    "curl -sI https://a.com",
    "ls -la",
    "cat notes/sqlmap.md",
    "cat sqlmap.log",
    "echo done",
    "python3 -c 'import json; print(1)'",
    "python3 parse.py",
  ]) {
    assert.equal(detectNoisyCommandInQuietMode(command).risky, false, `${command} is not noisy`);
  }
});
