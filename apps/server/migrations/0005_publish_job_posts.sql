-- 博客批量发布一个任务会生成多篇文章，逐篇结果（文档 ID、地址）随任务保存供插件轮询。
ALTER TABLE publish_jobs ADD COLUMN result_json TEXT;
