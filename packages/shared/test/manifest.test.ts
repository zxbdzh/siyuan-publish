import { describe, expect, it } from 'vitest';
import {
  PROTOCOL_VERSION,
  AUTO_POST_PROTOCOL_VERSION,
  AUTO_SHARE_PROTOCOL_VERSION,
  isSafeRelativePath,
  publishManifestSchema,
  type PublishManifest,
} from '../src/index.js';

const digest = 'a'.repeat(64);

function validManifest(overrides: Partial<PublishManifest> = {}): PublishManifest {
  return {
    protocol: PROTOCOL_VERSION,
    jobId: '11111111-1111-4111-8111-111111111111',
    deviceId: 'device-1',
    deviceEpoch: 1,
    kind: 'share',
    target: {
      documentId: '20261203120000-g2p4zkn',
      notebookId: 'notebook-1',
      scope: 'doc',
      rootPath: '/',
    },
    baseRevisionId: null,
    sourceUpdatedAt: 1_764_746_552_000,
    documents: [
      {
        documentId: '20261203120000-g2p4zkn',
        title: '合成验证文档',
        hpath: '/合成验证文档',
        html: '<p>正文</p>',
        digest,
        assets: [],
        av: [],
        tags: ['spike'],
        sourceUpdatedAt: 1_764_746_552_000,
      },
    ],
    ...overrides,
  };
}

describe('路径校验', () => {
  it('接受普通相对路径', () => {
    expect(isSafeRelativePath('assets/image.png')).toBe(true);
  });

  it('拒绝路径穿越和绝对路径', () => {
    expect(isSafeRelativePath('../secret')).toBe(false);
    expect(isSafeRelativePath('assets/../../secret')).toBe(false);
    expect(isSafeRelativePath('/etc/passwd')).toBe(false);
    expect(isSafeRelativePath('assets\\image.png')).toBe(false);
  });
});

describe('发布清单', () => {
  it('接受合法单篇清单', () => {
    const result = publishManifestSchema.safeParse(validManifest());
    expect(result.success).toBe(true);
  });

  it('拒绝路径穿越的资源', () => {
    const manifest = validManifest();
    manifest.documents[0]!.assets = [
      { path: '../secret.png', hash: digest, size: 1, mime: 'image/png' },
    ];
    const result = publishManifestSchema.safeParse(manifest);
    expect(result.success).toBe(false);
  });

  it('拒绝同时提供 html 和 htmlPath', () => {
    const manifest = validManifest();
    manifest.documents[0]!.htmlPath = 'docs/a.html';
    const result = publishManifestSchema.safeParse(manifest);
    expect(result.success).toBe(false);
  });

  it('自动博客协议必须带明确基线和内部路径', () => {
    const manifest = validManifest({ protocol: AUTO_POST_PROTOCOL_VERSION, kind: 'post' });
    const treePath = `/${manifest.target.documentId}`;
    manifest.target = { ...manifest.target, scope: 'tree', treePath };
    manifest.documents[0] = { ...manifest.documents[0]!, treePath, siblingOrder: 0 };
    expect(publishManifestSchema.safeParse(manifest).success).toBe(false);
    manifest.documents[0]!.expectedRevisionId = null;
    expect(publishManifestSchema.safeParse(manifest).success).toBe(false);
    manifest.documents[0]!.expectedMetadataDigest = digest;
    expect(publishManifestSchema.safeParse(manifest).success).toBe(false);
    manifest.documents[0]!.expectedMetadataDigest = null;
    expect(publishManifestSchema.safeParse(manifest).success).toBe(false);
    manifest.documents[0]!.dynamicScope = [];
    expect(publishManifestSchema.safeParse(manifest).success).toBe(true);
    expect(publishManifestSchema.safeParse({ ...manifest, kind: 'share' }).success).toBe(false);
    expect(publishManifestSchema.safeParse({ ...manifest, protocol: PROTOCOL_VERSION }).success).toBe(false);
  });

  it('自动分享只更新既有版本，单篇不带树路径，目录必须带树路径', () => {
    const manifest = validManifest({ protocol: AUTO_SHARE_PROTOCOL_VERSION });
    expect(publishManifestSchema.safeParse(manifest).success).toBe(false);
    manifest.baseRevisionId = '22222222-2222-4222-8222-222222222222';
    expect(publishManifestSchema.safeParse(manifest).success).toBe(false);
    manifest.documents[0]!.dynamicScope = [];
    expect(publishManifestSchema.safeParse(manifest).success).toBe(true);
    expect(publishManifestSchema.safeParse({ ...manifest, kind: 'post' }).success).toBe(false);
    expect(publishManifestSchema.safeParse({ ...manifest, shareAccess: { visibility: 'public' } }).success).toBe(false);
    manifest.target.scope = 'tree';
    expect(publishManifestSchema.safeParse(manifest).success).toBe(false);
    const treePath = `/${manifest.target.documentId}`;
    manifest.target.treePath = treePath;
    manifest.documents[0] = { ...manifest.documents[0]!, treePath, siblingOrder: 0 };
    expect(publishManifestSchema.safeParse(manifest).success).toBe(true);
  });

  it('拒绝单篇分享提交多个文档', () => {
    const manifest = validManifest();
    manifest.documents.push({ ...manifest.documents[0]!, documentId: '20261203124243-aaaaaaa' });
    const result = publishManifestSchema.safeParse(manifest);
    expect(result.success).toBe(false);
  });
});
