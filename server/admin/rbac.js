/**
 * 后台 RBAC：内置 5 个角色（P0 每个管理员绑定 1 个角色），权限码按「模块:动作」。
 * 所有 /api/admin/* 端点都显式声明所需权限码；未声明不放行。自定义多角色/细粒度授权放 P1。
 */

export const PERMISSIONS = {
  'dashboard:view': { label: '查看工作台', group: '工作台' },

  'user:list': { label: '查看用户列表', group: '用户管理' },
  'user:view': { label: '查看用户详情', group: '用户管理' },
  'user:disable': { label: '禁用 / 恢复用户', group: '用户管理' },
  'user:logout': { label: '强制下线 / 踢出会话', group: '用户管理' },
  'user:reset_password': { label: '重置用户密码', group: '用户管理' },
  'user:view_password': { label: '查看用户登录密码', group: '用户管理' },
  'user:notes': { label: '查看与编辑管理员备注', group: '用户管理' },

  'room:list': { label: '查看书房列表', group: '书房管理' },
  'room:view': { label: '查看书房详情', group: '书房管理' },
  'room:update': { label: '修改书房名称', group: '书房管理' },
  'room:reset_invite': { label: '重置邀请码', group: '书房管理' },
  'room:dissolve': { label: '解散 / 恢复书房', group: '书房管理' },
  'room:restore': { label: '恢复已解散书房', group: '书房管理' },

  'book:list': { label: '查看书籍列表', group: '内容管理' },
  'book:view': { label: '查看书籍详情与封面', group: '内容管理' },
  'book:download': { label: '下载书籍文件', group: '内容管理' },
  'book:hide': { label: '下架书籍', group: '内容管理' },
  'book:restore': { label: '恢复书籍', group: '内容管理' },
  'book:remove': { label: '移入回收站', group: '内容管理' },
  'book:purge': { label: '永久删除书籍', group: '内容管理' },

  'watch:view': { label: '查看片源与线路状态', group: '一起看' },
  'watch:probe': { label: '手动测速 / 续期会话', group: '一起看' },
  'watch:session': { label: '续期 / 重建源站会话', group: '一起看' },
  'watch:cache_clear': { label: '清理线路缓存', group: '一起看' },
  'watch:config': { label: '修改一起看功能开关', group: '一起看' },

  'admin:view': { label: '查看管理员与角色', group: '系统管理' },
  'admin:manage': { label: '新建 / 变更 / 停用管理员', group: '系统管理' },

  'audit:view': { label: '查看审计与登录日志', group: '审计中心' },
  'audit:export': { label: '导出审计日志', group: '审计中心' },
};

export const ROLES = {
  super_admin: {
    label: '超级管理员',
    description: '拥有全部权限；必须开启 TOTP 二次验证；系统至少保留一名启用状态的超级管理员。',
    mfaRequired: true,
    permissions: Object.keys(PERMISSIONS),
  },
  ops_admin: {
    label: '运营管理员',
    description: '负责日常用户、书房、内容运营与基础片源运维；不能管理管理员账号与系统开关。',
    mfaRequired: false,
    permissions: [
      'dashboard:view',
      'user:list', 'user:view', 'user:disable', 'user:logout', 'user:reset_password', 'user:view_password', 'user:notes',
      'room:list', 'room:view', 'room:update', 'room:reset_invite', 'room:dissolve', 'room:restore',
      'book:list', 'book:view', 'book:download', 'book:hide', 'book:restore', 'book:remove',
      'watch:view', 'watch:probe', 'watch:session', 'watch:cache_clear',
      'audit:view',
    ],
  },
  moderator: {
    label: '内容审核员',
    description: '查看用户基本信息并对书籍执行下架 / 恢复；不能查看管理员备注与用户会话。',
    mfaRequired: false,
    permissions: [
      'dashboard:view',
      'user:list', 'user:view',
      'room:list', 'room:view',
      'book:list', 'book:view', 'book:download', 'book:hide', 'book:restore',
    ],
  },
  support: {
    label: '运维 / 技术支持',
    description: '排查片源与线路问题、协助用户下线与查看日志；不能修改内容或系统开关。',
    mfaRequired: false,
    permissions: [
      'dashboard:view',
      'user:list', 'user:view', 'user:logout',
      'room:list', 'room:view',
      'book:list', 'book:view',
      'watch:view', 'watch:probe', 'watch:session', 'watch:cache_clear',
      'audit:view',
    ],
  },
  auditor: {
    label: '审计只读',
    description: '只读查看各模块基本信息、管理员清单与全部审计日志，可导出审计（需二次验证并留痕）。',
    mfaRequired: false,
    permissions: [
      'dashboard:view',
      'user:list', 'user:view',
      'room:list', 'room:view',
      'book:list', 'book:view',
      'watch:view',
      'admin:view',
      'audit:view', 'audit:export',
    ],
  },
};

export const ROLE_KEYS = Object.keys(ROLES);

export function permissionsOf(role) {
  const def = ROLES[role];
  if (!def) return [];
  return def.permissions === '*' ? Object.keys(PERMISSIONS) : def.permissions.slice();
}

export function can(role, permission) {
  if (!permission) return false;
  return permissionsOf(role).includes(permission);
}

export function roleLabel(role) {
  return ROLES[role]?.label || role || '未知角色';
}
