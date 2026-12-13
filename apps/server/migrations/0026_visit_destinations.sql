-- @ 前缀仅出现在内部汇总键。能确认归属的旧路径保留原次数，不猜测旧数据中重复访问的比例。
-- 多条旧别名可能对应同一篇，先按新键归并，再移除旧路径中的分享凭据。
INSERT INTO visits_daily (day, path, referrer_host, device_class, count)
SELECT v.day, COALESCE('@' || s.publication_id, '@' || po.publication_id, '@' || pa.publication_id, '@unknown'),
  v.referrer_host, v.device_class, SUM(v.count)
FROM visits_daily v
LEFT JOIN shares s ON v.path LIKE '/p/%' AND s.short_id = substr(v.path, 4)
LEFT JOIN posts po ON v.path LIKE '/blog/%' AND po.alias = substr(v.path, 7)
LEFT JOIN post_aliases pa ON v.path LIKE '/blog/%' AND pa.alias = substr(v.path, 7)
WHERE v.path LIKE '/p/%' OR v.path LIKE '/blog/%'
GROUP BY 1,2,3,4;
DELETE FROM visits_daily WHERE path LIKE '/p/%' OR path LIKE '/blog/%';
CREATE INDEX idx_visits_destination_day ON visits_daily (path, day);
