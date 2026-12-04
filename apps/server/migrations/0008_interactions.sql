-- M3-2：块引用、反链与相关文章所需的索引。
-- post_blocks 把块 ID 映射回文章，反链查询不必每次扫描整篇 HTML。
CREATE TABLE post_blocks (
  publication_id TEXT NOT NULL REFERENCES publications(id) ON DELETE CASCADE,
  node_id TEXT NOT NULL,
  text TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (publication_id, node_id)
);
CREATE INDEX post_blocks_node_id ON post_blocks(node_id);

-- post_refs 记录当前正文引用到的块 ID 或文档 ID，重建时整体替换。
CREATE TABLE post_refs (
  source_publication_id TEXT NOT NULL REFERENCES publications(id) ON DELETE CASCADE,
  ref_id TEXT NOT NULL,
  PRIMARY KEY (source_publication_id, ref_id)
);
CREATE INDEX post_refs_ref_id ON post_refs(ref_id);
