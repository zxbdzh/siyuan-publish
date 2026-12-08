import { expect, it } from 'vitest';
import { newEntries, type ChangelogEntry } from '../src/changelog.js';

const entries: ChangelogEntry[] = [
  { version: '0.1.5', zh_CN: [], en_US: [] },
  { version: '0.1.4', zh_CN: [], en_US: [] },
  { version: '0.1.3', zh_CN: [], en_US: [] },
];

it('首次安装没有已读版本时只记版本，不提示', () => {
  expect(newEntries(entries, '0.1.5', undefined)).toEqual([]);
});

it('跨版本升级补齐中间版本，新版在前', () => {
  expect(newEntries(entries, '0.1.5', '0.1.3').map((entry) => entry.version)).toEqual(['0.1.5', '0.1.4']);
});

it('同一版本不重复提示，降级也不提示', () => {
  expect(newEntries(entries, '0.1.5', '0.1.5')).toEqual([]);
  expect(newEntries(entries, '0.1.3', '0.1.5')).toEqual([]);
});

it('已读版本比最早一版还旧时，补全查得到的版本', () => {
  expect(newEntries(entries, '0.1.5', '0.1.0').map((entry) => entry.version)).toEqual(['0.1.5', '0.1.4', '0.1.3']);
});

it('当前版本还没写条目时不提示，避免弹出空内容', () => {
  expect(newEntries(entries, '0.1.6', '0.1.3')).toEqual([]);
});

it('回退到更旧的版本时不弹一堆旧条目', () => {
  expect(newEntries(entries, '0.1.3', '0.1.9')).toEqual([]);
});
