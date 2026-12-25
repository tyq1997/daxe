import { Activity, ArrowUpRight, CheckCircle2, Users } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';

const KPI_CARDS = [
  { label: '总访问量', value: '28,460', delta: '+12.5%', icon: Activity },
  { label: '活跃用户', value: '6,218', delta: '+8.3%', icon: Users },
  { label: '转化率', value: '8.92%', delta: '+4.2%', icon: CheckCircle2 },
];

const TREND_DATA = [
  { day: '周一', value: 2680 },
  { day: '周二', value: 3910 },
  { day: '周三', value: 3340 },
  { day: '周四', value: 4860 },
  { day: '周五', value: 3870 },
  { day: '周六', value: 4620 },
  { day: '周日', value: 5180 },
];

function TrafficChart() {
  const points = TREND_DATA.map(({ value }, index) => ({
    x: 12 + index * 96,
    y: 194 - (value / 6000) * 180,
  }));
  const path = points.reduce((line, { x, y }, i) => {
    const last = points[i - 1];
    return last ? `${line} C${last.x + 48} ${last.y} ${x - 48} ${y} ${x} ${y}` : `M${x} ${y}`;
  }, '');
  return (
    <figure>
      <svg viewBox="0 0 600 200" aria-hidden="true" className="w-full text-primary">
        <defs>
          <linearGradient id="visits" x2="0" y2="1">
            <stop stopColor="currentColor" stopOpacity=".28" />
            <stop offset="1" stopColor="currentColor" stopOpacity=".01" />
          </linearGradient>
        </defs>
        {[34, 74, 114, 154, 194].map((y) => (
          <path key={y} d={`M12 ${y}h576`} stroke="currentColor" opacity=".13" />
        ))}
        <path d={`${path} V194 H12 Z`} fill="url(#visits)" />
        <path d={path} fill="none" stroke="currentColor" strokeWidth="3" />
        {points.map(({ x, y }) => <circle key={x} cx={x} cy={y} r="4" fill="currentColor" />)}
      </svg>
      <figcaption className="flex justify-between text-xs text-muted-foreground">
        {TREND_DATA.map(({ day, value }) => (
          <span key={day} className="text-center">{day}<b className="block text-foreground">{value}</b></span>
        ))}
      </figcaption>
    </figure>
  );
}

const RECENT_ACTIVITIES = [
  { id: 'ACT-104', title: '订单导出接口完成压测回归', owner: '林晨', time: '12 分钟前', status: '已完成' },
  { id: 'ACT-103', title: '权限中心角色矩阵更新至 v2.1', owner: '周岚', time: '48 分钟前', status: '审阅中' },
  { id: 'ACT-102', title: '日志归档策略切换到每日滚动', owner: '陈默', time: '2 小时前', status: '运行中' },
  { id: 'ACT-101', title: '财务月报字段口径校验补充', owner: '苏晴', time: '昨天', status: '已完成' },
];

export function DashboardPage() {
  return (
    <div className="space-y-4">
      <div className="grid gap-3 sm:grid-cols-3">
        {KPI_CARDS.map(({ label, value, delta, icon: Icon }) => (
          <Card key={label}>
            <CardHeader className="flex-row items-center justify-between pb-2">
              <CardDescription>{label}</CardDescription>
              <Icon className="h-4 w-4 text-muted-foreground" />
            </CardHeader>
            <CardContent className="flex flex-wrap items-baseline justify-between gap-2">
              <span className="text-3xl font-semibold tabular-nums tracking-tight">{value}</span>
              <Badge variant="secondary" className="gap-0.5 tabular-nums">
                <ArrowUpRight className="h-3 w-3" />
                {delta}
              </Badge>
            </CardContent>
          </Card>
        ))}
      </div>

      <div className="grid gap-4 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader>
            <CardTitle>访问趋势</CardTitle>
            <CardDescription>最近 7 天 · 示例数据</CardDescription>
          </CardHeader>
          <CardContent>
            <TrafficChart />
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>最近动态</CardTitle>
            <CardDescription>团队最新变更与审批记录</CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            {RECENT_ACTIVITIES.map((entry) => (
              <div
                key={entry.id}
                className="flex items-start justify-between gap-2 border-b border-border pb-2.5 last:border-0 last:pb-0"
              >
                <div className="min-w-0">
                  <div className="truncate text-xs font-medium">{entry.title}</div>
                  <div className="mt-0.5 text-[11px] text-muted-foreground">
                    <span className="font-mono">{entry.id}</span> · {entry.owner} · {entry.time}
                  </div>
                </div>
                <Badge variant={entry.status === '已完成' ? 'default' : 'secondary'}>
                  {entry.status}
                </Badge>
              </div>
            ))}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
