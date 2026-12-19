-- TAN-9829：看板手动排序。
ALTER TABLE issues ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0;
UPDATE issues SET sort_order = (
  SELECT COUNT(*) FROM issues AS other
  WHERE other.state = issues.state AND other.created_at <= issues.created_at
);
