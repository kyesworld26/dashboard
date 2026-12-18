'use strict';
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

function parsePackageUpdates(output, manager) {
  return String(output || '').split(/\r?\n/).map(line => {
    if (manager === 'apt') {
      const match = line.match(/^([^/]+)\/\S+\s+(\S+).*\[upgradable from: ([^\]]+)\]/);
      return match ? { name: match[1], available: match[2], installed: match[3] } : null;
    }
    const fields = line.trim().split(/\s+/);
    return fields.length >= 3 && /^[\w+.-]+\.[\w]+$/.test(fields[0])
      ? { name: fields[0], available: fields[1], installed: null } : null;
  }).filter(Boolean);
}

// Read-only diagnostics and a bounded view of container and host logs.
// The hub authorizes the server before proxying these routes to this agent.
function register(app, { DOCKER, mainCompose, execCmd, hostExec, shQuote, getDockerStatus, queryDockerContainers, streamCommand }) {
  const nativeHost = process.platform === 'linux' && !fs.existsSync('/.dockerenv');
  const packageManager = nativeHost && (fs.existsSync('/usr/bin/dnf') || fs.existsSync('/bin/dnf')) ? 'dnf'
    : nativeHost && (fs.existsSync('/usr/bin/apt-get') || fs.existsSync('/bin/apt-get')) ? 'apt' : null;

  app.get('/api/maintenance/updates', async (_req, res) => {
    const agentVersion = require('./package.json').version;
    let installedRev = null;
    try { installedRev = fs.readFileSync(path.join(__dirname, '.installed-rev'), 'utf8').trim(); } catch {}
    const latestRev = process.env.AGENT_DISABLE_REMOTE_UPDATE_CHECK === 'true' ? null : await new Promise(resolve => {
      execFile('git', ['ls-remote', 'https://github.com/kyesworld26/dashboard.git', 'refs/heads/main'],
        { timeout: 8000 }, (err, stdout) => resolve(err ? null : stdout.trim().split(/\s+/)[0] || null));
    });
    let packageUpdates = [];
    let packageTotal = 0;
    let packageError = null;
    if (packageManager) {
      try {
        const command = packageManager === 'dnf' ? 'dnf -C -q list --upgrades' : 'apt list --upgradable 2>/dev/null';
        const { stdout } = await execCmd(command, 30000);
        const parsed = parsePackageUpdates(stdout, packageManager);
        packageTotal = parsed.length;
        packageUpdates = parsed.slice(0, 500);
      } catch (err) { packageError = String(err.message).slice(0, 200); }
    } else {
      packageError = nativeHost ? 'Neither DNF nor APT is available on this host.' : 'OS package actions require the agent to run directly on a Linux host.';
    }
    let images = [];
    try {
      const { stdout } = await execCmd(`${DOCKER} compose -f ${shQuote(mainCompose())} config --images`, 15000);
      images = [...new Set(stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean))].slice(0, 200);
    } catch {}
    res.json({ success: true, checkedAt: new Date().toISOString(), agentVersion, installedRev,
      latestRev, packageManager, packageUpdates, packageTotal, packageError, canManagePackages: Boolean(packageManager) && !packageError, images });
  });

  app.post('/api/maintenance/updates/:action', (req, res) => {
    if (!packageManager) return res.status(501).json({ success: false, error: 'DNF or APT on a native Linux host is required.' });
    if (req.params.action === 'refresh') return streamCommand(res, packageManager === 'dnf' ? 'dnf makecache --refresh' : 'apt-get update', 'package refresh', 300000);
    if (req.params.action === 'upgrade') return streamCommand(res, packageManager === 'dnf' ? 'dnf upgrade -y' : 'DEBIAN_FRONTEND=noninteractive apt-get upgrade -y', 'package upgrade', 900000);
    res.status(404).json({ success: false, error: 'Unknown update action.' });
  });
  app.get('/api/maintenance/checks', async (_req, res) => {
    const checks = [];
    const docker = await getDockerStatus();
    checks.push({ id: 'docker', label: 'Docker daemon', status: docker.running ? 'ok' : 'error', detail: docker.running ? 'Docker is responding.' : docker.error || 'Docker is unavailable.' });

    try {
      await execCmd(`${DOCKER} compose -f ${shQuote(mainCompose())} config --quiet`, 15000);
      checks.push({ id: 'compose', label: 'Compose configuration', status: 'ok', detail: 'The active Compose file is valid.' });
    } catch (err) {
      checks.push({ id: 'compose', label: 'Compose configuration', status: 'error', detail: String(err.stderr || err.message).trim().slice(0, 500) });
    }

    try {
      const { stdout } = await hostExec('df -P -k /', 10000);
      const fields = stdout.trim().split('\n').at(-1)?.trim().split(/\s+/) || [];
      const percent = Number.parseInt(fields[4], 10);
      if (!Number.isFinite(percent)) throw new Error('Could not read disk usage.');
      checks.push({ id: 'disk', label: 'Root disk', status: percent >= 90 ? 'error' : percent >= 80 ? 'warning' : 'ok', detail: `${percent}% used; ${fields[3]} KiB available.` });
    } catch (err) {
      checks.push({ id: 'disk', label: 'Root disk', status: 'warning', detail: String(err.message).slice(0, 200) });
    }
    res.json({ success: true, checkedAt: new Date().toISOString(), checks });
  });

  app.get('/api/maintenance/logs', async (req, res) => {
    const source = String(req.query.source || 'containers');
    const tail = Math.min(Math.max(Number.parseInt(req.query.tail, 10) || 100, 1), 500);
    if (source === 'journal') {
      if (process.platform !== 'linux') return res.status(501).json({ error: 'Host journal is available on Linux only.' });
      try {
        const { stdout, stderr } = await hostExec(`journalctl --no-pager -o short-iso -n ${tail}`, 20000);
        return res.json({ success: true, source, output: (stdout || stderr).slice(-500000) });
      } catch (err) {
        return res.status(502).json({ error: String(err.stderr || err.message).trim().slice(0, 300) });
      }
    }

    const inventory = await queryDockerContainers();
    if (!inventory.available) return res.status(502).json({ error: inventory.error || 'Docker is unavailable.' });
    const containers = inventory.containers.filter(c => c.ID && c.Names);
    const selected = source === 'containers' ? containers : containers.filter(c => c.ID === source);
    if (source !== 'containers' && !selected.length) return res.status(404).json({ error: 'Container not found.' });
    const lines = [];
    const failures = [];
    // Limit simultaneous Docker CLI calls, but include every container. Each
    // container has a bounded tail and the response has a final display cap.
    for (let i = 0; i < selected.length; i += 5) {
      const batch = await Promise.all(selected.slice(i, i + 5).map(async c => {
        try {
          const { stdout, stderr } = await execCmd(`${DOCKER} logs --timestamps --tail ${source === 'containers' ? Math.min(tail, 50) : tail} ${shQuote(c.ID)} 2>&1`, 15000);
          return { name: c.Names, output: stdout || stderr || '' };
        } catch (err) { return { name: c.Names, error: String(err.stderr || err.message).trim().slice(0, 200) }; }
      }));
      for (const result of batch) {
        if (result.error) { failures.push(`${result.name}: ${result.error}`); continue; }
        for (const line of result.output.split(/\r?\n/).filter(Boolean)) {
          lines.push({ time: line.match(/^\S+/)?.[0] || '', name: result.name, line: line.slice(0, 2000) });
        }
      }
    }
    lines.sort((a, b) => a.time.localeCompare(b.time));
    const visible = lines.slice(-2000);
    res.json({ success: true, source, containerCount: selected.length, truncated: lines.length > visible.length,
      failures, output: visible.map(item => `[${item.name}] ${item.line}`).join('\n') });
  });
}

module.exports = { register, parsePackageUpdates };
