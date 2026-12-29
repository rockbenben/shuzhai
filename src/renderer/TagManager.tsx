import { ToolTitle } from './ToolTitle.tsx';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { rpc } from './rpc.ts';
import type { Tag } from '../core/library.ts';

/**
 * 标签管理（个人评价体系，见 `novel-manager-spec.md` §5.1）。
 *
 * 为什么必须有：题材标签靠手打，`玄幻` / `玄幻 ` / `玄幻小说` 分裂是必然的。
 * 没有合并这条路，标签列表会在几百条之后烂掉，而那时已经没法收拾了。
 * **改名撞上已有的名字就是合并**——不另做一个「合并」按钮，那只是同一件事的两种说法。
 */
export function TagManager({ onClose }: { onClose: (changed: boolean) => void }) {
  const [tags, setTags] = useState<Tag[]>([]);
  const [editing, setEditing] = useState<number | null>(null);
  /** 正在问「要不要合并」的那一对。合并不可撤销，不能失焦就执行 */
  const [merging, setMerging] = useState<{ from: Tag; into: Tag } | null>(null);
  const [draft, setDraft] = useState('');
  const [changed, setChanged] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [q, setQ] = useState('');
  /** 点了「删除」但还没确认的那一个。删掉不可撤销，见下面那段 */
  const [confirming, setConfirming] = useState<number | null>(null);

  const load = useCallback(async () => {
    try {
      setTags(await rpc<Tag[]>('tag.list'));
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  /*
   * **改名撞上已有的名字＝合并，而合并要问一次。**
   *
   * 合并是**不可撤销**的：两个标签变成一个，`book_tag` 的行并过去就回不来了
   * （和删除同一档，删除早就有两段式确认）。而原来这条路是**静默**的：
   * 输入框失焦就执行，连「合并了」都不说一声。
   *
   * 最容易撞上的一幕：改了一半改主意，去点「关闭」——**mousedown 会先让
   * 输入框失焦**，于是改名照样执行；名字正好和别的标签一样时，那就是一次
   * 谁也没打算做的合并。（按 Esc 反而是安全的：那条路显式取消。
   * 「两种关法结果相反」本身就说不过去。）
   *
   * 所以：改成一个**不存在**的名字照旧直接改（那只是改名，改回去就是了）；
   * 撞上已有的名字先摆出来问，说清两边各几本。
   */
  const rename = async (t: Tag) => {
    const name = draft.trim();
    setEditing(null);
    if (!name || name === t.name) return;
    const hit = tags.find((x) => x.id !== t.id && x.name === name);
    if (hit) { setMerging({ from: t, into: hit }); return; }
    await doRename(t, name);
  };

  const doRename = async (t: Tag, name: string) => {
    setMerging(null);
    try {
      // confirmMerge 的意思是「合并这件事已经问过人了」——撞上已有名字时
      // rpc 会认这个标记（见 src/main/rpc.ts 的 tag.rename）
      await rpc('tag.rename', { tagId: t.id, name, confirmMerge: true });
      setChanged(true);
      setError(null);
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const remove = async (t: Tag) => {
    setConfirming(null);
    try {
      // confirmed 的意思是「已经问过人了」——上面那个两段式确认就是它的凭据
      // （见 src/main/rpc.ts 的 tag.delete）
      await rpc('tag.delete', { tagId: t.id, confirmed: true });
      setChanged(true);
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const shown = useMemo(() => {
    const k = q.trim();
    return k ? tags.filter((t) => t.name.includes(k)) : tags;
  }, [tags, q]);
  const maxCount = useMemo(() => Math.max(1, ...tags.map((t) => t.count)), [tags]);

  return (
    <div className="modal-backdrop" onClick={() => onClose(changed)}>
      <div className="modal tool-modal" onClick={(e) => e.stopPropagation()}>
        <div className="tool-head">
          <ToolTitle icon="tag">标签管理</ToolTitle>
          {/* 一个标签都没有时不讲「改名即合并」——那是有标签之后才用得上的规矩。
              空状态该说的是**下一步去哪儿**，不是这里的操作语义 */}
          {tags.length > 0 && (
            <p className="muted tool-head-sub">
              共 {tags.length} 个标签。点击标签名可改名，改为已有名称时可确认合并。
            </p>
          )}

          {tags.length > 8 && (
            <input
              className="search-box"
              type="search"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="搜标签名"
              style={{ width: '100%', marginTop: '.55rem' }}
            />
          )}
        </div>

        <div className="tool-body">
          {merging && (
            <div className="card tag-mgr-merge">
              <div style={{ fontSize: '0.9rem', marginBottom: '.4rem' }}>
                <strong>「{merging.into.name}」已经有了。</strong>
                <span className="muted">
                  　改成它就是把这两个标签并成一个：「{merging.from.name}」{merging.from.count} 本 +「{merging.into.name}」{merging.into.count} 本，两边都打过的书只算一次。<strong>合并不能撤销。</strong>
                </span>
              </div>
              <div className="row" style={{ gap: '.4rem' }}>
                <button className="danger" onClick={() => void doRename(merging.from, merging.into.name)}>
                  确认合并
                </button>
                <button onClick={() => setMerging(null)}>取消</button>
              </div>
            </div>
          )}

          {error && <p className="danger">{error}</p>}

          <div className="tag-mgr-list">
            {shown.map((t) => (
              <div key={t.id} className="row tag-mgr-row">
                {editing === t.id ? (
                  <input
                    autoFocus
                    value={draft}
                    onChange={(e) => setDraft(e.target.value)}
                    onBlur={() => void rename(t)}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing) return;
                      if (e.key === 'Enter') e.currentTarget.blur();
                      // preventDefault 是给 App 那个「Esc 关掉最上面一层」看的：
                      // 不挡的话按一次 Esc 既取消了改名、又把整个标签管理关掉
                      if (e.key === 'Escape') { e.preventDefault(); setEditing(null); }
                    }}
                    style={{ flex: 1 }}
                  />
                ) : (
                  <button
                    className="tag-mgr-name"
                    onClick={() => { setEditing(t.id); setDraft(t.name); }}
                    title="点一下改名"
                  >
                    {t.name}
                  </button>
                )}
                <span className="tag-mgr-bar" aria-hidden="true">
                  <i style={{ width: `${Math.max(4, Math.round((100 * t.count) / maxCount))}%` }} />
                </span>
                <span className="muted tag-mgr-count">
                  {t.count} 本
                </span>
                {confirming === t.id ? (
                  <>
                    <button
                      className="danger"
                      onClick={() => void remove(t)}
                      title="这个标签会从所有书上摘掉，不能撤销"
                    >
                      确认删除（{t.count} 本书上摘掉）
                    </button>
                    <button onClick={() => setConfirming(null)}>取消</button>
                  </>
                ) : (
                  <button
                    className="danger tag-delete"
                    onClick={() => setConfirming(t.id)}
                    title="删掉这个标签，以及它在所有书上的关联"
                  >
                    删除
                  </button>
                )}
              </div>
            ))}
            {tags.length === 0 && (
              <p className="muted" style={{ margin: 0 }}>
                还没有任何标签。搜出一批书再「批量打标签」，或者用「按书名打标签」从书名里挖词。
              </p>
            )}
            {tags.length > 0 && shown.length === 0 && (
              <p className="muted" style={{ margin: 0 }}>没有名字里带「{q.trim()}」的标签。</p>
            )}
          </div>
        </div>

        <div className="row modal-actions tool-foot" style={{ justifyContent: 'flex-end' }}>
          <button className="primary" onClick={() => onClose(changed)}>关闭</button>
        </div>
      </div>
    </div>
  );
}
