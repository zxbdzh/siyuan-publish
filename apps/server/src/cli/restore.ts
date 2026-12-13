import { mkdir, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createBackupKey } from '../backup/crypto.js';
import { restoreSnapshot } from '../backup/snapshot.js';
import { createLocalTarget, createS3Target, type BackupTarget } from '../backup/targets.js';
import { assertRestoreDestination, compareRestoreAccess, verifyRestoredDataDir } from '../backup/verify.js';
import { loadConfig } from '../config.js';

// 用法：node dist/cli/restore.js --snapshot <id> --to <新数据目录> [--target local|s3]
// 只写新目录，不碰在线数据；恢复后自动做只读自检，再按提示启动隔离实例人工核对。

function value(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

const args = process.argv.slice(2);
const snapshotId = value(args, '--snapshot');
const restoreTo = value(args, '--to');
const targetName = value(args, '--target') ?? 'local';
if (!snapshotId || !restoreTo || (targetName !== 'local' && targetName !== 's3')) {
  console.error('用法：restore --snapshot <备份 ID> --to <新数据目录> [--target local|s3]');
  process.exit(1);
}

const config = loadConfig();
if (!config.backupKey) {
  console.error('缺少 BACKUP_KEY，无法解密备份。');
  process.exit(1);
}

let target: BackupTarget;
if (targetName === 's3') {
  if (!config.s3Endpoint || !config.s3Bucket || !config.s3AccessKeyId || !config.s3SecretAccessKey) {
    console.error('S3 备份需要 S3_ENDPOINT、S3_BUCKET、S3_ACCESS_KEY_ID、S3_SECRET_ACCESS_KEY。');
    process.exit(1);
  }
  target = createS3Target({
    endpoint: config.s3Endpoint, bucket: config.s3Bucket,
    accessKeyId: config.s3AccessKeyId, secretAccessKey: config.s3SecretAccessKey,
    region: config.s3Region, prefix: config.s3Prefix, forcePathStyle: config.s3ForcePathStyle,
  });
} else {
  target = createLocalTarget(join(config.dataDir, 'backups'));
}

const destination = resolve(restoreTo);
assertRestoreDestination(config.dataDir, destination);
// 恢复只写全新目录，避免覆盖上一次检查残留或误指向正式数据。
try {
  const entries = await readdir(destination);
  if (entries.length > 0) {
    console.error(`恢复目录非空，请换一个空目录：${destination}`);
    process.exit(1);
  }
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
}
await mkdir(destination, { recursive: true });

const result = await restoreSnapshot({
  target, key: createBackupKey(config.backupKey), snapshotId, restoreDir: destination,
});
console.log(JSON.stringify({ restored: result }, null, 2));

const checks = await verifyRestoredDataDir({ dataDir: destination, config });
for (const check of checks) console.log(`${check.ok ? '✓' : '✗'} ${check.name}：${check.detail}`);
if (checks.some((check) => !check.ok)) {
  console.error('恢复检查未通过，请不要切换正式入口。');
  process.exit(1);
}
console.error(`自检通过。人工核对：RESTORE_MODE=true DATA_DIR=${destination} PORT=8081 node dist/index.js`);
const access = compareRestoreAccess(config.dataDir, destination);
console.error(`${access.name} · ${access.detail}`);
if (!access.ok) {
  console.error('不要开放恢复实例。先逐项核对并补齐备份后的变更，特别是已撤销、改密和焚毁的分享及设备权限。');
  process.exitCode = 2;
}
console.error('实例只监听 127.0.0.1。仅在停写后完成最终核对才可切换，检查完毕请清理临时实例。');
