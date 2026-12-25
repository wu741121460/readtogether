import { useCallback, useEffect, useState } from 'react';
import { adminApi, avatarColorOf, fmtAgo, fmtTime, initialOf } from '../api';
import { ActionModal, Empty, Loading, Pill, SecretModal, useAdmin } from '../components';
import { Icon } from '../icons';

export function AdminsPage() {
  const { can, admin, toast } = useAdmin();
  const [admins, setAdmins] = useState<any[]>([]);
  const [roles, setRoles] = useState<any[]>([]);
  const [permissions, setPermissions] = useState<any[]>([]);
  const [groups, setGroups] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  const [action, setAction] = useState<any>(null);
  const [secret, setSecret] = useState<{ title: string; desc?: string; items: { label: string; value: string }[]; warning?: string; notice?: string } | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [a, r] = await Promise.all([adminApi('/api/admin/admins'), adminApi('/api/admin/roles')]);
      setAdmins(a.admins || []);
      setRoles(r.roles || []);
      setPermissions(r.permissions || []);
      setGroups(r.groups || []);
      setErr('');
    } catch (e: any) {
      setErr(e?.message || '加载失败');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const roleOptions = roles.map((r) => ({ value: r.key, label: `${r.label}（${r.key}）` }));
  const canManage = can('admin:manage');

  let modal: any = null;
  if (action) {
    if (action.kind === 'create') {
      modal = {
        title: '新建管理员',
        desc: '新管理员创建后立即可登录；未指定密码时会自动生成 14 位一次性临时密码，首次登录后需修改密码。',
        needStepUp: true,
        submitLabel: '创建管理员',
        fields: [
          { name: 'username', label: '登录账号', required: true, mono: true, placeholder: '3–20 位小写字母、数字、_ . -，以字母开头', hint: '创建后不可修改，例如 ops_zhang。' },
          { name: 'displayName', label: '显示名称', required: true, placeholder: '例如 运营-小张（最多 20 字）' },
          { name: 'role', label: '角色', type: 'select', required: true, options: roleOptions, defaultValue: 'support' },
          { name: 'password', label: '初始密码', type: 'password', placeholder: '留空则自动生成临时密码', hint: '如手动指定：至少 12 位，需包含字母与数字，不能包含账号名。' },
          { name: 'reason', label: '创建原因', type: 'textarea', required: true, minLength: 2, placeholder: '例如：新入职运营同学需要处理书房与内容日常事务' },
        ],
        onSubmit: async (v: any) => {
          const body: any = {
            username: v.username.trim().toLowerCase(),
            displayName: v.displayName.trim(),
            role: v.role,
            reason: v.reason,
          };
          if (v.password) body.password = v.password;
          const res = await adminApi('/api/admin/admins', { method: 'POST', body });
          if (res.tempPassword) {
            setSecret({
              title: '管理员初始密码',
              desc: `管理员 ${res.admin.displayName}（@${res.admin.username} · ${res.admin.roleLabel}）`,
              items: [{ label: '一次性临时密码', value: res.tempPassword }],
              warning: '该密码仅本次显示，关闭后无法再次查看，也不会写入审计日志。',
              notice: '请通过安全渠道转交本人；首次登录后系统会提示修改密码。',
            });
          }
          toast(`已创建管理员 ${res.admin.username}（${res.admin.roleLabel}）`);
          load();
        },
      };
    } else if (action.kind === 'edit') {
      const t = action.target;
      modal = {
        title: `编辑管理员 ${t.username}`,
        desc: '修改角色会立即吊销该管理员的其他后台会话（保留其当前会话）；系统必须至少保留一名启用状态的超级管理员。',
        needStepUp: true,
        submitLabel: '保存修改',
        fields: [
          { name: 'displayName', label: '显示名称', required: true, defaultValue: t.displayName, placeholder: '最多 20 字' },
          { name: 'role', label: '角色', type: 'select', required: true, options: roleOptions, defaultValue: t.role },
          { name: 'reason', label: '修改原因', type: 'textarea', required: true, minLength: 2, placeholder: '例如：岗位调整，转为内容审核员' },
        ],
        onSubmit: async (v: any) => {
          const res = await adminApi(`/api/admin/admins/${encodeURIComponent(t.id)}`, {
            method: 'PATCH',
            body: { displayName: v.displayName.trim(), role: v.role, reason: v.reason },
          });
          toast(`已更新管理员 ${t.username}${res.sessionsRevoked ? `，并吊销 ${res.sessionsRevoked} 个会话` : ''}`);
          load();
        },
      };
    } else if (action.kind === 'disable') {
      const t = action.target;
      modal = {
        title: `停用管理员 ${t.username}`,
        desc: '停用后该管理员立即被强制下线，无法再登录管理后台；账号与历史审计记录保留，可随时重新启用。',
        warning: t.role === 'super_admin' ? '对方是超级管理员：若其为最后一名启用状态的超级管理员，系统会拒绝停用。' : undefined,
        danger: true,
        needStepUp: true,
        submitLabel: '确认停用',
        fields: [{ name: 'reason', label: '停用原因', type: 'textarea', required: true, minLength: 2, placeholder: '例如：岗位调整，账号不再使用' }],
        onSubmit: async (v: any) => {
          const res = await adminApi(`/api/admin/admins/${encodeURIComponent(t.id)}/disable`, { method: 'POST', body: { reason: v.reason } });
          toast(`已停用管理员 ${t.username}，吊销 ${res.sessionsRevoked ?? 0} 个会话`);
          load();
        },
      };
    } else if (action.kind === 'enable') {
      const t = action.target;
      modal = {
        title: `启用管理员 ${t.username}`,
        desc: '启用后该管理员可以重新登录后台；同时清空其登录失败计数与锁定状态。',
        submitLabel: '确认启用',
        needStepUp: true,
        fields: [{ name: 'reason', label: '启用原因', type: 'textarea', required: true, placeholder: '例如：人员返岗，恢复后台访问' }],
        onSubmit: async (v: any) => {
          await adminApi(`/api/admin/admins/${encodeURIComponent(t.id)}/enable`, { method: 'POST', body: { reason: v.reason } });
          toast(`已启用管理员 ${t.username}`);
          load();
        },
      };
    } else if (action.kind === 'resetPw') {
      const t = action.target;
      modal = {
        title: `重置管理员 ${t.username} 的密码`,
        desc: '将生成一个仅显示一次的一次性临时密码，同时吊销该管理员全部后台会话；临时密码不会写入日志。',
        warning: '请通过安全渠道把临时密码告知本人；对方下次登录后需修改密码。',
        needStepUp: true,
        submitLabel: '生成临时密码',
        fields: [{ name: 'reason', label: '重置原因', type: 'textarea', required: true, minLength: 2, placeholder: '例如：管理员忘记密码，线下核验身份' }],
        onSubmit: async (v: any) => {
          const res = await adminApi(`/api/admin/admins/${encodeURIComponent(t.id)}/reset-password`, { method: 'POST', body: { reason: v.reason } });
          setSecret({
            title: '管理员临时密码',
            desc: `管理员 ${t.displayName}（@${t.username}）`,
            items: [{ label: '一次性临时密码', value: res.tempPassword }],
            warning: '该密码仅本次显示，关闭后无法再次查看，也不会写入审计日志。',
            notice: `已吊销 ${res.sessionsRevoked ?? 0} 个后台会话；对方首次登录后需修改密码。`,
          });
          load();
        },
      };
    } else if (action.kind === 'resetMfa') {
      const t = action.target;
      modal = {
        title: `重置管理员 ${t.username} 的 MFA`,
        desc: '将清空该管理员已绑定的 TOTP 密钥与恢复码，并吊销其全部后台会话；对方下次登录时需重新绑定动态口令（超级管理员强制绑定）。',
        warning: '仅在对方手机丢失或无法验证时使用，请先线下核实身份。',
        danger: true,
        needStepUp: true,
        submitLabel: '确认重置 MFA',
        fields: [{ name: 'reason', label: '重置原因', type: 'textarea', required: true, minLength: 2, placeholder: '例如：管理员更换手机且恢复码已用完' }],
        onSubmit: async (v: any) => {
          const res = await adminApi(`/api/admin/admins/${encodeURIComponent(t.id)}/reset-mfa`, { method: 'POST', body: { reason: v.reason } });
          toast(`已重置 ${t.username} 的 MFA，吊销 ${res.sessionsRevoked ?? 0} 个会话；其下次登录需重新绑定`);
          load();
        },
      };
    }
  }

  const permsByGroup = groups.map((g) => ({ group: g, perms: permissions.filter((p) => p.group === g) }));

  return (
    <>
      <div className="page-head">
        <div>
          <div className="eyebrow">ADMINS · 管理员与角色</div>
          <h1>管理员与角色</h1>
          <p className="sub">
            后台管理员与前台用户完全隔离（独立数据表、独立 Cookie 会话、独立限流与锁定）。内置 5 个角色，最小权限授予；
            <b>全部写操作需要二次验证</b>并写入高危审计，系统始终保留至少一名启用状态的超级管理员。
          </p>
        </div>
        <div className="actions">
          <button type="button" className="btn" onClick={load} disabled={loading}>
            <Icon name="refresh" size={15} />
            刷新
          </button>
          {canManage && (
            <button type="button" className="btn primary" onClick={() => setAction({ kind: 'create' })}>
              <Icon name="plus" size={15} />
              新建管理员
            </button>
          )}
        </div>
      </div>

      <div className="card users-card" style={{ marginBottom: 18 }}>
        {loading && admins.length === 0 ? (
          <Loading text="正在加载管理员列表…" />
        ) : err ? (
          <Empty text={err} icon="alert" />
        ) : admins.length === 0 ? (
          <Empty text="暂无管理员账号" icon="shield" />
        ) : (
          <div className="table-wrap">
            <table className="tbl">
              <thead>
                <tr>
                  <th>管理员</th>
                  <th>角色</th>
                  <th>动态口令</th>
                  <th>状态</th>
                  <th>最近登录</th>
                  <th>有效会话</th>
                  <th style={{ textAlign: 'right' }}>操作</th>
                </tr>
              </thead>
              <tbody>
                {admins.map((a) => (
                  <tr key={a.id}>
                    <td>
                      <div className="ucell">
                        <div className={`av ${avatarColorOf(a.username)}`}>{initialOf(a.displayName)}</div>
                        <div>
                          <b>
                            {a.displayName}
                            {a.isSelf && <span className="fmt accent" style={{ marginLeft: 6 }}>当前登录</span>}
                          </b>
                          <span>@{a.username} · 创建于 {fmtTime(a.createdAt)}</span>
                        </div>
                      </div>
                    </td>
                    <td>
                      <Pill tone="accent">{a.roleLabel}</Pill>
                    </td>
                    <td>{a.mfaEnabled ? <Pill tone="ok">已绑定</Pill> : <Pill tone="warn">未绑定</Pill>}</td>
                    <td>
                      {a.status === 'active' ? <Pill tone="ok">启用</Pill> : <Pill tone="bad">已停用</Pill>}
                      {a.locked && <span style={{ display: 'block', fontSize: 11, color: 'var(--red-deep)', marginTop: 2 }}>登录已锁定</span>}
                      {a.mustChangePassword && a.status === 'active' && (
                        <span style={{ display: 'block', fontSize: 11, color: 'var(--amber-deep)', marginTop: 2 }}>待修改初始密码</span>
                      )}
                    </td>
                    <td className="t-time">
                      <b>{a.lastLoginAt ? fmtAgo(a.lastLoginAt) : '从未登录'}</b>
                    </td>
                    <td className="data-cell">
                      <b>{a.activeSessions}</b> 个
                    </td>
                    <td style={{ textAlign: 'right' }}>
                      <div className="t-acts" style={{ justifyContent: 'flex-end' }}>
                        {canManage && !a.isSelf && (
                          <>
                            <button type="button" className="btn sm" onClick={() => setAction({ kind: 'edit', target: a })}>
                              编辑
                            </button>
                            {a.status === 'active' ? (
                              <button type="button" className="btn sm danger" onClick={() => setAction({ kind: 'disable', target: a })}>
                                停用
                              </button>
                            ) : (
                              <button type="button" className="btn sm primary" onClick={() => setAction({ kind: 'enable', target: a })}>
                                启用
                              </button>
                            )}
                            <button type="button" className="btn sm" onClick={() => setAction({ kind: 'resetPw', target: a })}>
                              重置密码
                            </button>
                            {a.mfaEnabled && (
                              <button type="button" className="btn sm" onClick={() => setAction({ kind: 'resetMfa', target: a })}>
                                重置 MFA
                              </button>
                            )}
                          </>
                        )}
                        {a.isSelf && <span style={{ fontSize: 11.5, color: 'var(--faint)' }}>本人账号请用右上角「修改密码」</span>}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="card table-card">
        <div className="card-head">
          <div className="card-title">
            内置角色与权限矩阵
            <span className="card-sub">P0：每个管理员绑定 1 个角色；未声明权限的接口一律拒绝并记录越权审计</span>
          </div>
          <span className="card-sub">当前管理员：{admin.roleLabel}</span>
        </div>
        <div className="role-cards" style={{ paddingTop: 6 }}>
          {roles.map((r) => (
            <div className="role-card" key={r.key}>
              <b>
                {r.label}
                {r.mfaRequired && (
                  <span className="fmt accent" style={{ marginLeft: 6 }}>
                    强制 MFA
                  </span>
                )}
              </b>
              <code>{r.key} · {r.permissions.length} 项权限</code>
              <p>{r.description}</p>
            </div>
          ))}
        </div>
        <div className="table-wrap" style={{ borderTop: '1px solid var(--line-soft)' }}>
          <table className="tbl matrix">
            <thead>
              <tr>
                <th style={{ minWidth: 220 }}>权限</th>
                {roles.map((r) => (
                  <th key={r.key} style={{ textAlign: 'center' }}>
                    {r.label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {permsByGroup.map(({ group, perms }) => (
                <FragmentRows key={group} group={group} perms={perms} roles={roles} />
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {modal && <ActionModal {...modal} onClose={() => setAction(null)} />}
      {secret && <SecretModal {...secret} onClose={() => setSecret(null)} />}
    </>
  );
}

function FragmentRows({ group, perms, roles }: { group: string; perms: any[]; roles: any[] }) {
  return (
    <>
      <tr>
        <td colSpan={roles.length + 1} style={{ background: 'rgba(246,240,230,.62)', fontSize: 11.5, fontWeight: 600, color: 'var(--muted)', letterSpacing: '.06em' }}>
          {group}
        </td>
      </tr>
      {perms.map((p) => (
        <tr key={p.key}>
          <td>
            <span className="cell-main">{p.label}</span>
            <span className="cell-sub mono">{p.key}</span>
          </td>
          {roles.map((r) => (
            <td key={r.key} className="c">
              {r.permissions.includes(p.key) ? (
                <span className="yes" title="拥有该权限">
                  <Icon name="check" size={15} />
                </span>
              ) : (
                <span className="no">—</span>
              )}
            </td>
          ))}
        </tr>
      ))}
    </>
  );
}
