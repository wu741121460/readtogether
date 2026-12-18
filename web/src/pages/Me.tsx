import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { getSocket } from '../socket';
import type { Book, Room, User } from '../types';
import {
  AVATAR_TONES,
  Avatar,
  ConfirmDialog,
  IconCheck,
  IconCopy,
  IconEdit,
  IconKey,
  IconLogout,
  IconPlus,
  IconUsers,
  copyText,
} from '../ui';

type ConfirmState =
  | { kind: 'leave' }
  | { kind: 'join'; code: string; targetName: string; targetMembers: number }
  | { kind: 'create'; name: string }
  | null;

export function MePage({
  user,
  onUserChange,
  onLogout,
  onNoRoom,
  onRefreshRoom,
  onSwitchTab,
}: {
  user: User;
  onUserChange: (u: User) => void;
  onLogout: () => void;
  onNoRoom: () => void;
  onRefreshRoom: () => Promise<void> | void;
  onSwitchTab: (tab: 'shelf' | 'fun' | 'me') => void;
}) {
  const [room, setRoom] = useState<Room | null>(null);
  const [bookCount, setBookCount] = useState(0);
  const [toast, setToast] = useState('');
  const toastTimer = useRef<number | undefined>(undefined);
  const showToast = useCallback((msg: string) => {
    setToast(msg);
    window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(''), 2600);
  }, []);

  /* ---------------- 资料 ---------------- */
  const [editing, setEditing] = useState(false);
  const [nameDraft, setNameDraft] = useState(user.displayName);
  const [toneDraft, setToneDraft] = useState(user.avatarColor || 'terra');
  const [profileBusy, setProfileBusy] = useState(false);

  /* ---------------- 密码 ---------------- */
  const [oldPwd, setOldPwd] = useState('');
  const [newPwd, setNewPwd] = useState('');
  const [confirmPwd, setConfirmPwd] = useState('');
  const [pwdBusy, setPwdBusy] = useState(false);

  /* ---------------- 书房 ---------------- */
  const [copied, setCopied] = useState(false);
  const [joinMode, setJoinMode] = useState(false);
  const [createMode, setCreateMode] = useState(false);
  const [joinCode, setJoinCode] = useState('');
  const [newName, setNewName] = useState(`${user.displayName}的新书房`);
  const [roomError, setRoomError] = useState('');
  const [actionBusy, setActionBusy] = useState(false);
  const [confirm, setConfirm] = useState<ConfirmState>(null);
  const [onlineIds, setOnlineIds] = useState<string[]>([]);

  const reload = useCallback(async () => {
    try {
      const data = await api<{ room: Room | null; books: Book[] }>('/api/rooms/current');
      if (!data.room) {
        onNoRoom();
        return;
      }
      setRoom(data.room);
      setBookCount(data.books.length);
      setOnlineIds(data.room.onlineUserIds || []);
    } catch (err: any) {
      if (err.status === 401) onLogout();
    }
  }, [onNoRoom, onLogout]);

  useEffect(() => {
    void reload();
    const s = getSocket();
    const onConnect = () => s.emit('room:join');
    if (s.connected) onConnect();
    s.on('connect', onConnect);
    const onChange = () => void reload();
    s.on('room:changed', onChange);
    s.on('library:changed', onChange);
    const onPresence = (d: { roomId?: string; onlineUserIds?: string[] }) => {
      if (d && Array.isArray(d.onlineUserIds)) setOnlineIds(d.onlineUserIds);
    };
    s.on('room:presence', onPresence);
    return () => {
      s.off('connect', onConnect);
      s.off('room:changed', onChange);
      s.off('library:changed', onChange);
      s.off('room:presence', onPresence);
    };
  }, [reload]);

  useEffect(() => {
    if (!editing) {
      setNameDraft(user.displayName);
      setToneDraft(user.avatarColor || 'terra');
    }
  }, [user, editing]);

  const startEdit = () => {
    setNameDraft(user.displayName);
    setToneDraft(user.avatarColor || 'terra');
    setEditing(true);
  };
  const saveProfile = async () => {
    if (profileBusy) return;
    const dn = nameDraft.trim();
    if (!dn) {
      showToast('昵称不能为空');
      return;
    }
    setProfileBusy(true);
    try {
      const res = await api<{ user: User }>('/api/me', { method: 'PATCH', body: { displayName: dn, avatarColor: toneDraft } });
      onUserChange(res.user);
      setEditing(false);
      showToast('资料已保存');
    } catch (err: any) {
      showToast(err.message || '保存失败');
    } finally {
      setProfileBusy(false);
    }
  };

  const savePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (pwdBusy) return;
    if (!oldPwd) return showToast('请输入原密码');
    if (newPwd.length < 6) return showToast('新密码至少 6 位');
    if (newPwd !== confirmPwd) return showToast('两次输入的新密码不一致');
    if (newPwd === oldPwd) return showToast('新密码不能与原密码相同');
    setPwdBusy(true);
    try {
      await api('/api/me/password', { body: { oldPassword: oldPwd, newPassword: newPwd } });
      setOldPwd('');
      setNewPwd('');
      setConfirmPwd('');
      showToast('密码已修改，其他设备上的登录已失效');
    } catch (err: any) {
      showToast(err.message || '修改失败');
    } finally {
      setPwdBusy(false);
    }
  };

  const copyInvite = () => {
    if (!room) return;
    copyText(room.inviteCode);
    setCopied(true);
    showToast(`邀请码 ${room.inviteCode} 已复制`);
    window.setTimeout(() => setCopied(false), 1600);
  };

  const previewJoin = async () => {
    if (actionBusy) return;
    const code = joinCode.trim().toUpperCase();
    setRoomError('');
    if (code.length !== 6) {
      setRoomError('请输入 6 位邀请码');
      return;
    }
    setActionBusy(true);
    try {
      const p = await api<{ room: { id: string; name: string; memberCount: number; full: boolean }; alreadyMember: boolean; sameAsCurrent: boolean }>(
        `/api/rooms/preview?code=${encodeURIComponent(code)}`,
      );
      if (p.sameAsCurrent) {
        setRoomError('你已经在这间书房里了');
        return;
      }
      if (p.alreadyMember) {
        setRoomError('你已经是这间书房的成员了');
        return;
      }
      if (p.room.full) {
        setRoomError('这个书房已经满员（2/2），对方需要先退出或另建书房');
        return;
      }
      setConfirm({ kind: 'join', code, targetName: p.room.name, targetMembers: p.room.memberCount });
    } catch (err: any) {
      setRoomError(err.message || '邀请码无效');
    } finally {
      setActionBusy(false);
    }
  };

  const askCreate = () => {
    setRoomError('');
    const nm = newName.trim().slice(0, 30);
    if (!nm) {
      setRoomError('先给新书房起个名字');
      return;
    }
    setConfirm({ kind: 'create', name: nm });
  };

  const confirmRoomAction = async () => {
    if (!confirm || actionBusy || !room) return;
    const c = confirm;
    setActionBusy(true);
    try {
      await api('/api/rooms/leave', { body: {} });
      if (c.kind === 'leave') {
        setConfirm(null);
        setActionBusy(false);
        onNoRoom();
        return;
      }
      if (c.kind === 'join') await api('/api/rooms/join', { body: { code: c.code } });
      else await api('/api/rooms', { body: { name: c.name } });
      setConfirm(null);
      setActionBusy(false);
      setJoinMode(false);
      setCreateMode(false);
      setJoinCode('');
      setRoomError('');
      getSocket().emit('room:join');
      await reload();
      await onRefreshRoom();
      onSwitchTab('shelf');
    } catch (err: any) {
      setConfirm(null);
      setActionBusy(false);
      await onRefreshRoom();
      setRoomError(err.message || '操作失败，请重试');
    }
  };

  const partner = room?.members.find((m) => m.id !== user.id) || null;
  const sole = Boolean(room) && !partner;
  const leaveDesc = sole
    ? '你是这间书房最后一位成员。退出后书房会被解散，里面的书、进度与划线笔记会一并清理，无法恢复。'
    : `退出后你将看不到这间书房里的书、进度与笔记；它们会留给 ${partner?.displayName}，书房不会解散。`;

  return (
    <div className="me-page">
      <header className="me-head">
        <div className="eyebrow">我的</div>
        <h1 className="page-title">账号与书房</h1>
      </header>

      {/* 资料卡 */}
      <section className="me-card profile-card">
        <div className="profile-row">
          <Avatar name={user.displayName} variant="me" tone={user.avatarColor} size={58} />
          <div className="profile-info">
            <div className="profile-name">{user.displayName}</div>
            <div className="profile-handle">@{user.username}</div>
          </div>
          {!editing ? (
            <button type="button" className="ghost-chip profile-edit-btn" onClick={startEdit}>
              <IconEdit size={14} /> 编辑
            </button>
          ) : (
            <button type="button" className="ghost-chip profile-cancel-btn" onClick={() => setEditing(false)}>
              取消
            </button>
          )}
        </div>

        {editing && (
          <div className="profile-form">
            <label className="field">
              <span>昵称（对方看到的名字）</span>
              <input
                className="me-name-input"
                value={nameDraft}
                onChange={(e) => setNameDraft(e.target.value)}
                maxLength={16}
                placeholder="1–16 个字符"
              />
            </label>
            <div className="field">
              <span>头像配色（取昵称首字）</span>
              <div className="tone-row">
                {AVATAR_TONES.map((t) => (
                  <button
                    key={t.key}
                    type="button"
                    className={`tone-swatch ${toneDraft === t.key ? 'on' : ''}`}
                    data-tone={t.key}
                    style={{ background: `linear-gradient(140deg, ${t.a}, ${t.b})` }}
                    title={t.label}
                    aria-label={t.label}
                    onClick={() => setToneDraft(t.key)}
                  >
                    {toneDraft === t.key ? <IconCheck size={15} /> : null}
                  </button>
                ))}
              </div>
            </div>
            <button type="button" className="btn-primary btn-sm profile-save-btn" onClick={saveProfile} disabled={profileBusy}>
              {profileBusy ? '保存中…' : '保存资料'}
            </button>
          </div>
        )}
      </section>

      {/* 书房管理 */}
      <section className="me-card room-manage">
        <div className="me-card-head">
          <div className="me-card-title"><IconUsers size={17} /> 书房管理</div>
          <span className="me-card-meta">{bookCount} 本书</span>
        </div>
        {room ? (
          <>
            <div className="room-current">
              <div className="room-current-main">
                <div className="room-current-name">{room.name}</div>
                <div className="room-members">
                  {room.members.map((m) => {
                    const isOnline = m.id === user.id || onlineIds.includes(m.id);
                    return (
                      <span key={m.id} className="room-member">
                        <Avatar name={m.displayName} variant={m.id === user.id ? 'me' : 'partner'} tone={m.avatarColor} size={24} />
                        <span>{m.id === user.id ? user.displayName : m.displayName}{m.id === user.id ? '（我）' : ''}</span>
                        <span className={`room-online-dot ${isOnline ? 'online' : ''}`} aria-hidden="true" />
                        <span className={`room-member-status ${isOnline ? 'online' : ''}`}>{isOnline ? '在线' : '离线'}</span>
                      </span>
                    );
                  })}
                  {!partner && <span className="room-member room-member-empty">等待另一位加入</span>}
                </div>
              </div>
            </div>

            <div className="invite-box">
              <div className="invite-box-left">
                <div className="invite-box-label">{sole ? '邀请对方来这间书房' : '书房已满 2/2'}</div>
                <div className="invite-box-code">
                  <span className="invite-code">{room.inviteCode}</span>
                  <button type="button" className="ghost-chip invite-copy-btn" onClick={copyInvite}>
                    {copied ? <IconCheck size={14} /> : <IconCopy size={14} />} {copied ? '已复制' : '复制'}
                  </button>
                </div>
                <p className="invite-box-hint">
                  {sole
                    ? '把邀请码发给对方：对方注册登录后，在「我的 → 书房管理 → 输入邀请码加入」输入这 6 位码即可。'
                    : '两位成员都已在这间书房里。想换书房时，先退出当前书房，再新建或输入对方的邀请码。'}
                </p>
              </div>
            </div>

            <div className="room-actions">
              <button
                type="button"
                className={`room-action-btn room-action-join ${joinMode ? 'on' : ''}`}
                onClick={() => { setJoinMode((v) => !v); setCreateMode(false); setRoomError(''); }}
              >
                <IconKey size={15} /> 输入邀请码加入其他书房
              </button>
              <button
                type="button"
                className={`room-action-btn room-action-create ${createMode ? 'on' : ''}`}
                onClick={() => { setCreateMode((v) => !v); setJoinMode(false); setRoomError(''); }}
              >
                <IconPlus size={15} /> 新建书房
              </button>
            </div>

            {joinMode && (
              <div className="room-form join-form">
                <label className="field">
                  <span>对方的 6 位邀请码</span>
                  <input
                    className="code-input join-code-input"
                    value={joinCode}
                    onChange={(e) => setJoinCode(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6))}
                    placeholder="K7M2QX"
                    autoCapitalize="characters"
                    autoComplete="off"
                  />
                </label>
                <button type="button" className="btn-primary btn-sm join-submit-btn" onClick={previewJoin} disabled={actionBusy}>
                  {actionBusy ? '核对中…' : '加入这间书房'}
                </button>
                <p className="room-form-hint">加入新书房前会先退出当前的《{room.name}》，下一步会再向你确认。</p>
              </div>
            )}

            {createMode && (
              <div className="room-form create-form">
                <label className="field">
                  <span>新书房名称</span>
                  <input
                    className="new-room-input"
                    value={newName}
                    onChange={(e) => setNewName(e.target.value)}
                    maxLength={30}
                    placeholder="例如：周末书房"
                  />
                </label>
                <button type="button" className="btn-primary btn-sm create-submit-btn" onClick={askCreate} disabled={actionBusy}>
                  创建新书房
                </button>
                <p className="room-form-hint">创建前会先退出当前的《{room.name}》，下一步会再向你确认。</p>
              </div>
            )}

            {roomError && <div className="form-error room-error">{roomError}</div>}

            <button type="button" className="room-leave-btn" onClick={() => { setRoomError(''); setConfirm({ kind: 'leave' }); }}>
              <IconLogout size={15} /> 退出当前书房
            </button>
          </>
        ) : (
          <div className="room-empty">正在读取书房信息…</div>
        )}
      </section>

      {/* 修改密码 */}
      <section className="me-card pwd-card">
        <div className="me-card-head">
          <div className="me-card-title"><IconKey size={17} /> 修改密码</div>
        </div>
        <form className="pwd-form" onSubmit={savePassword}>
          <label className="field">
            <span>原密码</span>
            <input className="pwd-old" type="password" value={oldPwd} onChange={(e) => setOldPwd(e.target.value)} placeholder="当前使用的密码" autoComplete="current-password" />
          </label>
          <label className="field">
            <span>新密码</span>
            <input className="pwd-new" type="password" value={newPwd} onChange={(e) => setNewPwd(e.target.value)} placeholder="至少 6 位" autoComplete="new-password" />
          </label>
          <label className="field">
            <span>确认新密码</span>
            <input className="pwd-confirm" type="password" value={confirmPwd} onChange={(e) => setConfirmPwd(e.target.value)} placeholder="再输入一次新密码" autoComplete="new-password" />
          </label>
          <button className="btn-primary btn-sm pwd-save-btn" disabled={pwdBusy}>{pwdBusy ? '提交中…' : '确认修改'}</button>
        </form>
      </section>

      <button type="button" className="me-logout-btn" onClick={onLogout}>
        <IconLogout size={16} /> 退出登录
      </button>

      <p className="me-foot-note">共读 · 两个人，同一页</p>

      {confirm && room && (
        <ConfirmDialog
          title={
            confirm.kind === 'leave'
              ? `退出《${room.name}》？`
              : confirm.kind === 'join'
                ? `加入《${confirm.targetName}》？`
                : `创建《${confirm.name}》？`
          }
          desc={
            confirm.kind === 'leave' ? (
              leaveDesc
            ) : (
              <>
                {confirm.kind === 'join'
                  ? `加入前需要先退出你当前的《${room.name}》。${sole ? '你是最后一位成员，当前书房会被解散。' : `当前书房会留给 ${partner?.displayName}。`}`
                  : `创建新书房前需要先退出你当前的《${room.name}》。${sole ? '你是最后一位成员，当前书房会被解散。' : `当前书房会留给 ${partner?.displayName}。`}`}
                {confirm.kind === 'join' && confirm.targetMembers > 0 ? ' 对方正在新书房等你。' : ''}
              </>
            )
          }
          confirmText={confirm.kind === 'leave' ? '退出书房' : confirm.kind === 'join' ? '退出并加入' : '退出并创建'}
          danger
          busy={actionBusy}
          onConfirm={confirmRoomAction}
          onCancel={() => !actionBusy && setConfirm(null)}
        />
      )}

      {toast && <div className="toast toast-home">{toast}</div>}
    </div>
  );
}
