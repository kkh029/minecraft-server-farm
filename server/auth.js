'use strict';
const crypto = require('crypto');
const { ADMIN_USERNAME } = require('./store');
const { HttpError } = require('./util');

// Browsers share cookies across ports on the same host, so the cookie name includes the portal's port —
// otherwise logging into a second portal on this PC would log you out of the first.
const COOKIE = `mcf_session_${Number(process.env.PORT) || 8080}`;
const SESSION_DAYS = 14;
const MAX_FAILS = 8;
const LOCK_MS = 10 * 60 * 1000;
const USERNAME_PATTERN = /^[a-z0-9_-]{3,32}$/;

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}

function verifyPassword(password, stored) {
  if (typeof password !== 'string' || password.length > 200) return false;
  const [, saltHex, hashHex] = /^scrypt\$([a-f0-9]{32})\$([a-f0-9]{128})$/.exec(stored || '') || [];
  if (!hashHex) return false;
  const expected = Buffer.from(hashHex, 'hex');
  const actual = crypto.scryptSync(password, Buffer.from(saltHex, 'hex'), expected.length);
  return crypto.timingSafeEqual(actual, expected);
}

function validateNewPassword(password) {
  if (typeof password !== 'string' || password.length < 8) throw new HttpError(400, '비밀번호는 8자 이상이어야 합니다.');
  if (password.length > 200) throw new HttpError(400, '비밀번호가 너무 깁니다.');
}

const normalizeUsername = (username) => typeof username === 'string' ? username.trim().toLowerCase() : '';
const accountView = ({ username, role }) => ({ username, role });

class Auth {
  constructor(store) {
    this.store = store;
    this.failures = new Map();
    this.registrations = new Map();
    this.revoked = new Map();
    setInterval(() => {
      const now = Date.now();
      for (const attempts of [this.failures, this.registrations]) {
        for (const [ip, entry] of attempts) if (entry.expires <= now) attempts.delete(ip);
      }
      for (const [token, expires] of this.revoked) if (expires <= now) this.revoked.delete(token);
    }, LOCK_MS).unref();
  }

  get setupRequired() {
    return !this.store.config.adminPasswordHash;
  }

  account(username) {
    if (username === ADMIN_USERNAME) {
      return this.setupRequired ? null : {
        username, role: 'admin', status: 'approved', passwordHash: this.store.config.adminPasswordHash,
      };
    }
    const account = this.store.accounts.get(username);
    return account ? { ...account, role: 'member' } : null;
  }

  // Including the account's current hash invalidates its sessions after a password change.
  sign(payload, account) {
    const key = `${this.store.config.sessionSecret}:${account.passwordHash}`;
    return crypto.createHmac('sha256', key).update(payload).digest('hex');
  }

  issue(res, req, account) {
    const expires = Date.now() + SESSION_DAYS * 86400000;
    const payload = `${account.username}.${expires}.${crypto.randomBytes(16).toString('hex')}`;
    const token = `${payload}.${this.sign(payload, account)}`;
    const secure = req.secure ? '; Secure' : '';
    res.setHeader('Set-Cookie', `${COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_DAYS * 86400}${secure}`);
  }

  clear(res) {
    res.setHeader('Set-Cookie', `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`);
  }

  token(req) {
    const part = (req.headers.cookie || '').split(';').map((s) => s.trim()).find((s) => s.startsWith(`${COOKIE}=`));
    return part?.slice(COOKIE.length + 1);
  }

  authenticate(token) {
    if (!token || this.revoked.has(token)) return null;
    const match = /^([a-z0-9_-]{3,32})\.(\d{13})\.([a-f0-9]{32})\.([a-f0-9]{64})$/.exec(token);
    if (!match || Number(match[2]) <= Date.now()) return null;
    const [, username, expires, nonce, sig] = match;
    const account = this.account(username);
    if (account?.status !== 'approved') return null;
    const expected = this.sign(`${username}.${expires}.${nonce}`, account);
    return crypto.timingSafeEqual(Buffer.from(sig, 'hex'), Buffer.from(expected, 'hex')) ? accountView(account) : null;
  }

  logout(token) {
    if (this.authenticate(token)) this.revoked.set(token, Number(token.split('.')[1]));
  }

  checkLimit(attempts, ip, action) {
    const entry = attempts.get(ip);
    if (!entry) return;
    const remaining = entry.expires - Date.now();
    if (remaining <= 0) attempts.delete(ip);
    else if (entry.count >= MAX_FAILS) {
      throw new HttpError(429, `${action} 시도가 너무 많습니다. ${Math.ceil(remaining / 60000)}분 후에 다시 시도하세요.`);
    }
  }

  recordAttempt(attempts, ip) {
    const count = (attempts.get(ip)?.count || 0) + 1;
    attempts.set(ip, { count, expires: Date.now() + LOCK_MS });
  }

  setup(password) {
    if (!this.setupRequired) throw new HttpError(409, '이미 관리자 비밀번호가 설정되어 있습니다.');
    validateNewPassword(password);
    this.store.saveConfig({ ...this.store.config, adminPasswordHash: hashPassword(password) });
    return this.account(ADMIN_USERNAME);
  }

  register(ip, input) {
    if (this.setupRequired) throw new HttpError(409, '관리자 초기 설정을 마친 뒤 가입할 수 있습니다.');
    this.checkLimit(this.registrations, ip, '가입 신청');
    const username = normalizeUsername(input?.username);
    if (!USERNAME_PATTERN.test(username)) throw new HttpError(400, '아이디는 영문, 숫자, 밑줄(_), 하이픈(-)으로 3~32자 입력하세요.');
    if (this.account(username)) throw new HttpError(409, '이미 사용 중이거나 가입 신청한 아이디입니다.');
    validateNewPassword(input?.password);
    this.recordAttempt(this.registrations, ip);
    this.store.saveAccount({ username, passwordHash: hashPassword(input.password), status: 'pending', requestedAt: new Date().toISOString() });
  }

  pendingAccounts() {
    return [...this.store.accounts.values()]
      .filter((a) => a.status === 'pending')
      .map(({ username, requestedAt }) => ({ username, requestedAt }));
  }

  approvedAccounts() {
    return [...this.store.accounts.values()]
      .filter((a) => a.status === 'approved')
      .map(({ username, approvedAt }) => ({ username, approvedAt }));
  }

  approve(username) {
    const account = this.store.accounts.get(username);
    if (!account) throw new HttpError(404, '가입 신청을 찾을 수 없습니다.');
    if (account.status === 'pending') {
      this.store.saveAccount({ ...account, status: 'approved', approvedAt: new Date().toISOString() });
    }
  }

  // Rejects a pending request or deletes an approved account; returns how many servers passed to the admin.
  // The account's sessions end by themselves: authenticate() no longer finds it, and a later account with the
  // same name has another password hash, so old cookies don't match it either.
  remove(username) {
    if (username === ADMIN_USERNAME) throw new HttpError(400, 'admin 계정은 삭제할 수 없습니다.');
    return this.store.removeAccount(username, ADMIN_USERNAME);
  }

  // A member deleting their own account. The password is asked again so that a session left open on someone
  // else's screen can't do it; wrong guesses count towards the same lockout as failed logins.
  withdraw(ip, username, password) {
    if (username === ADMIN_USERNAME) throw new HttpError(400, 'admin 계정은 탈퇴할 수 없습니다.');
    this.checkLimit(this.failures, ip, '비밀번호 확인');
    if (!verifyPassword(password, this.account(username).passwordHash)) {
      this.recordAttempt(this.failures, ip);
      throw new HttpError(400, '비밀번호가 올바르지 않습니다.');
    }
    return this.remove(username);
  }

  login(ip, username, password) {
    this.checkLimit(this.failures, ip, '로그인');
    const account = this.account(normalizeUsername(username));
    if (!verifyPassword(password, account?.passwordHash || this.store.config.adminPasswordHash) || !account) {
      this.recordAttempt(this.failures, ip);
      throw new HttpError(401, '아이디 또는 비밀번호가 올바르지 않습니다.');
    }
    if (account.status !== 'approved') throw new HttpError(403, '관리자가 가입 신청을 승인하면 로그인할 수 있습니다.');
    return account;
  }

  changePassword(username, current, next) {
    const account = this.account(username);
    if (!verifyPassword(current, account.passwordHash)) throw new HttpError(400, '현재 비밀번호가 올바르지 않습니다.');
    validateNewPassword(next);
    const passwordHash = hashPassword(next);
    if (account.role === 'admin') this.store.saveConfig({ ...this.store.config, adminPasswordHash: passwordHash });
    else this.store.saveAccount({ ...this.store.accounts.get(username), passwordHash });
    return { ...account, passwordHash };
  }

  middleware() {
    return (req, res, next) => {
      req.sessionToken = this.token(req);
      req.account = this.authenticate(req.sessionToken);
      if (req.account) return next();
      res.status(401).json({ error: '로그인이 필요합니다.' });
    };
  }
}

module.exports = { Auth, accountView, normalizeUsername };
