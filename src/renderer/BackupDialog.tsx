import { ToolTitle, ToolJump } from './ToolTitle.tsx';
import { useCallback, useEffect, useState } from 'react';
import { rpc } from './rpc.ts';

/*
 * **从 core 引，别在这儿手抄一份。**
 * 这里原来内联着 `RestoreReport` 和 `AutoConfig` 两份手抄：core 那份一长，
 * 界面这边就跟不上——「恢复完回来了多少书评/划线」曾经整段不存在，
 * 而 `AutoConfig` 和 core 的返回类型各算各的。
 * 这个仓库被「手抄的第二份先掉队」咬过不止一次
 * （`Filter` / `RepairReport` / `Version` / 评分刻度 / `RestoreReport` / `AutoConfig`）。
 */
import type { RestoreReport, LinkResult } from '../core/backup.ts';
import type { AutoBackupStatus } from '../core/autobackup.ts';
/** `search.meta` 的返回形状——**从已有的那份引，别在这儿再抄一个**（`dup-decls.mjs` 看着） */
import type { MetaHit } from './SearchPanel.tsx';
import { whenAgo } from '../core/format.ts';

/** 正在给某一条 unmatched 挑本地书 */
interface Linking {
  backupIndex: number;
  title: string;
  query: string;
  hits: MetaHit[];
  /** 搜索在飞——别在这时候说「没有找到」 */
  searching: boolean;
  busy: boolean;
  error: string | null;
}

/**
 * 备份与恢复（spec §10）。
 * 这个界面要说清一件事：**备的是重扫恢复不了的那些东西**——阅读进度、书签、
 * 评分短评。书本身丢不了，它们才丢得了。
 *
 * 还没选目录时点「立刻备份一次」会先让用户选，选完接着备——第一步不该是一句红字。
 */
export function BackupDialog({ onClose }: { onClose: (changed: boolean) => void }) {
  const [cfg, setCfg] = useState<AutoBackupStatus | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [restore, setRestore] = useState<RestoreReport | null>(null);
  const [changed, setChanged] = useState(false);
  /** 已经选好、但还没确认要不要覆盖的备份文件 */
  const [pendingFile, setPendingFile] = useState<string | null>(null);
  /** 刚才恢复的是哪个文件——手动指认要重新读它，按序号取回 BackupBook */
  const [restoredPath, setRestoredPath] = useState<string | null>(null);
  const [linking, setLinking] = useState<Linking | null>(null);

  const reload = useCallback(async () => {
    setCfg(await rpc<AutoBackupStatus>('backup.autoConfig'));
  }, []);

  useEffect(() => {
    reload().catch((e: Error) => setError(e.message));
  }, [reload]);

  const run = async (label: string, fn: () => Promise<void>) => {
    setBusy(label);
    setError(null);
    setMsg(null);
    try {
      await fn();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const save = async (patch: Partial<AutoBackupStatus>) => {
    // 换目录或关掉自动备份后，旧的失败原因就不再适用；清掉它，让新配置重新开始。
    const clearError = patch.dir !== undefined || patch.enabled === false;
    const next = { ...cfg!, ...patch, ...(clearError ? { lastError: null } : {}) };
    setCfg(next);
    // 配置变了：关掉时让书架重取，一次性备份说明才知道自动备份是否已配全（enabled && dir）
    setChanged(true);
    await rpc('setting.set', { key: 'backup.auto', value: next.enabled ? '1' : '0' });
    await rpc('setting.set', { key: 'backup.dir', value: next.dir });
    await rpc('setting.set', { key: 'backup.everyDays', value: String(next.everyDays) });
    await rpc('setting.set', { key: 'backup.keep', value: String(next.keep) });
    if (clearError) await rpc('setting.set', { key: 'backup.lastError', value: '' });
  };

  // 指认候选：按输入框里的词搜书名/作者，停手 180ms 再查
  useEffect(() => {
    if (!linking) return;
    const query = linking.query.trim();
    if (!query) {
      setLinking((l) => (l ? { ...l, hits: [], searching: false, error: null } : l));
      return;
    }
    let alive = true;
    const t = setTimeout(() => {
      void rpc<MetaHit[]>('search.meta', { query })
        .then((rows) => {
          if (!alive) return;
          setLinking((l) => (l && l.backupIndex === linking.backupIndex
            ? { ...l, hits: rows.slice(0, 8), searching: false, error: null }
            : l));
        })
        .catch((e: Error) => {
          if (!alive) return;
          setLinking((l) => (l && l.backupIndex === linking.backupIndex
            ? { ...l, hits: [], searching: false, error: e.message }
            : l));
        });
    }, 180);
    return () => { alive = false; clearTimeout(t); };
  }, [linking?.backupIndex, linking?.query]);

  /**
   * 把这一条 unmatched 指认到选中的本地书。
   *
   * 走 `backup.linkFile`（按备份序号取回原来的 BackupBook）而不是把书名传下去：
   * 同名书会认错，文件在恢复后被改过也会认错。
   */
  const 指认 = async (book: MetaHit) => {
    if (!linking || !restoredPath) return;
    const { backupIndex, title } = linking;
    setLinking((l) => (l ? { ...l, busy: true, error: null } : l));
    try {
      const r = await rpc<LinkResult>('backup.linkFile', {
        path: restoredPath,
        backupIndex,
        title,
        bookId: book.bookId,
      });
      const got = [
        r.restored.reviews && `书评 ${r.restored.reviews} 条`,
        r.restored.highlights && `划线 ${r.restored.highlights} 处`,
        r.restored.bookmarks && `书签 ${r.restored.bookmarks} 个`,
        r.restored.sessions && `阅读记录 ${r.restored.sessions} 次`,
      ].filter(Boolean).join('、');
      setRestore((prev) => (prev
        ? { ...prev, unmatched: prev.unmatched.filter((u) => u.backupIndex !== backupIndex) }
        : prev));
      setChanged(true);
      setMsg(
        `已把《${title}》指认到《${book.title}》${got ? `：${got}` : '（备份里没有可恢复的数据）'}。`
        + (r.overwrote > 0 ? ` 其中 ${r.overwrote} 条把本地原来的评价换成了备份里的那份。` : ''),
      );
      setLinking(null);
    } catch (e) {
      setLinking((l) => (l ? { ...l, busy: false, error: (e as Error).message } : l));
    }
  };

  if (!cfg) {
    return (
      <div className="modal-backdrop" onClick={() => onClose(false)}>
        <div className="modal" onClick={(e) => e.stopPropagation()}>
          {error ? <p className="danger">{error}</p> : <p className="muted">正在读取…</p>}
        </div>
      </div>
    );
  }

  return (
    <div className="modal-backdrop" onClick={() => !busy && onClose(changed)}>
      <div className="modal tool-modal shelf-form" style={{ width: 'min(44rem, 100%)' }} onClick={(e) => e.stopPropagation()}>
        <header className="tool-head">
          <ToolTitle icon="archive">备份与恢复</ToolTitle>
          <ToolJump />
        </header>
        <div className="tool-body">
        <p className="muted" style={{ margin: '0 0 0.85rem', fontSize: '0.85rem' }}>
          保存阅读进度、书签、评分、短评、标签、分类和规则。<strong>不包含书籍原文件。</strong>
        </p>

        <section className="panel-section">
        <div className="panel-section-head">
          <h3>立即备份与恢复</h3>
        </div>
        <div className="row">
          <button
            className="primary"
            disabled={busy !== null}
            onClick={() => void run('正在备份…', async () => {
              // 还没选目录就先让用户选，选完直接接着备——别把第一下点成一句红字
              if (!cfg.dir) {
                const picked = await rpc<string | null>('ui.pickFolder', { title: '选择备份文件夹' });
                if (!picked) return;
                await save({ dir: picked });
              }
              const r = await rpc<{ path: string; pruned: string[] }>('backup.runAuto');
              setMsg(`已备份到 ${r.path}${r.pruned.length ? `，清理了 ${r.pruned.length} 份旧的` : ''}`);
              // 备份成功也算这一屏的状态变了：关掉时让书架重取 lastAt / 最后错误，
              // 说明和弹窗都按最新状态显示
              setChanged(true);
              await reload();
            })}
          >
            立刻备份一次
          </button>

          {/*
            * **恢复要先看清楚再点。**
            *
            * 原来是「选完文件立刻覆盖」——而它覆盖的正是铁律 3 里重扫恢复不了的
            * 三样（阅读进度、书签、评分短评）。删文件那条路有预览、有二次确认、
            * 还送回收站；这条路一样会丢东西，却一句确认都没有。
            * 现在分两步：先选文件，再确认。
            */}
          <button
            disabled={busy !== null}
            onClick={() => void run('', async () => {
              const picked = await rpc<string | null>('ui.pickBackupFile');
              if (picked) setPendingFile(picked);
            })}
          >
            从备份文件恢复…
          </button>
          {busy && <span className="muted">{busy}</span>}
        </div>

        {pendingFile && (
          <div className="card" style={{ marginTop: '.6rem' }}>
            <strong className="danger">用这份备份覆盖现在的阅读进度？</strong>
            <p className="muted" style={{ margin: '0.3rem 0', fontSize: '0.82rem', overflowWrap: 'anywhere' }}>
              {pendingFile}
            </p>
            <p className="muted" style={{ margin: '0.3rem 0 0.5rem', fontSize: '0.82rem' }}>
              {/* 三句各说一条真实的恢复路径，**一句都不许多说或漏说**（判据与逐条核对见 `docs/lessons.md`）。
                  每句写成一行：JSX 会把同一元素里两行文本用一个空格连起来，中文句子中间就多一道缝。 */}
              <span>备份里认得出的书，<strong>会换成备份里那份</strong>：阅读进度、评分和短评，以及你为某本书单独设过的章节规则、自建目录、繁简设置、PDF / EPUB 读到第几页（备份里没有那项的不受影响）。</span>
              <br />
              <span><strong>只会补回来、不盖掉你现在的东西</strong>：书签、划线和上面的笔记——同一处已经有了就不再插一遍。</span>
              <br />
              <span>这些都重新扫描恢复不了，覆盖了就是覆盖了。认不出的书不动，书和 txt 文件也一个都不会动。</span>
            </p>
            <div className="row" style={{ justifyContent: 'flex-end' }}>
              <button onClick={() => setPendingFile(null)}>再看看</button>
              <button
                className="danger"
                disabled={busy !== null}
                onClick={() => void run('正在恢复…', async () => {
                  const path = pendingFile;
                  const r = await rpc<RestoreReport>('backup.importFile', { path });
                  setPendingFile(null);
                  setRestoredPath(path);
                  setRestore(r);
                  setChanged(true);
                  /*
                   * **说清回来了什么，不只是「认回 N 本」。**
                   * 那说的是书，而用户在这一刻想知道的是「我那几百条书评回来了吗」。
                   * 恢复是备份唯一被验证的时刻——一本书认回来了、而它的书评
                   * 因为某处漏了没落库，旧的那句话一个字都不会说。
                   * 数为 0 的不列出来：一个从没写过划线的人不需要看见「划线 0 处」。
                   */
                  // 标签是「词表」不是「书上的东西」，所以单独说一句：
                  // 恢复到一个没有这些标签的库上时，它们是新建出来的
                  const made = [
                    // 标签是「词表」不是「书上的东西」，所以单独说
                    r.createdTags > 0 && `新建了 ${r.createdTags} 个标签`,
                    // 「只有记录的书」是手工添的那种（没有本地文件）。它们靠书名作者认，
                    // 认不到就重新建出来——**得说一声，因为这是这次恢复真的往库里加了东西**
                    r.createdBooks > 0 && `补回 ${r.createdBooks} 本只有记录的书`,
                  ].filter(Boolean).join('，');
                  const got = [
                    r.restored.reviews && `书评 ${r.restored.reviews} 条`,
                    r.restored.highlights && `划线 ${r.restored.highlights} 处`,
                    r.restored.bookmarks && `书签 ${r.restored.bookmarks} 个`,
                    r.restored.sessions && `阅读记录 ${r.restored.sessions} 次`,
                  ].filter(Boolean).join('、');
                  /*
                   * **盖掉了什么也要说。** 恢复是无条件覆盖的（那是对的，
                   * 点「恢复」就是要拿备份里的那份为准），但拿一份三个月前的备份
                   * 恢复一下，这期间写的书评全被换掉，而报告只说回来了几条。
                   * 书评重扫恢复不了，所以这一句必须出现——**它是坏消息，
                   * 单独一句，不混在「回来了什么」那串里**。
                   */
                  const lost = r.overwrote > 0
                    ? `　其中 ${r.overwrote} 条把本地原来写的评价换成了备份里的那份。`
                    : '';
                  /*
                   * **备份里有坏字段也要说一声。** 备份是个用户能用文本编辑器打开的
                   * JSON，也可能来自更早/更新的版本。恢复不会因为一个坏字段就作废
                   * 整份备份（它是不可再生数据的唯一保险），但**收拾了什么得让人知道**
                   * ——否则「我明明写过 4 星，怎么恢复完没了」谁也解释不清。
                   */
                  const 收拾 = r.fixed > 0
                    ? `　备份里有 ${r.fixed} 处对不上（评分、状态、日期这类），已经按默认值收拾掉了。`
                    : '';
                  setMsg(`恢复完成：认回 ${r.matched} 本${got ? `，${got}` : ''}${made ? `，${made}` : ''}。${lost}${收拾}`);
                })}
              >
                确认覆盖
              </button>
            </div>
          </div>
        )}

        {msg && <p style={{ color: 'var(--accent)' }}>{msg}</p>}
        {error && <p className="danger">{error}</p>}

        {restore?.warnings?.map((warning, i) => <p className="danger" key={i}>{warning}</p>)}
        {restore && restore.unmatched.length > 0 && (
          <div className="card" style={{ marginTop: '.6rem' }}>
            <strong className="danger">有 {restore.unmatched.length} 本没能认回本地文件</strong>
            {/*
              * **说了怎么办才算数。** 这段原来只说了原因（「可能是文件还没扫进来」），
              * 而这正是灾难恢复那条路——换台机器的人看到的就是这一屏，
              * 他需要知道的是「下一步做什么」。
              *
              * 那句建议敢给，是因为 `backup.test.ts` 把整条路钉住了：
              * 认不回来 → 扫描 → 再恢复一次就认得回来，**而且第三次也不翻倍**
              * （书签划线都按位置去重）。
              */}
            <p className="muted" style={{ margin: '0.3rem 0', fontSize: '0.82rem' }}>
              这些书的进度还在备份文件里，但本地找不到对应的 txt——多半是文件还没扫进来。<strong>先把书库文件夹加进来扫描一次，再恢复一遍</strong>，这些就认得回来了；重复恢复不会让书签划线翻倍。
              <br />
              文件确实不在这台机器上的话，那几本就先留在备份里——
              <strong>程序不会凭空建条目</strong>，那样只会得到一堆点开就报错的幽灵。
              <br />
              文件就在本地、只是改过名所以没认出来的，可以逐本<strong>指认到已有的书上</strong>：备份里的阅读进度、评分和短评会写回去，书名简介这些不动。
            </p>
            <ul style={{ margin: 0, paddingLeft: '1.2rem', fontSize: '0.8rem', maxHeight: '17rem', overflowY: 'auto' }}>
              {restore.unmatched.map((u) => (
                <li key={u.backupIndex} style={{ marginBottom: '.4rem' }}>
                  <div>
                    {u.title}
                    {u.author && <span className="muted"> / {u.author}</span>}
                    {restoredPath && !linking && (
                      <button
                        style={{ marginLeft: '.5rem', fontSize: '0.75rem', padding: '0 .35rem' }}
                        onClick={() => setLinking({
                          backupIndex: u.backupIndex,
                          title: u.title,
                          query: u.title,
                          hits: [],
                          searching: true,
                          busy: false,
                          error: null,
                        })}
                      >
                        指认到现有书…
                      </button>
                    )}
                  </div>
                  <div className="muted" style={{ fontSize: '0.75rem', overflowWrap: 'anywhere' }}>
                    {u.paths[0] ?? '（备份里没有本地路径）'}
                  </div>

                  {linking?.backupIndex === u.backupIndex && (
                    <div className="card" style={{ marginTop: '.35rem' }}>
                      <div style={{ fontSize: '0.8rem' }}>
                        把备份里的《{u.title}》指认到哪本本地书？
                      </div>
                      <input
                        autoFocus
                        aria-label="搜索要指认到的本地书"
                        value={linking.query}
                        onChange={(e) => setLinking((l) => (l ? { ...l, query: e.target.value, hits: [], searching: true, error: null } : l))}
                        placeholder="输入本地书名或作者"
                        style={{ width: '100%', marginTop: '.35rem' }}
                      />
                      {linking.searching && (
                        <p className="muted" style={{ fontSize: '0.78rem', margin: '.3rem 0 0' }}>正在找…</p>
                      )}
                      {!linking.searching && linking.error && (
                        <p className="danger" style={{ fontSize: '0.78rem', margin: '.3rem 0 0' }}>{linking.error}</p>
                      )}
                      {!linking.searching && !linking.error && !linking.query.trim() && (
                        <p className="muted" style={{ fontSize: '0.78rem', margin: '.3rem 0 0' }}>
                          输入书名或作者，从本地已经入库的书里挑一本。
                        </p>
                      )}
                      {!linking.searching && !linking.error && !!linking.query.trim() && linking.hits.length === 0 && (
                        <p className="muted" style={{ fontSize: '0.78rem', margin: '.3rem 0 0' }}>
                          本地没有书名或作者含「{linking.query.trim()}」的书——换个词试试，或者先把文件扫进来。
                        </p>
                      )}
                      {linking.hits.length > 0 && (
                        <div className="row" style={{ flexWrap: 'wrap', gap: '.3rem', marginTop: '.35rem' }}>
                          {linking.hits.map((b) => (
                            <button
                              key={b.bookId}
                              disabled={linking.busy}
                              onClick={() => void 指认(b)}
                              style={{ fontSize: '0.8rem' }}
                            >
                              {b.title}
                              {b.author && <span className="muted"> / {b.author}</span>}
                            </button>
                          ))}
                        </div>
                      )}
                      {linking.busy && (
                        <p className="muted" style={{ fontSize: '0.78rem', margin: '.3rem 0 0' }}>正在写回…</p>
                      )}
                      <div className="row" style={{ justifyContent: 'flex-end', marginTop: '.45rem' }}>
                        <button onClick={() => setLinking(null)} disabled={linking.busy}>取消</button>
                      </div>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          </div>
        )}

        </section>

        <section className="panel-section">
        <div className="panel-section-head">
          <h3>自动备份</h3>
        </div>
        <label className="row" style={{ gap: '.4rem' }}>
          <input
            type="checkbox"
            checked={cfg.enabled}
            onChange={(e) => void save({ enabled: e.target.checked })}
          />
          <span>定期自动备份</span>
        </label>

        <div className="row" style={{ marginTop: '.5rem' }}>
          <span className="muted" style={{ fontSize: '0.85rem' }}>每</span>
          <input
            type="number"
            min={1}
            aria-label="每隔多少天自动备份一次"
            value={cfg.everyDays}
            onChange={(e) => void save({ everyDays: Number(e.target.value) })}
            style={{ width: '4.5rem' }}
          />
          <span className="muted" style={{ fontSize: '0.85rem' }}>天，保留最近</span>
          <input
            type="number"
            min={1}
            aria-label="保留最近几份"
            value={cfg.keep}
            onChange={(e) => void save({ keep: Number(e.target.value) })}
            style={{ width: '4.5rem' }}
          />
          <span className="muted" style={{ fontSize: '0.85rem' }}>份</span>
        </div>

        <div className="row" style={{ marginTop: '.5rem' }}>
          <button
            onClick={() => void run('', async () => {
              const dir = await rpc<string | null>('ui.pickFolder', { title: '选择备份文件夹' });
              if (dir) await save({ dir });
            })}
          >
            选备份文件夹…
          </button>
          <span className={cfg.dir ? 'code-pill' : 'muted'} style={cfg.dir ? undefined : { fontSize: '0.8rem' }}>
            {cfg.dir || '还没选'}
          </span>
        </div>

        {/*
          * **把「选一个正在同步的文件夹」这条路说出来。**
          *
          * 备份护的是重扫恢复不了的三样，而默认它和书库在同一块盘上——
          * 盘坏了两个一起没。解决办法不需要应用自己会说 WebDAV：
          * 把这个目录指到 OneDrive / 坚果云 / 任何网盘客户端的同步目录就行。
          * 这个能力一直都有，只是界面上**一个字都没提**，等于没有。
          */}
        <p className="muted" style={{ fontSize: '0.82rem', marginTop: '.4rem' }}>
          建议将备份放在其他磁盘或同步文件夹中，避免书库和备份同时丢失。
        </p>
        <p className="muted" style={{ fontSize: '0.82rem', marginTop: '.4rem', marginBottom: 0 }}>
          {/* 原来是 `slice(0, 16).replace('T', ' ')`——那串是 `toISOString()` 的 **UTC**，
              截出来的还是 UTC，摆给用户看在东八区差 8 小时 */}
          {cfg.lastAt
            ? <span title={whenAgo(cfg.lastAt)?.title}>上次备份：{whenAgo(cfg.lastAt)?.text}</span>
            : '还没有备份过'}
          。开启后，应用在启动时及运行期间定期检查是否需要备份。
        </p>
        {cfg.lastError && (
          <p className="danger" style={{ fontSize: '0.82rem', marginTop: '.4rem', marginBottom: 0, overflowWrap: 'anywhere' }}>
            上次自动备份失败：{cfg.lastError}。检查备份文件夹是否可写，或者换一个位置再试。
          </p>
        )}
        </section>

        </div>
        <div className="row modal-actions tool-foot" style={{ justifyContent: 'flex-end' }}>
          <button onClick={() => onClose(changed)} disabled={busy !== null}>关闭</button>
        </div>
      </div>
    </div>
  );
}
