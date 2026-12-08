-- 题头图路径；文章页据此把思源里设置的题头图当作分享卡封面，排在正文首图之前。
ALTER TABLE revisions ADD COLUMN title_image TEXT;
