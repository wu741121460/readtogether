/**
 * 运行时功能开关（与 app_settings 表同步；进程内缓存，单实例部署）。
 * 管理后台修改开关时写库 + 更新这里 + 同步 kanju 策略；前台接口读取这里做即时拦截。
 */
import { setKanjuPolicy } from './kanju.js';

export const runtime = {
  watchEnabled: true,
  autoProbe: true,
  officialEnabled: true,
};

export function applyRuntimeSettings(settings) {
  const s = settings || {};
  runtime.watchEnabled = s['watch.enabled'] !== false;
  runtime.autoProbe = s['watch.auto_probe'] !== false;
  runtime.officialEnabled = s['watch.official'] !== false;
  setKanjuPolicy({ officialEnabled: runtime.officialEnabled });
  return { ...runtime };
}
