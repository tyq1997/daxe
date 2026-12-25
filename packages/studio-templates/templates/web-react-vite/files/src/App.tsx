import { ArrowRight, Layers, Palette, Sparkle, Zap } from 'lucide-react';

const SITE_TITLE = '{{projectTitle}}';
const SITE_DESCRIPTION = '{{projectDescription}}';
{{#if includeFooter}}
const AUTHOR_NAME = '{{authorName}}';
{{/if}}
const LAYOUT_STYLE = '{{layoutStyle}}';

const features = [
  { icon: Palette, title: '收集灵感', description: '把散落的图片、文字和链接收进同一块画布，随时回到创作现场。' },
  { icon: Layers, title: '团队协作', description: '围绕每个版本留下批注，让设计、文案和开发共享同一份进展。' },
  { icon: Zap, title: '发布作品', description: '在桌面和手机上预览最终细节，用一个链接分享最新成果。' },
];

function FormaArtwork() {
  return (
    <svg viewBox="0 0 390 370" fill="none" aria-hidden="true">
      {Array.from({ length: 72 }, (_, i) => {
        const t = i / 71;
        const angle = t * 5.7 + 0.9;
        const x = 198 + 58 * Math.cos(angle);
        const y = 181 + 62 * Math.sin(angle);
        return (
          <ellipse key={i} cx={x} cy={y}
            rx={97 + 18 * Math.sin(angle)} ry={49 + 35 * Math.sin(angle - 0.5)}
            transform={`rotate(${t * 245 - 37} ${x} ${y})`}
            fill={`color-mix(in srgb, currentColor ${60 + 36 * Math.sin(angle + 1)}%, ${t < 0.5 ? '#231255' : 'white'})`}
            stroke="color-mix(in srgb, currentColor 35%, white)" strokeWidth="1.5" />
        );
      })}
    </svg>
  );
}

export default function App() {
  return (
    <div className="site">
      <header>
        <nav aria-label="主导航">
          <a className="brand" href="#product"><Sparkle aria-hidden="true" />{SITE_TITLE}</a>
          <a href="#product">产品</a>
          <a href="#features">功能</a>
          <a className="action" href="#start">开始使用</a>
        </nav>
      </header>
      <main>
        <section id="product" className={`hero ${LAYOUT_STYLE}`}>
          <div>
            <h1>让创意，<br />自然发生。</h1>
            <p>{SITE_DESCRIPTION}</p>
            <a className="action" href="#features">探索功能 <ArrowRight size={17} /></a>
          </div>
          <FormaArtwork />
        </section>
        <section id="features" aria-label="功能">
          {features.map(({ title, icon: Icon, description }) => (
            <article key={title}>
              <Icon aria-hidden="true" /><h2>{title}</h2><p>{description}</p>
            </article>
          ))}
        </section>
        <section id="start">
          <h2>从一个想法开始</h2>
          <p>为你的下一个作品写下第一份创意简报。</p>
          <a className="action" download="brief.md"
            href={'data:text/markdown;charset=utf-8,' + encodeURIComponent('# ' + SITE_TITLE + ' · 创意简报\n\n## 创作目标\n\n## 受众\n\n## 灵感参考\n\n## 发布计划\n')}>
            下载简报模板 <ArrowRight size={17} />
          </a>
        </section>
      </main>
      {{#if includeFooter}}
      <footer>© {{year}} {AUTHOR_NAME} · {SITE_TITLE}</footer>
      {{/if}}
    </div>
  );
}
