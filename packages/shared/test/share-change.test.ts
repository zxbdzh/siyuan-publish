import { describe, expect, it } from 'vitest';
import {
  SHARE_CHANGE_PROTOCOL_VERSION,
  publishManifestSchema,
  type PublishManifest,
  type ShareChange,
} from '../src/index.js';

const digest = 'a'.repeat(64);
const documentId = '20261203120000-g2p4zkn';
const baseRevisionId = '22222222-2222-4222-8222-222222222222';
const publicationId = '33333333-3333-4333-8333-333333333333';

function manifest(shareChange?: ShareChange, overrides: Partial<PublishManifest> = {}): PublishManifest {
  return {
    protocol: SHARE_CHANGE_PROTOCOL_VERSION,
    jobId: '11111111-1111-4111-8111-111111111111',
    deviceId: 'device-1',
    deviceEpoch: 1,
    kind: 'share',
    target: { documentId, notebookId: 'notebook-1', scope: 'doc', rootPath: '/合成文档' },
    baseRevisionId,
    sourceUpdatedAt: 1_764_746_552_000,
    documents: [{
      documentId,
      title: '合成文档',
      hpath: '/合成文档',
      html: '<p>正文</p>',
      digest,
      assets: [],
      av: [],
      tags: [],
      sourceUpdatedAt: 1_764_746_552_000,
    }],
    ...(shareChange ? { shareChange } : {}),
    ...overrides,
  };
}

const replaceChange: ShareChange = { publicationId, action: 'replace' };
const appendChange: ShareChange = {
  publicationId,
  action: 'append',
  creation: { at: 1_764_746_552_000, treePath: `/20261203110000-root001/${documentId}`, order: 1 },
  policyVersion: 2,
};

describe('部分更新清单', () => {
  it('接受只上传目标一篇的 replace，并允许显式确认范围', () => {
    expect(publishManifestSchema.safeParse(manifest(replaceChange)).success).toBe(true);
    expect(publishManifestSchema.safeParse(manifest({ ...replaceChange, confirmedScope: true })).success).toBe(true);
  });

  it('接受带创建证据的 append，并保留可选顺序', () => {
    expect(publishManifestSchema.safeParse(manifest(appendChange)).success).toBe(true);
  });

  it('append 必须有创建证据且不能携带任何确认字段', () => {
    expect(publishManifestSchema.safeParse(manifest({ publicationId, action: 'append' })).success).toBe(false);
    expect(publishManifestSchema.safeParse(manifest({ ...appendChange, policyVersion: undefined })).success).toBe(false);
    expect(publishManifestSchema.safeParse(manifest({ ...appendChange, confirmedScope: false })).success).toBe(false);
    expect(publishManifestSchema.safeParse(manifest({ ...appendChange, creation: {
      at: 1, treePath: `/20261203110000-root001/20261203120001-other01`,
    } })).success).toBe(false);
  });

  it('replace 不接受创建证据', () => {
    expect(publishManifestSchema.safeParse(manifest({ ...replaceChange, creation: appendChange.creation })).success).toBe(false);
  });

  it('协议 6 必须绑定现有版本、单篇范围和目标文档', () => {
    expect(publishManifestSchema.safeParse(manifest(undefined)).success).toBe(false);
    expect(publishManifestSchema.safeParse(manifest(replaceChange, { baseRevisionId: null })).success).toBe(false);
    expect(publishManifestSchema.safeParse(manifest(replaceChange, { kind: 'post' })).success).toBe(false);
    expect(publishManifestSchema.safeParse(manifest(replaceChange, {
      target: { documentId, notebookId: 'notebook-1', scope: 'tree', rootPath: '/', treePath: `/${documentId}` },
    })).success).toBe(false);
    const withTreePath = manifest(replaceChange);
    withTreePath.documents[0] = { ...withTreePath.documents[0]!, treePath: `/${documentId}`, siblingOrder: 0 };
    expect(publishManifestSchema.safeParse(withTreePath).success).toBe(false);
  });

  it('旧协议不能携带 shareChange，避免被静默忽略后退化成整链接覆盖', () => {
    expect(publishManifestSchema.safeParse(manifest(replaceChange, { protocol: 2 })).success).toBe(false);
  });
});
