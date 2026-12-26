import assert from 'node:assert/strict';
import test from 'node:test';

import { redactSecrets } from '@/shared/index.js';

import {
  externalMcpService,
  opsMonitorService,
} from '../index.js';

test('redactSecrets strips Bearer tokens and API keys from logs', () => {
  const raw = 'Authorization: Bearer mcpoa_secret123456789 api_key="sk-proj-abcdef1234567890" ok';
  const cleaned = redactSecrets(raw);
  assert.doesNotMatch(cleaned, /mcpoa_secret/);
  assert.doesNotMatch(cleaned, /sk-proj-abcdef/);
  assert.match(cleaned, /\[REDACTED\]/);
});

test('opsMonitorService parses Komari VPS nodes, computes warnings, and supports detail lookup', async () => {
  opsMonitorService._resetForTests();
  const nowIso = new Date().toISOString();
  const staleIso = new Date(Date.now() - 600_000).toISOString();

  opsMonitorService._setFetchForTests((async (input) => {
    const url = String(input);
    if (url.endsWith('/api/nodes')) {
      return Response.json({
        status: 'success',
        data: [
          {
            uuid: 'u-tokyo',
            name: '亚马逊东京',
            region: '🇯🇵',
            os: 'Ubuntu 22.04',
            cpu_cores: 2,
            mem_total: 2 * 1024 ** 3,
            disk_total: 40 * 1024 ** 3,
          },
          {
            uuid: 'u-ny',
            name: 'Racknerd纽约',
            region: '🇺🇸',
            os: 'Ubuntu 22.04',
            cpu_cores: 1,
            mem_total: 1 * 1024 ** 3,
            disk_total: 20 * 1024 ** 3,
          },
        ],
      });
    }
    if (url.endsWith('/api/recent/u-tokyo')) {
      return Response.json({
        status: 'success',
        data: [
          {
            updated_at: nowIso,
            cpu: { usage: 92.5 },
            ram: { used: 1 * 1024 ** 3, total: 2 * 1024 ** 3 },
            disk: { used: 10 * 1024 ** 3, total: 40 * 1024 ** 3 },
            load: { load1: 1.4 },
            network: { up: 125_000, down: 250_000, totalUp: 10 * 1024 ** 3, totalDown: 20 * 1024 ** 3 },
            uptime: 86400,
          },
        ],
      });
    }
    if (url.endsWith('/api/recent/u-ny')) {
      return Response.json({
        status: 'success',
        data: [{ updated_at: staleIso, cpu: { usage: 10 } }],
      });
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch);

  try {
    const overview = await opsMonitorService.getVpsOverview();
    assert.equal(overview.totalNodes, 2);
    assert.equal(overview.onlineCount, 1);
    assert.equal(overview.offlineCount, 1);
    assert.equal(overview.warningCount, 2);

    const tokyo = overview.nodes.find((n) => n.uuid === 'u-tokyo');
    assert.equal(tokyo?.online, true);
    assert.equal(tokyo?.cpuPercent, 92.5);
    assert.ok(tokyo?.warnings.some((w) => w.includes('CPU')));

    const detail = await opsMonitorService.getVpsDetail('东京');
    assert.equal(detail.uuid, 'u-tokyo');
    assert.equal(detail.recentPoints.length, 1);
  } finally {
    opsMonitorService._resetForTests();
  }
});

test('opsMonitorService validates log identifiers, checks remote HTTP projects, and runs scheduled patrol', async () => {
  opsMonitorService._resetForTests();

  await assert.rejects(
    () => opsMonitorService.getServiceLogs({ target: 'nginx; rm -rf /' }),
    /无效的服务或容器名称/,
  );

  opsMonitorService._setExecForTests(async (file, args) => {
    if (file === 'systemctl') {
      return {
        stdout: 'mintcli.service loaded active running mintcli workspace\nnginx.service loaded active running nginx\n',
        stderr: '',
      };
    }
    if (file === 'docker' && args[0] === 'ps') {
      return {
        stdout: JSON.stringify({ Names: 'komari', Image: 'komari:1.6', State: 'running', Status: 'Up 2 days', Ports: '25774' }) + '\n',
        stderr: '',
      };
    }
    if (file === 'journalctl') {
      return { stdout: '2026-12-14 ok Bearer sk-secret-token-1234567890\n', stderr: '' };
    }
    return { stdout: '', stderr: '' };
  });

  opsMonitorService._setFetchForTests((async (input) => {
    const url = String(input);
    if (url.endsWith('/api/nodes')) {
      return Response.json({ status: 'success', data: [] });
    }
    if (url === 'https://example.org/health') {
      return new Response('{"ok":true}', { status: 200 });
    }
    return new Response('err', { status: 503 });
  }) as typeof fetch);

  try {
    const logs = await opsMonitorService.getServiceLogs({ target: 'mintcli.service', source: 'systemd' });
    assert.match(logs.logs, /\[REDACTED\]/);
    assert.doesNotMatch(logs.logs, /sk-secret-token/);

    const added = opsMonitorService.manageRemoteProject({
      action: 'add',
      name: '广州Bot',
      vpsName: '华为云广州',
      kind: 'http',
      url: 'https://example.org/health',
    });
    assert.equal(added.saved, true);

    const remote = await opsMonitorService.listRemoteProjects({ check: true });
    assert.equal(remote.total, 1);
    assert.equal(remote.healthyCount, 1);

    // Invoke via MCP JSON-RPC tools/call to confirm end-to-end tool routing
    const rpc = (await externalMcpService.handleJsonRpc(
      {
        jsonrpc: '2.0',
        id: 'm1',
        method: 'tools/call',
        params: { name: 'mintcli_monitor_status', arguments: { runNow: true } },
      },
      1,
    )) as { structuredContent?: { latestPatrol?: { remoteSummary?: { healthy?: number } } } };

    assert.equal(rpc.structuredContent?.latestPatrol?.remoteSummary?.healthy, 1);

    // Direct VPS control guardrails: plan ceiling blocks exec, dangerous commands blocked, valid command executes
    await assert.rejects(
      () => opsMonitorService.vpsExec({ vps: 'local', command: 'uptime', permissionCeiling: 'plan' }),
      /plan/,
    );
    await assert.rejects(
      () => opsMonitorService.vpsExec({ vps: 'local', command: 'rm -rf /', permissionCeiling: 'default' }),
      /高危破坏性命令/,
    );
    opsMonitorService._setExecForTests(async () => ({
      stdout: 'up 5 days Bearer mcpoa_abc1234567890\n',
      stderr: '',
    }));
    const execRes = await opsMonitorService.vpsExec({ vps: 'local', command: 'uptime', permissionCeiling: 'default' });
    assert.equal(execRes.exitCode, 0);
    assert.match(execRes.stdout, /\[REDACTED\]/);

    // Batch exec across local works and reports summary counts
    const batchRes = await opsMonitorService.vpsBatchExec({
      targets: ['local'],
      command: 'uptime',
      permissionCeiling: 'default',
    });
    assert.equal(batchRes.total, 1);
    assert.equal(batchRes.succeeded, 1);
    assert.equal(batchRes.failed, 0);

    // Local file write + read + backup verification in temp path
    const tmpFile = `/tmp/mintcli-vps-ops-test-${Date.now()}.txt`;
    try {
      const w1 = await opsMonitorService.vpsWriteFile({
        vps: 'local',
        path: tmpFile,
        content: 'line1\nline2\nline3\n',
        mode: '0600',
        permissionCeiling: 'default',
      });
      assert.equal(w1.bytesWritten, 18);
      assert.equal(w1.backupPath, null);

      const r1 = await opsMonitorService.vpsReadFile({
        vps: 'local',
        path: tmpFile,
        startLine: 2,
        maxLines: 2,
      });
      assert.equal(r1.content, 'line2\nline3');

      const w2 = await opsMonitorService.vpsWriteFile({
        vps: 'local',
        path: tmpFile,
        content: 'updated\n',
        backup: true,
        permissionCeiling: 'default',
      });
      assert.ok(w2.backupPath && w2.backupPath.startsWith(`${tmpFile}.bak.`));
    } finally {
      const fsMod = await import('node:fs');
      for (const f of fsMod.readdirSync('/tmp')) {
        if (f.startsWith(tmpFile.slice('/tmp/'.length))) {
          fsMod.rmSync(`/tmp/${f}`, { force: true });
        }
      }
    }
  } finally {
    opsMonitorService._resetForTests();
  }
});

test('a patrol that cannot ask about the nodes does not report them as recovered', async () => {
  opsMonitorService._resetForTests();
  opsMonitorService._setExecForTests(async () => ({ stdout: '', stderr: '' }));
  let reachable = true;
  opsMonitorService._setFetchForTests((async (input) => {
    if (!reachable) return new Response('err', { status: 503 });
    // One node that never reported, so it counts as offline.
    return Response.json({ status: 'success', data: String(input).endsWith('/api/nodes') ? [{ uuid: 'u-1', name: 'node' }] : [] });
  }) as typeof fetch);
  try {
    const nodeAlerts = async () => (await opsMonitorService.runPatrol()).alerts.filter((alert) => alert.source === 'vps').length;
    assert.equal(await nodeAlerts(), 1);
    reachable = false;
    assert.equal(await nodeAlerts(), 1);
  } finally {
    opsMonitorService._resetForTests();
  }
});
