import { useMemo, useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';

type RecordStatus = '全部' | '运行中' | '待审批' | '已完成' | '异常';

interface RecordRow {
  id: string;
  name: string;
  owner: string;
  department: string;
  amount: string;
  status: Exclude<RecordStatus, '全部'>;
  updatedAt: string;
}

const SAMPLE_RECORDS: RecordRow[] = [
  { id: 'REC-2041', name: '华东区节点扩容申请', owner: '林晨', department: '基础架构', amount: '¥12,800', status: '运行中', updatedAt: '2026-12-24 10:12' },
  { id: 'REC-2040', name: '客服工单自动分类规则', owner: '周岚', department: '客户成功', amount: '¥3,200', status: '待审批', updatedAt: '2026-12-24 09:45' },
  { id: 'REC-2039', name: '季度安全合规审计报告', owner: '陈默', department: '安全组', amount: '¥8,500', status: '已完成', updatedAt: '2026-12-23 18:20' },
  { id: 'REC-2038', name: '财务结算对账异常排查', owner: '苏晴', department: '财务中台', amount: '¥1,960', status: '异常', updatedAt: '2026-12-23 16:08' },
  { id: 'REC-2037', name: '营销邮件发送通道迁移', owner: '陆川', department: '增长团队', amount: '¥5,400', status: '已完成', updatedAt: '2026-12-22 14:30' },
];

const STATUS_OPTIONS: RecordStatus[] = ['全部', '运行中', '待审批', '已完成', '异常'];

export function RecordsPage() {
  const [keyword, setKeyword] = useState('');
  const [statusFilter, setStatusFilter] = useState<RecordStatus>('全部');

  const rows = useMemo(() => {
    const q = keyword.trim().toLowerCase();
    return SAMPLE_RECORDS.filter((row) => {
      if (statusFilter !== '全部' && row.status !== statusFilter) return false;
      if (!q) return true;
      return (
        row.id.toLowerCase().includes(q) ||
        row.name.toLowerCase().includes(q) ||
        row.owner.toLowerCase().includes(q) ||
        row.department.toLowerCase().includes(q)
      );
    });
  }, [keyword, statusFilter]);

  return (
    <Card>
      <CardHeader className="flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <CardTitle>业务台账</CardTitle>
          <CardDescription>支持关键词检索与状态筛选的高密度数据表骨架</CardDescription>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Input
            value={keyword}
            onChange={(event) => setKeyword(event.target.value)}
            placeholder="搜索编号 / 名称 / 负责人..."
            className="w-56"
          />
          <div className="flex items-center gap-1">
            {STATUS_OPTIONS.map((status) => (
              <Button
                key={status}
                size="sm"
                variant={statusFilter === status ? 'default' : 'outline'}
                onClick={() => setStatusFilter(status)}
              >
                {status}
              </Button>
            ))}
          </div>
        </div>
      </CardHeader>
      <CardContent className="p-0">
        <Table>
          <TableHeader>
            <TableRow className="hover:bg-muted">
              <TableHead>编号</TableHead>
              <TableHead>事项名称</TableHead>
              <TableHead>负责部门</TableHead>
              <TableHead>负责人</TableHead>
              <TableHead className="text-right">预算金额</TableHead>
              <TableHead>状态</TableHead>
              <TableHead className="text-right">更新时间</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.length === 0 ? (
              <TableRow>
                <TableCell colSpan={7} className="py-10 text-center text-muted-foreground">
                  未找到匹配的记录，请调整筛选条件。
                </TableCell>
              </TableRow>
            ) : (
              rows.map((row) => (
                <TableRow key={row.id}>
                  <TableCell className="font-mono text-muted-foreground">{row.id}</TableCell>
                  <TableCell className="font-medium">{row.name}</TableCell>
                  <TableCell>{row.department}</TableCell>
                  <TableCell>{row.owner}</TableCell>
                  <TableCell className="text-right font-mono tabular-nums">{row.amount}</TableCell>
                  <TableCell>
                    <Badge
                      variant={
                        row.status === '异常'
                          ? 'destructive'
                          : row.status === '已完成'
                            ? 'default'
                            : 'secondary'
                      }
                    >
                      {row.status}
                    </Badge>
                  </TableCell>
                  <TableCell className="text-right font-mono text-muted-foreground tabular-nums">
                    {row.updatedAt}
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  );
}
