import { ToolTitle } from './ToolTitle.tsx';
import type { OriginalLocation } from '../core/open.ts';
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
/* ⚠️ **引 core 那一份，别手抄。** 这儿原来是个手抄的 `Row`，
   而它已经掉了 `cfi` 这一列——`dup-decls.mjs` 当场报「同一个 rpc 两种返回类型」 */
import { type Highlight, type HighlightColor, type HighlightSwatch } from '../core/highlight-data.ts';
import type { Tag } from '../core/library.ts';
import { rpc } from './rpc.ts';
import { 实色, use划线色板, 保存划线色板 } from './highlight-view.ts';
import { whenAgo, sqlTime } from '../core/format.ts';

/** highlight.list 返回的行——**库里的列名，snake_case**，别按驼峰读 */


/** bookmark.list 返回的行——同样是库里的列名 */
/*
 * 这是**书签**的一行，不是划线。原来它叫 `Mark`——而 `core/paragraphs.ts` 里
 * 也有个 `Mark`，指的是**划线**（char_offset + length + color），
 * `Reader.tsx` 里的 `marks` / `openMark` 用的正是那个。
 * 同一个名字两件事，比两份同名的类型更容易读错。
 */
/** 全库那一档怎么归组。「最近」不分组，就是一条时间线 */
type 归组 = '按书' | '按颜色' | '按标签' | '最近';

interface BookmarkRow {
  id: number;
  chapter_idx: number;
  char_offset: number;
  excerpt: string | null;
  note: string | null;
  created_at: string;
  /**
   * 这条书签还指不指得准。`bookmark.resolve` 拿存下来的摘录和那个位置的正文对账。
   * 没存摘录的老书签无从对账，那边当作 true——**别把「不知道」说成「错了」**。
   */
  intact?: boolean;
}

/** highlight.notes 的行（那个 rpc 在 SQL 里已转驼峰） */
interface NoteRow {
  id: number; bookId: number; title: string; chapterIdx: number; charOffset: number;
  cfi: string | null;
  excerpt: string | null; note: string | null; color: string | null; createdAt: string;
  /**
   * 这条笔记记在哪儿：划线上，还是书签上。
   *
   * ⚠️ **`id` 在两张表里会重号**（划线 7 和书签 7 都存在），
   * 所以 React key 要用 `kind + ':' + id`——只拿 id 的话
   * 两条撞在一起会被当成同一个节点，**一条静默消失**。
   */
  kind: 'highlight' | 'bookmark';
  /**
   * **框选出来的那种**（迁移 22）。不是 null 就说明它没有文字，
   * 「摘录」那一行是自动生成的一句说明而不是原文——得标出来，否则一屏里分不出来。
   */
  rect?: string | null;
  /**
   * 这条笔记自己的标签（迁移 23）。
   * 颜色只有四个，而「这条是什么」本来就是两维。
   * ⚠️ **书签那半恒为空数组**：关系表只挂在划线上。
   */
  tags?: string[];
}

/**
 * **框选那种要一眼看得出来。**
 *
 * 它和文字划线摆在同一列里，而两者回去之后是两回事：
 * 文字划线指着一句话，**框选指的是页上那一块**（扫描页 / 插图 / 公式），
 * 而它的「摘录」是一句自动生成的说明不是原文。不标的话，一屏里它们长得一样。
 * 形状拄书签那个书签图标：一个小记号 + 一句可读的 title。
 */
const 框选记号 = (
  <span
    aria-hidden
    title="框选：指的是页上那一块，不是一句话"
    style={{ marginRight: '.3rem', opacity: 0.75 }}
  >
    ⬚
  </span>
);

interface Props {
  /**
   * 当前这本书。**全库模式下没有当前这本书，所以可缺**——
   * 这个面板原来只在阅读器和查看器里挂得起来，也就是说
   * **想看自己记过什么，得先随便打开一本书**。而笔记恰恰是铁律 3 里
   * 重扫恢复不了的那几样，却是全应用唯一没有顶层入口的东西。
   * GoodNotes 和 MarginNote 都把「我所有的笔记」放在顶层，这里照做。
   */
  bookId?: number;
  /** 章节标题表，把 chapter_idx 显示成人话。全库模式下用不上 */
  chapters?: Array<{ idx: number; title: string }>;
  /**
   * 跳到某条笔记那儿。
   *
   * ⚠️ **第三个参数是划线的 id，别省。** txt 那边靠 `charOffset` 就能精确落点
   * （按段落偏移定位），而**查看器落不了**：EPUB 的锚是 CFI、PDF 是页内偏移，
   * 光有一个 `charOffset` 还原不出位置。给了 id，那边能把这条划线的 Range
   * 现算出来、滚过去、闪一下。书签没有 id，那时候不传。
   */
  onReturn?: () => void;
  onJump?: (chapterIdx: number, charOffset: number, 划线id: number | undefined, first: boolean) => void;
  onClose: () => void;
  onHighlightRemoved?: (id: number, bookId: number, chapterIdx: number) => void;
  /**
   * 点「全库笔记」里的一条：**打开那本书、落到那一处**。
   * 不给的话那一档还是只读的（判据同这个仓库那条：不给入口好过给一个点了不动的）。
   */
  跳到别的书?: (bookId: number, location: OriginalLocation) => void;
  /**
   * 目录里没有这一条时，这个位置该怎么称呼。
   *
   * ⚠️ **不能一律叫「第 N 章」。** 这个面板现在三种界面共用：txt 的位置是章、
   * EPUB 的是节、**PDF 的是页**——一本 PDF 的书签写着「第 5 章」是错的，
   * 而 PDF 十有八九没有 outline，走的正是这条兜底。
   */
  兜底位置名?: (idx: number) => string;
}

/**
 * 划线笔记的回看（spec §5.1「可在笔记面板中汇总查看」——一直没还的欠账）。
 * 「本书」按章节列出划线；「全库」汇总所有划线和带笔记的书签。
 */
export function HighlightsPanel({ bookId, chapters = [], onJump, onReturn, onClose, onHighlightRemoved, 跳到别的书, 兜底位置名 }: Props) {
  /**
   * 从书架直接开的那一份：只有「全库笔记」这一档，没有「当前这本书」。
   * 判据用 `bookId === undefined` 而不是另加一个布尔 prop——
   * **少一个能和事实对不上的参数**（传了 bookId 又说自己是全库模式，那是两个真相）。
   */
  const 全库模式 = bookId === undefined;
  /**
   * **默认落在有东西的那一档。**
   *
   * 原来固定停在划线，而右轨那个按钮叫「书签、划线和笔记」，用户多半是**加完书签
   * 来找书签的**——结果开门看到的是「这本书还没划过线」，书签藏在旁边一个
   * 写着「书签 1」的页签里。铁律 3 的数据「加得进去、看不见」，这功能原来就栽在
   * 这上面一次；入口补上了，默认档没跟上等于只修了一半。
   *
   * 三档的初值在 `reload()` 里定：没划线但有书签就直接开在书签那一档。
   * **只在刚打开时定一次**，之后用户点哪档就是哪档。
   */
  const [tab, setTab] = useState<'book' | 'marks' | 'all'>(全库模式 ? 'all' : 'book');
  const picked = useRef(false);
  const [rows, setRows] = useState<Highlight[]>([]);
  const [all, setAll] = useState<NoteRow[]>([]);
  /**
   * 书签。**加得进去、看不见**是这个功能原来的状态：阅读器里按 b 会调
   * bookmark.add，而 bookmark.list / bookmark.remove 渲染进程从没调过。
   * 书签是铁律 3 的不可再生数据，一直往里存又永远读不出来是最糟的组合
   */
  const [marks, setMarks] = useState<BookmarkRow[]>([]);
  /**
   * 正在编辑哪一条笔记。
   *
   * ⚠️ **要带上「是划线还是书签」**：两者的 id 各自从 1 开始，光一个数字
   * 会让 1 号书签和 1 号划线同时进入编辑态——而且存的时候会调错那个 rpc。
   */
  const [editing, setEditing] = useState<{ 类: '划线' | '书签'; id: number } | null>(null);
  const [draft, setDraft] = useState('');

  /*
   * **关掉面板之前，把写了一半的笔记存了。**
   *
   * 这个笔记框是「显式保存」那一套：有「存」按钮、回车也存、**Esc 明确放弃**
   * （和标签管理的行内改名同一套手势，那是对的）。缺的是第三条路——
   * **关掉整个面板**（点外面、点「关闭」）时既没有失焦保存、也没有兜底，
   * 那句话就没了。当场量的：两条路都是「面板关了=true，库里=null」。
   *
   * 笔记是用户打的字，重扫恢复不了。评价浮层（第 69 轮）、编辑弹窗（第 70 轮）、
   * 阅读器那张卡片（第 81 轮）都已经改成「关掉时把没存的存了」，这是第四处。
   *
   * **Esc 仍然放弃**：它把 `editing` 设成 null，下面这段看见 null 就不写。
   * 「取消」和「关掉」是两件事，一个显式、一个顺手——这正是那三轮定下的判据。
   */
  const pending = useRef<{ 谁: { 类: '划线' | '书签'; id: number } | null; draft: string; base: string }>({
    谁: null, draft: '', base: '',
  });
  pending.current = { ...pending.current, 谁: editing, draft };
  useEffect(() => () => {
    const { 谁, draft: d, base } = pending.current;
    if (谁 && d.trim() !== base.trim()) {
      // 两种笔记走两个 rpc——同一句话存错表就是丢了
      const 方法 = 谁.类 === '划线' ? 'highlight.setNote' : 'bookmark.setNote';
      void rpc(方法, { id: 谁.id, note: d.trim() || null });
    }
  }, []);

  const reload = useCallback(async () => {
    // 全库模式没有当前这本书——那两个按书查的 rpc 一个都别发
    // （`bookId: undefined` 传过去，`highlight.list` 会把**全库的划线**都拉回来，
    //  几千条塞进「本书划线」那一档，而那一档在这个模式下根本不显示）
    if (bookId === undefined) {
      const [notes, tags] = await Promise.all([
        rpc<NoteRow[]>('highlight.notes', {}),
        rpc<Tag[]>('tag.list').catch(() => [] as Tag[]),
      ]);
      setAll(notes);
      set全部标签(tags);
      return;
    }
    const [hl, notes, bm, tags] = await Promise.all([
      rpc<Highlight[]>('highlight.list', { bookId }),
      rpc<NoteRow[]>('highlight.notes', {}),
      // **走 resolve 不走 list**：要的是「这条书签还指得准吗」，不只是「有哪些书签」
      rpc<BookmarkRow[]>('bookmark.resolve', { bookId }),
      rpc<Tag[]>('tag.list').catch(() => [] as Tag[]),
    ]);
    setRows(hl);
    setAll(notes);
    setMarks(bm);
    set全部标签(tags);
    if (!picked.current) {
      picked.current = true;
      if (hl.length === 0 && bm.length > 0) setTab('marks');
    }
  }, [bookId]);

  useEffect(() => { void reload(); }, [reload]);

  /*
   * **换一档就把颜色筛清掉。**
   *
   * 不清的话会出现一种最难看的空白：在「本书」里筛着绿的，切到「全库」——
   * 全库一条绿的都没有，于是列表全空，**而筛选那排上没有任何一个按钮
   * 显示成按下**（那排只列这一档真的用过的颜色，绿的压根不在里面）。
   * 用户看到的是「我的笔记全没了」，还找不到是哪儿筛的。
   *
   * 「把筛选带过去」听着更聪明，但它只在颜色恰好两边都有时才成立——
   * 一个**有时候对**的行为比一个总是对的行为差。
   */
  useEffect(() => { set只看(null); set加标签行(null); }, [tab]);

  const titles = useMemo(() => new Map(chapters.map(c => [c.idx, c.title])), [chapters]);
  const titleOf = (idx: number) =>
    titles.get(idx) ?? 兜底位置名?.(idx) ?? `第 ${idx + 1} 章`;

  const saveNote = async (类: '划线' | '书签', id: number) => {
    await rpc(类 === '划线' ? 'highlight.setNote' : 'bookmark.setNote', { id, note: draft.trim() || null });
    setEditing(null);
    await reload();
  };

  /**
   * 那个行内笔记框。**划线和书签共用一份**——两者唯一的差别是存去哪张表，
   * 而手势（回车存、Shift+回车换行、Esc 放弃、中文输入法选词的回车不算提交）一模一样。
   */
  const 笔记框 = (类: '划线' | '书签', id: number) => (
    <div className="note-editor-wrap">
      <textarea
        className="note-editor"
        rows={2}
        autoFocus
        value={draft}
        placeholder={类 === '书签' ? '记一句：为什么标这儿（Shift+Enter 换行）' : '记一句（Shift+Enter 换行）'}
        aria-label={类 === '书签' ? '给这条书签写笔记' : '给这条划线写笔记'}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          // Escape 放弃编辑，不保存草稿
          if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setEditing(null); return; }
          // 中文输入法选词的回车是确认候选词，不是提交——
          // 这个仓库已经在 Reader.tsx 的笔记输入框踩过一次（da6ab94），这里同款防护
          if (e.key !== 'Enter' || e.shiftKey) return;
          e.preventDefault();
          void saveNote(类, id);
        }}
      />
      <div className="note-editor-actions">
        <button type="button" className="quiet mini" onClick={() => setEditing(null)}>取消</button>
        <button type="button" className="primary mini" onClick={() => void saveNote(类, id)}>存</button>
      </div>
    </div>
  );
  // 这两处的笔记都印在同一行上（下面 r.note / m.note 那两个 div），
  // 用户看着它按的删，所以带 confirmed——闸挡的是看不见笔记的那些路
  const 删标记 = async (n: Pick<NoteRow, 'kind' | 'id' | 'bookId' | 'chapterIdx'>) => {
    await rpc(n.kind === 'highlight' ? 'highlight.remove' : 'bookmark.remove', { id: n.id, confirmed: true });
    if (n.kind === 'highlight') onHighlightRemoved?.(n.id, n.bookId, n.chapterIdx);
  };
  const remove = async (n: Parameters<typeof 删标记>[0]) => {
    await 删标记(n);
    await reload();
  };
  /**
   * 批量改色 / 批量删。
   *
   * ⚠️ **一条一条发，不另开一个「批量 rpc」。** 安全阀在 `removeHighlight` 里（写了
   * 笔记的要 `confirmed`），另写一份批量版就是把同一条判据抄第二份——
   * 这个仓库已经被这件事咬过好几次。人手写得出来的笔记是几十条量级，
   * 多几次本地 IPC 不值得为它多一份实现。
   *
   * ⚠️ **两种笔记发两个 rpc**：两张表的 `id` 会重号。
   */
  const 批量改色 = async (color: HighlightColor) => {
    const 中 = 能改色的;
    set忙(`改颜色… 0/${中.length}`);
    for (let i = 0; i < 中.length; i++) {
      await rpc('highlight.setColor', { id: 中[i].id, color });
      set忙(`改颜色… ${i + 1}/${中.length}`);
    }
    set忙(null);
    退出批量();
    await reload();
  };
  /**
   * 从一条笔记上摘一个标签。**不删 `tag` 本身**——那是标签管理器的事。
   *
   * ⚠️ rpc 收的是 `tagId` 不是名字，而这一档只拿到名字（`notesOf` 回的就是名字，
   * 因为名字才是用户认得的东西）——所以先拿 `tag.list` 换一下。
   * 换不到就不动手：猜一个 id 发过去就是摘了别人那个，而且不报错。
   */
  const 摘标签 
    = async (id: number, name: string) => {
      const tags = await rpc<Tag[]>('tag.list').catch(() => []);
      const t = tags.find((x) => x.name === name);
      if (!t) return;
      await rpc('highlight.untag', { ids: [id], tagId: t.id });
      await reload();
    };

  const 单条打标签 = async (id: number, raw: string) => {
    const names = raw.split(/[,，\s]+/).filter(Boolean);
    if (!names.length) return;
    await rpc('highlight.tag', { ids: [id], names });
    set单条标签草稿('');
    set加标签行(null);
    await reload();
  };

  const 批量打标签 = async (raw: string) => {
    /*
     * ⚠️ **只对划线成立。** `highlight_tag` 只挂在划线上；书签那半没有这张关系表，
     * 一起发过去就是拿书签的 id 去标划线——两边 id 重号，而且不报错。
     */
    const ids = 能改色的.map((n) => n.id);
    if (!ids.length || !raw.trim()) return;
    set忙('打标签…');
    try {
      await rpc('highlight.tag', { ids, names: raw.split(/[,，\s]+/).filter(Boolean) });
    } catch (e) { set忙((e as Error).message); setTimeout(() => set忙(null), 3000); return; }
    set忙(null);
    退出批量();
    await reload();
  };

  const 批量删 = async () => {
    const 中 = 会改的;
    set忙(`删… 0/${中.length}`);
    for (let i = 0; i < 中.length; i++) {
      await 删标记(中[i]);
      set忙(`删… ${i + 1}/${中.length}`);
    }
    set忙(null);
    退出批量();
    await reload();
  };

  /** 改颜色。改完立刻重取——阅读界面那边靠 `highlight.list` 重画 */
  const 改颜色 = async (id: number, color: HighlightColor) => {
    await rpc('highlight.setColor', { id, color });
    set调色(null);
    await reload();
  };

  /**
   * **找得到才算有。**
   *
   * 这三档原来都是平铺的列表。十条的时候翻一翻就行，
   * 而一本认真读过的书几百条起——那时候「我记过一句关于 XX 的」这个最常见的需求
   * 只能靠滚。搜的是**摘录 + 笔记 + 位置名**（全库那档再加书名）：
   * 记笔记的人记得住的往往是自己写的那句话，不是原文。
   */
  const [找, set找] = useState('');
  const [section, setSection] = useState('');
  const [annotated, setAnnotated] = useState(false);
  const [recent, setRecent] = useState(false);
  const [selected, setSelected] = useState('');
  const [compact, setCompact] = useState(false);
  const jumped = useRef(false);
  const 词 = 找.trim().toLowerCase();
  const 中 = (...段: Array<string | null | undefined>) =>
    !词 || 段.some((x) => (x ?? '').toLowerCase().includes(词));

  /**
   * 全库那一档怎么归组。
   *
   * **归组不是排序。** 排序只能让同类挨着，归组才回答得了
   * 「蓝的那堆一共几条、分布在哪几本」——而颜色在这个应用里是用户自己定的
   * 用途（黄＝好句、蓝＝待查），「待查的还剩哪些」正是它最常被问的一句。
   * （MarginNote 的卡片分组板能按颜色 / 标签 / 文档 / 日期分，这里先收三种。）
   *
   * ⚠️ **书签没有颜色**，按颜色归组时它们自成一组，不能归到黄的里去。
   */
  const 分组名 = (n: NoteRow): string =>
    排序 === '按书' ? '《' + n.title + '》'
      : 排序 === '按颜色'
        ? (n.kind === 'bookmark' ? '书签' : (色名.get(n.color ?? '') ?? '未知颜色'))
        : 排序 === '按标签'
          /*
           * ⚠️ **一条可以有好几个标签，而归组得选一个。**
           * MarginNote 那边是把同一张卡片**以引用形式同时放进好几组**，
           * 那得把行复制几份——而复制之后「已选 N 条」和批量删就都会数重。
           * 这里取**排在最前面那个**（名字已经按字序排好了），一条只归一处：
           * 回看笔记要的是「没漏掉」，不是「每个标签下都齐」。
           */
          ? (n.tags?.[0] ?? '没打标签')
          : '';

  /** 正在给哪条划线挑颜色 */
  const [调色, set调色] = useState<number | null>(null);

  /**
   * 每种颜色代表什么。**这是这套分类真正成立的地方**——
   * 颜色能标能筛，但不写明用途的话，隔一个月回来自己也不记得蓝色当初是什么意思。
   * GoodNotes 和 MarginNote 都把它交给用户自己定，这里照做。
   */
  const 色板 = use划线色板();
  const 取色 = 色板.filter(({ archived }) => !archived);
  const 色名 = new Map(色板.map(({ id, name }) => [id, name]));
  const [颜色草稿, set颜色草稿] = useState<HighlightSwatch[] | null>(null);
  const [编辑前色板, set编辑前色板] = useState('');
  const [存色中, set存色中] = useState(false);
  const [色板错误, set色板错误] = useState('');
  const 改色板草稿 = (id: string, patch: Partial<HighlightSwatch>) =>
    set颜色草稿((current) => current?.map((swatch) => swatch.id === id ? { ...swatch, ...patch } : swatch) ?? null);
  const [导出中, set导出中] = useState(false);
  /**
   * 全库那一档怎么排。
   *
   * **默认按书**：回看笔记多半是「《某书》里我记过什么」，同一本的挨在一起才好读。
   * **另一档按时间**：而「我最近记了些什么」是同样常见的一问，
   * 原来这一档只能按书排，那个问题**在应用里根本问不出来**——
   * 库里 `created_at` 一直有，只是没人读它（书签那一档显示了，划线和全库都没有）。
   */
  const [排序, set排序] = useState<归组>('按书');
  // 色名可以重复，按颜色归组时用稳定的 ID。
  const 分组键 = (n: NoteRow) => 排序 === '按颜色' ? (n.kind === 'bookmark' ? 'bookmark' : n.color ?? '') : 分组名(n);

  /**
   * 选中了哪几条（批量模式）。**键是 `kind:id`**：
   * 两张表的 `id` 会重号，只拿 id 当键就会把别人那条一起选上（而且不报错）。
   */
  const [选中, set选中] = useState<Set<string>>(new Set());
  const [批量, set批量] = useState(false);
  const [批量调色, set批量调色] = useState(false);
  /** 批量打标签那个输入框。`null` 就是没开 */
  const [标签草稿, set标签草稿] = useState<string | null>(null);
  const [忙, set忙] = useState<string | null>(null);
  const [精简, set精简] = useState(false);
  const [折叠组, set折叠组] = useState<Set<string>>(new Set());
  const [全部标签, set全部标签] = useState<Tag[]>([]);
  const [加标签行, set加标签行] = useState<number | null>(null);
  const [单条标签草稿, set单条标签草稿] = useState('');
  /** 换一档 / 换一种归组 / 改一次筛选，选中就不算数了——屏上已经是另一批东西 */
  const 退出批量 = useCallback(() => {
    set批量(false);
    set选中(new Set());
    set批量调色(false);
    set标签草稿(null);
    set加标签行(null);
  }, []);
  useEffect(() => { set折叠组(new Set()); }, [排序]);

  /**
   * 全库那一档一次铺多少行。
   *
   * **量出来的**（8 本书的测试库，逐级加到 8800 条带笔记的划线+书签）：
   *
   * | 条数 | 打开 | 切排序 | DOM 节点 | 弹窗高 |
   * |---|---|---|---|---|
   * | 220 | 42ms | 21ms | 2257 | 21040px |
   * | 1100 | 103ms | 83ms | 11137 | 102642px |
   * | 3300 | 273ms | 237ms | 33337 | 306646px |
   * | 8800 | **702ms** | **708ms** | 88837 | 816656px |
   *
   * 线性，每行约 80µs。8800 条时开一次 0.7 秒、换个排序又 0.7 秒——
   * 而目录那边正是量到 543ms 才开的窗口，这里已经过线了。
   * 一个有八千本书的人（这个仓库的真实书库就是 8172 本）记出八千条笔记，
   * 在设计范围之内。
   *
   * ⚠️ **做的是「先铺一截、要看再铺」，不是真窗口。** 目录那套（前后哨兵 +
   * IntersectionObserver）是为「一万两千章、还要定位到当前章」写的；
   * 这一档没有「当前那条」要对齐，翻到底再铺一截就够——**别把那套机械抄过来**。
   * 300 行约 25ms，一屏装得下十几条，翻几下才到底。
   */
  const 一屏 = 300;
  const [铺, set铺] = useState(一屏);
  const scroller = useRef<HTMLDivElement>(null);
  /** 导出完把落盘路径摆出来——「导好了」和「导到哪儿了」是两件事 */
  const [导出到, set导出到] = useState<string | null>(null);

  /** 只看某一种颜色。null＝都看 */
  const [只看, set只看] = useState<HighlightColor | null>(null);
  const [只看标签, set只看标签] = useState('');
  const 可筛标签 = [...new Set(all.flatMap((n) => n.tags ?? []))].sort((a, b) => a.localeCompare(b, 'zh'));

  /*
   * 换了筛选 / 排序 / 页签就从头铺——那时候用户看的是另一批东西了。
   * ⚠️ **这个 effect 必须摆在依赖全都声明完之后。** 它读 `tab` / `排序` /
   * `只看` / `找`，而这四个散落在这个组件的前后两截；挪到 `铺` 旁边看着更顺，
   * 但那是 TDZ，`tsc` 当场报「used before its declaration」。
   */
  useEffect(() => {
    set铺(一屏);
    scroller.current?.scrollTo({ top: 0 });
  }, [tab, 排序, 只看, 只看标签, 找, section, annotated, recent]);
  useEffect(() => { setSection(''); }, [tab]);
  const source = tab === 'marks' ? marks : rows;
  const sections = useMemo(() => [...new Set(source.map(r => r.chapter_idx))].sort((a, b) => a - b), [source]);
  const filtered = !!(词 || 只看 || section || annotated);
  const localRows = <T extends BookmarkRow | Highlight,>(items: T[]) => items
    .filter(r => (!section || String(r.chapter_idx) === section)
      && (!annotated || r.note?.trim())
      && (!只看 || ('color' in r && r.color === 只看))
      && 中(r.excerpt, r.note, titleOf(r.chapter_idx)))
    .sort((a, b) => (recent ? (sqlTime(b.created_at) ?? 0) - (sqlTime(a.created_at) ?? 0) || b.id - a.id : 0)
      || a.chapter_idx - b.chapter_idx || a.char_offset - b.char_offset);
  const 显示的划线 = tab === 'book' ? localRows(rows) : [];
  const 显示的书签 = tab === 'marks' ? localRows(marks) : [];
  const local = tab === 'book' ? 显示的划线 : 显示的书签;
  const index = local.findIndex(r => selected === tab + ':' + r.id);
  const jump = (i: number) => {
    const row = local[i];
    if (!row || !onJump) return;
    onJump(row.chapter_idx, row.char_offset, tab === 'book' ? row.id : undefined, !jumped.current);
    jumped.current = true;
    setSelected(tab + ':' + row.id);
    setCompact(true);
  };
  useEffect(() => {
    if (compact || !selected) return;
    scroller.current?.querySelector('[aria-current="location"]')?.scrollIntoView({ block: 'center' });
  }, [compact, selected]);
  const matched = (text: string) => {
    const at = 词 ? text.toLowerCase().indexOf(词) : -1;
    return at < 0 ? text : <>{text.slice(0, at)}<mark>{text.slice(at, at + 词.length)}</mark>{text.slice(at + 词.length)}</>;
  };
  // 全库那档多搜一个书名：跨书回看时「哪本书里那句」是最自然的入口
  const 显示的全库 = all
    .filter((n) => !只看 || n.color === 只看)
    .filter((n) => !只看标签 || n.tags?.includes(只看标签))
    .filter((n) => 中(n.excerpt ?? '', n.note, n.title, ...(n.tags ?? [])))
    /*
     * 按时间那一档在这儿排，不在 SQL 里——`notesOf` 是 `union all` 两张表，
     * 再按时间排一次要么套子查询、要么让两边各排各的（那是错的）。
     * 一个人写得出来的笔记条数，JS 排一遍是微秒级的事。
     *
     * ⚠️ **必须走 `sqlTime` 解析成毫秒，别拿字符串比。**
     * 先写的是 `localeCompare`，理由是「都是 `YYYY-MM-DD HH:MM:SS`，
     * 字典序就是时间序」——**那个前提不成立**：`asWhen`（`status.ts`）
     * 只要求「`sqlTime` 解析得出来」就原样留着，所以库里可以同时有
     * `2026-08-27 06:00:00` 和 `2026-08-27T05:00:00Z`（老备份、外部工具经 §13 写的）。
     * 而 `'T'`(0x54) > `' '`(0x20)，带 T 的那条永远排在后面，跟它是什么时候写的无关。
     */
    .sort((a, b) => {
      if (排序 === '最近') return (sqlTime(b.createdAt) ?? 0) - (sqlTime(a.createdAt) ?? 0);
      /*
       * 按颜色归组要**自己排一遍**：SQL 那边是按书排的，同色的根本不挨着。
       * 不排的话下面那句「组名变了就插一行表头」会插得满屏都是（同
       * 「按时间排就不能再按书名插表头」那条，一模一样的坑）。
       * 同一组内保持原来的按书次序：`Array.prototype.sort` 是稳定的。
       */
      if (排序 === '按颜色' || 排序 === '按标签') return 分组名(a).localeCompare(分组名(b), 'zh') || 分组键(a).localeCompare(分组键(b));
      return 0;
    });

  const 组计数 = new Map<string, number>();
  if (tab === 'all' && 排序 !== '最近') {
    for (const n of 显示的全库) {
      const 组 = 分组键(n);
      组计数.set(组, (组计数.get(组) ?? 0) + 1);
    }
  }
  const 已铺的 = 显示的全库.slice(0, 铺).map((n) => {
    const 组名 = 分组键(n);
    return { n, 组名, 已折: 排序 !== '最近' && 折叠组.has(组名) };
  });
  // 筛选、分页或折叠后仍记住勾选，批量操作只处理当前展示的行。
  const 可见的 = 已铺的.filter(({ 已折 }) => !已折).map(({ n }) => n);
  const 会改的 = 可见的.filter((n) => 选中.has(n.kind + ':' + String(n.id)));
  const 能改色的 = 会改的.filter((n) => n.kind === 'highlight');
  const 全折 = 组计数.size > 0 && [...组计数.keys()].every((g) => 折叠组.has(g));

  const 颜色筛选条 = (tab === 'book' || tab === 'all') ? (() => {
    const 这一堆: Array<{ color: string | null }> = tab === 'book' ? rows : all;
    const counts = new Map<string, number>();
    for (const { color } of 这一堆) if (color) counts.set(color, (counts.get(color) ?? 0) + 1);
    const 用过的 = 色板.filter(({ id }) => counts.has(id));
    if (用过的.length < 2) return null;
    return (
      <div className="notes-color-filter">
        <span className="muted" style={{ fontSize: '0.78rem' }}>只看</span>
        <button className="chip" aria-pressed={只看 === null} onClick={() => set只看(null)}>全部</button>
        {用过的.map(({ id: c, name, hex }) => (
          <button
            key={c}
            className="chip"
            aria-label={'只看「' + name + '」的（' + counts.get(c) + ' 条）'}
            aria-pressed={只看 === c}
            onClick={() => set只看(只看 === c ? null : c)}
            style={{ display: 'inline-flex', alignItems: 'center', gap: '.3rem' }}
          >
            <span
              aria-hidden
              style={{
                background: hex, width: '.7rem', height: '.7rem',
                borderRadius: '50%', display: 'inline-block', flex: '0 0 auto',
              }}
            />
            {name}
            <span className="muted">{counts.get(c)}</span>
          </button>
        ))}
      </div>
    );
  })() : null;

  const 颜色设置键 = (
    <button
      className="mini"
      aria-expanded={颜色草稿 !== null}
      disabled={存色中}
      onClick={() => {
        set色板错误('');
        set编辑前色板(JSON.stringify(色板));
        set颜色草稿(颜色草稿 ? null : 取色);
      }}
    >
      管理颜色…
    </button>
  );

  const 显示搜索框 = tab !== 'all' || all.length > 0 || !!找;
  const total = tab === 'all' ? 显示的全库.length : local.length;
  const back = jumped.current && onReturn && (
    <button className="mini quiet find-return" onClick={() => { onReturn(); onClose(); }}>返回原处</button>
  );
  if (compact && index >= 0) return (
    <div className="reader-pop find-panel find-compact notes-nav" aria-label="书签与划线导航"
      onClick={e => e.stopPropagation()}>
      <div className="find-nav">
        <button className="quiet mini find-expand" autoFocus onClick={() => {
          set铺(n => Math.max(n, index + 一屏));
          setCompact(false);
        }}>{tab === 'book' ? '划线' : '书签'}列表</button>
        <button className="quiet mini" disabled={!index} onClick={() => jump(index - 1)}>上一条</button>
        <span className="find-count" role="status">{index + 1} / {total}</span>
        <button className="quiet mini" disabled={index + 1 >= total} onClick={() => jump(index + 1)}>下一条</button>
        {back}
        <button className="quiet mini" onClick={onClose}>收起</button>
      </div>
    </div>
  );

  return (
    <div className={全库模式 ? 'modal-backdrop' : 'modal-backdrop notes-drawer-backdrop'} onClick={onClose}>
      <div
        className={全库模式 ? 'modal library-notes' : 'modal notes-drawer'}
        onClick={(e) => e.stopPropagation()}
      >
        {/*
          * **标题 + 页签 + 搜索框钉在弹窗顶上**（`.notes-head` 是 sticky）。
          * 这个面板按设计直接在 `.modal` 里铺 300 行、翻到底再铺一截，
          * 没有自己的内滚盒（见 AGENTS.md「HighlightsPanel」）——不钉的话，
          * 滚到第 300 条想切「划线/书签/全库」或者改搜一个词，都得先滚回顶部。
          * 搜索框也收进这里：从书架进来的全库模式没有页签，光钉个标题没有用。
          */}
        {/* 固定顶栏：标题、页签、搜索与归组筛选 */}
        <div className="notes-head">
          <div className="row notes-title">
            {全库模式 ? <ToolTitle icon="pen">我的笔记</ToolTitle> : <h2 style={{ margin: 0, fontSize: '1.05rem' }}>书签与划线</h2>}
            {全库模式 && !all.length && <span style={{ marginLeft: 'auto' }}>{颜色设置键}</span>}
            {tab === 'all' && all.length > 0 && (
              <span className="muted notes-count" role="status">
                {显示的全库.length === all.length ? `${all.length} 条笔记` : `匹配 ${显示的全库.length} / ${all.length} 条`}
              </span>
            )}
            {!全库模式 && (
              <div className="tabs">
                <button aria-current={tab === 'book'} onClick={() => setTab('book')}>
                  划线{rows.length ? ' ' + rows.length : ''}
                </button>
                <button aria-current={tab === 'marks'} onClick={() => setTab('marks')}>书签{marks.length ? ' ' + marks.length : ''}</button>
                <button aria-current={tab === 'all'} onClick={() => setTab('all')}>全库笔记</button>
              </div>
            )}
          </div>

          {(显示搜索框 || (tab === 'all' && all.length > 0)) && (
            <div className="notes-search-row">
              {显示搜索框 && (
                <input
                  className="search-box notes-query"
                  type="search"
                  value={找}
                  onChange={(e) => set找(e.target.value)}
                  onKeyDown={e => {
                    if (tab !== 'all' && e.key === 'Enter' && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      jump(0);
                    }
                  }}
                  placeholder={tab === 'all' ? '搜笔记 / 摘录 / 书名 / 标签' : '搜摘录、笔记、章名'}
                  aria-label="在笔记里搜"
                />
              )}
              {tab !== 'all' && <select aria-label="本书排序" value={recent ? 'recent' : 'position'}
                onChange={e => setRecent(e.target.value === 'recent')}>
                <option value="position">原文顺序</option><option value="recent">最近添加</option>
              </select>}
              {tab === 'all' && all.length > 0 && (
                <button
                  className="chip"
                  aria-pressed={精简}
                  title="只看批注和单行摘录，快速扫一遍"
                  onClick={() => set精简((v) => !v)}
                >
                  精简
                </button>
              )}
            </div>
          )}

          {tab === 'all' && all.length > 0 && (
            <div className="notes-organize">
              <span className="muted" style={{ fontSize: '0.78rem' }}>归组</span>
              {(['按书', '按颜色', '按标签', '最近'] as const).map((k) => (
                <button
                  key={k}
                  className="chip"
                  aria-pressed={排序 === k}
                  onClick={() => { set排序(k); 退出批量(); }}
                >
                  {k}
                </button>
              ))}
              {(可筛标签.length > 0 || 只看标签) && (
                <select
                  aria-label="按标签筛选笔记"
                  value={只看标签}
                  onChange={(e) => set只看标签(e.target.value)}
                >
                  <option value="">全部标签</option>
                  {只看标签 && !可筛标签.includes(只看标签) && <option value={只看标签}>{只看标签}</option>}
                  {可筛标签.map((tag) => <option key={tag} value={tag}>{tag}</option>)}
                </select>
              )}
              {排序 !== '最近' && 组计数.size > 1 && (
                <button
                  type="button"
                  className="mini"
                  onClick={() => set折叠组(全折 ? new Set() : new Set(组计数.keys()))}
                >
                  {全折 ? '全部展开' : '全部折叠'}
                </button>
              )}
              <div className="notes-organize-end">
                {颜色设置键}
                <button
                  className="chip"
                  aria-pressed={批量}
                  onClick={() => (批量 ? 退出批量() : set批量(true))}
                >
                  {批量 ? '退出多选' : '多选'}
                </button>
              </div>
            </div>
          )}

          {tab !== 'all' && (
            <div className="notes-local-filter">
              <select aria-label="按位置筛选" value={section} onChange={e => setSection(e.target.value)}>
                <option value="">全部位置</option>
                {sections.map(n => <option key={n} value={n}>{titleOf(n)}</option>)}
              </select>
              <button className="chip" aria-pressed={annotated} onClick={() => setAnnotated(!annotated)}>有笔记</button>
              <span className="muted" role="status">{local.length} / {source.length}</span>
              {filtered && <button className="quiet mini" onClick={() => {
                set找(''); setSection(''); setAnnotated(false); set只看(null);
              }}>清除筛选</button>}
            </div>
          )}
          {tab === 'all' && 颜色筛选条}

          {tab === 'book' && (
            <div className="notes-book-bar">
              {颜色筛选条}
              <span style={{ marginLeft: 'auto' }}>{颜色设置键}</span>
            </div>
          )}
        </div>

        {/* 独立滚动的正文区 */}
        <div className="notes-body" ref={scroller}>

          {颜色草稿 && (
            <form className="card notes-palette" aria-label="管理划线颜色" onSubmit={(e) => {
              e.preventDefault();
              if (存色中) return;
              set存色中(true);
              set色板错误('');
              void 保存划线色板(颜色草稿, 编辑前色板).then(() => set颜色草稿(null)).catch((error: Error) => {
                set色板错误(error.message);
              }).finally(() => set存色中(false));
            }}>
              <p className="muted">删除颜色后，已有划线仍保留原色。</p>
              {颜色草稿.map((swatch, i) => (
                <div key={swatch.id} className="notes-palette-row">
                  <input type="color" aria-label={`第 ${i + 1} 种颜色的色值`} value={swatch.hex}
                    disabled={存色中} onChange={(e) => 改色板草稿(swatch.id, { hex: e.target.value })} />
                  <input aria-label={`第 ${i + 1} 种颜色的名称`} value={swatch.name}
                    required maxLength={12} placeholder="颜色名称" disabled={存色中}
                    onChange={(e) => 改色板草稿(swatch.id, { name: e.target.value })} />
                  <button type="button" className="mini" aria-label={`删除颜色 ${swatch.name || i + 1}`} disabled={存色中}
                    onClick={() => set颜色草稿((current) => current?.filter(({ id }) => id !== swatch.id) ?? null)}>
                    删除
                  </button>
                </div>
              ))}
              {色板错误 && <p className="danger" role="alert">{色板错误}</p>}
              <div className="row notes-palette-actions">
                <button type="button" disabled={存色中}
                  onClick={() => set颜色草稿((current) => [
                    ...(current ?? []), { id: 'custom-' + crypto.randomUUID(), name: '', hex: '#9b72cf' },
                  ])}>
                  添加颜色
                </button>
                <span style={{ flex: 1 }} />
                <button type="button" disabled={存色中} onClick={() => set颜色草稿(null)}>取消</button>
                <button type="submit" className="primary" disabled={存色中}>{存色中 ? '保存中…' : '保存'}</button>
              </div>
            </form>
          )}

          {tab === 'all' && 批量 && (
            <div
              className="row"
              style={{
                gap: '.35rem', marginBottom: '.5rem', alignItems: 'center',
                padding: '0.35rem 0.5rem', borderRadius: '.4rem',
                background: 'var(--panel)', border: '1px solid var(--line)',
                color: 'var(--fg)',
              }}
            >
              <span style={{ fontSize: '0.8rem', color: 'var(--fg)' }}>已选 {会改的.length} 条</span>
              <button
                className="mini"
                disabled={可见的.length === 0 || !!忙}
                onClick={() => set选中(new Set(可见的.map((n) => n.kind + ':' + String(n.id))))}
              >
                选这一屏
              </button>
              <button className="mini" onClick={() => set选中(new Set())} disabled={选中.size === 0}>清空</button>
              <span style={{ flex: 1 }} />
              {忙 && <span className="muted" style={{ fontSize: '0.78rem' }}>{忙}</span>}
              <button
                className="mini"
                disabled={取色.length === 0 || 能改色的.length === 0 || !!忙}
                onClick={() => set批量调色((v) => !v)}
              >
                改颜色（{能改色的.length}）
              </button>
              <button
                className="mini"
                disabled={能改色的.length === 0 || !!忙}
                onClick={() => set标签草稿((v) => (v === null ? '' : null))}
              >
                打标签
              </button>
              <button
                className="mini"
                disabled={会改的.length === 0 || !!忙}
                onClick={() => void 批量删()}
              >
                删掉 {会改的.length} 条
              </button>
            </div>
          )}
          {tab === 'all' && 批量 && 标签草稿 !== null && (
            <div className="row" style={{ gap: '.35rem', marginBottom: '.5rem', alignItems: 'center' }}>
              <span className="muted" style={{ fontSize: '0.78rem' }}>打上</span>
              <input
                autoFocus
                value={标签草稿}
                onChange={(e) => set标签草稿(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) void 批量打标签(标签草稿); }}
                placeholder="标签名，逗号分隔"
                aria-label="给选中的笔记打标签"
                style={{ flex: 1, minWidth: 0 }}
              />
              <button className="mini" onClick={() => void 批量打标签(标签草稿)}>打上</button>
            </div>
          )}
          {tab === 'all' && 批量 && 批量调色 && (
            <div className="row" style={{ gap: '.35rem', marginBottom: '.5rem', alignItems: 'center' }}>
              <span className="muted" style={{ fontSize: '0.78rem' }}>改成</span>
              {取色.map(({ id: c, name, hex }) => (
                <button
                  key={c}
                  className="chip"
                  aria-label={'都改成' + name}
                  onClick={() => void 批量改色(c)}
                >
                  {name}
                </button>
              ))}
            </div>
          )}

        {tab === 'book' ? (
          显示的划线.length === 0 ? (
            <p className="muted">
              {filtered ? '没有符合的划线。' : '这本书还没划过线。阅读时选中一段文字就能划。'}
            </p>
          ) : (
            显示的划线.slice(0, 铺).map((r, i) => (
              <div key={r.id} className="note-item" aria-current={index === i ? "location" : undefined}>
                <div style={{ flexShrink: 0, marginTop: '.25rem' }}>
                  <button
                    className="hl-dot"
                    aria-label={'这条是' + (色名.get(r.color) ?? '未知') + '，点一下换颜色'}
                    aria-expanded={调色 === r.id}
                    style={{ background: 实色(r.color, 色板), width: '1rem', height: '1rem' }}
                    onClick={() => set调色(调色 === r.id ? null : r.id)}
                  />
                  {调色 === r.id && (
                    <div className="row notes-palette-actions" style={{ gap: '.35rem', marginTop: '.3rem' }}>
                      {取色.map(({ id: c, name, hex }) => (
                        <button
                          key={c}
                          className="hl-dot"
                          aria-label={'换成' + name + '色'}
                          aria-pressed={r.color === c}
                          title={name}
                          style={{ background: hex, width: '1.1rem', height: '1.1rem' }}
                          onClick={() => void 改颜色(r.id, c)}
                        />
                      ))}
                    </div>
                  )}
                </div>
                <div className="note-result-content">
                  {editing?.类 === '划线' && editing.id === r.id ? (
                    笔记框('划线', r.id)
                  ) : r.note ? (
                    <div className="note-result-text">{matched(r.note)}</div>
                  ) : null}
                  <button className="note-quote" title="跳转到原文" onClick={() => jump(i)} style={{ '--quote-bar': 实色(r.color, 色板) } as CSSProperties}>
                    {r.rect && 框选记号}
                    {matched(r.excerpt)}
                  </button>
                  <div className="note-result-meta muted">
                    <span>{matched(titleOf(r.chapter_idx))}</span>
                    <span> · {色名.get(r.color) ?? r.color}</span>
                  </div>
                </div>
                <div className="note-result-actions">
                  <button className="mini" onClick={() => jump(i)}>
                    跳转
                  </button>
                  <button
                    className="mini"
                    onClick={() => {
                      setEditing({ 类: '划线', id: r.id });
                      setDraft(r.note ?? '');
                      pending.current = { 谁: { 类: '划线', id: r.id }, draft: r.note ?? '', base: r.note ?? '' };
                    }}
                  >
                    {r.note ? '改笔记' : '写笔记'}
                  </button>
                  <button className="mini" onClick={() => void remove({ kind: 'highlight', id: r.id, bookId: r.book_id, chapterIdx: r.chapter_idx })}>删</button>
                </div>
              </div>
            ))
          )
        ) : tab === 'marks' ? (
          显示的书签.length === 0 ? (
            <p className="muted">{filtered ? '没有匹配的书签。' : '这本书还没有书签。打开阅读器，点右轨那颗「加书签」。'}</p>
          ) : (
            显示的书签.slice(0, 铺).map((m, i) => (
              <div key={m.id} className="note-item" aria-current={index === i ? "location" : undefined}>
                <div className="note-result-content">
                  {editing?.类 === '书签' && editing.id === m.id ? (
                    笔记框('书签', m.id)
                  ) : m.note ? (
                    <div className="note-result-text">{matched(m.note)}</div>
                  ) : null}
                  <button className="note-quote" title="跳转到原文" onClick={() => jump(i)} style={{ '--quote-bar': 'var(--accent)' } as CSSProperties}>
                    <span aria-hidden style={{ marginRight: '.3rem' }}>🔖</span>
                    {matched(m.excerpt ?? '（没有摘录）')}
                  </button>
                  {m.intact === false && (
                    <div className="danger" style={{ fontSize: '0.78rem', marginTop: '.25rem' }}>
                      正文变过，这条书签对不上原文了——跳过去多半不是原来那个位置。上面这段摘录还是当初存下来的，可以拿它去「书内搜索」。
                    </div>
                  )}
                  <div className="note-result-meta muted">
                    <span>{matched(titleOf(m.chapter_idx))}</span>
                    {whenAgo(m.created_at) && (
                      <span title={whenAgo(m.created_at)!.title}> · {whenAgo(m.created_at)!.text}</span>
                    )}
                  </div>
                </div>
                <div className="note-result-actions">
                  <button className="mini" onClick={() => jump(i)}>
                    跳转
                  </button>
                  <button
                    className="mini"
                    onClick={() => {
                      setEditing({ 类: '书签', id: m.id });
                      setDraft(m.note ?? '');
                      pending.current = { 谁: { 类: '书签', id: m.id }, draft: m.note ?? '', base: m.note ?? '' };
                    }}
                  >
                    {m.note ? '改笔记' : '写笔记'}
                  </button>
                  <button
                    className="mini"
                    onClick={() => void (async () => {
                      await rpc('bookmark.remove', { id: m.id, confirmed: true });
                      await reload();
                    })()}
                  >
                    删
                  </button>
                </div>
              </div>
            ))
          )
        ) : 全库模式 && !all.length && !词 && !只看 && !只看标签 ? (
          <div className="tool-empty">
            <strong>还没有划线或笔记</strong>
            <p>阅读时选中文字即可划线或写笔记，也可以给书签添加笔记。</p>
            <p>记下的内容会汇集在这里，方便按书、颜色或标签查找。</p>
          </div>
        ) : 显示的全库.length === 0 ? (
          /*
           * ⚠️ **比的是 `显示的全库`，不是 `all`。**
           * ⚠️ 这里必须用**块注释**，不能用花括号包起来的那种 JSX 注释。
           */
          <p className="muted">
            {词 || 只看 || 只看标签
              ? '没有符合的笔记。'
              : '还没有划线或笔记。在正文里划一段，或给书签写一句笔记。'}
            {(词 || 只看 || 只看标签) && (
              <button className="mini" style={{ marginLeft: '.4rem' }} onClick={() => { set找(''); set只看(null); set只看标签(''); }}>清除筛选</button>
            )}
          </p>
        ) : (
          已铺的.map(({ n, 组名, 已折 }, i) => {
            const 换组 = 排序 !== '最近' && 已铺的[i - 1]?.组名 !== 组名;
            const 有笔记 = !!n.note?.trim();
            const 可选标签 = n.kind === 'highlight'
              ? 全部标签.filter((t) => !(n.tags ?? []).includes(t.name)).slice(0, 8)
              : [];
            return (
              <div key={n.kind + ':' + String(n.id)}>
                {换组 && (
                  <h3 className="notes-group-heading">
                    <button
                      type="button"
                      className="notes-group"
                      aria-expanded={!已折}
                      onClick={() => set折叠组((s) => {
                        const next = new Set(s);
                        if (next.has(组名)) next.delete(组名); else next.add(组名);
                        return next;
                      })}
                    >
                      <span className="notes-group-arrow" aria-hidden>{已折 ? '▸' : '▾'}</span>
                      <span>{分组名(n)}</span>
                      <span className="muted notes-group-count">{组计数.get(组名)} 条</span>
                    </button>
                  </h3>
                )}
                {!已折 && (
                  <>
                    <div className={精简 ? 'note-result compact' : 'note-result'}>
                      {批量 && (
                        <input
                          type="checkbox"
                          style={{ marginTop: '.2rem', flexShrink: 0 }}
                          checked={选中.has(n.kind + ':' + String(n.id))}
                          aria-label={'选中「' + (n.excerpt?.trim() || n.note || '这条') + '」'}
                          onChange={(e) => {
                            const k = n.kind + ':' + String(n.id);
                            set选中((v) => {
                              const next = new Set(v);
                              if (e.target.checked) next.add(k); else next.delete(k);
                              return next;
                            });
                          }}
                        />
                      )}
                      <div className="note-result-content">
                        <button
                          className="find-hit note-result-open"
                          disabled={!跳到别的书 || 批量}
                          title={[
                            跳到别的书 ? `打开《${n.title}》中这条笔记所在的位置` : '',
                            n.color ? `划的是${色名.get(n.color ?? '') ?? n.color}` : '',
                          ].filter(Boolean).join('　') || undefined}
                          onClick={() => {
                            跳到别的书?.(n.bookId, {
                              kind: 'note', chapterIdx: n.chapterIdx, charOffset: n.charOffset,
                              highlightId: n.kind === 'highlight' ? n.id : undefined,
                              cfi: n.cfi ?? undefined,
                            });
                            onClose();
                          }}
                        >
                          {有笔记 && !(editing?.类 === (n.kind === 'bookmark' ? '书签' : '划线') && editing.id === n.id) && (
                            <span className="note-result-text">{n.note}</span>
                          )}
                          <span
                            className="note-result-excerpt note-quote"
                            style={{ '--quote-bar': n.kind === 'bookmark' ? 'var(--accent)' : 实色(n.color ?? 'yellow', 色板) } as CSSProperties}
                          >
                            {n.kind === 'bookmark' && <span aria-hidden style={{ marginRight: '.3rem' }}>🔖</span>}
                            {n.rect && 框选记号}
                            {n.excerpt?.trim() || (n.kind === 'bookmark' ? '书签' : '')}
                          </span>
                          <span className="note-result-meta muted">
                            {排序 !== '按书' && <span>《{n.title}》</span>}
                            <span>{排序 !== '按书' ? '· ' : ''}{n.kind === 'bookmark' ? '书签' : (色名.get(n.color ?? '') ?? n.color ?? '')}</span>
                            {whenAgo(n.createdAt) && (
                              <span title={whenAgo(n.createdAt)!.title}>· {whenAgo(n.createdAt)!.text}</span>
                            )}
                            {!批量 && 跳到别的书 && <span className="note-result-link">打开原文</span>}
                          </span>
                        </button>
                        {((n.tags?.length ?? 0) > 0 || (n.kind === 'highlight' && !批量)) && (
                          <div className="note-result-tags">
                            {(n.tags ?? []).map((t) => (
                              <span key={t} className="chip sm" style={{ display: 'inline-flex', alignItems: 'center' }}>
                                {t}
                                {n.kind === 'highlight' && (
                                  <button
                                    className="mini"
                                    aria-label={'把标签「' + t + '」从这条笔记上摘掉'}
                                    title={'摘掉标签「' + t + '」'}
                                    style={{
                                      marginLeft: '.1rem', padding: 0, border: 'none', background: 'none',
                                      cursor: 'pointer', lineHeight: 1,
                                      minWidth: '24px', minHeight: '24px',
                                      display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                                    }}
                                    onClick={(e) => { e.stopPropagation(); void 摘标签(n.id, t); }}
                                  >
                                    ×
                                  </button>
                                )}
                              </span>
                            ))}
                            {n.kind === 'highlight' && !批量 && (
                              <button
                                type="button"
                                className="mini note-tag-add"
                                aria-expanded={加标签行 === n.id}
                                onClick={() => {
                                  set加标签行(加标签行 === n.id ? null : n.id);
                                  set单条标签草稿('');
                                }}
                              >
                                + 标签
                              </button>
                            )}
                          </div>
                        )}
                        {n.kind === 'highlight' && !批量 && 加标签行 === n.id && (
                          <div className="note-tag-adder">
                            <div className="row" style={{ gap: '.35rem', alignItems: 'center' }}>
                              <input
                                autoFocus
                                value={单条标签草稿}
                                placeholder="输入标签，回车添加"
                                aria-label="给这条笔记加标签"
                                style={{ flex: 1, minWidth: 0 }}
                                onChange={(e) => set单条标签草稿(e.target.value)}
                                onKeyDown={(e) => {
                                  if (e.nativeEvent.isComposing) return;
                                  if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); set加标签行(null); return; }
                                  if (e.key === 'Enter') { e.preventDefault(); void 单条打标签(n.id, 单条标签草稿); }
                                }}
                              />
                              <button
                                type="button"
                                className="mini primary"
                                disabled={!单条标签草稿.trim()}
                                onClick={() => void 单条打标签(n.id, 单条标签草稿)}
                              >
                                添加
                              </button>
                            </div>
                            {可选标签.length > 0 && (
                              <div className="chip-row">
                                {可选标签.map((t) => (
                                  <button
                                    key={t.id}
                                    type="button"
                                    className="chip sm"
                                    onClick={() => void 单条打标签(n.id, t.name)}
                                  >
                                    {t.name}
                                  </button>
                                ))}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                      <div className="note-result-actions" style={{ display: 批量 ? 'none' : undefined }}>
                        <button
                          className="mini"
                          onClick={() => {
                            const 类 = n.kind === 'bookmark' ? ('书签' as const) : ('划线' as const);
                            setEditing({ 类, id: n.id });
                            const 原笔记 = n.note ?? '';
                            setDraft(原笔记);
                            pending.current = { 谁: { 类, id: n.id }, draft: 原笔记, base: 原笔记 };
                          }}
                        >
                          {有笔记 ? '改笔记' : '写笔记'}
                        </button>
                        <button className="mini" onClick={() => void remove(n)}>删</button>
                      </div>
                    </div>
                    {editing?.类 === (n.kind === 'bookmark' ? '书签' : '划线') && editing.id === n.id && (
                      <div style={{ marginTop: '-.2rem', marginBottom: '.4rem' }}>
                        {笔记框(n.kind === 'bookmark' ? '书签' : '划线', n.id)}
                      </div>
                    )}
                  </>
                )}
              </div>
            );
          })
        )}

        {total > 铺 && (
          <button
            className="mini"
            style={{ width: '100%', marginTop: '.5rem' }}
            onClick={() => set铺((n) => n + 一屏)}
          >
            还有 {total - 铺} 条没显示，再显示 {Math.min(一屏, total - 铺)} 条
          </button>
        )}
        </div>

        <div className="row modal-actions notes-foot" style={{ justifyContent: 'flex-end' }}>
          {/*
            * **把全部笔记导出来。** 原来只有「导出某书」里那一个入口，
            * 按本导——在三十本书里记过东西的人要点三十次。
            * 导出来的是一份 markdown，而书斋自己能读 `.md`：
            * 放回书库再扫一次，它就是一本可以翻的书。
            */}
          {(全库模式 || tab === 'all') && all.length > 0 && (
            <button
              style={{ marginRight: 'auto' }}
              disabled={导出中}
              onClick={() => void (async () => {
                set导出中(true);
                set导出到(null);
                try {
                  const dir = await rpc<string | null>('ui.pickFolder', { title: '选择导出笔记的文件夹' });
                  if (!dir) return;                   // 用户取消了选目录
                  const r = await rpc<{ path: string }>('export.allNotes', { dir });
                  set导出到(r.path);
                } catch (e) {
                  set导出到('导出失败：' + (e as Error).message);
                } finally {
                  set导出中(false);
                }
              })()}
            >
              {导出中 ? '导出中…' : '导出全部笔记…'}
            </button>
          )}
          {导出到 && (
            <span className="muted" style={{ fontSize: '0.78rem', marginRight: 'auto' }}>{导出到}</span>
          )}
          {back}
          <button className="primary" onClick={onClose}>关闭</button>
        </div>
      </div>
    </div>
  );
}
