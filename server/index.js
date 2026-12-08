'use strict';
const express = require('express');
const { PUBLIC_DIR } = require('./paths');
const { HttpError } = require('./util');
const { Store } = require('./store');
const { Auth, accountView, normalizeUsername } = require('./auth');
const { BdsManager } = require('./bds');
const { JavaManager, supportsProtect, PROTECT_MIN_VERSION } = require('./java');
const { Manager } = require('./manager');
const { FirewallCheck } = require('./firewall');
const properties = require('./properties');
const instance = require('./instance');
const system = require('./system');
const { compareVersions } = require('./util');

const PORT = Number(process.env.PORT) || 8080;
const HOST = process.env.HOST || '0.0.0.0';
// Reverse proxies (e.g. nginx doing HTTPS) whose X-Forwarded-For / X-Forwarded-Proto headers are believed.
// Comma-separated IPs or subnets. Unset = no proxy is trusted and headers are ignored, so they can't be spoofed.
const TRUST_PROXY = (process.env.TRUST_PROXY || '').split(',').map((s) => s.trim()).filter(Boolean);

const store = new Store();
const auth = new Auth(store);
const bds = new BdsManager(store);
const java = new JavaManager(store);
const manager = new Manager(store, bds, java);
const firewall = new FirewallCheck(() => java.runtimes().map((r) => r.java));

const app = express();
app.disable('x-powered-by');
if (TRUST_PROXY.length) {
  try {
    app.set('trust proxy', TRUST_PROXY);
  } catch (err) {
    console.error(`TRUST_PROXY 값이 올바르지 않습니다 (${process.env.TRUST_PROXY}): ${err.message}`);
    process.exit(1);
  }
}
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
  );
  next();
});
app.use(express.json({ limit: '64kb' }));
app.use(express.static(PUBLIC_DIR, { index: 'index.html', maxAge: 0 }));
app.use('/api', (req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
// With TRUST_PROXY set, req.ip is the real visitor from X-Forwarded-For; otherwise it is the socket address.
// Behind a proxy without it, every visitor would share the proxy's IP and one lockout would lock out everyone.
const clientIp = (req) => req.ip || req.socket.remoteAddress || 'unknown';

// ---------- auth ----------
app.get('/api/auth/status', (req, res) => {
  const account = auth.authenticate(auth.token(req));
  res.json({ setupRequired: auth.setupRequired, authenticated: Boolean(account), account });
});

app.post('/api/auth/setup', (req, res) => {
  const account = auth.setup(req.body?.password);
  auth.issue(res, req, account);
  res.json({ account: accountView(account) });
});

app.post('/api/auth/login', (req, res) => {
  const account = auth.login(clientIp(req), req.body?.username, req.body?.password);
  auth.issue(res, req, account);
  res.json({ account: accountView(account) });
});

app.post('/api/auth/register', (req, res) => {
  auth.register(clientIp(req), req.body);
  scheduleState();
  res.status(201).json({ status: 'pending' });
});

app.post('/api/auth/logout', (req, res) => {
  const token = auth.token(req);
  auth.logout(token);
  auth.clear(res);
  res.json({ ok: true });
  for (const [stream, sessionToken] of clients) if (sessionToken === token) stream.end();
});

app.use('/api', auth.middleware());

app.post('/api/auth/password', (req, res) => {
  const account = auth.changePassword(req.account.username, req.body?.current, req.body?.next);
  auth.issue(res, req, account);
  scheduleState();
  res.json({ ok: true });
});

// A member leaving on their own. Their servers pass to the admin, as when the admin deletes the account.
app.post('/api/auth/withdraw', (req, res) => {
  const transferred = auth.withdraw(clientIp(req), req.account.username, req.body?.password);
  auth.clear(res);
  scheduleState();
  res.json({ ok: true, transferred });
});

function requireAdmin(req, res, next) {
  if (req.account.role !== 'admin') throw new HttpError(403, '관리자만 사용할 수 있습니다.');
  next();
}

// Approved accounts with how many servers each owns (what deleting the account would hand to the admin).
function memberAccounts() {
  return auth.approvedAccounts().map((a) => ({
    ...a, servers: store.servers.filter((s) => s.owner === a.username).length,
  }));
}

app.use('/api/admin', requireAdmin);
app.get('/api/admin/accounts', (req, res) => res.json({ pending: auth.pendingAccounts(), members: memberAccounts() }));
app.post('/api/admin/accounts/:username/approve', (req, res) => {
  auth.approve(req.params.username);
  scheduleState();
  res.json({ ok: true });
});
// Rejects a pending request or deletes an approved account. The state push that follows closes that account's
// live streams (streamAccount).
app.delete('/api/admin/accounts/:username', (req, res) => {
  const transferred = auth.remove(normalizeUsername(req.params.username));
  scheduleState();
  res.json({ ok: true, transferred });
});

// ---------- state ----------
function hosts() {
  const lan = system.lanAddresses();
  return {
    lan: store.config.lanHost || lan[0]?.address || '127.0.0.1',
    lanCandidates: lan,
    public: store.config.publicHost || '',
  };
}

function portalSettings() {
  const c = store.config;
  return {
    maxConcurrent: c.maxConcurrent,
    estRamPerServerGB: c.estRamPerServerGB,
    publicHost: c.publicHost,
    lanHost: c.lanHost,
    portBase: c.portBase,
    udpPortBase: c.udpPortBase,
    javaPortBase: c.javaPortBase,
    authTimeoutSec: c.authTimeoutSec,
    authMaxFails: c.authMaxFails,
  };
}

function sharedSnapshot() {
  const { lan, public: publicHost } = hosts();
  const { portBase, javaPortBase, eulaAcceptedAt } = store.config;
  const { current, task } = bds.view();
  const { platformSupported, latest, releases, installed, protectMinVersion } = java.view();
  const { used, max } = manager.slots();
  return {
    capturedAt: Date.now(),
    settings: { portBase, javaPortBase },
    slots: { used, max },
    bds: { current, task: task && { phase: task.phase, version: task.version } },
    java: { platformSupported, latest, releases, installed, protectMinVersion },
    eulaAcceptedAt,
    hosts: { lan, public: publicHost },
    openServers: store.servers.flatMap((server) => manager.openServerView(server) || []),
  };
}

function canManageServer(server, username) {
  return Boolean(server && (server.owner === username || server.managers.includes(username)));
}

function snapshotFor(account, shared, disk) {
  const servers = store.servers.filter((s) => canManageServer(s, account.username)).map((s) => manager.serverView(s));
  const state = { ...shared, account, servers };
  if (account.role !== 'admin') return state;
  return {
    ...state,
    system: { ...system.specs(), disk },
    settings: portalSettings(),
    slots: manager.slots(),
    bds: bds.view(),
    java: java.view(),
    firewall: firewall.state,
    hosts: hosts(),
    pendingAccounts: auth.pendingAccounts(),
    memberAccounts: memberAccounts(),
  };
}

app.get('/api/state', wrap(async (req, res) => {
  const disk = req.account.role === 'admin' ? await system.diskInfo() : null;
  if (!auth.authenticate(req.sessionToken)) throw new HttpError(401, '로그인이 필요합니다.');
  res.json(snapshotFor(req.account, sharedSnapshot(), disk));
}));

// ---------- live updates (Server-Sent Events) ----------
const clients = new Map(); // response -> session token
let stateTimer = null;
let pendingLogs = new Map();
let logTimer = null;

function send(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function streamAccount(res, token) {
  if (res.destroyed || res.writableEnded) return null;
  const account = auth.authenticate(token);
  if (!account) res.end();
  return account;
}

function scheduleState() {
  if (stateTimer || !clients.size) return;
  stateTimer = setTimeout(async () => {
    try {
      const hasAdmin = [...clients.values()].some((token) => auth.authenticate(token)?.role === 'admin');
      const disk = hasAdmin ? await system.diskInfo() : null;
      const shared = sharedSnapshot();
      for (const [res, token] of clients) {
        const account = streamAccount(res, token);
        if (account) send(res, 'state', snapshotFor(account, shared, disk));
      }
    } catch (err) {
      console.error('서버 상태를 보내지 못했습니다.', err);
    } finally {
      stateTimer = null;
    }
  }, 150);
}

manager.on('change', scheduleState);
bds.on('change', scheduleState);
java.on('change', scheduleState);
firewall.on('change', scheduleState);
// A newly installed Java runtime is a new java.exe for Windows Firewall.
let knownRuntimes = java.runtimes().length;
java.on('change', () => {
  const n = java.runtimes().length;
  if (n !== knownRuntimes) {
    knownRuntimes = n;
    firewall.check().catch(() => {});
  }
});
manager.on('log', (id, entry) => {
  if (!clients.size) return;
  if (!pendingLogs.has(id)) pendingLogs.set(id, []);
  pendingLogs.get(id).push(entry);
  if (!logTimer) {
    logTimer = setTimeout(() => {
      logTimer = null;
      const batch = pendingLogs;
      pendingLogs = new Map();
      for (const [res, token] of clients) {
        const account = streamAccount(res, token);
        if (!account) continue;
        for (const [sid, lines] of batch) {
          if (canManageServer(store.getServer(sid), account.username)) send(res, 'log', { id: sid, lines });
        }
      }
    }, 200);
  }
});
setInterval(scheduleState, 3000).unref(); // keeps CPU/RAM figures fresh

app.get('/api/events', wrap(async (req, res) => {
  const disk = req.account.role === 'admin' ? await system.diskInfo() : null;
  if (res.destroyed) return;
  if (!auth.authenticate(req.sessionToken)) throw new HttpError(401, '로그인이 필요합니다.');
  const state = snapshotFor(req.account, sharedSnapshot(), disk);
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write('retry: 3000\n\n');
  clients.set(res, req.sessionToken);
  send(res, 'state', state);
  const ping = setInterval(() => res.write(': ping\n\n'), 25000);
  res.on('close', () => {
    clearInterval(ping);
    clients.delete(res);
  });
}));

// ---------- settings ----------
function numberIn(v, min, max, label, integer = true) {
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max || (integer && !Number.isInteger(n))) {
    throw new HttpError(400, `${label} 값은 ${min}~${max} 사이여야 합니다.`);
  }
  return n;
}

app.put('/api/settings', requireAdmin, (req, res) => {
  const b = req.body || {};
  const c = store.config;
  const next = {};
  if (b.estRamPerServerGB !== undefined) next.estRamPerServerGB = numberIn(b.estRamPerServerGB, 0.25, 16, '서버당 예상 메모리', false);
  if (b.maxConcurrent !== undefined) {
    if (b.maxConcurrent === null || b.maxConcurrent === 'auto') next.maxConcurrent = null;
    else {
      const rec = system.recommend(next.estRamPerServerGB ?? c.estRamPerServerGB);
      next.maxConcurrent = numberIn(b.maxConcurrent, 1, rec.hardMax, '동시 실행 수');
    }
  }
  if (b.publicHost !== undefined) {
    const v = String(b.publicHost).trim();
    if (v.length > 253 || !/^[A-Za-z0-9.\-:[\]]*$/.test(v)) throw new HttpError(400, '외부 주소는 도메인이나 IP 주소만 입력할 수 있습니다.');
    next.publicHost = v;
  }
  if (b.lanHost !== undefined) {
    const v = String(b.lanHost).trim();
    if (v.length > 253 || !/^[A-Za-z0-9.\-:[\]]*$/.test(v)) throw new HttpError(400, 'LAN 주소가 올바르지 않습니다.');
    next.lanHost = v;
  }
  if (b.portBase !== undefined) next.portBase = numberIn(b.portBase, 1024, 65000, '시작 포트');
  if (b.udpPortBase !== undefined) next.udpPortBase = numberIn(b.udpPortBase, 1024, 65000, 'UDP 시작 포트');
  if (b.javaPortBase !== undefined) next.javaPortBase = numberIn(b.javaPortBase, 1024, 65000, 'Java 시작 포트');
  if (b.authTimeoutSec !== undefined) next.authTimeoutSec = numberIn(b.authTimeoutSec, 30, 600, '인증 제한 시간');
  if (b.authMaxFails !== undefined) next.authMaxFails = numberIn(b.authMaxFails, 1, 20, '비밀번호 오류 허용 횟수');
  Object.assign(c, next);
  store.saveConfig();
  scheduleState();
  res.json({ ok: true, settings: portalSettings() });
});

// ---------- Windows Firewall (read-only check) ----------
app.post('/api/firewall/check', requireAdmin, wrap(async (req, res) => res.json(await firewall.check())));

// ---------- Bedrock Dedicated Server versions ----------
app.get('/api/bds/latest', requireAdmin, wrap(async (req, res) => {
  await bds.checkLatest(true);
  scheduleState();
  res.json(bds.view());
}));

app.post('/api/bds/install', requireAdmin, wrap(async (req, res) => {
  const task = await bds.installLatest({ agreeEula: req.body?.agreeEula === true });
  res.status(202).json({ task });
}));

app.put('/api/bds/current', requireAdmin, (req, res) => {
  bds.setCurrent(String(req.body?.version || ''));
  res.json(bds.view());
});

// ---------- Java Edition versions ----------
app.get('/api/java/versions', requireAdmin, wrap(async (req, res) => {
  await java.checkVersions(true);
  scheduleState();
  res.json(java.view());
}));

// Downloads a version ahead of its first start (it is also downloaded automatically when a server needs it).
app.post('/api/java/install', requireAdmin, (req, res) => {
  const version = String(req.body?.version || '');
  if (!java.isValidVersion(version)) throw new HttpError(400, '내려받을 수 없는 버전입니다.');
  acceptEula(req.body);
  if (!store.config.eulaAcceptedAt) throw new HttpError(400, 'Minecraft EULA에 동의해야 내려받을 수 있습니다.');
  java.ensure(version).catch(() => { /* shown through the task's error */ });
  res.status(202).json({ ok: true });
});

// The Minecraft EULA covers both editions; agreeing once (here or when installing BDS) is enough.
function acceptEula(body) {
  if (body?.agreeEula === true && !store.config.eulaAcceptedAt) {
    store.config.eulaAcceptedAt = new Date().toISOString();
    store.saveConfig();
  }
}

// ---------- servers ----------
function requireStopped(id) {
  if (manager.isActive(id)) throw new HttpError(409, '서버를 정지한 뒤에 바꿀 수 있습니다.');
}

// The game version a server's settings are checked against.
const versionFor = (edition, javaVersion) => (edition === 'java' ? javaVersion : bds.currentVersion());

// Every server.properties option of a server version, for the "전체 서버 설정" form.
app.get('/api/server-properties', (req, res) => {
  const edition = req.query.edition === 'java' ? 'java' : 'bedrock';
  const version = versionFor(edition, String(req.query.version || ''));
  const s = properties.schema(edition, version);
  if (!s) {
    throw new HttpError(409, edition === 'java'
      ? `Java ${version} 서버 프로그램을 내려받은 뒤에 전체 설정을 볼 수 있습니다. 서버를 처음 실행할 때 자동으로 받고, 설정 → Java 서버에서 미리 받을 수도 있습니다.`
      : '서버 프로그램(BDS)이 설치되어 있어야 상세 설정을 볼 수 있습니다.');
  }
  res.json(s);
});

// Checks what only the API layer knows about: the Java version list, the password check's minimum version,
// and the server.properties options of the version the server will run.
function checkServerBody(body, existing) {
  if (!body || typeof body !== 'object') throw new HttpError(400, '잘못된 요청입니다.');
  const edition = existing?.edition ?? (body.edition === 'java' ? 'java' : 'bedrock');
  const out = { ...body };
  if (edition === 'java') {
    const version = String(body.javaVersion ?? existing?.javaVersion ?? '');
    if (body.javaVersion !== undefined && !java.isValidVersion(version)) throw new HttpError(400, `Java Edition ${version || '(없음)'} 버전은 쓸 수 없습니다.`);
    const protect = body.protect ?? existing?.protect ?? true;
    if (protect && version && !supportsProtect(version)) {
      throw new HttpError(400, `Java 서버의 비밀번호 보호는 ${PROTECT_MIN_VERSION} 이상에서만 쓸 수 있습니다. 버전을 올리거나 비밀번호 보호를 끄세요.`);
    }
    if (existing && body.javaVersion !== undefined) {
      const last = instance.lastVersion(existing.id);
      if (last && compareVersions(version, last) < 0 && instance.worldExists(existing.id, 'java')) {
        throw new HttpError(400, `이 월드는 ${last}에서 실행된 적이 있어 더 낮은 버전으로 바꿀 수 없습니다.`);
      }
    }
    acceptEula(body);
  }
  delete out.agreeEula;
  if (body.extraProperties !== undefined) {
    out.extraProperties = properties.validate(edition, versionFor(edition, body.javaVersion ?? existing?.javaVersion), body.extraProperties);
  }
  return out;
}

app.post('/api/servers', (req, res) => {
  const server = store.createServer(checkServerBody(req.body, null), req.account.username);
  scheduleState();
  res.status(201).json(manager.serverView(server));
});

function requireManagedServer(id, username) {
  const server = store.getServer(id);
  if (!canManageServer(server, username)) throw new HttpError(404, '서버를 찾을 수 없습니다.');
  return server;
}

function checkServerOwner(req) {
  if (req.minecraftServer.owner !== req.account.username) throw new HttpError(403, '서버 소유자만 변경할 수 있습니다.');
}

function requireServerOwner(req, res, next) {
  checkServerOwner(req);
  next();
}

app.use('/api/servers/:id', (req, res, next) => {
  req.minecraftServer = requireManagedServer(req.params.id, req.account.username);
  next();
});

app.patch('/api/servers/:id', (req, res) => {
  const existing = req.minecraftServer;
  if (req.body?.visibility !== undefined) checkServerOwner(req);
  requireStopped(req.params.id);
  const server = store.updateServer(req.params.id, checkServerBody(req.body, existing));
  scheduleState();
  res.json(manager.serverView(server));
});

app.put('/api/servers/:id/visibility', requireServerOwner, (req, res) => {
  const server = store.updateServer(req.params.id, { visibility: req.body?.visibility ?? null });
  scheduleState();
  res.json(manager.serverView(server));
});

app.post('/api/servers/:id/managers', requireServerOwner, (req, res) => {
  const username = normalizeUsername(req.body?.username);
  if (auth.account(username)?.status !== 'approved') throw new HttpError(400, '승인된 계정 아이디를 입력하세요.');
  if (username === req.minecraftServer.owner) throw new HttpError(400, '서버 소유자는 이미 관리 권한이 있습니다.');
  const { managers } = store.setServerManager(req.params.id, username, true);
  scheduleState();
  res.json({ managers });
});

app.delete('/api/servers/:id/managers/:username', requireServerOwner, (req, res) => {
  const { managers } = store.setServerManager(req.params.id, normalizeUsername(req.params.username), false);
  scheduleState();
  res.json({ managers });
});

app.delete('/api/servers/:id', requireServerOwner, (req, res) => {
  requireStopped(req.params.id);
  const trashed = instance.moveToTrash(req.params.id);
  store.removeServer(req.params.id);
  manager.forget(req.params.id);
  scheduleState();
  res.json({ ok: true, trashed });
});

app.post('/api/servers/:id/start', wrap(async (req, res) => {
  await manager.start(req.params.id);
  res.json(manager.serverView(requireManagedServer(req.params.id, req.account.username)));
}));

app.post('/api/servers/:id/stop', wrap(async (req, res) => {
  await manager.stop(req.params.id);
  res.json({ ok: true });
}));

app.post('/api/servers/:id/kill', (req, res) => {
  manager.kill(req.params.id);
  res.json({ ok: true });
});

app.post('/api/servers/:id/pin', (req, res) => {
  res.json({ pin: manager.newPin(req.params.id) });
});

app.post('/api/servers/:id/command', (req, res) => {
  manager.command(req.params.id, req.body?.command);
  res.json({ ok: true });
});

app.post('/api/servers/:id/kick', (req, res) => {
  manager.kickPlayer(req.params.id, req.body?.name);
  res.json({ ok: true });
});

app.get('/api/servers/:id/logs', (req, res) => {
  res.json({ lines: manager.logs(req.params.id, Number(req.query.since) || 0) });
});

app.use('/api', (req, res) => res.status(404).json({ error: '없는 API입니다.' }));

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  const status = err.status || (err.type === 'entity.parse.failed' ? 400 : 500);
  if (status >= 500) console.error(err);
  res.status(status).json({ error: status >= 500 && !(err instanceof HttpError) ? `서버 오류: ${err.message}` : err.message });
});

// ---------- startup / shutdown ----------
let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) {
    console.log('강제 종료합니다. 실행 중이던 서버는 백그라운드에서 계속 돌아갑니다.');
    process.exit(1);
  }
  shuttingDown = true;
  console.log(`\n${signal}: 실행 중인 마인크래프트 서버를 정지하는 중… (한 번 더 누르면 강제 종료)`);
  await manager.shutdown();
  process.exit(0);
}
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) process.on(sig, () => shutdown(sig));

manager.recoverOrphans().catch((err) => console.error('이전 실행 정보 복구 실패:', err.message));
bds.checkLatest().catch(() => {});
java.checkVersions().then(scheduleState, () => {});
firewall.check().catch(() => {});

app.listen(PORT, HOST, () => {
  const lan = system.lanAddresses().filter((a) => !a.virtual);
  console.log('마인크래프트 서버 팜 포털이 시작되었습니다.');
  console.log(`  이 PC:  http://localhost:${PORT}`);
  if (TRUST_PROXY.length) console.log(`  신뢰하는 프록시: ${TRUST_PROXY.join(', ')}`);
  for (const a of lan) console.log(`  LAN:    http://${a.address}:${PORT}  (${a.iface})`);
  if (auth.setupRequired) console.log('  처음 접속하면 관리자 비밀번호를 설정합니다.');
});
