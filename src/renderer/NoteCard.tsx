/**
 * 点在一条划线上之后那张卡**里面长什么样**——两个阅读界面共用这一份。
 *
 * ── 为什么要抽出来 ──────────────────────────────────────
 *
 * 抽之前它是两份，而且**已经分叉了**：`FileViewer` 那张对没写笔记的划线
 * 也照开（写一句「这条划线没写笔记。」），`Reader` 那边**一点就删**。
 * 更难看的是 `FileViewer` 那段注释白纸黑字写着「判据和 txt 阅读器那张卡一样」——
 * 一句已经不成立的话。本仓库那条老毛病（同一件事两份实现必然分叉）的又一次。
 *
 * ── 这张卡为什么要能改 ──────────────────────────────────
 *
 * 抽之前它只能「看」和「删」：**给一条已经划好的线补一句笔记，在阅读界面里没有路**，
 * 得开笔记面板、在几十条里找到它、再点「写笔记」。而「先划下来、回头再写为什么」
 * 恰恰是这类应用最常见的动作（MarginNote 的「Modify Existing Excerpts」整节讲的就是它）。
 * 换颜色同理：颜色现在**代表用途**（黄＝好句、蓝＝待查），
 * 「读到一半发现这条其实是待查」是个真实的动作。
 *
 * 选区由宿主换算到正文坐标；卡片实际大小由共享的贴住函数测量。
 */
import { useEffect, useRef, useState } from 'react';
import { type HighlightColor } from '../core/highlight-data.ts';
import { 实色, use划线色板 } from './highlight-view.ts';

// 坐标由各阅读器换算；展开编辑器、换行或窗口变窄后按卡片的实际尺寸重新避让。
export function 贴住(el: HTMLDivElement | null) {
  const main = el?.parentElement;
  if (!el || !main) return;
  const body = main.querySelector('.reader-body') ?? main;
  const place = () => {
    const box = main.getBoundingClientRect();
    const view = body.getBoundingClientRect();
    const top = Math.max(0, view.top - box.top) + 8;
    const bottom = Math.min(box.height, view.bottom - box.top) - 8;
    const target = el.dataset.noteTarget && body.querySelector('mark[data-note-id="' + el.dataset.noteTarget + '"]');
    const rect = target ? target.getBoundingClientRect() : null;
    const below = rect ? rect.bottom - box.top + 6 : Number(el.dataset.anchorBottom);
    const above = (rect ? rect.top - box.top : Number(el.dataset.anchorTop)) - 7;
    const height = el.offsetHeight;
    const y = below + height <= bottom || bottom - below >= above - top ? below : above - height;
    el.style.top = Math.max(top, Math.min(y, bottom - height)) + 'px';
    el.style.left = Math.max(8, Math.min(rect ? rect.left - box.left : Number(el.dataset.anchorLeft), box.width - el.offsetWidth - 8)) + 'px';
  };
  place();
  const observer = new ResizeObserver(place);
  observer.observe(el);
  observer.observe(body);
  return () => observer.disconnect();
}

// 只在本次阅读会话中沿用上次用色。已停用的颜色不再作为默认值。
let lastColor: string | undefined;

// 卡片已关闭，无法在原输入框里显示失败信息。保留可复制的原文供恢复。
async function saveDraft(text: string, write: () => Promise<void> | void) {
  try { await write(); }
  catch (e) { window.alert('笔记未保存，' + (e as Error).message + '\n\n' + text); }
}

interface Props {
  /** 当前这条划线的笔记。null / 空串都算「还没写」 */
  笔记: string | null;
  /** 当前颜色。库里那一列是 string，认不出的按黄的显示（同 `底色`） */
  颜色: string;
  /** 存笔记。空串表示「清掉这条笔记」，由调用方转成 null */
  存笔记: (note: string) => Promise<void> | void;
  改颜色: (c: HighlightColor) => Promise<void> | void;
  删掉: () => Promise<void> | void;
  关闭: () => void;
  /**
   * **只属于某一个界面的键，从这里递进来。**
   *
   * 这张卡两个阅读界面共用一份（当初就是因为拄两份分叉了才抽出来的），
   * 所以**不把 PDF 的概念写进来**：「把框选那一块存成图片」只对 PDF 成立，
   * txt 那边没有「那一块」。给一个插槽，谁用谁填。
   */
  额外?: React.ReactNode;
}

export function NoteCard({ 笔记, 颜色, 存笔记, 改颜色, 删掉, 关闭, 额外 }: Props) {
  const 色板 = use划线色板();
  const 取色 = 色板.filter((swatch) => !swatch.archived);
  const [saving, setSaving] = useState(false);
  const [changing, setChanging] = useState(false);
  const [error, setError] = useState('');
  const edit = () => {
    写的.current = { 草稿: 笔记 ?? '', 原: 笔记 ?? '', 存: 存笔记 };
    set草稿(笔记 ?? '');
    setError('');
    set写着(true);
  };
  const [删除中, set删除中] = useState(false);
  const [删除错误, set删除错误] = useState('');
  const [写着, set写着] = useState(false);
  const [草稿, set草稿] = useState(笔记 ?? '');

  /**
   * **正在写的那一份**：草稿 + 它原来那句 + 存到哪儿。
   *
   * ⚠️ **「原来那句」只在开始写的时候定下来**——换了划线之后 `笔记` 那个属性
   * 已经变了，拿它当基准会判错：该存的那份就存不上（而「没改过就别存」那条
   * 判据也跟着废了）。
   */
  const 写的 = useRef<{ 草稿: string; 原: string; 存: (n: string) => Promise<void> | void } | null>(null);

  /**
   * **把还没存的那份写回去。**
   *
   * ⚠️ **判据：没在写、或者和原来那句一模一样，就不写。**
   * 后半句护的是「点开一张有笔记的划线、什么也没改就关掉」——那次「保存」
   * 会把用户写的那句笔记抹成空。
   */
  const 存没存的 = () => {
    const w = 写的.current;
    if (!w) return;
    写的.current = null;
    if (w.草稿.trim() !== w.原.trim()) void saveDraft(w.草稿, () => w.存(w.草稿.trim()));
  };

  /*
   * **关掉这张卡时，把写了一半的笔记存了。**
   *
   * 判据同笔记面板那个行内框（`HighlightsPanel.tsx`）：**用户在改的东西，
   * 关掉的时候要留住**——只有写着「取消」的那个动作才允许丢。笔记是用户
   * 打的字，重扫恢复不了。
   *
   * ⚠️ **原来这张卡没有这一层**，于是三条路都在丢打了一半的字：
   * 点「关闭」、切一章、**正文滚一下**（阅读器那边滚一下就把卡收掉——
   * 而它自己的注释写着「滚一下就把它连同字一起收掉，是这个仓库最忌讳的那种
   * 「悄悄丢用户打的字」」，那道防护当时只加在「刚划的那段」那张卡上）。
   *
   * ⚠️ **Esc 仍然放弃**：它把 `写的.current` 清了，下面两处看见「没在写」
   * 就不写。「取消」和「关掉」是两件事，一个显式、一个顺手。
   */
  useEffect(() => () => { 存没存的(); }, []);

  /*
   * 换了一条划线（同一张卡换内容）时，草稿要跟着换。
   * 不重置的话：点开 A 写了一半、关掉、点开 B——B 的框里是 A 的字。
   *
   * ⚠️ **换内容之前先把上一条那份没存的存了**——这也是「关掉」的一种，
   * 只是这张卡**没有被卸载**（点开另一条划线走的是换 props）。
   * 只重置不存，打了一半的字就这么没了。
   */
  useEffect(() => {
    存没存的();
    set写着(false);
    set草稿(笔记 ?? '');
  }, [笔记]);

  const 存 = () => void (async () => {
    if (saving) return;
    setSaving(true);
    setError('');
    const 词 = 草稿.trim();
    const 认领 = 写的.current;
    /*
     * ⚠️ **先认领再存。**存完之后宿主会把 `笔记` 换成存进去那句——
     * 那个属性一变，上面那条「换内容」的 effect 就跑了，它会**再存一遍**。
     * （同一句话写两遍，值是一样的，但那是白跑一趟 rpc。）
     *
     * 存失败要把那份草稿**还回去**：它还在输入框里（`草稿` 没清），
     * 而关掉卡片时还得靠它兜住。
     */
    写的.current = null;
    try {
      await 存笔记(词);
    } catch (e) {
      写的.current = 认领;
      setError('笔记未保存，' + (e as Error).message);
      return;
    } finally {
      setSaving(false);
    }
    set写着(false);
  })();

  const 当前色名 = 色板.find(({ id }) => id === 颜色)?.name ?? '未知颜色';

  return (
    <>
      <div className="note-card-head">
        <span className="row" style={{ gap: '.35rem', alignItems: 'center' }}>
          <span
            aria-hidden
            style={{
              background: 实色(颜色, 色板),
              width: '.65rem',
              height: '.65rem',
              borderRadius: '50%',
              display: 'inline-block',
              flex: '0 0 auto',
            }}
          />
          <span className="muted">{当前色名}</span>
        </span>
        {/* **换颜色：颜色是这条划线的分类，读到一半改主意是常事。**
            色块上写的是用户自己定的用途（黄＝好句、蓝＝待查），不是「黄绿蓝粉」 */}
        <div className="row" style={{ gap: '.3rem', flexWrap: 'wrap', alignItems: 'center' }}>
          {取色.map(({ id: c, name, hex }) => (
            <button
              key={c}
              className="hl-dot"
              aria-label={'换成「' + name + '」'}
              aria-pressed={颜色 === c}
              title={name}
              style={{
                background: hex,
                width: '1.25rem',
                height: '1.25rem',
              }}
              onMouseDown={e => { if (写着) e.preventDefault(); }}
              disabled={changing || saving}
              onClick={async () => {
                if (c === 颜色) return;
                setChanging(true);
                setError('');
                try { await 改颜色(c); lastColor = c; }
                catch (e) { setError('换色失败，' + (e as Error).message); }
                finally { setChanging(false); }
              }}
            />
          ))}
        </div>
      </div>
      {error && <div role="alert" className="danger">{error}</div>}

      {写着 ? (
        <div className="note-editor-wrap">
          <textarea
            className="note-editor"
            rows={2}
            autoFocus
            disabled={saving}
            value={草稿}
            placeholder="记一句：为什么划这里（Shift+Enter 换行）"
            aria-label="给这条划线写笔记"
            onChange={(e) => {
              const v = e.target.value;
              set草稿(v);
              if (写的.current) 写的.current.草稿 = v;
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              // Esc 放弃这次编辑（不动库里那条），判据同笔记面板里那个行内框
              if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                写的.current = null;   // ← 放弃：真的不存
                set写着(false);
                set草稿(笔记 ?? '');
                return;
              }
              /*
               * ⚠️ **中文输入法选词的回车是确认候选词，不是提交。**
               * 这个仓库在阅读器的笔记输入框上踩过一次（da6ab94），
               * 笔记面板那个行内框也带着同款防护——第三处，判据一模一样。
               */
              if (e.key !== 'Enter' || e.shiftKey) return;
              e.preventDefault();
              存();
            }}
          />
          <div className="note-editor-actions">
            <span className="muted">Enter 保存 · Shift+Enter 换行</span>
            <button
              disabled={saving}
              className="quiet mini"
              onClick={() => {
                写的.current = null;
                set写着(false);
                set草稿(笔记 ?? '');
              }}
            >
              取消
            </button>
            <button className="primary mini" disabled={saving} onClick={存}>{saving ? '保存中…' : '保存'}</button>
          </div>
        </div>
      ) : (
        笔记?.trim() && <button className="note-say" onClick={edit} title="点击修改笔记">{笔记.trim()}</button>
      )}

      {!写着 && (
        <div className="note-keys">
          <button className="quiet" onClick={关闭}>关闭</button>
          <button className="mini primary" onClick={edit}>
            {笔记?.trim() ? '改笔记' : '写笔记'}
          </button>
          {/* 笔记就印在这个按钮上面那一行，用户看着它按的——所以这一路带 confirmed。
              闸挡的是**看不见笔记**的那些路（外部接口、批量） */}
          {额外}
          <button className="danger mini" disabled={删除中} onClick={() => void (async () => {
            set删除错误('');
            set删除中(true);
            try { await 删掉(); }
            catch (e) { set删除错误((e as Error).message); }
            finally { set删除中(false); }
          })()}>
            {删除中 ? '删除中…' : 笔记?.trim() ? '删掉划线和笔记' : '删掉划线'}
          </button>
        </div>
      )}
      {删除错误 && <p className="danger" role="alert">{删除错误}</p>}
    </>
  );
}

interface HighlightPickProps {
  摘录: string;
  存划线: (color: HighlightColor, note?: string, closing?: boolean) => Promise<void> | void;
  取消: () => void;
  写笔记状态变化?: (writing: boolean) => void;
}

/**
 * **选中一段文字之后弹出的划词与写笔记卡**——txt 阅读器（`Reader`）和
 * EPUB/PDF 查看器（`FileViewer`）共用这一份，不再两处各写一遍。
 */
export function HighlightPickCard({ 摘录, 存划线, 取消, 写笔记状态变化 }: HighlightPickProps) {
  const 色板 = use划线色板();
  const 取色 = 色板.filter((swatch) => !swatch.archived);
  const [写着, set写着] = useState(false);
  const [草稿, set草稿] = useState('');
  const [偏好颜色, set选色] = useState(lastColor);
  const 选色 = 取色.find(({ id }) => id === 偏好颜色)?.id ?? 取色[0]?.id;


  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const draft = useRef<{ text: string; color: string; save: HighlightPickProps['存划线'] } | null>(null);
  draft.current = 写着 && 选色 && 草稿.trim() && !saving ? { text: 草稿.trim(), color: 选色, save: 存划线 } : null;
  useEffect(() => () => {
    const pending = draft.current;
    if (pending) void saveDraft(pending.text, async () => {
      await pending.save(pending.color, pending.text, true);
      lastColor = pending.color;
    });
  }, []);
  const save = async (color: string, note?: string) => {
    if (saving) return;
    draft.current = null;
    setSaving(true);
    setError('');
    try {
      await 存划线(color, note);
      lastColor = color;
    } catch (e) {
      setError('划线未保存，' + (e as Error).message);
      setSaving(false);
    }
  };
  const cancel = () => { draft.current = null; 取消(); };
  const 通知 = useRef(写笔记状态变化);
  通知.current = 写笔记状态变化;
  useEffect(() => { 通知.current?.(写着); }, [写着]);
  useEffect(() => () => { 通知.current?.(false); }, []);

  return (
    <>
      {error && <div role="alert" className="danger">{error}</div>}
      <div className="note-pick-bar">
        {!写着 && 选色 && <button className="mini quick-mark" disabled={saving}
          title={'用「' + 取色.find(c => c.id === 选色)?.name + '」划线'}
          onClick={() => void save(选色)}>划线</button>}
        {!取色.length && <span className="note-pick-label">在「书签划线」里添加颜色后即可划线。</span>}
        {取色.map(({ id: c, name, hex }) => (
          <button key={c} className="hl-dot" disabled={saving}
            aria-label={写着 ? '选「' + name + '」' : '用「' + name + '」划线'}
            onMouseDown={e => { if (写着) e.preventDefault(); }}
            aria-pressed={选色 === c} title={name} style={{ background: hex }}
            onClick={() => 写着 ? set选色(c) : void save(c)} />
        ))}
        {!写着 && <>
          {选色 && <button className="mini primary" title="划线并写笔记" disabled={saving} onClick={() => set写着(true)}>写笔记</button>}
          <button className="quiet mini" disabled={saving} onClick={cancel}>取消</button>
        </>}
      </div>
      {写着 && <>
        <div className="note-pick-excerpt muted" title={摘录}>「{摘录}」</div>
        <textarea className="note-editor" rows={3} autoFocus disabled={saving} value={草稿}
          onChange={e => set草稿(e.target.value)}
          placeholder="写下你的想法，Shift+Enter 换行"
          aria-label="给这段划线写笔记"
          onKeyDown={e => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === 'Escape') {
              e.preventDefault();
              e.stopPropagation();
              set写着(false);
              set草稿('');
            } else if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              if (选色 && 草稿.trim()) void save(选色, 草稿);
            }
          }} />
        <div className="note-keys">
          <span className="muted">收起时自动保存</span>
          <button className="quiet mini" disabled={saving} onClick={() => { set写着(false); set草稿(''); }}>不写笔记</button>
          <button className="quiet mini" disabled={saving} onClick={cancel}>取消</button>
          <button className="primary mini" disabled={saving || !选色 || !草稿.trim()}
            onClick={() => { if (选色) void save(选色, 草稿); }}>保存</button>
        </div>
      </>}
    </>
  );
}
