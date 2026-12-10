import { expect, it } from 'vitest';
import { readShareStatus } from '../src/background-status.js';

const origin = 'https://share.example.test';
const deviceId = '00000000-0000-4000-8000-000000000001';
const identity = { origin, deviceId };
const publicationId = '00000000-0000-4000-8000-000000000011';
const documentId = '20261208120000-test001';

it('缺密钥或密钥损坏都按未配置处理，不能冒充就绪', () => {
  expect(readShareStatus({ noSecret: true }, identity)).toEqual({ kind: 'unconfigured' });
  expect(readShareStatus({ broken: true }, identity)).toEqual({ kind: 'unconfigured' });
});

it('其他设备、缺少身份或损坏的状态文件按未知/其他设备处理', () => {
  expect(readShareStatus({ origin, deviceId: '00000000-0000-4000-8000-000000000099', failures: {} }, identity))
    .toEqual({ kind: 'other-device' });
  expect(readShareStatus({ failures: {} }, identity)).toEqual({ kind: 'unknown' });
  expect(readShareStatus(undefined, identity)).toEqual({ kind: 'unknown' });
  expect(readShareStatus({ origin, deviceId, failures: {} }, undefined)).toEqual({ kind: 'unknown' });
});

it('就绪状态按链接和文档返回失败与待确认，并过滤非法条目', () => {
  const otherDocumentId = '20261208120001-test002';
  const status = readShareStatus({
    origin, deviceId,
    failures: { [publicationId]: 'EXPORT_FAILED', bad: 'UNREACHABLE' },
    documents: [
      { publicationId, documentId, code: 'EXPORT_FAILED' },
      { publicationId, documentId, code: 'DYNAMIC_SCOPE_EXPANDED' },
      { publicationId, documentId: 'bad', code: 'EXPORT_FAILED' },
      { publicationId, documentId, code: '' },
    ],
    pending: [
      { publicationId, documentId, code: 'MANUAL_INCLUDE_REQUIRED', title: '合成笔记' },
      { publicationId, documentId: otherDocumentId, code: 'BASELINE_DOCUMENT' },
      { publicationId, documentId: 'bad', code: 'BASELINE_DOCUMENT' },
    ],
  }, identity);
  expect(status).toEqual({ kind: 'ready',
    failures: { [publicationId]: 'EXPORT_FAILED' },
    documents: [{ publicationId, documentId, code: 'DYNAMIC_SCOPE_EXPANDED' }],
    pending: [
      { publicationId, documentId, code: 'MANUAL_INCLUDE_REQUIRED', title: '合成笔记' },
      { publicationId, documentId: otherDocumentId, code: 'BASELINE_DOCUMENT' },
    ] });
});

it('旧格式只有链接级失败时 documents/pending 为空', () => {
  expect(readShareStatus({ origin, deviceId, failures: { [publicationId]: 'SHARE_INACTIVE' } }, identity))
    .toEqual({ kind: 'ready', failures: { [publicationId]: 'SHARE_INACTIVE' }, documents: [], pending: [] });
});
