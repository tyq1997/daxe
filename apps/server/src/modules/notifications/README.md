# 消息中心（AND-13）

账号级消息中心：事项变更、评论提及、回复与轮巡结果统一写入 `inbox_items`，
通过 `notification_read_cursors` 保存账号级已读游标。通知只保存目标引用和最小 payload，
不复制事项标题、描述或评论正文。

## 接口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/notifications` | 按账号查询；`cursor` 向旧翻页，`afterSeq` 断线补齐，支持 `unread=1`、`team`、`kind`、`limit` |
| GET | `/api/notifications/unread-count` | 账号级未读数、`lastReadSeq`、`latestSeq` |
| POST | `/api/notifications/read` | 推进到 `upToSeq` 或标记 `ids`；可选 `receiptId` 幂等回执 |
| POST | `/api/notifications/:id/read` | 单条已读；无权/不存在统一 404 |
| POST | `/api/notifications/read-all` | 全部可见通知已读并推进游标 |
| GET | `/api/notifications/stream` | PC SSE 订阅；`token` 查询参数鉴权，支持 `Last-Event-ID`/`afterSeq` 重放 |

`GET /api/notifications` 响应示例：

```json
{
  "items": [
    {
      "id": "…",
      "seq": 12,
      "kind": "mention",
      "teamId": "team-1",
      "issueId": "issue-1",
      "commentId": "comment-1",
      "targetType": "comment",
      "targetId": "comment-1",
      "targetAvailable": true,
      "unread": 1,
      "title": null,
      "body": null,
      "payload": null
    }
  ],
  "unreadCount": 1,
  "lastReadSeq": 11,
  "latestSeq": 12,
  "hasMore": false,
  "nextCursor": null,
  "cursor": { "lastReadSeq": 11, "latestSeq": 12, "unreadCount": 1 }
}
```

## 幂等与去重

- 通知流水唯一键 `(user_id, source_key)`；同一评论/事项版本/轮巡结果只落一条。
- 评论 `clientKey` 与已读 `receiptId` 都会先查回执，重复请求返回首次结果并带 `replayed: true`。
- `source_key` 示例：`mention:<commentId>`、`reply:<commentId>`、`issue:<issueId>:v<version>`、
  `patrol:<issueId>:<merged|blocked>:<sha|firstFailureAt>`、`admin:<messageId>`。

## 权限与脱敏

- 列表、未读数、已读写操作都按最新 `memberships` 过滤；失去团队权限后整条通知不可见，
  单条已读按 404 处理。
- 团队通知不返回 `title`/`body`；只有系统公告（`kind=admin`）保留正文。
- 目标事项/评论被删除时返回 `targetAvailable: false`，但通知引用仍保留给客户端做空态跳转。
- SSE 的 `invalidate` 只包含原因、序号和未读数；客户端收到后重新查询，避免把正文推给失去权限的订阅。

## 持久化

- 通知、游标、回执都在 SQLite；服务重启后 `GET /api/notifications` 与
  `GET /api/notifications/unread-count` 直接读回。
- SSE 断线重连带 `Last-Event-ID`（或 `afterSeq`）时，从数据库按 `seq` 重放，不依赖内存。
