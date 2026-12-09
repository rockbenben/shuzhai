// 封面抓取的队列部分（设计：见 docs/lessons.md「封面抓取三条不能松」一节）。
//
// 站点解析（候选提取、匹配、探针、校验源）已经搬到 `site-adapters.ts`——
// 封面链和更新检查共用同一份规则，不再各抄一份。
//
// 这个文件**禁止 import electron**——队列 SQL 是纯函数，`node:test` 直接跑。
// 唯一碰 Electron 的是 src/main/cover-fetcher.ts。

import type { DatabaseSync } from 'node:sqlite';

// 队列就是一条 SQL，没有游标要维护：关掉应用再打开，这条查询自然接着上次的
// 位置。**没有「进度」这个状态要存，也就没有它和现实脱节的可能。**

/**
 * 入队条件：没有 verdict 行（cover_fetch）且满足下面之一——
 *   - 还没封面；
 *   - 有在线地址但没简介（只读那一页补信息，不搜索）。
 *
 * nextPending（取下一本）和 fetchStats.pending（「剩余 N 本」）**共用这一份**：
 * 抄两份的话改条件时漏一处，界面上的剩余数就和实际会抓的对不上（这条件本轮刚
 * 从「没封面」改成现在这版，两处都得动）。
 */
const PENDING_FROM_WHERE = `
  from book b
  left join cover_fetch cf on cf.book_id = b.id
 where cf.book_id is null
   and (b.cover_path is null
        or (b.intro is null
            and exists (select 1 from online_link l where l.book_id = b.id)))`;

export function nextPending(
  db: DatabaseSync,
): { id: number; title: string; author: string | null } | null {
  return (
    (db
      .prepare(
        `select b.id, b.title, b.author ${PENDING_FROM_WHERE} order by b.id limit 1`,
      )
      .get() as { id: number; title: string; author: string | null } | undefined) ?? null
  );
}

export function recordResult(
  db: DatabaseSync,
  bookId: number,
  status: 'ok' | 'nomatch' | 'failed',
  source?: string,
  error?: string,
): void {
  db.prepare(
    `insert into cover_fetch(book_id, status, source, error, tried_at)
     values(?,?,?,?,datetime('now'))
     on conflict(book_id) do update set
       status = excluded.status, source = excluded.source,
       error = excluded.error, tried_at = excluded.tried_at`,
  ).run(bookId, status, source ?? null, error ?? null);
}

/**
 * 单本联网补全（rpc `cover.fetchOne`）的返回。**类型放 core 给渲染进程
 * `import type`**：两个调用方（BookEditor 的「联网补全」、LinksDialog 详情页
 * 失败后按书名搜源那段）各手写一份就会分叉（一个写 `status: string`、一个写
 * 字面量联合、applied 字段还会漏掉一个），dup-decls.mjs 守着这件事。
 */
export interface FetchOneResult {
  status: 'ok' | 'nomatch';
  source?: string;
  applied?: string[];
  /** status=nomatch 时可能带着的实话：探针发现不是「没有这本书」而是站点限流 */
  note?: string;
}

export function fetchStats(db: DatabaseSync): {
  pending: number;
  done: number;
  nomatch: number;
  failed: number;
} {
  const row = db
    .prepare(
      `select
         (select count(*) ${PENDING_FROM_WHERE}) as pending,
         (select count(*) from cover_fetch where status = 'ok') as done,
         (select count(*) from cover_fetch where status = 'nomatch') as nomatch,
         (select count(*) from cover_fetch where status = 'failed') as failed`,
    )
    .get() as { pending: number; done: number; nomatch: number; failed: number };
  return { ...row };
}

/**
 * 「重试没匹配上的」：删掉 nomatch 行，队列 SQL 自然把它们重新纳入。ok 和 failed 不动。
 *
 * **不带上 failed，是因为这两个结论的可信度差着量级**（实测）：
 * `nomatch` 是问过了、站上真没有——随机抽 10 本重试，命中 **0/10**；
 * 其中一本直接开浏览器看过起点搜索页，返回的是几本同名前缀的模糊相关，
 * 那本书根本不在起点。
 * 而 `failed` 是**没问出来**（限流、断网），下一轮就该重试。
 *
 * 捆在一起的代价是实打实的：这个库里点一次要发 167 次请求，其中 136 次注定白打——
 * 而正是这种白打的连发触发限流，制造出剩下那 31 条 failed。
 */
export function resetMisses(db: DatabaseSync): number {
  return Number(db.prepare("delete from cover_fetch where status = 'nomatch'").run().changes);
}

/**
 * failed 行清回队列。**只在一轮新的开始时清一次**——**「没问出来」不该是终态**。
 *
 * `nextPending` 只看「有没有 cover_fetch 行」，不看状态。所以限流那几分钟里
 * 被记成 failed 的书会永久停在队列外，而唯一的出路（上面那个按钮）还捆着
 * 一百多次注定白打的 nomatch 重试。
 *
 * 不会变成死循环：**一轮新的清一次**（用户自己开开关、或应用启动），
 * 真的每次都抛错的书由 `MAX_CONSECUTIVE_FAILS` 那条自动暂停兜住。
 *
 * ⚠️ **失焦恢复不算「一轮新的」**——那只是接着上一轮继续跑。
 * 原来恢复也调 `start()`，于是「点一下窗口 → 几百本全部重新入队 → 立刻再轰
 * 一轮 → 更容易被限流 → 再点一下」——用户只是在切窗口，而站点在挨打。
 * 判据在 `main/cover-fetcher.ts` 的 `start(新的)`。
 */
export function resetFailed(db: DatabaseSync): number {
  return Number(db.prepare("delete from cover_fetch where status = 'failed'").run().changes);
}

/**
 * 指定这几本回队列。探针判定「刚才那一串结论是限流下拿到的」时用——
 * 见 `HEALTH_PROBE`。空数组直接返回，不要拼出 `in ()` 那种 SQL。
 */
export function dropResults(db: DatabaseSync, bookIds: number[]): number {
  if (bookIds.length === 0) return 0;
  return Number(
    db
      .prepare(`delete from cover_fetch where book_id in (${bookIds.map(() => '?').join(',')})`)
      .run(...bookIds).changes,
  );
}

/**
 * 老库一次性回填（「老配置用新流程重新补齐」）：删掉「有在线地址但没简介」的书的
 * verdict 行，让 `nextPending` 重新捞到它们、走「读已知地址补信息」那条路
 * （不搜索、不冒险，只发一次请求到已经记下的地址）。
 *
 * 只删 verdict 行，不碰任何铁律数据。**幂等由调用方的设置标记保证**
 * （`cover.infoBackfill`，在 cover-fetcher 的 start() 里）：处理完 verdict 行会
 * 重新落库、书就不再满足入队条件，所以这东西一生只跑一次，不会每次启动重打
 * 几百次请求。
 */
export function resetForInfoBackfill(db: DatabaseSync): number {
  return Number(
    db
      .prepare(
        `delete from cover_fetch where book_id in (
            select b.id from book b
             where b.intro is null
               and exists (select 1 from online_link l where l.book_id = b.id))`,
      )
      .run().changes,
  );
}

/**
 * 老库一次性补封面：**有在线地址却没有封面的书**，把 verdict 清掉让队列按「读已知地址」
 * 那条路重新补一次。
 *
 * 存在的理由是一条静默的 bug：豆瓣图床没有 Referer 会回 418 + 14 字节的假图，封面
 * 被跳过、但这本书记的是 ok（地址/简介都补上了），于是**永远不会再回来**。
 * 真实库上量的：来自豆瓣的 **620 本书一本封面都没有**，连同 2 本别的源共 **622 本**
 * 「有地址却没封面」。修好 Referer 之后这批书只要重跑一次就能拿回封面，不用人一本本点。
 *
 * 自终止同 `resetForInfoBackfill`：处理完行会重新落库，书就不再满足入队条件；标记
 * （`cover.coverBackfill`）由 cover-fetcher 在 `start()` 里落，一次应用只跑一次。
 */
export function resetForCoverBackfill(db: DatabaseSync): number {
  return Number(
    db
      .prepare(
        `delete from cover_fetch where book_id in (
            select b.id from book b
             where (b.cover_path is null or b.cover_path = '')
               and exists (select 1 from online_link l where l.book_id = b.id))`,
      )
      .run().changes,
  );
}

/**
 * 老库一次性补简介：**有在线地址却没有简介**的书，把 verdict 清回队列重跑一次。
 *
 * 真实库里 129 本（起点 105 / 书旗 9 / 豆瓣 15）。它们都是「详情页那一跳当时失败，
 * 却按搜索结果记了 ok」：搜索结果以前只认书名/作者/封面/地址、没有简介，而 ok 的行
 * 不再进队列，于是这批书永远缺一段简介。现在搜索结果也认简介（起点那块 li 里本来
 * 就是全文），详情页失败还会记 failed 下轮重试，这批老数据重跑一次就能补上。
 *
 * 自终止同 `resetForInfoBackfill`：处理完行重新落库，书就不再满足入队条件；标记
 * （`cover.introBackfill`）由 cover-fetcher 在 `start()` 里落，一次应用只跑一次。
 */
export function resetForIntroBackfill(db: DatabaseSync): number {
  return Number(
    db
      .prepare(
        `delete from cover_fetch where book_id in (
            select b.id from book b
             where (b.intro is null or b.intro = '')
               and exists (select 1 from online_link l where l.book_id = b.id))`,
      )
      .run().changes,
  );
}
