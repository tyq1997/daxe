import assert from 'node:assert/strict';
import test from 'node:test';
import { markdownToPlainText, markdownToSafeHtml, sanitizeHtml } from "./markdown.js";
test('script 标签被清除（不会以可执行标签出现）', () => {
    const html = markdownToSafeHtml('前文 <script>alert("xss")</script> 后文');
    assert.ok(!/<script/i.test(html), html);
    assert.ok(html.includes('&lt;script&gt;'), '原始标签必须被转义成文本');
    assert.ok(html.includes('alert'));
});
test('iframe 与事件属性被清除', () => {
    const html = markdownToSafeHtml('<iframe src="https://evil.test" onload="steal()"></iframe>');
    assert.ok(!/<iframe/i.test(html));
    assert.ok(!/onload\s*=/i.test(html));
    // img onerror 走 sanitizeHtml 的清洗路径
    assert.ok(!/onerror\s*=/i.test(sanitizeHtml('<img src=x onerror="alert(1)">')));
});
test('javascript:/data: 链接不渲染成 a 标签，仅保留文字', () => {
    const js = markdownToSafeHtml('[点我](javascript:alert(1))');
    assert.ok(!/href\s*=/i.test(js), js);
    assert.ok(js.includes('点我'));
    const data = markdownToSafeHtml('[图片](data:text/html;base64,PHNjcmlwdD4=)');
    assert.ok(!/href\s*=/i.test(data));
    const ok = markdownToSafeHtml('[官网](https://example.com)');
    assert.ok(ok.includes('href="https://example.com"'));
    assert.ok(ok.includes('rel="noopener noreferrer nofollow"'));
});
test('代码围栏内的标签按文本转义，不执行', () => {
    const html = markdownToSafeHtml('```\n<script>alert(1)</script>\n```');
    assert.ok(html.includes('<pre><code>'));
    assert.ok(html.includes('&lt;script&gt;'));
    assert.ok(!/<script/i.test(html));
});
test('嵌套构造无法绕过清洗', () => {
    const html = sanitizeHtml('<scr<script>ipt>alert(1)</scr</script>ipt>');
    assert.ok(!/<script/i.test(html), html);
});
test('markdownToPlainText：丢弃标签并截断', () => {
    assert.equal(markdownToPlainText('**粗体** 与 `code`'), '粗体 与 code');
    assert.equal(markdownToPlainText('长'.repeat(300), 10), `${'长'.repeat(10)}…`);
});
//# sourceMappingURL=markdown.test.js.map