import { PublishSite, type Device } from './site.js';
import { pluginError } from './message-error.js';

type Session = { origin: string; device?: Device; jobId?: string };
const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;

export class DeviceSession {
  current: Readonly<Session> = { origin: '' };

  constructor(private readonly storage: Pick<Storage, 'getItem' | 'setItem'>, private readonly key = 'siyuan-publish:device:v1',
    defaultOrigin = '') {
    try {
      const saved = JSON.parse(storage.getItem(key) ?? 'null') as Session | null;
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

  private save(next: Session) {
    try {
      this.storage.setItem(this.key, JSON.stringify(next));
    } catch {
      throw pluginError('errorSessionStorageUnavailable', '无法保存本机发布设置，请检查思源客户端的本地存储。');
    }
    this.current = next;
  }
}
