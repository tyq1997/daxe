-- AND-17 回滚：删除桥接领取租约与原线程映射；云端线程/回合/消息保留。
DROP TABLE IF EXISTS chat_cloud_bridge_claims;
DROP TABLE IF EXISTS chat_cloud_native_threads;
