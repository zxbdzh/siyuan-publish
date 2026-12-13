import { managementScope, type ManagementScope } from '@siyuan-publish/shared';
import { PublishSite, type Device } from './site.js';
import { pluginError } from './message-error.js';

type Session = { origin: string; device?: Device; jobId?: string };
type Grants = Partial<Record<ManagementScope, { id: string; token: string }>>;
type SessionStore = Pick<Storage, 'getItem' | 'setItem'>;
const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;

export class DeviceSession {
  current: Readonly<Session> = { origin: '' };
  private grants: Grants = {};

  /**
   * @param fallback 跨端口兜底存储。思源桌面端每次启动可能换本地端口，localStorage 会按
   *   地址隔离，只靠它会导致每次重启都要求重新绑定；兜底存储按主机共享，用来恢复会话。
   */
  constructor(private readonly storage: SessionStore, private readonly key = 'siyuan-publish:device:v1',
    defaultOrigin = '', private readonly fallback?: SessionStore) {
    try {
      const primary = storage.getItem(key);
      const saved = JSON.parse(primary ?? fallback?.getItem(key) ?? 'null') as (Session & { grants?: Grants }) | null;
      if (!saved?.origin) {
        // 安装脚本注入的默认站点只做预填，不产生授权；每台设备仍需获取短码绑定。
        if (defaultOrigin) this.current = { origin: new PublishSite(defaultOrigin).origin };
        return;
      }
      const origin = new PublishSite(saved.origin).origin;
      const device = saved.device;
      this.current = { origin };
      if (device && typeof device.deviceId === 'string' && uuid.test(device.deviceId) &&
          typeof device.deviceToken === 'string' && /^[A-Za-z0-9_-]{43}$/.test(device.deviceToken)) {
        this.current = { origin, device, ...(typeof saved.jobId === 'string' && uuid.test(saved.jobId) ? { jobId: saved.jobId } : {}) };
        // 只从本机前台存储取附加凭据，跨端口 Cookie 和自动发布配置均不得携带它。
        if (primary) for (const scope of managementScope.options) {
          const entry = saved.grants?.[scope];
          if (typeof entry?.id === 'string' && uuid.test(entry.id) && typeof entry.token === 'string' &&
              /^[A-Za-z0-9_-]{43}$/.test(entry.token)) this.grants[scope] = { id: entry.id, token: entry.token };
        }
      }
      // 主存储有可用会话时补写兜底，保证下次换端口仍能读到。
      if (primary && fallback) {
        try { fallback.setItem(key, JSON.stringify(this.current)); } catch { /* 兜底不可用不影响本次读取 */ }
      }
    } catch {
      // 损坏或不可读取的旧数据不参与授权，用户可以重新绑定。
    }
  }

  setOrigin(address: string) {
    const origin = new PublishSite(address).origin;
    if (origin !== this.current.origin) this.save({ origin });
  }

  bind(origin: string, device: Device) {
    if (origin !== this.current.origin) throw pluginError('errorSessionSiteChanged', '站点已切换，请重新获取短码。');
    this.save({ origin, device });
  }

  forgetDevice() {
    this.save({ origin: this.current.origin });
  }

  track(jobId: string | null) {
    const { origin, device } = this.current;
    if (!device) throw pluginError('errorSessionDeviceRequired', '请先绑定当前设备。');
    this.save(jobId === null ? { origin, device } : { origin, device, jobId });
  }

  permission(device: Device, scope: ManagementScope, id: string) {
    const entry = this.grants[scope];
    return this.current.device === device && entry?.id === id ? entry.token : undefined;
  }

  rememberPermission(device: Device, scope: ManagementScope, id: string, token: string) {
    if (this.current.device !== device) throw pluginError('errorSessionSiteChanged', '设备已切换，请重新核对。');
    this.save(this.current, { ...this.grants, [scope]: { id, token } });
  }
  private save(next: Session, grants = next.device === this.current.device ? this.grants : {}) {
    const raw = JSON.stringify(next);
    try {
      this.storage.setItem(this.key, Object.keys(grants).length ? JSON.stringify({ ...next, grants }) : raw);
    } catch {
      throw pluginError('errorSessionStorageUnavailable', '无法保存本机发布设置，请检查思源客户端的本地存储。');
    }
    // 兜底存储失败不影响主存储；下次启动仍可从主存储恢复。
    try { this.fallback?.setItem(this.key, raw); } catch { /* 忽略 */ }
    this.current = next;
    this.grants = grants;
  }
}
