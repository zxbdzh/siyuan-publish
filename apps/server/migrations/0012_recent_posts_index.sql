-- 首页只取最近 20 篇；没有这个部分索引时，1 万篇也要先排序全表再截断（M5-6 实测）。
CREATE INDEX idx_posts_recent ON posts(first_published_at DESC, alias)
  WHERE status = 'active' AND discoverable = 1;
