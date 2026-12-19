-- AND-15 回滚：删除云端会话、消息、端侧映射、回执与事件表。
DROP TABLE IF EXISTS chat_cloud_receipts;
DROP TABLE IF EXISTS chat_cloud_events;
DROP TABLE IF EXISTS chat_cloud_messages;
DROP TABLE IF EXISTS chat_cloud_turns;
DROP TABLE IF EXISTS chat_cloud_thread_devices;
DROP TABLE IF EXISTS chat_cloud_threads;
