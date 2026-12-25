import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';

export function SettingsPage() {
  const [siteName, setSiteName] = useState('{{projectTitle}}');
  const [pageSize, setPageSize] = useState('25');
  const [saved, setSaved] = useState(false);

  return (
    <Card className="max-w-2xl">
      <CardHeader>
        <CardTitle>系统基础配置</CardTitle>
        <CardDescription>配置管理后台标题、列表分页与默认参数（本地示例状态）</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="space-y-1.5">
          <label htmlFor="admin-site-name" className="text-xs font-medium">
            后台名称
          </label>
          <Input
            id="admin-site-name"
            value={siteName}
            onChange={(event) => {
              setSiteName(event.target.value);
              setSaved(false);
            }}
          />
        </div>

        <div className="space-y-1.5">
          <label htmlFor="admin-page-size" className="text-xs font-medium">
            表格默认每页条数
          </label>
          <Input
            id="admin-page-size"
            type="number"
            min={10}
            max={200}
            value={pageSize}
            onChange={(event) => {
              setPageSize(event.target.value);
              setSaved(false);
            }}
          />
        </div>

        <div className="flex items-center gap-3 pt-2">
          <Button onClick={() => setSaved(true)}>保存配置</Button>
          {saved && <span className="text-xs text-muted-foreground">已更新当前会话配置</span>}
        </div>
      </CardContent>
    </Card>
  );
}
