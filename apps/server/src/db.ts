import { mkdir, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import Database from 'better-sqlite3';

export type AppDatabase = Database.Database;

/**
 * 打开数据库并执行未应用的迁移。
 * WAL 允许读请求不被写事务阻塞；外键和 busy_timeout 是后续发布事务正确性的前提。
 */
export async function openDatabase(
  dataDir: string,
  migrationsDir: string = path.resolve(process.cwd(), 'migrations'),
): Promise<AppDatabase> {
  await mkdir(dataDir, { recursive: true });

  const db = new Database(path.join(dataDir, 'db.sqlite'));
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  // 中文短词未命中时需顺序读索引。按需映射最多 512 MiB，减少逐页读取，不预分配等量物理内存。
  db.pragma('mmap_size = 536870912');

  await migrate(db, migrationsDir);
  return db;
}

/** 迁移按文件名排序执行，每个文件一个事务；重复启动不会重复应用。 */
export async function migrate(db: AppDatabase, migrationsDir: string): Promise<void> {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version TEXT PRIMARY KEY,
      applied_at INTEGER NOT NULL
    );
  `);

  const appliedRows = db.prepare('SELECT version FROM schema_migrations').all() as Array<{ version: string }>;
  const applied = new Set(appliedRows.map((row) => row.version));

  const files = (await readdir(migrationsDir))
    .filter((file) => /^\d+_.*\.sql$/.test(file))
    .sort();

  for (const file of files) {
    if (applied.has(file)) {
      continue;
    }

    const sql = await readFile(path.join(migrationsDir, file), 'utf8');
    const apply = db.transaction(() => {
      db.exec(sql);
      db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)').run(file, Date.now());
    });
    apply();
  }
}
