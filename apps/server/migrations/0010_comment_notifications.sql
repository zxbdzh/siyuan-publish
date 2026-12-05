-- M5-2：退订按邮箱哈希保存，只停止通知，不删除评论（D111）。
CREATE TABLE comment_unsubscribes (
  email_hash TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL
);
