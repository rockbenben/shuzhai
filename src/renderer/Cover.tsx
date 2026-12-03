import { useEffect, useState, type CSSProperties } from 'react';
import { rpc } from './rpc.ts';
// 哪匹书衣、字号与拆行——判据连同算式都在那儿，那边测得到（`cover-art.test.ts`）
import { 封面装帧 } from './cover-art.ts';

interface Props {
  bookId: number;
  title: string;
  /** 封面换过之后加一，用来强制重取 */
  version?: number;
  /** 不传就铺满容器，按 1:1.4 的书封比例撑高——封面墙里用这个 */
  width?: number;
  /**
   * 这本书到底有没有封面（book.list 里的 has_cover）。
   * **明确是 false 时根本不发那次请求**——五千本书的封面墙上，
   * 每本问一次就是五千次 IPC，界面会直接卡死。
   */
  hasCover?: boolean;
}

/**
 * 书封。有图就显示图，没有就画一件统一的**丛书装帧**顶上（spec §3.1）。
 *
 * 占位图**不生成图片文件**：CSS 与纯盒子就画完了，
 * 而生成真图片要么引图形库、要么手写渲染器，还得管什么时候失效。
 *
 * ⚠️ **封面上只写书名，不写作者。** 作者就印在卡片下面那行
 * （「沈砚 · 38 章 · 3 万字」），封面再说一遍是同一件事说两次
 * ——同封面墙「读完的书不印两次时间」那条。而书名留着是有判据的：
 * 没有真封面的书，**书名是唯一能认出它的东西**（`audit.mjs` 那条判据的原话）。
 */
export function Cover({ bookId, title, version = 0, width, hasCover }: Props) {
  const [url, setUrl] = useState<string | null>(null);

  useEffect(() => {
    if (hasCover === false) { setUrl(null); return; }
    let alive = true;
    rpc<string | null>('cover.get', { bookId })
      .then((u) => alive && setUrl(u))
      .catch(() => alive && setUrl(null));
    return () => { alive = false; };
  }, [bookId, version, hasCover]);

  // 不给宽度时用 aspect-ratio 让它跟着格子走，写死像素在响应式网格里会错位
  const box = width === undefined
    ? { width: '100%', aspectRatio: '1 / 1.4' }
    : { width, height: Math.round(width * 1.4) };

  if (url) {
    return (
      <img
        src={url}
        alt={title}
        style={{ ...box, objectFit: 'cover', borderRadius: '2px 6px 6px 2px', display: 'block' }}
      />
    );
  }

  const art = 封面装帧(title);
  const coverStyle: CSSProperties & Record<`--${string}`, string> = {
    ...box,
    backgroundColor: art.cloth.bg,
    '--cover-ink': art.cloth.ink,
    '--cover-line': art.cloth.line,
    '--cover-accent': art.cloth.accent,
  };

  const fontSize = `${art.fontSize}cqw`;

  /*
   * 版式全在 `shell.css` 的 `.cover-ph` 与 `.cover-stage` 里。
   * ⚠️ `cover-ph` 这个类名**走查要用**（`audit.mjs` 跳过它里面的书名孤字检查）。
   * ⚠️ 所有带半透明渐变的质感层（`.cover-sheen`、`.cover-spine`）都做成
   * **文字节点的兄弟而非祖先**——`audit.mjs` 的 `bgOf` 会把祖先上的渐变颜色
   * 当成不透明底色，导致误报对比度不足。
   * **不挂 `title` 属性**：书名就写在封面正下方，且外层 `.book-art` 挂着短评 title。
   */
  return (
    <div className="cover-ph" style={coverStyle}>
      <span className="cover-sheen" aria-hidden="true" />
      <div className="cover-stage">
        <div className="cover-title">
          {art.lines ? (
            art.lines.map((line, i) => (
              <span key={i} style={{ fontSize }}>{line}</span>
            ))
          ) : (
            <span className="cover-flow-h" style={{ fontSize }}>{art.text}</span>
          )}
        </div>
        <span className="cover-rule" aria-hidden="true" />
      </div>
      <span className="cover-foot-line" aria-hidden="true" />
      <span className="cover-spine" aria-hidden="true" />
    </div>
  );
}
