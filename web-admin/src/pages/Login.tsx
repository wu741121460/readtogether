import { useState, type FormEvent } from 'react';
import { adminApi, AdminError, copyText } from '../api';
import { Icon } from '../icons';
import type { AdminInfo } from '../components';

type Step = 'password' | 'mfa' | 'enroll' | 'recovery';

export function LoginPage({ onAuthed }: { onAuthed: (admin: AdminInfo) => void }) {
  const [step, setStep] = useState<Step>('password');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [challenge, setChallenge] = useState('');
  const [secret, setSecret] = useState('');
  const [otpauthUrl, setOtpauthUrl] = useState('');
  const [recoveryCodes, setRecoveryCodes] = useState<string[]>([]);
  const [pendingAdmin, setPendingAdmin] = useState<AdminInfo | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);

  const run = async (fn: () => Promise<void>) => {
    if (busy) return;
    setErr('');
    setBusy(true);
    try {
      await fn();
    } catch (e: any) {
      setErr(e instanceof AdminError ? e.message : e?.message || '操作失败，请稍后重试');
    } finally {
      setBusy(false);
    }
  };

  const submitPassword = (e: FormEvent) => {
    e.preventDefault();
    run(async () => {
      if (!username.trim() || !password) throw new AdminError('请输入账号和密码', 400, 'INVALID_INPUT');
      const data = await adminApi<any>('/api/admin/auth/login', {
        method: 'POST',
        body: { username: username.trim(), password },
      });
      if (data.admin) {
        onAuthed(data.admin);
        return;
      }
      if (data.mfaRequired) {
        setChallenge(data.challenge);
        setCode('');
        setStep('mfa');
        return;
      }
      if (data.mfaSetupRequired) {
        setChallenge(data.challenge);
        setSecret(data.secret || '');
        setOtpauthUrl(data.otpauthUrl || '');
        setCode('');
        setStep('enroll');
        return;
      }
      throw new AdminError('登录响应异常，请重试', 500, 'BAD_RESPONSE');
    });
  };

  const submitMfa = (e: FormEvent) => {
    e.preventDefault();
    run(async () => {
      if (!code.trim()) throw new AdminError('请输入动态口令或恢复码', 400, 'INVALID_INPUT');
      try {
        const data = await adminApi<{ admin: AdminInfo }>('/api/admin/auth/login/mfa', {
          method: 'POST',
          body: { challenge, code: code.trim() },
        });
        onAuthed(data.admin);
      } catch (e2: any) {
        if (e2 instanceof AdminError && e2.code === 'CHALLENGE_EXPIRED') {
          setStep('password');
          setPassword('');
        }
        throw e2;
      }
    });
  };

  const submitEnroll = (e: FormEvent) => {
    e.preventDefault();
    run(async () => {
      if (!code.trim()) throw new AdminError('请输入验证器上的 6 位动态口令', 400, 'INVALID_INPUT');
      try {
        const data = await adminApi<{ admin: AdminInfo; recoveryCodes: string[] }>('/api/admin/auth/mfa/enroll', {
          method: 'POST',
          body: { challenge, code: code.trim() },
        });
        setPendingAdmin(data.admin);
        setRecoveryCodes(data.recoveryCodes || []);
        setCode('');
        setStep('recovery');
      } catch (e2: any) {
        if (e2 instanceof AdminError && e2.code === 'CHALLENGE_EXPIRED') {
          setStep('password');
          setPassword('');
        }
        throw e2;
      }
    });
  };

  const copySecret = async () => {
    const ok = await copyText(secret);
    setCopied(ok);
    setTimeout(() => setCopied(false), 1600);
  };

  const backToPassword = () => {
    setStep('password');
    setPassword('');
    setCode('');
    setChallenge('');
    setSecret('');
    setOtpauthUrl('');
    setErr('');
  };

  const errBox = err ? (
    <div className="form-err">
      <Icon name="alert" size={15} />
      <span>{err}</span>
    </div>
  ) : null;

  return (
    <div className="login-wrap">
      <div className="login-card">
        <div className="login-brand">
          <div className="brand-mark">读</div>
          <div>
            <b>共读 · 管理后台</b>
            <span>READTOGETHER ADMIN</span>
          </div>
        </div>

        {step === 'password' && (
          <>
            <h1>管理员登录</h1>
            <p className="lead">使用独立的后台管理员账号登录。若已开启动态口令，下一步会要求输入验证器上的 6 位数字。</p>
            {errBox}
            <form onSubmit={submitPassword}>
              <div className="field">
                <label htmlFor="lg-user">管理员账号</label>
                <input
                  id="lg-user"
                  className="inp"
                  autoComplete="username"
                  autoFocus
                  placeholder="例如 admin"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                />
              </div>
              <div className="field">
                <label htmlFor="lg-pass">登录密码</label>
                <input
                  id="lg-pass"
                  className="inp"
                  type="password"
                  autoComplete="current-password"
                  placeholder="请输入密码"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                />
              </div>
              <button type="submit" className="btn primary" disabled={busy}>
                {busy ? '正在验证…' : '登录'}
              </button>
            </form>
            <div className="login-foot">
              <b>安全提示：</b>仅限授权管理员使用；连续 5 次密码错误将锁定账号 15 分钟；登录与全部后台操作均写入审计日志。
            </div>
          </>
        )}

        {step === 'mfa' && (
          <>
            <h1>动态口令验证</h1>
            <p className="lead">
              请输入验证器应用（如 Google Authenticator、1Password 等）中为 <b>{username.trim() || '该账号'}</b> 生成的 6 位动态口令；
              手机不在身边时，也可以输入一个未使用过的一次性恢复码。
            </p>
            {errBox}
            <form onSubmit={submitMfa}>
              <div className="field">
                <label htmlFor="lg-code">动态口令 / 恢复码</label>
                <input
                  id="lg-code"
                  className="inp otp-input"
                  autoComplete="one-time-code"
                  autoFocus
                  placeholder="000000"
                  value={code}
                  onChange={(e) => setCode(e.target.value)}
                />
              </div>
              <button type="submit" className="btn primary" disabled={busy}>
                {busy ? '正在校验…' : '验证并登录'}
              </button>
            </form>
            <div style={{ marginTop: 12 }}>
              <button type="button" className="link" onClick={backToPassword}>
                返回重新输入账号密码
              </button>
            </div>
          </>
        )}

        {step === 'enroll' && (
          <>
            <h1>首次绑定动态口令</h1>
            <p className="lead">
              当前账号（超级管理员）必须开启 TOTP 二次验证。请在手机验证器应用中添加下面的密钥，然后输入应用显示的 6 位动态口令完成绑定。
            </p>
            {errBox}
            <div className="field">
              <label>
                手动添加密钥
                <em>基于时间 · 30 秒 · 6 位 · SHA1</em>
              </label>
              <div className="secret-inline">
                <span>{secret}</span>
                <button type="button" onClick={copySecret} title="复制密钥" aria-label="复制密钥">
                  <Icon name={copied ? 'check' : 'audit'} size={16} />
                </button>
              </div>
              {otpauthUrl && (
                <a className="link" href={otpauthUrl} style={{ wordBreak: 'break-all' }}>
                  在验证器应用中打开 otpauth 链接 ›
                </a>
              )}
            </div>
            <form onSubmit={submitEnroll}>
              <div className="field">
                <label htmlFor="lg-enroll">验证器上的 6 位动态口令</label>
                <input
                  id="lg-enroll"
                  className="inp otp-input"
                  autoComplete="one-time-code"
                  autoFocus
                  placeholder="000000"
                  value={code}
                  onChange={(e) => setCode(e.target.value)}
                />
              </div>
              <button type="submit" className="btn primary" disabled={busy}>
                {busy ? '正在校验…' : '校验并绑定'}
              </button>
            </form>
            <div style={{ marginTop: 12 }}>
              <button type="button" className="link" onClick={backToPassword}>
                返回重新登录
              </button>
            </div>
          </>
        )}

        {step === 'recovery' && (
          <>
            <h1>请保存一次性恢复码</h1>
            <p className="lead">动态口令已绑定。以下 8 个恢复码仅显示这一次，用于手机丢失时登录，每个只能使用一次。</p>
            <div className="recovery-grid">
              {recoveryCodes.map((c) => (
                <code key={c}>{c}</code>
              ))}
            </div>
            <div style={{ margin: '10px 0 14px' }}>
              <button
                type="button"
                className="link"
                onClick={async () => {
                  const ok = await copyText(recoveryCodes.join('\n'));
                  setCopied(ok);
                  setTimeout(() => setCopied(false), 1600);
                }}
              >
                <Icon name={copied ? 'check' : 'audit'} size={14} />
                {copied ? '已复制全部恢复码' : '复制全部恢复码'}
              </button>
            </div>
            <div className="warn-box">
              请将恢复码保存在离线安全的位置（如密码管理器或纸质记录），不要截图外发。全部用完后可由另一名超级管理员重置 MFA。
            </div>
            <button
              type="button"
              className="btn primary"
              onClick={() => pendingAdmin && onAuthed(pendingAdmin)}
            >
              我已妥善保存，进入后台
            </button>
          </>
        )}
      </div>
    </div>
  );
}
