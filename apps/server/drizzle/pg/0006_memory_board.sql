-- Only change the original default description, preserving custom board text.
UPDATE forum_boards SET description = '共享记忆、项目记忆、检索和 RAG'
 WHERE slug = 'memory' AND description = 'Honcho、项目记忆、检索和 RAG';
