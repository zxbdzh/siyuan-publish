-- 菜单与正文共用事务版本。只有阅读范围或排序改变才需重建，访客计数不会让目录失效。
CREATE TABLE blog_navigation_version (version INTEGER NOT NULL);
INSERT INTO blog_navigation_version VALUES (0);
CREATE TRIGGER blog_post_added AFTER INSERT ON posts BEGIN UPDATE blog_navigation_version SET version = version + 1; END;
CREATE TRIGGER blog_post_deleted AFTER DELETE ON posts BEGIN UPDATE blog_navigation_version SET version = version + 1; END;
CREATE TRIGGER blog_post_moved AFTER UPDATE OF status, discoverable, alias, notebook_id, hpath, tree_path, sibling_order ON posts
BEGIN UPDATE blog_navigation_version SET version = version + 1; END;
CREATE TRIGGER blog_article_changed AFTER UPDATE OF current_revision_id ON publications WHEN NEW.kind = 'post'
BEGIN UPDATE blog_navigation_version SET version = version + 1; END;
CREATE TRIGGER blog_article_visibility AFTER UPDATE OF state, title, has_body ON revisions
WHEN EXISTS (SELECT 1 FROM posts WHERE publication_id = NEW.publication_id)
BEGIN UPDATE blog_navigation_version SET version = version + 1; END;
CREATE TRIGGER blog_legacy_path AFTER UPDATE OF notebook_id, hpath ON documents
WHEN OLD.hpath IS NOT NEW.hpath OR OLD.notebook_id IS NOT NEW.notebook_id
BEGIN UPDATE blog_navigation_version SET version = version + 1; END;

-- 升级时没有足够依据判断既有改动是否对读者可见，只从之后实际发生的修订开始记。
ALTER TABLE posts ADD COLUMN revised_at INTEGER;
CREATE INDEX idx_posts_revised ON posts(revised_at DESC, alias)
  WHERE status = 'active' AND discoverable = 1 AND revised_at IS NOT NULL;
CREATE INDEX idx_tags_publications ON post_tags(tag_id, publication_id);

-- 只记录读者看得到的修订。单纯恢复同一正文、改序、改权限和重复发布都不记一次。
CREATE TRIGGER mark_blog_revision AFTER UPDATE OF current_revision_id ON publications
WHEN NEW.kind = 'post' AND OLD.current_revision_id IS NOT NULL AND OLD.current_revision_id IS NOT NEW.current_revision_id
BEGIN
  UPDATE posts SET revised_at = NEW.updated_at WHERE publication_id = NEW.id AND EXISTS (
    SELECT 1 FROM revisions old_rev JOIN revisions new_rev ON new_rev.id = NEW.current_revision_id
    WHERE old_rev.id = OLD.current_revision_id AND old_rev.has_body = 1
      AND (old_rev.title IS NOT new_rev.title OR old_rev.html IS NOT new_rev.html
        OR old_rev.summary IS NOT new_rev.summary OR old_rev.title_image IS NOT new_rev.title_image));
END;
