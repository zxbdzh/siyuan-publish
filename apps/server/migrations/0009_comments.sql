-- M5-1：评论按页面开关，默认关闭（D41）；作者回复单独标记，不占用访客昵称（D43、D65）。
ALTER TABLE publications ADD COLUMN comments_enabled INTEGER NOT NULL DEFAULT 0;
ALTER TABLE comments ADD COLUMN is_author INTEGER NOT NULL DEFAULT 0;
