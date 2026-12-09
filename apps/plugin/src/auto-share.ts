import type { AutoPublishWork } from './auto-scheduler.js';
import { prepareShareBatch } from './publish.js';
import type { PublishTransport } from './publish-transport.js';
import { exportSelectedShareDocuments } from './siyuan-document.js';
import { SiteError, type Device, type PublishSite } from './site.js';

export const autoSharesFile = 'background-shares.json';
export const autoShareStatusFile = 'background-share-status.json';
export type AutoShareEntry = { origin: string; deviceId: string; publicationId: string; documentId: string; notebookId: string };
const localId = /^\d{14}-[a-z0-9]{7}$/;
const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;

/** 只读取当前绑定下的条目；同步过来的其他设备配置不能在本机自动生效。 */
export function readAutoShares(data: unknown, origin: string, deviceId: string): AutoShareEntry[] {
  if (!Array.isArray(data)) return [];
  return data.filter((item): item is AutoShareEntry => item?.origin === origin && item.deviceId === deviceId &&
    typeof item.publicationId === 'string' && uuid.test(item.publicationId) &&
    typeof item.documentId === 'string' && localId.test(item.documentId) &&
    typeof item.notebookId === 'string' && localId.test(item.notebookId));
}

export function createAutoShareRunner(site: PublishSite, device: Device, transport: PublishTransport) {
  return async (entries: readonly AutoShareEntry[], work: AutoPublishWork, signal: AbortSignal,
    stillEnabled: (entry: AutoShareEntry) => Promise<boolean>,
    report: (publicationId: string, error?: unknown) => void | Promise<void>) => {
    if (!entries.length) return;
    const wanted = new Set(work.documentIds);
    let epoch: number | undefined;
    let retry: unknown;
    const byDocument = new Map<string, ReturnType<PublishSite['listDocumentShares']>>();
    for (const entry of entries) {
      const { publicationId, documentId, notebookId } = entry;
      signal.throwIfAborted();
      try {
        if (!await stillEnabled(entry)) continue;
        let lookup = byDocument.get(documentId);
        if (!lookup) byDocument.set(documentId, lookup = site.listDocumentShares(device, documentId));
        const share = (await lookup).find((item) => item.publicationId === publicationId);
        if (!share) throw new SiteError('SHARE_INACTIVE');
        if (!share.automaticShare) throw new SiteError('SHARE_AUTO_UNAVAILABLE');
        if (!share.membersComplete || !share.members) throw new SiteError('SHARE_MEMBERS_CHANGED');
        if (!share.members.some((member) => wanted.has(member.documentId))) continue;
        epoch ??= (await site.getDevice(device)).epoch;
        // 使用这条链接上次确认的成员和顺序，不把新增的子文档自动加入公开范围。
        const members = [...share.members].sort((left, right) => left.position - right.position);
        let exportError: unknown;
        const result = await exportSelectedShareDocuments(documentId, notebookId, members, share.hasDirectory,
          transport, '无标题', () => {}, (_, error) => { exportError ??= error; });
        if (!result) throw exportError ?? new SiteError('SHARE_MEMBERS_CHANGED');
        const batch = await prepareShareBatch(result.sources, result.target, device, undefined, undefined, share.revisionId, epoch);
        if (!await stillEnabled(entry)) continue;
        signal.throwIfAborted();
        await site.submitShare(device, batch);
        const deadline = Date.now() + 120_000;
        while (true) {
          signal.throwIfAborted();
          const job = await site.getJob(device, batch.jobId);
          if (job.state === 'failed') throw new SiteError(job.errorCode);
          if (job.state === 'done') {
            if (!('shareUrl' in job) || job.shareUrl !== share.shareUrl) throw new SiteError('INVALID_RESPONSE');
            break;
          }
          if (Date.now() >= deadline) throw new SiteError('POLL_TIMEOUT');
          await new Promise((resolve) => setTimeout(resolve, 1_500));
        }
        await report(publicationId);
      } catch (error) {
        signal.throwIfAborted();
        await report(publicationId, error);
        if (error instanceof SiteError && ['UNREACHABLE', 'POLL_TIMEOUT', 'RATE_LIMITED', 'EPOCH_STALE'].includes(error.code)) retry ??= error;
      }
    }
    if (retry) throw retry;
  };
}
