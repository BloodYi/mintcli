import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { appConfigDb } from '@/modules/database/index.js';
import { hostResourcesService } from '@/modules/system/index.js';
import { AppError } from '@/shared/utils.js';

const execFileAsync = promisify(execFile);

const MONITOR_CONFIG_KEY = 'ops_monitor_config_v1';
const REMOTE_PROJECTS_KEY = 'ops_remote_projects_v1';
const PATROL_HISTORY_KEY = 'ops_monitor_history_v1';

const SAFE_UNIT_RE = /^[a-zA-Z0-9@_.:-]+$/;
const SAFE_SINCE_RE = /^[a-zA-Z0-9 :+_-]{1,40}$/;
const SAFE_SSH_HOST_RE = /^[a-zA-Z0-9._:-]+$/;
const SAFE_SSH_USER_RE = /^[a-zA-Z0-9._-]+$/;
const MAX_LOG_CHARS = 24_000;
const MAX_FILE_READ_BYTES = 256 * 1024;
const MAX_FILE_WRITE_BYTES = 2 * 1024 * 1024;
const MAX_TRANSFER_BYTES = 8 * 1024 * 1024;
const MAX_PATROL_HISTORY = 20;
const NAV_CATALOG_PATH = process.env.MINTCLI_OPS_NAV_CATALOG_PATH || '';
const PROXY_HUB_FLEET_PATH = process.env.MINTCLI_OPS_FLEET_PATH || '';
const SSH_CONFIG_FILES = (process.env.MINTCLI_SSH_CONFIG_FILES || '')
  .split(path.delimiter)
  .map((entry) => entry.trim())
  .filter(Boolean);
if (SSH_CONFIG_FILES.length === 0) {
  SSH_CONFIG_FILES.push(path.join(os.homedir(), '.ssh', 'config'));
}
const RETIRED_OR_AUX_HOSTS = new Set(
  (process.env.MINTCLI_OPS_RETIRED_HOSTS || '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean),
);
const BLOCKED_CMD_PATTERNS: RegExp[] = [
  /\brm\s+-[^\n]*r[^\n]*f[^\n]*\s+\/(?:\s|$|\*)/i,
  /\bmkfs(?:\.[a-z0-9]+)?\s+\/dev\//i,
  /\bdd\s+[^\n]*of=\/dev\/(?:sd|vd|nvme|xvd)/i,
  /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/,
];
const PROTECTED_STOP_SERVICES = new Set(['mintcli.service', 'ssh.service', 'sshd.service']);

export type ManagedSshHost = {
  alias: string;
  aliases: string[];
  label: string;
  hostName: string;
  user: string;
  port: number;
  configFile: string;
  hasProxyJump: boolean;
  authMethod: 'key' | 'password';
  passwordFile?: string;
  useSudo: boolean;
  komariName?: string;
  region?: string;
  activeFleet: boolean;
};

type LocalHostIdentity = {
  hostname: string;
  ips: string[];
  primaryIp: string;
  label: string;
  aliases: string[];
};

const PRIVATE_IPV4_RE = /^(?:10\.|127\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.|192\.168\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/;

function getLocalHostIdentity(): LocalHostIdentity {
  const hostname = os.hostname().trim() || 'localhost';
  const ips: string[] = [];
  let publicIp = '';
  const ifaces = os.networkInterfaces();
  for (const entries of Object.values(ifaces)) {
    for (const addr of entries || []) {
      if (addr.family === 'IPv4' && !addr.internal && addr.address) {
        ips.push(addr.address);
        if (!publicIp && !PRIVATE_IPV4_RE.test(addr.address)) {
          publicIp = addr.address;
        }
      }
    }
  }
  const primaryIp = publicIp || ips[0] || '127.0.0.1';
  const label = `${hostname} (本机主控 ${primaryIp})`;
  const aliases = Array.from(
    new Set([
      'local',
      'localhost',
      '127.0.0.1',
      '本机',
      '主控',
      hostname,
      ...ips,
    ]),
  );
  return { hostname, ips, primaryIp, label, aliases };
}

export type OpsMonitorConfig = {
  enabled: boolean;
  komariBaseUrl: string;
  intervalMinutes: number;
  cpuThreshold: number;
  memThreshold: number;
  diskThreshold: number;
  offlineSec: number;
  checkLocalServices: boolean;
  checkRemoteProjects: boolean;
  watchedLocalServices: string[];
  watchedDockerContainers: string[];
  notifyWebhooks: boolean;
};

export type RemoteProjectTarget = {
  id: string;
  name: string;
  vpsName: string;
  kind: 'http' | 'ssh_readonly';
  url?: string;
  expectedStatus?: number;
  sshHost?: string;
  sshPort?: number;
  sshUser?: string;
  sshKeyPath?: string;
  serviceName?: string;
  dockerContainer?: string;
  notes?: string;
  createdAt: string;
};

export type VpsNodeStatus = {
  uuid: string;
  name: string;
  region: string;
  group: string;
  os: string;
  cpuCores: number;
  memTotalGb: number;
  diskTotalGb: number;
  online: boolean;
  lastReportAgeSec: number | null;
  cpuPercent: number | null;
  memPercent: number | null;
  diskPercent: number | null;
  load1m: number | null;
  uptimeSec: number | null;
  netUpMbps: number | null;
  netDownMbps: number | null;
  totalUpGb: number | null;
  totalDownGb: number | null;
  warnings: string[];
  error?: string;
};

export type RemoteProjectCheckResult = {
  id: string;
  name: string;
  vpsName: string;
  kind: 'http' | 'ssh_readonly';
  healthy: boolean;
  latencyMs: number;
  statusCode?: number;
  summary: string;
  detail?: Record<string, unknown>;
  error?: string;
};

export type PatrolAlert = {
  key: string;
  source: 'vps' | 'local_service' | 'docker' | 'remote_project' | 'host';
  target: string;
  severity: 'warning' | 'critical';
  message: string;
};

export type PatrolSnapshot = {
  id: string;
  timestamp: string;
  vpsSummary: {
    total: number;
    online: number;
    offline: number;
    warningCount: number;
    error?: string;
  };
  localSummary: {
    hostPressure: string;
    failedServices: string[];
    unhealthyContainers: string[];
  };
  remoteSummary: {
    total: number;
    healthy: number;
    unhealthy: number;
  };
  alerts: PatrolAlert[];
};

const DEFAULT_MONITOR_CONFIG: OpsMonitorConfig = {
  enabled: true,
  komariBaseUrl: 'http://127.0.0.1:25774',
  intervalMinutes: 5,
  cpuThreshold: 88,
  memThreshold: 88,
  diskThreshold: 88,
  offlineSec: 180,
  checkLocalServices: true,
  checkRemoteProjects: true,
  watchedLocalServices: ['mintcli.service', 'nginx.service'],
  watchedDockerContainers: ['komari'],
  notifyWebhooks: true,
};

let memoryConfig: OpsMonitorConfig | null = null;
let memoryRemoteProjects: RemoteProjectTarget[] | null = null;
let memoryHistory: PatrolSnapshot[] = [];
let activeAlertsMap = new Map<string, PatrolAlert>();
let schedulerTimer: ReturnType<typeof setInterval> | null = null;
let webhookEmitter: ((eventType: string, payload: Record<string, unknown>) => void) | null = null;
let customFetchForTests: typeof fetch | null = null;
let customExecForTests: ((file: string, args: string[]) => Promise<{ stdout: string; stderr: string }>) | null = null;

function shouldUseMemoryOnly(): boolean {
  const isNodeTest =
    process.env.NODE_ENV === 'test'
    || Boolean(process.env.NODE_TEST_CONTEXT)
    || process.execArgv.includes('--test')
    || process.argv.includes('--test');
  return isNodeTest && !process.env.DATABASE_PATH;
}

function clampNum(val: unknown, fallback: number, min: number, max: number): number {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function normalizeMonitorConfig(raw: unknown): OpsMonitorConfig {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
  const komariBaseUrl = typeof input.komariBaseUrl === 'string' && input.komariBaseUrl.trim()
    ? input.komariBaseUrl.trim().replace(/\/+$/, '')
    : DEFAULT_MONITOR_CONFIG.komariBaseUrl;

  const sanitizeList = (arr: unknown, fallback: string[]) => {
    if (!Array.isArray(arr)) return [...fallback];
    return arr
      .map((s) => String(s || '').trim())
      .filter((s) => Boolean(s) && SAFE_UNIT_RE.test(s))
      .slice(0, 50);
  };

  return {
    enabled: input.enabled !== false,
    komariBaseUrl,
    intervalMinutes: clampNum(input.intervalMinutes, DEFAULT_MONITOR_CONFIG.intervalMinutes, 1, 1440),
    cpuThreshold: clampNum(input.cpuThreshold, DEFAULT_MONITOR_CONFIG.cpuThreshold, 30, 100),
    memThreshold: clampNum(input.memThreshold, DEFAULT_MONITOR_CONFIG.memThreshold, 30, 100),
    diskThreshold: clampNum(input.diskThreshold, DEFAULT_MONITOR_CONFIG.diskThreshold, 30, 100),
    offlineSec: clampNum(input.offlineSec, DEFAULT_MONITOR_CONFIG.offlineSec, 30, 3600),
    checkLocalServices: input.checkLocalServices !== false,
    checkRemoteProjects: input.checkRemoteProjects !== false,
    watchedLocalServices: sanitizeList(input.watchedLocalServices, DEFAULT_MONITOR_CONFIG.watchedLocalServices),
    watchedDockerContainers: sanitizeList(input.watchedDockerContainers, DEFAULT_MONITOR_CONFIG.watchedDockerContainers),
    notifyWebhooks: input.notifyWebhooks !== false,
  };
}

function readMonitorConfig(): OpsMonitorConfig {
  if (shouldUseMemoryOnly()) {
    return memoryConfig ? { ...memoryConfig } : { ...DEFAULT_MONITOR_CONFIG };
  }
  try {
    const raw = appConfigDb.get(MONITOR_CONFIG_KEY);
    if (!raw) return { ...DEFAULT_MONITOR_CONFIG };
    return normalizeMonitorConfig(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_MONITOR_CONFIG };
  }
}

function writeMonitorConfig(config: OpsMonitorConfig): void {
  memoryConfig = { ...config };
  if (shouldUseMemoryOnly()) return;
  appConfigDb.set(MONITOR_CONFIG_KEY, JSON.stringify(config));
}

function readRemoteProjects(): RemoteProjectTarget[] {
  if (shouldUseMemoryOnly()) {
    return memoryRemoteProjects ? [...memoryRemoteProjects] : [];
  }
  try {
    const raw = appConfigDb.get(REMOTE_PROJECTS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as RemoteProjectTarget[]) : [];
  } catch {
    return [];
  }
}

function parseSshConfigFile(filePath: string): ManagedSshHost[] {
  if (!fs.existsSync(filePath)) return [];
  const raw = fs.readFileSync(filePath, 'utf8');
  const hosts: ManagedSshHost[] = [];
  let pendingComment = '';
  let current: ManagedSshHost | null = null;

  const flush = () => {
    if (current && current.alias && current.alias !== '*') {
      current.useSudo = current.user !== 'root';
      current.activeFleet = !RETIRED_OR_AUX_HOSTS.has(current.alias.toLowerCase());
      hosts.push(current);
    }
    current = null;
  };

  for (const rawLine of raw.split('\n')) {
    const line = rawLine.trim();
    if (!line) {
      pendingComment = '';
      continue;
    }
    if (line.startsWith('#')) {
      const cleaned = line.replace(/^#+\s*/, '').replace(/^\d+(?:-[A-Za-z]+)?\.\s*/, '').trim();
      if (cleaned && !/^Managed VPS|^Last updated/i.test(cleaned)) {
        pendingComment = cleaned;
      }
      continue;
    }
    const match = /^(\S+)\s+(.+)$/.exec(line);
    if (!match) continue;
    const key = match[1].toLowerCase();
    const val = match[2].trim();

    if (key === 'host') {
      flush();
      const aliases = val.split(/\s+/).filter((a) => a && !a.includes('*') && !a.includes('?'));
      if (aliases.length === 0) continue;
      current = {
        alias: aliases[0],
        aliases,
        label: pendingComment || aliases[0],
        hostName: aliases.find((a) => /^\d+\.\d+\.\d+\.\d+$/.test(a)) || aliases[0],
        user: 'root',
        port: 22,
        configFile: filePath,
        hasProxyJump: false,
        authMethod: 'key',
        useSudo: false,
        activeFleet: true,
      };
      pendingComment = '';
      continue;
    }
    if (!current) continue;
    if (key === 'hostname') current.hostName = val;
    else if (key === 'user') current.user = val;
    else if (key === 'port') current.port = clampNum(val, 22, 1, 65535);
    else if (key === 'proxyjump' || key === 'proxycommand') current.hasProxyJump = Boolean(val);
  }
  flush();
  return hosts;
}

type FleetMetaEntry = {
  id?: string;
  name?: string;
  region?: string;
  ip?: string;
  komariName?: string;
  sshTarget?: string;
  useSudo?: boolean;
};

function readAuxiliaryFleetMeta(): {
  fleetNodes: FleetMetaEntry[];
  navMachines: Array<{ id?: string; name?: string; ip?: string; region?: string }>;
} {
  let fleetNodes: FleetMetaEntry[] = [];
  let navMachines: Array<{ id?: string; name?: string; ip?: string; region?: string }> = [];
  try {
    if (PROXY_HUB_FLEET_PATH && fs.existsSync(PROXY_HUB_FLEET_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(PROXY_HUB_FLEET_PATH, 'utf8')) as { nodes?: FleetMetaEntry[] };
      if (Array.isArray(parsed.nodes)) fleetNodes = parsed.nodes;
    }
  } catch {
    // optional metadata
  }
  try {
    if (NAV_CATALOG_PATH && fs.existsSync(NAV_CATALOG_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(NAV_CATALOG_PATH, 'utf8')) as {
        machines?: Array<{ id?: string; name?: string; ip?: string; region?: string }>;
      };
      if (Array.isArray(parsed.machines)) navMachines = parsed.machines;
    }
  } catch {
    // optional metadata
  }
  return { fleetNodes, navMachines };
}

function listAllSshHosts(): ManagedSshHost[] {
  const seen = new Set<string>();
  const merged: ManagedSshHost[] = [];
  const localIdentity = getLocalHostIdentity();
  const localIpSet = new Set(localIdentity.ips);

  for (const cfg of SSH_CONFIG_FILES) {
    for (const host of parseSshConfigFile(cfg)) {
      if (seen.has(host.alias.toLowerCase())) continue;
      if (localIpSet.has(host.hostName)) continue;
      seen.add(host.alias.toLowerCase());
      merged.push(host);
    }
  }

  // Enrich aliases, labels, komariName, region, and useSudo from optional fleet & catalog metadata
  const { fleetNodes, navMachines } = readAuxiliaryFleetMeta();
  for (const host of merged) {
    const aliasSet = new Set(host.aliases.map((a) => a.toLowerCase()));
    const fleetMatch = fleetNodes.find(
      (n) =>
        (n.sshTarget && aliasSet.has(n.sshTarget.toLowerCase()))
        || (n.ip && (n.ip === host.hostName || aliasSet.has(n.ip.toLowerCase())))
        || (n.id && aliasSet.has(n.id.toLowerCase())),
    );
    const navMatch = navMachines.find(
      (m) =>
        (m.ip && (m.ip === host.hostName || aliasSet.has(m.ip.toLowerCase())))
        || (m.id && aliasSet.has(m.id.toLowerCase())),
    );

    const extraAliases = [
      fleetMatch?.id,
      fleetMatch?.name,
      fleetMatch?.komariName,
      fleetMatch?.sshTarget,
      fleetMatch?.ip,
      navMatch?.id,
      navMatch?.name,
      navMatch?.ip,
    ].filter((s): s is string => typeof s === 'string' && Boolean(s.trim()));

    const dedupAliases = new Set(host.aliases);
    for (const a of extraAliases) dedupAliases.add(a.trim());
    host.aliases = Array.from(dedupAliases);

    if (fleetMatch?.komariName) host.komariName = fleetMatch.komariName;
    else if (navMatch?.name) host.komariName = navMatch.name;

    if (fleetMatch?.region) host.region = fleetMatch.region;
    else if (navMatch?.region) host.region = navMatch.region;

    if (fleetMatch?.name && host.label === host.alias) {
      host.label = fleetMatch.name;
    } else if (navMatch?.name && host.label === host.alias) {
      host.label = navMatch.name;
    }

    if (typeof fleetMatch?.useSudo === 'boolean') {
      host.useSudo = fleetMatch.useSudo || host.user !== 'root';
    }
  }

  return merged;
}

type ResolvedVpsTarget =
  | { isLocal: true; alias: 'local'; label: string; identity: LocalHostIdentity }
  | { isLocal: false; alias: string; label: string; host: ManagedSshHost };

function resolveVpsTarget(vpsInput?: string): ResolvedVpsTarget {
  const raw = String(vpsInput || 'local').trim();
  const q = raw.toLowerCase();
  const local = getLocalHostIdentity();
  if (!q || local.aliases.some((a) => a.toLowerCase() === q)) {
    return { isLocal: true, alias: 'local', label: local.label, identity: local };
  }
  const hosts = listAllSshHosts();
  const exact = hosts.find(
    (h) =>
      h.alias.toLowerCase() === q
      || h.aliases.some((a) => a.toLowerCase() === q)
      || h.hostName.toLowerCase() === q
      || h.label.toLowerCase() === q
      || (h.komariName && h.komariName.toLowerCase() === q),
  );
  if (exact) return { isLocal: false, alias: exact.alias, label: exact.label, host: exact };

  const partial = hosts.find(
    (h) =>
      h.label.toLowerCase().includes(q)
      || h.alias.toLowerCase().includes(q)
      || (h.komariName && h.komariName.toLowerCase().includes(q))
      || h.aliases.some((a) => a.toLowerCase().includes(q)),
  );
  if (partial) return { isLocal: false, alias: partial.alias, label: partial.label, host: partial };

  throw new AppError(
    `未找到匹配的 VPS 目标 "${raw}"。可先调用 mintcli_vps_ssh_hosts 查看所有可直控的 VPS 别名。`,
    { code: 'VPS_SSH_HOST_NOT_FOUND', statusCode: 404 },
  );
}

const PTY_SSH_PYTHON_SCRIPT = `
import base64, json, os, pathlib, pty, select, signal, sys, time

cfg = json.loads(os.environ["MINTCLI_PTY_SSH_CFG"])
pw = pathlib.Path(cfg["passwordFile"]).read_text("utf-8").strip()
b64_cmd = cfg["b64Cmd"]
timeout = float(cfg.get("timeoutSec", 30))
use_sudo = bool(cfg.get("useSudo", False))
begin_tag = "__MINTCLI_PTY_BEGIN__"
end_tag = "__MINTCLI_PTY_END__"
runner = "sudo -n bash -s" if use_sudo else "bash -s"
remote_cmd = (
    f"printf '{begin_tag}'; "
    f"printf '%s' '{b64_cmd}' | base64 -d | {runner} 2>&1; "
    f"__rc=$?; printf '{end_tag}%d{end_tag}' \\"$__rc\\""
)
cmd = [
    "ssh", "-F", "/dev/null",
    "-o", "StrictHostKeyChecking=accept-new",
    f"-o", f"UserKnownHostsFile={os.path.expanduser('~/.ssh/known_hosts')}",
    "-o", "ConnectTimeout=10",
    "-o", "ServerAliveInterval=5",
    "-o", "ServerAliveCountMax=3",
    "-o", "PubkeyAuthentication=no",
    "-p", str(cfg["port"]),
    f'{cfg["user"]}@{cfg["hostName"]}',
    remote_cmd,
]
pid, fd = pty.fork()
if pid == 0:
    os.execvp(cmd[0], cmd)
out = b""
sent_pw = False
timed_out = False
deadline = time.time() + timeout
try:
    while time.time() < deadline:
        r, _, _ = select.select([fd], [], [], 0.15)
        if fd in r:
            try:
                chunk = os.read(fd, 16384)
                if not chunk:
                    break
                out += chunk
                if not sent_pw and b"password:" in out.lower():
                    os.write(fd, (pw + "\\n").encode())
                    sent_pw = True
            except OSError:
                break
        wp, _ = os.waitpid(pid, os.WNOHANG)
        if wp == pid:
            break
    else:
        timed_out = True
        try:
            os.kill(pid, signal.SIGKILL)
        except OSError:
            pass
        try:
            os.waitpid(pid, 0)
        except OSError:
            pass
    while True:
        r, _, _ = select.select([fd], [], [], 0.1)
        if not r:
            break
        try:
            chunk = os.read(fd, 16384)
            if not chunk:
                break
            out += chunk
        except OSError:
            break
finally:
    try:
        os.close(fd)
    except OSError:
        pass

text = out.decode("utf-8", errors="replace").replace("\\r\\n", "\\n")
bi = text.find(begin_tag)
ei = text.rfind(end_tag)
if bi != -1 and ei != -1:
    pre = text[:ei]
    rc_idx = pre.rfind(end_tag)
    if rc_idx != -1:
        body = pre[bi + len(begin_tag):rc_idx]
        rc_str = pre[rc_idx + len(end_tag):].strip()
        try:
            rc = int(rc_str)
        except ValueError:
            rc = 1
        print(json.dumps({"stdout": body, "stderr": "", "exitCode": rc, "timedOut": timed_out}))
        sys.exit(0)

err_text = text.strip()[-800:] if text.strip() else "SSH PTY execution failed"
print(json.dumps({"stdout": "", "stderr": err_text, "exitCode": 124 if timed_out else 255, "timedOut": timed_out}))
`.trim();

async function runPasswordSshCmd(
  host: ManagedSshHost,
  command: string,
  timeoutMs: number,
  useSudo = false,
): Promise<{ stdout: string; stderr: string; exitCode: number; timedOut: boolean }> {
  if (!host.passwordFile || !fs.existsSync(host.passwordFile)) {
    throw new AppError(`主机 ${host.alias} 缺少 SSH 凭据文件。`, { code: 'SSH_CREDENTIAL_MISSING', statusCode: 500 });
  }
  const cfg = JSON.stringify({
    hostName: host.hostName,
    port: host.port,
    user: host.user,
    passwordFile: host.passwordFile,
    b64Cmd: Buffer.from(command, 'utf8').toString('base64'),
    timeoutSec: Math.max(5, Math.ceil(timeoutMs / 1000)),
    useSudo,
  });
  const { stdout } = await execFileAsync('python3', ['-c', PTY_SSH_PYTHON_SCRIPT], {
    timeout: timeoutMs + 5_000,
    maxBuffer: 16 * 1024 * 1024,
    encoding: 'utf8',
    env: { ...process.env, MINTCLI_PTY_SSH_CFG: cfg },
  });
  const parsed = JSON.parse(stdout.trim()) as {
    stdout?: string;
    stderr?: string;
    exitCode?: number;
    timedOut?: boolean;
  };
  return {
    stdout: String(parsed.stdout || ''),
    stderr: String(parsed.stderr || ''),
    exitCode: typeof parsed.exitCode === 'number' ? parsed.exitCode : 1,
    timedOut: Boolean(parsed.timedOut),
  };
}

async function execOnResolvedTarget(
  resolved: ResolvedVpsTarget,
  command: string,
  options?: { timeoutMs?: number; useSudo?: boolean; rawDirect?: boolean },
): Promise<{ stdout: string; stderr: string; exitCode: number; timedOut: boolean }> {
  const timeoutMs = options?.timeoutMs ?? 30_000;
  const useSudo = Boolean(options?.useSudo);

  if (resolved.isLocal) {
    try {
      const res = await runCmd('/bin/bash', ['-lc', command], timeoutMs);
      return { stdout: res.stdout, stderr: res.stderr, exitCode: 0, timedOut: false };
    } catch (err) {
      const e = err as { code?: number | string; stdout?: string; stderr?: string; message?: string; killed?: boolean };
      return {
        stdout: String(e.stdout || ''),
        stderr: String(e.stderr || e.message || 'Command failed'),
        exitCode: typeof e.code === 'number' ? e.code : 1,
        timedOut: Boolean(e.killed),
      };
    }
  }

  const { host } = resolved;
  const effectiveSudo = useSudo && host.user !== 'root';

  if (host.authMethod === 'password' && !customExecForTests) {
    return runPasswordSshCmd(host, command, timeoutMs, effectiveSudo);
  }

  const remoteCommand = options?.rawDirect && !effectiveSudo
    ? command
    : `printf '%s' '${Buffer.from(command, 'utf8').toString('base64')}' | base64 -d | ${effectiveSudo ? 'sudo -n bash -s' : 'bash -s'}`;

  try {
    const res = await runCmd(
      'ssh',
      [
        '-F', host.configFile,
        '-o', 'BatchMode=yes',
        '-o', 'ConnectTimeout=10',
        '-o', 'StrictHostKeyChecking=accept-new',
        host.alias,
        remoteCommand,
      ],
      timeoutMs,
    );
    return { stdout: res.stdout, stderr: res.stderr, exitCode: 0, timedOut: false };
  } catch (err) {
    const e = err as { code?: number | string; stdout?: string; stderr?: string; message?: string; killed?: boolean };
    return {
      stdout: String(e.stdout || ''),
      stderr: String(e.stderr || e.message || 'SSH command failed'),
      exitCode: typeof e.code === 'number' ? e.code : 1,
      timedOut: Boolean(e.killed),
    };
  }
}

function validateFilePath(rawPath: string, label = '文件路径'): string {
  const trimmed = String(rawPath || '').trim();
  if (!trimmed || !trimmed.startsWith('/') || trimmed.includes('\0') || trimmed.length > 600) {
    throw new AppError(`无效的${label} "${rawPath}"（必须为绝对路径）。`, {
      code: 'INVALID_FILE_PATH',
      statusCode: 400,
    });
  }
  return trimmed;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function assertWritePermissionAllowed(permissionCeiling?: string, actionLabel = '远程控制操作'): void {
  if (permissionCeiling === 'plan') {
    throw new AppError(
      `当前权限上限为 plan（仅只读规划模式），已阻止执行${actionLabel}。请在 mintcli 的 ChatGPT Dots 设置中将权限上限调整为 default 或更高。`,
      { code: 'PERMISSION_CEILING_BLOCKED', statusCode: 403 },
    );
  }
}

function writeRemoteProjects(items: RemoteProjectTarget[]): void {
  memoryRemoteProjects = [...items];
  if (shouldUseMemoryOnly()) return;
  appConfigDb.set(REMOTE_PROJECTS_KEY, JSON.stringify(items));
}

function readPatrolHistory(): PatrolSnapshot[] {
  if (shouldUseMemoryOnly()) {
    return [...memoryHistory];
  }
  try {
    const raw = appConfigDb.get(PATROL_HISTORY_KEY);
    if (!raw) return [...memoryHistory];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as PatrolSnapshot[]) : [];
  } catch {
    return [...memoryHistory];
  }
}

function writePatrolHistory(history: PatrolSnapshot[]): void {
  const trimmed = history.slice(-MAX_PATROL_HISTORY);
  memoryHistory = trimmed;
  if (shouldUseMemoryOnly()) return;
  appConfigDb.set(PATROL_HISTORY_KEY, JSON.stringify(trimmed));
}

export function redactSecrets(text: string): string {
  return text
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]')
    .replace(/\b(sk-[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,}|gh[pousr]_[A-Za-z0-9]{16,}|mcpo[ar]_[A-Za-z0-9_-]{12,}|ck_[A-Za-z0-9_-]{12,})\b/g, '[REDACTED]')
    .replace(/((?:api[_-]?key|token|secret|password)\s*[:=]\s*["']?)[^\s"',;]{8,}/gi, '$1[REDACTED]');
}

function parseKomariTimestamp(value: unknown): number {
  if (typeof value !== 'string' || !value.trim()) return 0;
  const normalized = value.trim().replace(/(\.\d{3})\d+/, '$1');
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : 0;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function toGb(bytes: unknown): number {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return round1(n / (1024 ** 3));
}

function toMbps(bytesPerSec: unknown): number {
  const n = Number(bytesPerSec);
  if (!Number.isFinite(n) || n < 0) return 0;
  return round1((n * 8) / 1_000_000);
}

async function runCmd(file: string, args: string[], timeoutMs = 10_000): Promise<{ stdout: string; stderr: string }> {
  if (customExecForTests) {
    return customExecForTests(file, args);
  }
  const { stdout, stderr } = await execFileAsync(file, args, {
    timeout: timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
    encoding: 'utf8',
  });
  return { stdout: stdout || '', stderr: stderr || '' };
}

async function fetchKomariJson<T>(url: string): Promise<T> {
  const fetchFn = customFetchForTests ?? fetch;
  const resp = await fetchFn(url, {
    method: 'GET',
    headers: { Accept: 'application/json', 'User-Agent': 'mintcli-ops-monitor/1.0' },
    signal: AbortSignal.timeout(8000),
  });
  if (!resp.ok) {
    throw new Error(`Komari HTTP ${resp.status}`);
  }
  const json = (await resp.json()) as { status?: string; data?: T; message?: string };
  if (json.status && json.status !== 'success') {
    throw new Error(json.message || 'Komari API returned non-success status');
  }
  return (json.data ?? (json as unknown as T));
}

async function mapWithConcurrency<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await fn(items[idx]);
    }
  });
  await Promise.all(workers);
  return results;
}

type RawKomariNode = Record<string, unknown>;
type RawKomariReport = Record<string, unknown>;

function buildNodeStatus(
  node: RawKomariNode,
  reports: RawKomariReport[] | null,
  config: OpsMonitorConfig,
  nowMs: number,
  error?: string,
): VpsNodeStatus {
  const uuid = String(node.uuid || '');
  const name = String(node.name || uuid);
  const base: VpsNodeStatus = {
    uuid,
    name,
    region: String(node.region || ''),
    group: String(node.group || ''),
    os: String(node.os || ''),
    cpuCores: Number(node.cpu_cores || 0),
    memTotalGb: toGb(node.mem_total),
    diskTotalGb: toGb(node.disk_total),
    online: false,
    lastReportAgeSec: null,
    cpuPercent: null,
    memPercent: null,
    diskPercent: null,
    load1m: null,
    uptimeSec: null,
    netUpMbps: null,
    netDownMbps: null,
    totalUpGb: null,
    totalDownGb: null,
    warnings: [],
    ...(error ? { error } : {}),
  };

  if (error) {
    base.warnings.push(`数据获取失败: ${error}`);
    return base;
  }
  if (!reports || reports.length === 0) {
    base.warnings.push('离线（无近期上报）');
    return base;
  }

  let latest = reports[0];
  let latestMs = parseKomariTimestamp(latest.updated_at);
  for (const r of reports) {
    const t = parseKomariTimestamp(r.updated_at);
    if (t > latestMs) {
      latest = r;
      latestMs = t;
    }
  }
  const ageSec = latestMs > 0 ? Math.max(0, Math.round((nowMs - latestMs) / 1000)) : null;
  base.lastReportAgeSec = ageSec;
  base.online = ageSec !== null && ageSec <= config.offlineSec;

  if (!base.online) {
    base.warnings.push(`上报超时 (${ageSec ?? '?'}s)`);
    return base;
  }

  const fresh = reports.filter((r) => {
    const t = parseKomariTimestamp(r.updated_at);
    return t > 0 && nowMs - t <= config.offlineSec * 1000;
  });
  const cpuSamples = (fresh.length > 0 ? fresh : [latest])
    .map((r) => Number((r.cpu as Record<string, unknown> | undefined)?.usage))
    .filter((v) => Number.isFinite(v));
  const cpuPercent = cpuSamples.length > 0
    ? round1(cpuSamples.reduce((a, b) => a + b, 0) / cpuSamples.length)
    : null;

  const ram = latest.ram as Record<string, unknown> | undefined;
  const ramTotal = Number(ram?.total || 0);
  const memPercent = ramTotal > 0 ? round1((Number(ram?.used || 0) * 100) / ramTotal) : null;

  const disk = latest.disk as Record<string, unknown> | undefined;
  const diskTotal = Number(disk?.total || 0);
  const diskPercent = diskTotal > 0 ? round1((Number(disk?.used || 0) * 100) / diskTotal) : null;

  const load = latest.load as Record<string, unknown> | undefined;
  const net = latest.network as Record<string, unknown> | undefined;

  base.cpuPercent = cpuPercent;
  base.memPercent = memPercent;
  base.diskPercent = diskPercent;
  base.load1m = load?.load1 !== undefined ? round1(Number(load.load1)) : null;
  base.uptimeSec = latest.uptime !== undefined ? Math.round(Number(latest.uptime)) : null;
  base.netUpMbps = net?.up !== undefined ? toMbps(net.up) : null;
  base.netDownMbps = net?.down !== undefined ? toMbps(net.down) : null;
  base.totalUpGb = net?.totalUp !== undefined ? toGb(net.totalUp) : null;
  base.totalDownGb = net?.totalDown !== undefined ? toGb(net.totalDown) : null;

  if (cpuPercent !== null && cpuPercent >= config.cpuThreshold) {
    base.warnings.push(`CPU 偏高 (${cpuPercent}%)`);
  }
  if (memPercent !== null && memPercent >= config.memThreshold) {
    base.warnings.push(`内存偏高 (${memPercent}%)`);
  }
  if (diskPercent !== null && diskPercent >= config.diskThreshold) {
    base.warnings.push(`磁盘紧张 (${diskPercent}%)`);
  }
  return base;
}

function validateSafeIdentifier(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 140 || !SAFE_UNIT_RE.test(trimmed)) {
    throw new AppError(`无效的${label}名称 "${value}"。`, { code: 'INVALID_IDENTIFIER', statusCode: 400 });
  }
  return trimmed;
}

function buildSshBaseArgs(target: RemoteProjectTarget): string[] {
  if (!target.sshHost || !SAFE_SSH_HOST_RE.test(target.sshHost)) {
    throw new AppError('远端目标缺少有效的 sshHost。', { code: 'INVALID_SSH_TARGET', statusCode: 400 });
  }
  const args = [
    '-o', 'BatchMode=yes',
    '-o', 'ConnectTimeout=8',
    '-o', 'StrictHostKeyChecking=accept-new',
  ];
  if (target.sshPort && Number.isInteger(target.sshPort) && target.sshPort > 0 && target.sshPort <= 65535) {
    args.push('-p', String(target.sshPort));
  }
  if (target.sshKeyPath) {
    const keyPath = target.sshKeyPath.trim();
    if (!keyPath.startsWith('/') || !fs.existsSync(keyPath)) {
      throw new AppError(`SSH 密钥文件不存在: ${keyPath}`, { code: 'INVALID_SSH_KEY', statusCode: 400 });
    }
    args.push('-i', keyPath, '-o', 'IdentitiesOnly=yes');
  }
  const dest = target.sshUser && SAFE_SSH_USER_RE.test(target.sshUser)
    ? `${target.sshUser}@${target.sshHost}`
    : target.sshHost;
  args.push(dest);
  return args;
}

export const opsMonitorService = {
  getConfig(): OpsMonitorConfig {
    return readMonitorConfig();
  },

  configureMonitor(patch: Record<string, unknown>): OpsMonitorConfig {
    const current = readMonitorConfig();
    const next = normalizeMonitorConfig({ ...current, ...patch });
    if (next.komariBaseUrl) {
      let parsed: URL;
      try {
        parsed = new URL(next.komariBaseUrl);
      } catch {
        throw new AppError('komariBaseUrl 必须是合法的 http/https 地址。', { code: 'INVALID_URL', statusCode: 400 });
      }
      if (!['http:', 'https:'].includes(parsed.protocol)) {
        throw new AppError('komariBaseUrl 必须使用 http 或 https。', { code: 'INVALID_URL', statusCode: 400 });
      }
    }
    writeMonitorConfig(next);
    if (webhookEmitter) {
      this.startScheduler(webhookEmitter);
    }
    return next;
  },

  /** 1) Komari All-VPS Overview */
  async getVpsOverview(params?: { query?: string; onlyIssues?: boolean }) {
    const config = readMonitorConfig();
    const nowMs = Date.now();
    const allNodes = await fetchKomariJson<RawKomariNode[]>(`${config.komariBaseUrl}/api/nodes`);
    const q = (params?.query || '').trim().toLowerCase();
    const matchedNodes = q
      ? allNodes.filter((n) =>
          String(n.name || '').toLowerCase().includes(q)
          || String(n.region || '').toLowerCase().includes(q)
          || String(n.group || '').toLowerCase().includes(q)
          || String(n.uuid || '').toLowerCase().includes(q))
      : allNodes;

    const statuses = await mapWithConcurrency(matchedNodes, 6, async (node) => {
      const uuid = String(node.uuid || '');
      try {
        const reports = await fetchKomariJson<RawKomariReport[]>(`${config.komariBaseUrl}/api/recent/${encodeURIComponent(uuid)}`);
        return buildNodeStatus(node, Array.isArray(reports) ? reports : [], config, nowMs);
      } catch (err) {
        return buildNodeStatus(node, null, config, nowMs, err instanceof Error ? err.message : String(err));
      }
    });

    const onlineCount = statuses.filter((s) => s.online).length;
    const offlineCount = statuses.filter((s) => !s.online).length;
    const warningCount = statuses.filter((s) => s.warnings.length > 0).length;
    const filtered = params?.onlyIssues ? statuses.filter((s) => !s.online || s.warnings.length > 0) : statuses;

    return {
      source: config.komariBaseUrl,
      checkedAt: new Date(nowMs).toISOString(),
      totalNodes: statuses.length,
      onlineCount,
      offlineCount,
      warningCount,
      thresholds: {
        cpuPercent: config.cpuThreshold,
        memPercent: config.memThreshold,
        diskPercent: config.diskThreshold,
        offlineSec: config.offlineSec,
      },
      nodes: filtered,
    };
  },

  /** 1b) Komari Single VPS Detail */
  async getVpsDetail(nodeQuery: string) {
    const q = String(nodeQuery || '').trim().toLowerCase();
    if (!q) {
      throw new AppError('请提供 VPS 节点名称或 UUID。', { code: 'INVALID_NODE_QUERY', statusCode: 400 });
    }
    const config = readMonitorConfig();
    const nowMs = Date.now();
    const allNodes = await fetchKomariJson<RawKomariNode[]>(`${config.komariBaseUrl}/api/nodes`);
    const found =
      allNodes.find((n) => String(n.uuid || '').toLowerCase() === q)
      || allNodes.find((n) => String(n.name || '').toLowerCase() === q)
      || allNodes.find((n) => String(n.name || '').toLowerCase().includes(q));
    if (!found) {
      throw new AppError(`未在 Komari 中找到匹配的 VPS 节点 "${nodeQuery}"。`, {
        code: 'VPS_NOT_FOUND',
        statusCode: 404,
      });
    }

    const uuid = String(found.uuid || '');
    const reports = await fetchKomariJson<RawKomariReport[]>(`${config.komariBaseUrl}/api/recent/${encodeURIComponent(uuid)}`);
    const list = Array.isArray(reports) ? reports : [];
    const status = buildNodeStatus(found, list, config, nowMs);

    const recentPoints = list
      .slice(-12)
      .map((r) => {
        const ram = r.ram as Record<string, unknown> | undefined;
        const disk = r.disk as Record<string, unknown> | undefined;
        const net = r.network as Record<string, unknown> | undefined;
        const ramTotal = Number(ram?.total || 0);
        const diskTotal = Number(disk?.total || 0);
        return {
          updatedAt: String(r.updated_at || ''),
          cpuPercent: round1(Number((r.cpu as Record<string, unknown> | undefined)?.usage || 0)),
          memPercent: ramTotal > 0 ? round1((Number(ram?.used || 0) * 100) / ramTotal) : null,
          diskPercent: diskTotal > 0 ? round1((Number(disk?.used || 0) * 100) / diskTotal) : null,
          netUpMbps: net?.up !== undefined ? toMbps(net.up) : null,
          netDownMbps: net?.down !== undefined ? toMbps(net.down) : null,
        };
      });

    return {
      ...status,
      hardware: {
        cpuName: String(found.cpu_name || ''),
        arch: String(found.arch || ''),
        virtualization: String(found.virtualization || ''),
        kernelVersion: String(found.kernel_version || ''),
        swapTotalGb: toGb(found.swap_total),
        price: found.price ?? null,
        billingCycle: found.billing_cycle ?? null,
        expiredAt: found.expired_at ?? null,
      },
      recentSampleCount: list.length,
      recentPoints,
    };
  },

  /** 2a) Local Host Resources */
  getHostResources() {
    return hostResourcesService.getSnapshot();
  },

  /** 2b) Local Systemd Services + Docker Containers + Listening Ports */
  async getLocalServices(params?: { filter?: string; includeDocker?: boolean; includePorts?: boolean }) {
    const filter = (params?.filter || '').trim().toLowerCase();
    const includeDocker = params?.includeDocker !== false;
    const includePorts = params?.includePorts !== false;

    const services: Array<{ unit: string; active: string; sub: string; description: string }> = [];
    const failedServices: Array<{ unit: string; active: string; sub: string; description: string }> = [];
    try {
      const { stdout } = await runCmd('systemctl', [
        'list-units',
        '--type=service',
        '--all',
        '--no-pager',
        '--plain',
        '--no-legend',
      ]);
      for (const line of stdout.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const m = /^(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s*(.*)$/.exec(trimmed);
        if (!m) continue;
        const [, unit, load, active, sub, description] = m;
        if (load === 'not-found') continue;
        const item = { unit, active, sub, description: description.trim() };
        if (active === 'failed' || sub === 'failed') {
          failedServices.push(item);
        }
        if (filter) {
          if (unit.toLowerCase().includes(filter) || description.toLowerCase().includes(filter)) {
            services.push(item);
          }
        } else if (active === 'active' && sub === 'running') {
          services.push(item);
        }
      }
    } catch {
      // systemd unavailable in non-systemd containers
    }

    const containers: Array<{ name: string; image: string; state: string; status: string; ports: string }> = [];
    if (includeDocker) {
      try {
        const { stdout } = await runCmd('docker', ['ps', '-a', '--format', '{{json .}}']);
        for (const line of stdout.split('\n')) {
          if (!line.trim()) continue;
          try {
            const row = JSON.parse(line) as Record<string, unknown>;
            const item = {
              name: String(row.Names || ''),
              image: String(row.Image || ''),
              state: String(row.State || ''),
              status: String(row.Status || ''),
              ports: String(row.Ports || ''),
            };
            if (!filter || item.name.toLowerCase().includes(filter) || item.image.toLowerCase().includes(filter)) {
              containers.push(item);
            }
          } catch {
            continue;
          }
        }
      } catch {
        // docker unavailable
      }
    }

    const listeningPorts: Array<{ address: string; port: number; process: string }> = [];
    if (includePorts) {
      try {
        const { stdout } = await runCmd('ss', ['-tlnpH']);
        const seen = new Set<string>();
        for (const line of stdout.split('\n')) {
          if (!line.trim()) continue;
          const cols = line.trim().split(/\s+/);
          const localAddr = cols[3] || '';
          const portMatch = /:(\d+)$/.exec(localAddr);
          if (!portMatch) continue;
          const port = Number(portMatch[1]);
          const procMatch = /users:\(\("([^"]+)"/.exec(line);
          const proc = procMatch?.[1] || '';
          const key = `${localAddr}|${proc}`;
          if (seen.has(key)) continue;
          seen.add(key);
          if (!filter || proc.toLowerCase().includes(filter) || String(port).includes(filter)) {
            listeningPorts.push({ address: localAddr, port, process: proc });
          }
        }
      } catch {
        // ss unavailable
      }
    }

    return {
      checkedAt: new Date().toISOString(),
      failedServices,
      runningServices: services.slice(0, 80),
      dockerContainers: containers.slice(0, 80),
      listeningPorts: listeningPorts.sort((a, b) => a.port - b.port).slice(0, 80),
    };
  },

  /** 2c) Read-only Local Service / Docker Container Logs */
  async getServiceLogs(params: {
    target: string;
    source?: 'auto' | 'systemd' | 'docker';
    lines?: number;
    since?: string;
    grep?: string;
  }) {
    const target = validateSafeIdentifier(String(params.target || ''), '服务或容器');
    const lines = clampNum(params.lines, 60, 1, 300);
    const grep = (params.grep || '').trim().toLowerCase();
    const since = typeof params.since === 'string' && params.since.trim() ? params.since.trim() : '';
    if (since && !SAFE_SINCE_RE.test(since)) {
      throw new AppError('无效的 since 时间参数。', { code: 'INVALID_SINCE', statusCode: 400 });
    }

    let source: 'systemd' | 'docker' = params.source === 'docker' ? 'docker' : 'systemd';
    if (!params.source || params.source === 'auto') {
      if (target.endsWith('.service')) {
        source = 'systemd';
      } else {
        try {
          const { stdout } = await runCmd('docker', ['ps', '-a', '--format', '{{.Names}}']);
          const names = stdout.split('\n').map((s) => s.trim()).filter(Boolean);
          source = names.includes(target) ? 'docker' : 'systemd';
        } catch {
          source = 'systemd';
        }
      }
    }

    let rawOutput = '';
    if (source === 'docker') {
      const args = ['logs', '--tail', String(lines), '--timestamps'];
      if (since) args.push('--since', since);
      args.push(target);
      const res = await runCmd('docker', args, 12_000);
      rawOutput = [res.stdout, res.stderr].filter(Boolean).join('\n');
    } else {
      const unit = target.endsWith('.service') ? target : `${target}.service`;
      const args = ['-u', unit, '-n', String(lines), '--no-pager', '--output=short-iso'];
      if (since) args.push('--since', since);
      const res = await runCmd('journalctl', args, 12_000);
      rawOutput = res.stdout || res.stderr;
    }

    let filteredLines = rawOutput.split('\n');
    if (grep) {
      filteredLines = filteredLines.filter((line) => line.toLowerCase().includes(grep));
    }
    const redacted = redactSecrets(filteredLines.join('\n').trim());
    const truncated = redacted.length > MAX_LOG_CHARS;
    const logs = truncated ? `${redacted.slice(-MAX_LOG_CHARS)}\n… [older lines truncated]` : redacted;

    return {
      target,
      source,
      lineCount: filteredLines.filter(Boolean).length,
      truncated,
      logs: logs || '（暂无匹配日志）',
    };
  },

  /** 3a) Remote VPS Projects Registry + Live Checks */
  async checkRemoteProject(target: RemoteProjectTarget): Promise<RemoteProjectCheckResult> {
    const start = Date.now();
    if (target.kind === 'http') {
      if (!target.url) {
        return {
          id: target.id,
          name: target.name,
          vpsName: target.vpsName,
          kind: 'http',
          healthy: false,
          latencyMs: 0,
          summary: '缺少检查 URL',
          error: 'URL not configured',
        };
      }
      try {
        const fetchFn = customFetchForTests ?? fetch;
        const resp = await fetchFn(target.url, {
          method: 'GET',
          headers: { 'User-Agent': 'mintcli-ops-monitor/1.0' },
          signal: AbortSignal.timeout(8000),
        });
        const latencyMs = Date.now() - start;
        const expected = target.expectedStatus;
        const healthy = expected
          ? resp.status === expected
          : (resp.status >= 200 && resp.status < 400) || resp.status === 401;
        const bodyText = redactSecrets((await resp.text().catch(() => '')).slice(0, 400));
        const statusNote = resp.status === 401 && !expected
          ? `HTTP 401 (已开启认证 · 在线 · ${latencyMs}ms)`
          : healthy
            ? `HTTP ${resp.status} (${latencyMs}ms)`
            : `异常 HTTP ${resp.status} (${latencyMs}ms)`;
        return {
          id: target.id,
          name: target.name,
          vpsName: target.vpsName,
          kind: 'http',
          healthy,
          latencyMs,
          statusCode: resp.status,
          summary: statusNote,
          detail: bodyText ? { snippet: bodyText } : undefined,
        };
      } catch (err) {
        return {
          id: target.id,
          name: target.name,
          vpsName: target.vpsName,
          kind: 'http',
          healthy: false,
          latencyMs: Date.now() - start,
          summary: '连接失败或超时',
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }

    // Restricted read-only SSH probe (strictly fixed command, no arbitrary user shell)
    try {
      const sshArgs = buildSshBaseArgs(target);
      const unitCheck = target.serviceName
        ? ` && echo "SERVICE=$(systemctl is-active ${validateSafeIdentifier(target.serviceName, '远端服务')} 2>/dev/null || echo inactive)"`
        : '';
      const dockerCheck = target.dockerContainer
        ? ` && echo "DOCKER=$(docker inspect -f '{{.State.Status}}' ${validateSafeIdentifier(target.dockerContainer, '远端容器')} 2>/dev/null || echo missing)"`
        : '';
      const fixedProbe = `echo "UPTIME=$(uptime -p 2>/dev/null || uptime)" && echo "DISK=$(df -h / | awk 'NR==2{print $5}')"${unitCheck}${dockerCheck}`;
      const { stdout } = await runCmd('ssh', [...sshArgs, fixedProbe], 12_000);
      const latencyMs = Date.now() - start;
      const parsed: Record<string, string> = {};
      for (const line of stdout.split('\n')) {
        const idx = line.indexOf('=');
        if (idx > 0) {
          parsed[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
        }
      }
      const serviceOk = !target.serviceName || parsed.SERVICE === 'active';
      const dockerOk = !target.dockerContainer || parsed.DOCKER === 'running';
      const healthy = serviceOk && dockerOk;
      return {
        id: target.id,
        name: target.name,
        vpsName: target.vpsName,
        kind: 'ssh_readonly',
        healthy,
        latencyMs,
        summary: healthy
          ? `正常 (${parsed.DISK ? `磁盘 ${parsed.DISK}` : '已连通'}${parsed.SERVICE ? ` · 服务 ${parsed.SERVICE}` : ''}${parsed.DOCKER ? ` · 容器 ${parsed.DOCKER}` : ''})`
          : `异常 (${parsed.SERVICE ? `服务 ${parsed.SERVICE}` : ''}${parsed.DOCKER ? ` 容器 ${parsed.DOCKER}` : ''})`.trim(),
        detail: parsed,
      };
    } catch (err) {
      return {
        id: target.id,
        name: target.name,
        vpsName: target.vpsName,
        kind: 'ssh_readonly',
        healthy: false,
        latencyMs: Date.now() - start,
        summary: 'SSH 只读巡检失败',
        error: redactSecrets(err instanceof Error ? err.message : String(err)),
      };
    }
  },

  syncProjectsFromNavCatalog(catalogPath = NAV_CATALOG_PATH) {
    if (!catalogPath || !fs.existsSync(catalogPath)) {
      throw new AppError(`未找到导航站目录文件: ${catalogPath || '(未配置 MINTCLI_OPS_NAV_CATALOG_PATH)'}`, { code: 'NAV_CATALOG_NOT_FOUND', statusCode: 404 });
    }
    const raw = JSON.parse(fs.readFileSync(catalogPath, 'utf8')) as {
      machines?: Array<{ id?: string; name?: string }>;
      projects?: Array<{ id?: string; name?: string; url?: string; machineId?: string; description?: string; category?: string }>;
    };
    const machineMap = new Map<string, string>();
    for (const m of raw.machines || []) {
      if (m.id && m.name) machineMap.set(m.id, m.name);
    }

    const existing = readRemoteProjects();
    const byUrl = new Map(existing.filter((t) => t.url).map((t) => [t.url!.replace(/\/+$/, ''), t]));
    const byId = new Map(existing.map((t) => [t.id, t]));

    const incoming: Array<{ id: string; name: string; vpsName: string; url: string; notes?: string }> = (raw.projects || [])
      .filter((p) => p.url && /^https?:\/\//i.test(p.url))
      .map((p) => ({
        id: `nav-${String(p.id || randomUUID()).trim()}`,
        name: String(p.name || p.id || p.url).trim(),
        vpsName: machineMap.get(String(p.machineId || '')) || String(p.machineId || '未分组 VPS'),
        url: String(p.url!).trim(),
        notes: [p.category ? `分类: ${p.category}` : '', p.description || ''].filter(Boolean).join(' · ').slice(0, 300),
      }));

    let added = 0;
    let updated = 0;
    const nowIso = new Date().toISOString();
    for (const item of incoming) {
      const normUrl = item.url.replace(/\/+$/, '');
      const found = byId.get(item.id) || byUrl.get(normUrl);
      if (found) {
        found.name = item.name;
        found.vpsName = item.vpsName;
        found.url = item.url;
        if (item.notes) found.notes = item.notes;
        updated += 1;
      } else {
        const rec: RemoteProjectTarget = {
          id: item.id,
          name: item.name,
          vpsName: item.vpsName,
          kind: 'http',
          url: item.url,
          ...(item.notes ? { notes: item.notes } : {}),
          createdAt: nowIso,
        };
        existing.push(rec);
        byId.set(rec.id, rec);
        byUrl.set(normUrl, rec);
        added += 1;
      }
    }
    writeRemoteProjects(existing);
    return {
      syncedFrom: catalogPath,
      added,
      updated,
      total: existing.length,
    };
  },

  async listRemoteProjects(params?: { check?: boolean; syncFromNav?: boolean }): Promise<{
    checkedAt?: string;
    sync?: { added: number; updated: number; total: number };
    total: number;
    healthyCount?: number;
    unhealthyCount?: number;
    targets: RemoteProjectTarget[];
    results?: RemoteProjectCheckResult[];
  }> {
    let syncSummary: { added: number; updated: number; total: number } | undefined;
    if (params?.syncFromNav) {
      const s = this.syncProjectsFromNavCatalog();
      syncSummary = { added: s.added, updated: s.updated, total: s.total };
    }
    const targets = readRemoteProjects();
    if (params?.check === false || targets.length === 0) {
      return {
        ...(syncSummary ? { sync: syncSummary } : {}),
        total: targets.length,
        targets,
      };
    }
    const results = await mapWithConcurrency(targets, 8, (t) => this.checkRemoteProject(t));
    const healthyCount = results.filter((r) => r.healthy).length;
    return {
      checkedAt: new Date().toISOString(),
      ...(syncSummary ? { sync: syncSummary } : {}),
      total: targets.length,
      healthyCount,
      unhealthyCount: targets.length - healthyCount,
      targets,
      results,
    };
  },

  /** 5) Direct VPS Control: Fleet Inventory, Service/Docker Control, Shell/Batch Exec, Remote Logs, File R/W & Transfer */
  listControllableVpsHosts() {
    const local = getLocalHostIdentity();
    const hosts = listAllSshHosts();
    const activeRemoteCount = hosts.filter((h) => h.activeFleet).length;
    return {
      local: {
        alias: 'local',
        aliases: local.aliases,
        label: local.label,
        hostname: local.hostname,
        hostName: local.primaryIp,
        isControlHub: true,
      },
      activeFleetTotal: activeRemoteCount + 1,
      remoteCount: hosts.length,
      activeRemoteCount,
      remoteHosts: hosts.map((h) => ({
        alias: h.alias,
        aliases: h.aliases,
        label: h.label,
        hostName: h.hostName,
        user: h.user,
        port: h.port,
        authMethod: h.authMethod,
        useSudo: h.useSudo,
        hasProxyJump: h.hasProxyJump,
        komariName: h.komariName ?? null,
        region: h.region ?? null,
        activeFleet: h.activeFleet,
      })),
    };
  },

  async vpsServiceAction(params: {
    vps?: string;
    target: string;
    action: 'status' | 'start' | 'stop' | 'restart' | 'reload' | 'enable' | 'disable';
    source?: 'auto' | 'systemd' | 'docker';
    permissionCeiling?: string;
  }) {
    const target = validateSafeIdentifier(String(params.target || ''), '服务或容器');
    const action = params.action;
    if (!['status', 'start', 'stop', 'restart', 'reload', 'enable', 'disable'].includes(action)) {
      throw new AppError(`不支持的操作 "${String(action)}"。`, { code: 'INVALID_ACTION', statusCode: 400 });
    }
    if (action !== 'status') {
      assertWritePermissionAllowed(params.permissionCeiling, `服务操作 (${action} ${target})`);
    }

    const resolved = resolveVpsTarget(params.vps);
    const unitName = target.endsWith('.service') ? target : `${target}.service`;
    if (
      resolved.isLocal
      && PROTECTED_STOP_SERVICES.has(unitName)
      && (action === 'stop' || action === 'disable' || (unitName === 'mintcli.service' && action === 'restart'))
    ) {
      throw new AppError(
        `为防止断连失控，已阻止直接对本机关键服务 ${unitName} 执行 ${action}。`,
        { code: 'PROTECTED_SERVICE', statusCode: 403 },
      );
    }

    const needsSudo = !resolved.isLocal && resolved.host.useSudo;

    let source: 'systemd' | 'docker' = params.source === 'docker' ? 'docker' : 'systemd';
    if (!params.source || params.source === 'auto') {
      if (target.endsWith('.service')) {
        source = 'systemd';
      } else {
        try {
          const probe = await execOnResolvedTarget(resolved, `docker ps -a --format '{{.Names}}' 2>/dev/null || true`, {
            timeoutMs: 10_000,
            useSudo: needsSudo,
          });
          const names = probe.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
          source = names.includes(target) ? 'docker' : 'systemd';
        } catch {
          source = 'systemd';
        }
      }
    }

    const startMs = Date.now();
    let cmd = '';
    if (source === 'docker') {
      if (action === 'status') {
        cmd = `docker ps -a --filter "name=^/${target}$" --format '{{.Names}}\t{{.State}}\t{{.Status}}'`;
      } else if (action === 'reload') {
        cmd = `docker restart ${target} && docker ps -a --filter "name=^/${target}$" --format '{{.Names}}\t{{.State}}\t{{.Status}}'`;
      } else if (action === 'enable' || action === 'disable') {
        const policy = action === 'enable' ? 'unless-stopped' : 'no';
        cmd = `docker update --restart=${policy} ${target} && docker inspect -f '{{.Name}} restart={{.HostConfig.RestartPolicy.Name}}' ${target}`;
      } else {
        cmd = `docker ${action} ${target} && docker ps -a --filter "name=^/${target}$" --format '{{.Names}}\t{{.State}}\t{{.Status}}'`;
      }
    } else {
      if (action === 'status') {
        cmd = `systemctl status ${unitName} --no-pager -n 10 || true`;
      } else if (action === 'enable' || action === 'disable') {
        cmd = `systemctl ${action} ${unitName} && systemctl is-enabled ${unitName} || true`;
      } else {
        cmd = `systemctl ${action} ${unitName} && systemctl is-active ${unitName}`;
      }
    }

    const res = await execOnResolvedTarget(resolved, cmd, { timeoutMs: 30_000, useSudo: needsSudo });
    const output = redactSecrets([res.stdout, res.stderr].filter(Boolean).join('\n').trim()).slice(0, MAX_LOG_CHARS);
    if (res.exitCode !== 0 && action !== 'status') {
      throw new AppError(`在 ${resolved.alias} 执行 ${action} ${target} 失败 (exit ${res.exitCode}): ${output.slice(0, 600)}`, {
        code: 'VPS_SERVICE_ACTION_FAILED',
        statusCode: 502,
      });
    }
    return {
      vps: resolved.alias,
      vpsLabel: resolved.label,
      source,
      target: source === 'systemd' ? unitName : target,
      action,
      exitCode: res.exitCode,
      durationMs: Date.now() - startMs,
      output,
    };
  },

  async vpsExec(params: {
    vps?: string;
    command: string;
    cwd?: string;
    timeoutSec?: number;
    sudo?: boolean;
    redact?: boolean;
    permissionCeiling?: string;
  }) {
    assertWritePermissionAllowed(params.permissionCeiling, 'VPS 命令执行');
    const command = String(params.command || '').trim();
    if (!command || command.length > 8000 || command.includes('\0')) {
      throw new AppError('请提供有效的 command（1-8000 字符）。', { code: 'INVALID_COMMAND', statusCode: 400 });
    }
    for (const pattern of BLOCKED_CMD_PATTERNS) {
      if (pattern.test(command)) {
        throw new AppError('检测到高危破坏性命令，已被安全策略拦截。', {
          code: 'DANGEROUS_COMMAND_BLOCKED',
          statusCode: 403,
        });
      }
    }

    const cwd = typeof params.cwd === 'string' && params.cwd.trim() ? params.cwd.trim() : '';
    if (cwd && (cwd.includes('\0') || cwd.includes("'") || cwd.length > 400)) {
      throw new AppError('无效的工作目录 cwd。', { code: 'INVALID_CWD', statusCode: 400 });
    }
    const timeoutMs = clampNum(params.timeoutSec, 30, 5, 180) * 1000;
    const resolved = resolveVpsTarget(params.vps);
    const wrappedCommand = cwd ? `cd ${shellQuote(cwd)} && ${command}` : command;
    const useSudo = params.sudo === true || (!resolved.isLocal && resolved.host.useSudo && params.sudo !== false && /^\s*(?:systemctl|docker|journalctl|nginx|apt|apt-get|ufw|iptables)\b/.test(command));
    const shouldRedact = params.redact !== false;

    const startMs = Date.now();
    const res = await execOnResolvedTarget(resolved, wrappedCommand, { timeoutMs, useSudo });
    const stdout = shouldRedact ? redactSecrets(res.stdout) : res.stdout;
    const stderr = shouldRedact ? redactSecrets(res.stderr) : res.stderr;
    return {
      vps: resolved.alias,
      vpsLabel: resolved.label,
      exitCode: res.exitCode,
      ...(res.timedOut ? { timedOut: true } : {}),
      durationMs: Date.now() - startMs,
      stdout: stdout.length > MAX_LOG_CHARS ? `${stdout.slice(0, MAX_LOG_CHARS)}\n… [truncated]` : stdout,
      stderr: stderr.length > MAX_LOG_CHARS ? `${stderr.slice(0, MAX_LOG_CHARS)}\n… [truncated]` : stderr,
    };
  },

  async vpsBatchExec(params: {
    targets: 'all' | 'remote' | string[];
    command: string;
    cwd?: string;
    timeoutSec?: number;
    concurrency?: number;
    sudo?: boolean;
    redact?: boolean;
    permissionCeiling?: string;
  }) {
    assertWritePermissionAllowed(params.permissionCeiling, '多 VPS 批量命令执行');
    const command = String(params.command || '').trim();
    if (!command || command.length > 8000 || command.includes('\0')) {
      throw new AppError('请提供有效的 command（1-8000 字符）。', { code: 'INVALID_COMMAND', statusCode: 400 });
    }
    for (const pattern of BLOCKED_CMD_PATTERNS) {
      if (pattern.test(command)) {
        throw new AppError('检测到高危破坏性命令，已被安全策略拦截。', {
          code: 'DANGEROUS_COMMAND_BLOCKED',
          statusCode: 403,
        });
      }
    }

    let resolvedTargets: ResolvedVpsTarget[] = [];
    if (params.targets === 'all' || params.targets === 'remote') {
      const hosts = listAllSshHosts().filter((h) => h.activeFleet);
      if (params.targets === 'all') {
        resolvedTargets.push(resolveVpsTarget('local'));
      }
      for (const host of hosts) {
        resolvedTargets.push({ isLocal: false, alias: host.alias, label: host.label, host });
      }
    } else if (Array.isArray(params.targets) && params.targets.length > 0) {
      const seen = new Set<string>();
      for (const rawTarget of params.targets.slice(0, 30)) {
        const resolved = resolveVpsTarget(String(rawTarget || ''));
        if (seen.has(resolved.alias)) continue;
        seen.add(resolved.alias);
        resolvedTargets.push(resolved);
      }
    } else {
      throw new AppError('targets 必须为 "all"、"remote" 或非空 VPS 列表。', { code: 'INVALID_TARGETS', statusCode: 400 });
    }

    const concurrency = clampNum(params.concurrency, 6, 1, 10);
    const timeoutSec = clampNum(params.timeoutSec, 25, 5, 120);
    const startMs = Date.now();

    const results = await mapWithConcurrency(resolvedTargets, concurrency, async (target) => {
      try {
        const r = await this.vpsExec({
          vps: target.alias,
          command,
          cwd: params.cwd,
          timeoutSec,
          sudo: params.sudo,
          redact: params.redact,
          permissionCeiling: params.permissionCeiling,
        });
        return { ok: r.exitCode === 0, ...r };
      } catch (err) {
        return {
          ok: false,
          vps: target.alias,
          vpsLabel: target.label,
          exitCode: 1,
          durationMs: 0,
          stdout: '',
          stderr: err instanceof Error ? err.message : String(err),
        };
      }
    });

    const succeeded = results.filter((r) => r.ok).length;
    return {
      total: results.length,
      succeeded,
      failed: results.length - succeeded,
      durationMs: Date.now() - startMs,
      results,
    };
  },

  async vpsLogs(params: {
    vps?: string;
    target: string;
    source?: 'auto' | 'systemd' | 'docker' | 'file';
    lines?: number;
    since?: string;
    grep?: string;
  }) {
    const rawTarget = String(params.target || '').trim();
    const isFileSource = params.source === 'file' || rawTarget.startsWith('/');
    const target = isFileSource
      ? validateFilePath(rawTarget, '日志文件路径')
      : validateSafeIdentifier(rawTarget, '服务或容器');
    const lines = clampNum(params.lines, 80, 1, 400);
    const since = params.since?.trim() || '';
    if (since && !SAFE_SINCE_RE.test(since)) {
      throw new AppError('since 参数格式不正确，例如 "30 min ago" 或 "1 hour ago"。', {
        code: 'INVALID_SINCE',
        statusCode: 400,
      });
    }
    const grep = params.grep?.trim().slice(0, 120) || '';

    const resolved = resolveVpsTarget(params.vps);
    const needsSudo = !resolved.isLocal && resolved.host.useSudo;

    let source: 'systemd' | 'docker' | 'file' = isFileSource
      ? 'file'
      : params.source === 'docker'
        ? 'docker'
        : 'systemd';

    if (!isFileSource && (!params.source || params.source === 'auto')) {
      if (target.endsWith('.service')) {
        source = 'systemd';
      } else {
        const probe = await execOnResolvedTarget(resolved, `docker ps -a --format '{{.Names}}' 2>/dev/null || true`, {
          timeoutMs: 10_000,
          useSudo: needsSudo,
        });
        const names = probe.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
        source = names.includes(target) ? 'docker' : 'systemd';
      }
    }

    let cmd = '';
    if (source === 'file') {
      cmd = `tail -n ${lines} ${shellQuote(target)} 2>&1`;
    } else if (source === 'docker') {
      const sinceArg = since ? ` --since ${shellQuote(since)}` : '';
      cmd = `docker logs --tail ${lines} --timestamps${sinceArg} ${target} 2>&1`;
    } else {
      const unit = target.endsWith('.service') ? target : `${target}.service`;
      const sinceArg = since ? ` --since ${shellQuote(since)}` : '';
      cmd = `journalctl -u ${unit} -n ${lines} --no-pager --output=short-iso${sinceArg} 2>&1`;
    }

    const res = await execOnResolvedTarget(resolved, cmd, { timeoutMs: 20_000, useSudo: needsSudo });
    let combined = [res.stdout, res.stderr].filter(Boolean).join('\n');
    if (grep) {
      const lower = grep.toLowerCase();
      combined = combined
        .split('\n')
        .filter((line) => line.toLowerCase().includes(lower))
        .join('\n');
    }
    combined = redactSecrets(combined.trim());
    const truncated = combined.length > MAX_LOG_CHARS;
    return {
      vps: resolved.alias,
      vpsLabel: resolved.label,
      source,
      target,
      linesRequested: lines,
      lineCount: combined ? combined.split('\n').length : 0,
      truncated,
      logs: truncated ? combined.slice(-MAX_LOG_CHARS) : (combined || '（暂无匹配日志）'),
    };
  },

  async vpsReadFile(params: {
    vps?: string;
    path: string;
    startLine?: number;
    maxLines?: number;
    maxBytes?: number;
    sudo?: boolean;
    redact?: boolean;
  }) {
    const filePath = validateFilePath(params.path, '文件路径');
    const maxBytes = clampNum(params.maxBytes, 65_536, 256, MAX_FILE_READ_BYTES);
    const startLine = params.startLine !== undefined ? clampNum(params.startLine, 1, 1, 500_000) : undefined;
    const maxLines = params.maxLines !== undefined ? clampNum(params.maxLines, 200, 1, 2000) : undefined;
    const resolved = resolveVpsTarget(params.vps);
    const useSudo = params.sudo === true || (!resolved.isLocal && resolved.host.useSudo);

    let rawContent = '';
    let totalBytes = 0;
    let truncated = false;

    if (resolved.isLocal) {
      if (!fs.existsSync(filePath)) {
        throw new AppError(`本机文件不存在: ${filePath}`, { code: 'FILE_NOT_FOUND', statusCode: 404 });
      }
      const stat = fs.statSync(filePath);
      if (stat.isDirectory()) {
        throw new AppError(`路径是目录而非文件: ${filePath}`, { code: 'IS_DIRECTORY', statusCode: 400 });
      }
      totalBytes = stat.size;
      const fd = fs.openSync(filePath, 'r');
      try {
        const readLen = Math.min(totalBytes, maxBytes);
        const buf = Buffer.alloc(readLen);
        fs.readSync(fd, buf, 0, readLen, 0);
        rawContent = buf.toString('utf8');
        truncated = totalBytes > maxBytes;
      } finally {
        fs.closeSync(fd);
      }
    } else {
      const pyScript = `
import base64, json, os, sys
p = ${JSON.stringify(filePath)}
if not os.path.exists(p):
    print(json.dumps({"error": "FILE_NOT_FOUND"}))
    sys.exit(0)
if os.path.isdir(p):
    print(json.dumps({"error": "IS_DIRECTORY"}))
    sys.exit(0)
st = os.stat(p)
with open(p, "rb") as f:
    data = f.read(${maxBytes})
print(json.dumps({"size": st.st_size, "truncated": st.st_size > ${maxBytes}, "b64": base64.b64encode(data).decode()}))
`.trim();
      const cmd = `python3 -c ${shellQuote(pyScript)}`;
      const res = await execOnResolvedTarget(resolved, cmd, { timeoutMs: 20_000, useSudo });
      if (res.exitCode !== 0 || !res.stdout.trim()) {
        throw new AppError(`读取 ${resolved.alias}:${filePath} 失败: ${redactSecrets(res.stderr || res.stdout).slice(0, 400)}`, {
          code: 'VPS_READ_FAILED',
          statusCode: 502,
        });
      }
      const parsed = JSON.parse(res.stdout.trim().split('\n').pop() || '{}') as {
        error?: string;
        size?: number;
        truncated?: boolean;
        b64?: string;
      };
      if (parsed.error === 'FILE_NOT_FOUND') {
        throw new AppError(`远端文件不存在: ${resolved.alias}:${filePath}`, { code: 'FILE_NOT_FOUND', statusCode: 404 });
      }
      if (parsed.error === 'IS_DIRECTORY') {
        throw new AppError(`远端路径是目录而非文件: ${resolved.alias}:${filePath}`, { code: 'IS_DIRECTORY', statusCode: 400 });
      }
      totalBytes = Number(parsed.size || 0);
      truncated = Boolean(parsed.truncated);
      rawContent = Buffer.from(parsed.b64 || '', 'base64').toString('utf8');
    }

    let content = rawContent;
    let totalLines = rawContent ? rawContent.split('\n').length : 0;
    if (startLine !== undefined || maxLines !== undefined) {
      const allLines = rawContent.split('\n');
      totalLines = allLines.length;
      const sIdx = Math.max(0, (startLine ?? 1) - 1);
      const count = maxLines ?? 200;
      const slice = allLines.slice(sIdx, sIdx + count);
      content = slice.join('\n');
      if (sIdx + count < allLines.length) truncated = true;
    }

    if (params.redact === true) {
      content = redactSecrets(content);
    }

    return {
      vps: resolved.alias,
      vpsLabel: resolved.label,
      path: filePath,
      totalBytes,
      totalLines,
      truncated,
      content,
    };
  },

  async vpsWriteFile(params: {
    vps?: string;
    path: string;
    content: string;
    append?: boolean;
    backup?: boolean;
    mode?: string;
    sudo?: boolean;
    permissionCeiling?: string;
  }) {
    assertWritePermissionAllowed(params.permissionCeiling, 'VPS 文件写入');
    const filePath = validateFilePath(params.path, '文件路径');
    const content = typeof params.content === 'string' ? params.content : '';
    const buf = Buffer.from(content, 'utf8');
    if (buf.byteLength > MAX_FILE_WRITE_BYTES) {
      throw new AppError(`写入内容超过上限 (${MAX_FILE_WRITE_BYTES} bytes)。`, {
        code: 'FILE_TOO_LARGE',
        statusCode: 400,
      });
    }
    const modeStr = params.mode?.trim() || '';
    if (modeStr && !/^[0-7]{3,4}$/.test(modeStr)) {
      throw new AppError(`无效的文件权限 mode "${modeStr}"（应为 3-4 位八进制，如 0644）。`, {
        code: 'INVALID_MODE',
        statusCode: 400,
      });
    }
    const append = params.append === true;
    const backup = params.backup !== false && !append;
    const resolved = resolveVpsTarget(params.vps);
    const useSudo = params.sudo === true || (!resolved.isLocal && resolved.host.useSudo);
    const sha256 = createHash('sha256').update(buf).digest('hex');

    if (resolved.isLocal) {
      const dir = path.dirname(filePath);
      fs.mkdirSync(dir, { recursive: true });
      let backupPath: string | null = null;
      if (backup && fs.existsSync(filePath)) {
        backupPath = `${filePath}.bak.${Date.now()}`;
        fs.copyFileSync(filePath, backupPath);
      }
      if (append) {
        fs.appendFileSync(filePath, buf);
      } else {
        fs.writeFileSync(filePath, buf);
      }
      if (modeStr) {
        fs.chmodSync(filePath, Number.parseInt(modeStr, 8));
      }
      return {
        vps: resolved.alias,
        vpsLabel: resolved.label,
        path: filePath,
        bytesWritten: buf.byteLength,
        append,
        backupPath,
        sha256,
      };
    }

    const b64 = buf.toString('base64');
    const pyScript = `
import base64, json, os, shutil, time
p = ${JSON.stringify(filePath)}
data = base64.b64decode(${JSON.stringify(b64)})
append = ${append ? 'True' : 'False'}
backup = ${backup ? 'True' : 'False'}
mode_str = ${JSON.stringify(modeStr)}
os.makedirs(os.path.dirname(p) or "/", exist_ok=True)
backup_path = None
if backup and os.path.exists(p):
    backup_path = f"{p}.bak.{int(time.time() * 1000)}"
    shutil.copy2(p, backup_path)
with open(p, "ab" if append else "wb") as f:
    f.write(data)
if mode_str:
    os.chmod(p, int(mode_str, 8))
print(json.dumps({"ok": True, "bytesWritten": len(data), "backupPath": backup_path}))
`.trim();
    const res = await execOnResolvedTarget(resolved, `python3 -c ${shellQuote(pyScript)}`, {
      timeoutMs: 30_000,
      useSudo,
    });
    if (res.exitCode !== 0) {
      throw new AppError(`写入 ${resolved.alias}:${filePath} 失败: ${redactSecrets(res.stderr || res.stdout).slice(0, 400)}`, {
        code: 'VPS_WRITE_FAILED',
        statusCode: 502,
      });
    }
    const parsed = JSON.parse(res.stdout.trim().split('\n').pop() || '{}') as { backupPath?: string | null };
    return {
      vps: resolved.alias,
      vpsLabel: resolved.label,
      path: filePath,
      bytesWritten: buf.byteLength,
      append,
      backupPath: parsed.backupPath ?? null,
      sha256,
    };
  },

  async vpsTransferFile(params: {
    direction: 'push' | 'pull';
    vps: string;
    localPath: string;
    remotePath: string;
    mode?: string;
    sudo?: boolean;
    permissionCeiling?: string;
  }) {
    assertWritePermissionAllowed(params.permissionCeiling, 'VPS 文件传输');
    const direction = params.direction === 'pull' ? 'pull' : 'push';
    const localPath = validateFilePath(params.localPath, '本机路径');
    const remotePath = validateFilePath(params.remotePath, '远端路径');
    const modeStr = params.mode?.trim() || '';
    if (modeStr && !/^[0-7]{3,4}$/.test(modeStr)) {
      throw new AppError(`无效的文件权限 mode "${modeStr}"。`, { code: 'INVALID_MODE', statusCode: 400 });
    }
    const resolved = resolveVpsTarget(params.vps);
    if (resolved.isLocal) {
      throw new AppError('vpsTransferFile 的 vps 参数必须指向远端 VPS，不能为 local。', {
        code: 'INVALID_TRANSFER_TARGET',
        statusCode: 400,
      });
    }
    const useSudo = params.sudo === true || resolved.host.useSudo;

    if (direction === 'push') {
      if (!fs.existsSync(localPath)) {
        throw new AppError(`本机源文件不存在: ${localPath}`, { code: 'FILE_NOT_FOUND', statusCode: 404 });
      }
      const stat = fs.statSync(localPath);
      if (stat.isDirectory()) {
        throw new AppError(`本机源路径是目录，暂仅支持单文件传输: ${localPath}`, { code: 'IS_DIRECTORY', statusCode: 400 });
      }
      if (stat.size > MAX_TRANSFER_BYTES) {
        throw new AppError(`文件大小 (${stat.size} bytes) 超过单次传输上限 (${MAX_TRANSFER_BYTES} bytes)。`, {
          code: 'FILE_TOO_LARGE',
          statusCode: 400,
        });
      }
      const rawBuf = fs.readFileSync(localPath);
      const sha256 = createHash('sha256').update(rawBuf).digest('hex');
      const b64 = rawBuf.toString('base64');
      const pyScript = `
import base64, hashlib, json, os
p = ${JSON.stringify(remotePath)}
data = base64.b64decode(${JSON.stringify(b64)})
mode_str = ${JSON.stringify(modeStr)}
os.makedirs(os.path.dirname(p) or "/", exist_ok=True)
with open(p, "wb") as f:
    f.write(data)
if mode_str:
    os.chmod(p, int(mode_str, 8))
print(json.dumps({"bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()}))
`.trim();
      const res = await execOnResolvedTarget(resolved, `python3 -c ${shellQuote(pyScript)}`, {
        timeoutMs: 60_000,
        useSudo,
      });
      if (res.exitCode !== 0) {
        throw new AppError(`推送文件到 ${resolved.alias}:${remotePath} 失败: ${redactSecrets(res.stderr || res.stdout).slice(0, 400)}`, {
          code: 'VPS_TRANSFER_FAILED',
          statusCode: 502,
        });
      }
      const parsed = JSON.parse(res.stdout.trim().split('\n').pop() || '{}') as { bytes?: number; sha256?: string };
      return {
        direction: 'push',
        vps: resolved.alias,
        vpsLabel: resolved.label,
        localPath,
        remotePath,
        bytes: parsed.bytes ?? rawBuf.byteLength,
        sha256,
        verified: parsed.sha256 === sha256,
      };
    }

    // direction === 'pull'
    const pyScript = `
import base64, hashlib, json, os, sys
p = ${JSON.stringify(remotePath)}
if not os.path.exists(p):
    print(json.dumps({"error": "FILE_NOT_FOUND"}))
    sys.exit(0)
if os.path.isdir(p):
    print(json.dumps({"error": "IS_DIRECTORY"}))
    sys.exit(0)
st = os.stat(p)
if st.st_size > ${MAX_TRANSFER_BYTES}:
    print(json.dumps({"error": "FILE_TOO_LARGE", "size": st.st_size}))
    sys.exit(0)
with open(p, "rb") as f:
    data = f.read()
print(json.dumps({"bytes": len(data), "sha256": hashlib.sha256(data).hexdigest(), "b64": base64.b64encode(data).decode()}))
`.trim();
    const res = await execOnResolvedTarget(resolved, `python3 -c ${shellQuote(pyScript)}`, {
      timeoutMs: 60_000,
      useSudo,
    });
    if (res.exitCode !== 0 || !res.stdout.trim()) {
      throw new AppError(`从 ${resolved.alias}:${remotePath} 拉取文件失败: ${redactSecrets(res.stderr || res.stdout).slice(0, 400)}`, {
        code: 'VPS_TRANSFER_FAILED',
        statusCode: 502,
      });
    }
    const parsed = JSON.parse(res.stdout.trim().split('\n').pop() || '{}') as {
      error?: string;
      size?: number;
      bytes?: number;
      sha256?: string;
      b64?: string;
    };
    if (parsed.error === 'FILE_NOT_FOUND') {
      throw new AppError(`远端文件不存在: ${resolved.alias}:${remotePath}`, { code: 'FILE_NOT_FOUND', statusCode: 404 });
    }
    if (parsed.error === 'IS_DIRECTORY') {
      throw new AppError(`远端路径是目录: ${resolved.alias}:${remotePath}`, { code: 'IS_DIRECTORY', statusCode: 400 });
    }
    if (parsed.error === 'FILE_TOO_LARGE') {
      throw new AppError(`远端文件过大 (${parsed.size} bytes)，超过上限 (${MAX_TRANSFER_BYTES} bytes)。`, {
        code: 'FILE_TOO_LARGE',
        statusCode: 400,
      });
    }
    const rawBuf = Buffer.from(parsed.b64 || '', 'base64');
    const sha256 = createHash('sha256').update(rawBuf).digest('hex');
    fs.mkdirSync(path.dirname(localPath), { recursive: true });
    fs.writeFileSync(localPath, rawBuf);
    if (modeStr) {
      fs.chmodSync(localPath, Number.parseInt(modeStr, 8));
    }
    return {
      direction: 'pull',
      vps: resolved.alias,
      vpsLabel: resolved.label,
      localPath,
      remotePath,
      bytes: rawBuf.byteLength,
      sha256,
      verified: parsed.sha256 === sha256,
    };
  },

  manageRemoteProject(input: {
    action: 'add' | 'remove';
    id?: string;
    name?: string;
    vpsName?: string;
    kind?: 'http' | 'ssh_readonly';
    url?: string;
    expectedStatus?: number;
    sshHost?: string;
    sshPort?: number;
    sshUser?: string;
    sshKeyPath?: string;
    serviceName?: string;
    dockerContainer?: string;
    notes?: string;
  }) {
    const list = readRemoteProjects();
    if (input.action === 'remove') {
      const key = String(input.id || input.name || '').trim();
      if (!key) {
        throw new AppError('删除远端监控项目需要提供 id 或 name。', { code: 'INVALID_INPUT', statusCode: 400 });
      }
      const next = list.filter((t) => t.id !== key && t.name !== key);
      if (next.length === list.length) {
        throw new AppError(`未找到远端监控项目 "${key}"。`, { code: 'NOT_FOUND', statusCode: 404 });
      }
      writeRemoteProjects(next);
      return { deleted: true, id: key, total: next.length };
    }

    const name = String(input.name || '').trim().slice(0, 80);
    if (!name) {
      throw new AppError('请提供项目名称 name。', { code: 'INVALID_INPUT', statusCode: 400 });
    }
    const kind = input.kind === 'ssh_readonly' ? 'ssh_readonly' : 'http';
    const vpsName = String(input.vpsName || '未分组 VPS').trim().slice(0, 80);

    const record: RemoteProjectTarget = {
      id: input.id?.trim() || randomUUID(),
      name,
      vpsName,
      kind,
      ...(input.notes ? { notes: String(input.notes).trim().slice(0, 300) } : {}),
      createdAt: new Date().toISOString(),
    };

    if (kind === 'http') {
      const rawUrl = String(input.url || '').trim();
      let parsed: URL;
      try {
        parsed = new URL(rawUrl);
      } catch {
        throw new AppError('HTTP 监控目标必须提供合法的 http/https URL。', { code: 'INVALID_URL', statusCode: 400 });
      }
      if (!['http:', 'https:'].includes(parsed.protocol)) {
        throw new AppError('仅支持 http 或 https URL。', { code: 'INVALID_URL', statusCode: 400 });
      }
      record.url = parsed.toString();
      if (input.expectedStatus !== undefined) {
        record.expectedStatus = clampNum(input.expectedStatus, 200, 100, 599);
      }
    } else {
      const sshHost = String(input.sshHost || '').trim();
      if (!sshHost || !SAFE_SSH_HOST_RE.test(sshHost)) {
        throw new AppError('SSH 监控目标必须提供有效的 sshHost。', { code: 'INVALID_SSH_TARGET', statusCode: 400 });
      }
      record.sshHost = sshHost;
      if (input.sshPort !== undefined) record.sshPort = clampNum(input.sshPort, 22, 1, 65535);
      if (input.sshUser?.trim()) {
        if (!SAFE_SSH_USER_RE.test(input.sshUser.trim())) {
          throw new AppError('sshUser 格式不正确。', { code: 'INVALID_SSH_TARGET', statusCode: 400 });
        }
        record.sshUser = input.sshUser.trim();
      }
      if (input.sshKeyPath?.trim()) record.sshKeyPath = input.sshKeyPath.trim();
      if (input.serviceName?.trim()) record.serviceName = validateSafeIdentifier(input.serviceName, '远端服务');
      if (input.dockerContainer?.trim()) record.dockerContainer = validateSafeIdentifier(input.dockerContainer, '远端容器');
    }

    const idx = list.findIndex((t) => t.id === record.id || t.name === record.name);
    if (idx >= 0) {
      list[idx] = { ...list[idx], ...record, id: list[idx].id };
    } else {
      list.push(record);
    }
    writeRemoteProjects(list);
    return { saved: true, target: idx >= 0 ? list[idx] : record, total: list.length };
  },

  async getRemoteProjectLogs(params: { targetId?: string; name?: string; lines?: number }) {
    const key = String(params.targetId || params.name || '').trim();
    if (!key) {
      throw new AppError('请提供远端项目的 targetId 或 name。', { code: 'INVALID_INPUT', statusCode: 400 });
    }
    const targets = readRemoteProjects();
    const target = targets.find((t) => t.id === key || t.name === key || t.name.toLowerCase().includes(key.toLowerCase()));
    if (!target) {
      throw new AppError(`未找到远端监控项目 "${key}"。`, { code: 'NOT_FOUND', statusCode: 404 });
    }
    const lines = clampNum(params.lines, 50, 1, 200);

    if (target.kind === 'http') {
      const check = await this.checkRemoteProject(target);
      return { target: target.name, kind: 'http', check };
    }

    const sshArgs = buildSshBaseArgs(target);
    let remoteCmd = '';
    if (target.dockerContainer) {
      const container = validateSafeIdentifier(target.dockerContainer, '远端容器');
      remoteCmd = `docker logs --tail ${lines} --timestamps ${container} 2>&1`;
    } else if (target.serviceName) {
      const unit = validateSafeIdentifier(target.serviceName, '远端服务');
      remoteCmd = `journalctl -u ${unit} -n ${lines} --no-pager --output=short-iso 2>&1`;
    } else {
      throw new AppError('该 SSH 远端目标未配置 serviceName 或 dockerContainer，无法读取日志。', {
        code: 'MISSING_LOG_SOURCE',
        statusCode: 400,
      });
    }

    const { stdout, stderr } = await runCmd('ssh', [...sshArgs, remoteCmd], 15_000);
    const combined = redactSecrets([stdout, stderr].filter(Boolean).join('\n').trim());
    const truncated = combined.length > MAX_LOG_CHARS;
    return {
      target: target.name,
      vpsName: target.vpsName,
      kind: 'ssh_readonly',
      source: target.dockerContainer ? `docker:${target.dockerContainer}` : `systemd:${target.serviceName}`,
      truncated,
      logs: truncated ? combined.slice(-MAX_LOG_CHARS) : (combined || '（暂无日志）'),
    };
  },

  /** 4) Scheduled Proactive Patrol & Alerting */
  async runPatrol(): Promise<PatrolSnapshot> {
    const config = readMonitorConfig();
    const alerts: PatrolAlert[] = [];

    // 1) Komari VPS patrol
    let vpsSummary: PatrolSnapshot['vpsSummary'] = { total: 0, online: 0, offline: 0, warningCount: 0 };
    try {
      const vps = await this.getVpsOverview();
      vpsSummary = {
        total: vps.totalNodes,
        online: vps.onlineCount,
        offline: vps.offlineCount,
        warningCount: vps.warningCount,
      };
      for (const node of vps.nodes) {
        if (!node.online) {
          alerts.push({
            key: `vps:${node.uuid}:offline`,
            source: 'vps',
            target: node.name,
            severity: 'critical',
            message: `${node.name} 离线或上报超时 (${node.lastReportAgeSec ?? '无数据'}s)`,
          });
        } else if (node.warnings.length > 0) {
          alerts.push({
            key: `vps:${node.uuid}:resource`,
            source: 'vps',
            target: node.name,
            severity: 'warning',
            message: `${node.name}: ${node.warnings.join('、')}`,
          });
        }
      }
    } catch (err) {
      vpsSummary.error = err instanceof Error ? err.message : String(err);
      // The nodes could not be asked: what was wrong with them still stands, and is not reported as recovered.
      alerts.push(...Array.from(activeAlertsMap.values()).filter((alert) => alert.source === 'vps'));
    }

    // 2) Local host + services patrol
    const hostSnap = hostResourcesService.getSnapshot();
    const failedServices: string[] = [];
    const unhealthyContainers: string[] = [];
    if (hostSnap.pressure !== 'normal') {
      alerts.push({
        key: 'host:pressure',
        source: 'host',
        target: hostSnap.hostname,
        severity: hostSnap.pressure === 'critical' ? 'critical' : 'warning',
        message: `本机资源压力 ${hostSnap.pressure}: ${hostSnap.warnings.join('; ')}`,
      });
    }

    if (config.checkLocalServices) {
      const local = await this.getLocalServices({ includeDocker: true, includePorts: false });
      for (const failed of local.failedServices) {
        failedServices.push(failed.unit);
        alerts.push({
          key: `local_service:${failed.unit}`,
          source: 'local_service',
          target: failed.unit,
          severity: 'critical',
          message: `本机 systemd 服务异常: ${failed.unit} (${failed.active}/${failed.sub})`,
        });
      }
      const runningSet = new Set(local.runningServices.map((s) => s.unit));
      for (const watched of config.watchedLocalServices) {
        const unit = watched.endsWith('.service') ? watched : `${watched}.service`;
        if (!runningSet.has(unit) && !failedServices.includes(unit)) {
          failedServices.push(unit);
          alerts.push({
            key: `local_service:${unit}`,
            source: 'local_service',
            target: unit,
            severity: 'critical',
            message: `重点监控服务未运行: ${unit}`,
          });
        }
      }
      for (const c of local.dockerContainers) {
        const isWatched = config.watchedDockerContainers.includes(c.name);
        const isBad = c.state !== 'running' || c.status.toLowerCase().includes('unhealthy');
        if (isBad && (isWatched || c.status.toLowerCase().includes('unhealthy') || c.state === 'restarting')) {
          unhealthyContainers.push(c.name);
          alerts.push({
            key: `docker:${c.name}`,
            source: 'docker',
            target: c.name,
            severity: 'critical',
            message: `Docker 容器异常: ${c.name} (${c.status})`,
          });
        }
      }
    }

    // 3) Remote projects patrol
    let remoteSummary = { total: 0, healthy: 0, unhealthy: 0 };
    if (config.checkRemoteProjects) {
      const remote = await this.listRemoteProjects({ check: true });
      remoteSummary = {
        total: remote.total,
        healthy: remote.healthyCount ?? 0,
        unhealthy: remote.unhealthyCount ?? 0,
      };
      for (const r of remote.results || []) {
        if (!r.healthy) {
          alerts.push({
            key: `remote:${r.id}`,
            source: 'remote_project',
            target: `${r.vpsName}/${r.name}`,
            severity: 'critical',
            message: `远端项目异常: ${r.vpsName}/${r.name} (${r.summary}${r.error ? `: ${r.error}` : ''})`,
          });
        }
      }
    }

    const snapshot: PatrolSnapshot = {
      id: randomUUID(),
      timestamp: new Date().toISOString(),
      vpsSummary,
      localSummary: {
        hostPressure: hostSnap.pressure,
        failedServices,
        unhealthyContainers,
      },
      remoteSummary,
      alerts,
    };

    // Diff alerts and emit webhook notifications on transitions
    const nextMap = new Map(alerts.map((a) => [a.key, a]));
    const newAlerts = alerts.filter((a) => !activeAlertsMap.has(a.key));
    const recoveredAlerts = Array.from(activeAlertsMap.values()).filter((a) => !nextMap.has(a.key));
    activeAlertsMap = nextMap;

    const history = readPatrolHistory();
    history.push(snapshot);
    writePatrolHistory(history);

    if (config.notifyWebhooks && webhookEmitter) {
      if (newAlerts.length > 0) {
        webhookEmitter('monitor_alert', {
          timestamp: snapshot.timestamp,
          count: newAlerts.length,
          alerts: newAlerts,
        });
      }
      if (recoveredAlerts.length > 0) {
        webhookEmitter('monitor_recovery', {
          timestamp: snapshot.timestamp,
          count: recoveredAlerts.length,
          recovered: recoveredAlerts,
        });
      }
    }

    return snapshot;
  },

  async getMonitorStatus(params?: { runNow?: boolean }) {
    const config = readMonitorConfig();
    let latestPatrol: PatrolSnapshot | null = null;
    if (params?.runNow) {
      latestPatrol = await this.runPatrol();
    }
    const history = readPatrolHistory();
    return {
      config,
      schedulerActive: Boolean(schedulerTimer),
      activeAlerts: Array.from(activeAlertsMap.values()),
      latestPatrol: latestPatrol ?? history.at(-1) ?? null,
      recentHistory: history.slice(-10),
    };
  },

  startScheduler(emitWebhook: (eventType: string, payload: Record<string, unknown>) => void): void {
    webhookEmitter = emitWebhook;
    if (schedulerTimer) {
      clearInterval(schedulerTimer);
      schedulerTimer = null;
    }
    const config = readMonitorConfig();
    if (!config.enabled || shouldUseMemoryOnly()) {
      return;
    }
    const intervalMs = Math.max(60_000, config.intervalMinutes * 60_000);
    // Run an initial warm patrol shortly after startup without blocking server boot
    const warmup = setTimeout(() => {
      void this.runPatrol().catch(() => undefined);
    }, 10_000);
    warmup.unref?.();

    schedulerTimer = setInterval(() => {
      void this.runPatrol().catch(() => undefined);
    }, intervalMs);
    schedulerTimer.unref?.();
  },

  stopScheduler(): void {
    if (schedulerTimer) {
      clearInterval(schedulerTimer);
      schedulerTimer = null;
    }
  },

  _setFetchForTests(fn: typeof fetch | null): void {
    customFetchForTests = fn;
  },

  _setExecForTests(fn: ((file: string, args: string[]) => Promise<{ stdout: string; stderr: string }>) | null): void {
    customExecForTests = fn;
  },

  _resetForTests(): void {
    this.stopScheduler();
    memoryConfig = null;
    memoryRemoteProjects = null;
    memoryHistory = [];
    activeAlertsMap.clear();
    webhookEmitter = null;
    customFetchForTests = null;
    customExecForTests = null;
  },
};
