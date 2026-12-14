// 封面抓取的 Electron 侧：隐藏窗口 + 后台循环。
// 设计：封面抓取的判据与实测见 docs/lessons.md「封面抓取三条不能松」一节。
//
// **能放 core 的一行都不要写在这里**——这个文件测不了（BrowserWindow 起不来
// 于 node:test），提取/校验在 site-adapters.ts、匹配和落库在 enrich.ts、队列在
// cover-source.ts，这里只做三件事：
// 开窗口拿 HTML、驱动循环、记结果。
//
// 安全（这是应用第一次在自己进程里运行远程页面的 JS，一条都不能省）：
//   - 独立 partition，不和应用共享任何存储
//   - nodeIntegration: false / contextIsolation: true / sandbox: true
//   - 拦掉所有弹窗；注入的脚本是写死的常量，不接受任何来自页面的代码
//   - 拿到 HTML 立即 webContents.stop()：起点是 SPA，不掐断的话页面自己的
//     脚本会一直跑到下次 loadURL（退避/暂停时可能是几十秒到无限期）
import { BrowserWindow } from 'electron';
import type { DatabaseSync } from 'node:sqlite';
import { decodeWebPage } from '../core/encoding.ts';
import { applyCandidate, mergeCandidates, normalizeForMatch, type Candidate } from '../core/enrich.ts';
import { getSetting, setSetting } from '../core/db.ts';
// 「人在看的时候要不要让路」的判据。放 core 是因为**这个文件 import electron，测不了**
import { launchStartDecision, uiYieldDecision, recoveryDelay, requestPace } from '../core/pacing.ts';
import { BROWSER_UA } from '../core/user-agent.ts';
import {
  nextPending, recordResult, fetchStats, resetMisses, resetFailed, dropResults,
  resetForInfoBackfill, resetForCoverBackfill, resetForIntroBackfill,
  type FetchOneResult,
} from '../core/cover-source.ts';
import {
  qidianAdapter, shuqiAdapter, doubanAdapter, adapterById,
  matchWithAliases, doubanAnswered, qidianAnswered, blockedPageReason,
  probeSaysHealthy, HEALTH_PROBE, SOURCE_PROBES,
  serialFromHtml, adapterForUrl, detailCandidateFromHtml,
  type SerialState,
} from '../core/site-adapters.ts';
import {
  parseByRules, parseSources, type CustomSource, type SourceTest,
} from '../core/cover-custom.ts';
import { checkUpdates, extractUrls } from '../core/links.ts';
import type { UpdateReport } from '../core/links.ts';

/**
 * **每个请求**之间的间隔起步值。
 *
 * 它原来记的是「每本书」的间隔，现在按请求算：一本书最多要走「起点搜索 → 起点详情
 * → 书旗搜索 → 书旗详情 → 豆瓣搜索」五个请求，只按书间隔的话这一串是背靠背打出去的
 * （实测每跑 100–200 本就撞一次限流）。起点抓取工作台（Playwright + 真实 Chrome）的同款参数是 3.5–15 秒的
 * **随机**间隔 + 每 15 个请求长休息，这里照它来（抖动和长休息在 `core/pacing.ts`
 * 的 `requestPace`）。
 *
 * 基准仍然存在库里、撞一次限流翻一倍（`cover.gapMs`，上限 20 秒）：不知道对面的
 * 阈值就别猜，让它自己收敛，而且跨重启保留——不然每次开应用都从 3.5 秒重新撞一遍。
 *
 * 这条是照着 legado 的 `concurrentRate` 想的：它给每个源存一条限速。我们三个源里
 * 只有起点会被限流，而它恰好是每本必问的那个，所以一条「请求间隔」就够。
 */
const GAP_START_MS = 3_500;
/** 退避序列。TTS 那次的教训：限流下的失败会被误读成「源不可用」，实际只是打太快 */
const BACKOFF_MS = [6_000, 12_000, 24_000];
const MAX_CONSECUTIVE_FAILS = 5;
/**
 * 起点连续这么多本一个候选都没有，就当作大概率被限流暂停——
 * 不能拿「0 候选」本身判限流：这个库里大量书本来就不在起点，
 * 单本 0 候选是常态，只有**连续一长串**都 0 候选才不正常。
 */
const EMPTY_SEARCH_LIMIT = 20;
/**
 * 连续这么多本 0 候选之后就认为是被限流了：结论不再落成 `nomatch`，
 * 而且开始放慢。比 EMPTY_SEARCH_LIMIT 小得多——**宁可慢，也别把
 * 「没匹配上」这个错结论写进库**，那是会持久化的。
 */
const EMPTY_SLOW_AT = 5;
/** 放慢的上限（**现在是每个请求的间隔**）。再慢就等于停了，不如让 EMPTY_SEARCH_LIMIT 把它暂停掉 */
const MAX_GAP_MS = 20_000;
/**
 * 连续这么多本「没匹配上」就跑一次探针（见 `HEALTH_PROBE`）。
 *
 * 上面那两条守卫数的都是「0 候选」，而限流也可能返回**有候选但一本都不对**的页面。
 * 那种形状实测一口气写坏了 186 本，而**光看连击长度分不出真假**：队列按 id 走、
 * id 就是扫描时的字母序，同来源的书天然聚堆，真的连着几十本都不在起点也发生过。
 *
 * 12 是这么定的：真命中率约三到五成，连错 12 本的概率已经很低（≈1%），
 * 而代价只是每 12 本多发一次搜索（≈8%）。
 */
const MISS_PROBE_AT = 12;
/** 探针连着这么多次说站点不好就暂停。之前是每次都放慢重试，会一直慢慢磨 */
const MAX_BAD_PROBES = 5;
/**
 * 顺利跑了这么多本没撞限流，就把间隔减半试试。
 *
 * 有这一条是因为**只涨不落是错的**：一次偶发限流（对面在做活动、网络抖了一下）
 * 会把剩下几千本永久钉在 20 秒/请求——7000 本、每本两个请求就是 3 天。100 本是折中：
 * 20 秒/请求时约 70 分钟试一次，够慢；3.5 秒时 6 分钟一次，而那时它已经在下限了。
 */
const SPEEDUP_AFTER = 100;
/** fetchOne 用完窗口后，闲置这么久没有下一次请求就把窗口拆掉，别让它白白活着 */
const IDLE_TEARDOWN_MS = 60_000;
/**
 * **整跳**窗口加载的硬超时：loadURL + executeJavaScript 共用这一条。
 * 原来超时只裹 loadURL——实测起点反爬页会让 did-finish-load 照发、渲染主世界
 * 却卡死，executeJavaScript 永远不回（而它没有超时）。链头那一条不 settle，
 * queue 后面排着的所有任务（后台 tick、用户点的「联网补全」）就**一起永远转圈**，
 * running 还是 true，重启才好（真挂了 29 分钟）。
 */
const LOAD_TIMEOUT_MS = 25_000;
/**
 * 队列跑空后的**慢心跳**：开关开着就每隔这么久再看一眼。
 * 不看的话，同一次会话里扫描进来的新书要等下次启动 resumeIfEnabled 才会被抓
 * （tick 跑空后没有任何定时器、失焦恢复也只在 yielded=true 时才发 resume）。
 * 一跳只是一条 SQL，成本可以忽略；stop() 会清定时器，开关关了就不会再有心跳。
 */
const IDLE_RECHECK_MS = 60_000;

/** stop() 打断了正在排队/飞行中的抓取——不是网络失败，调用方要能认出来别当失败记 */
class AbortedError extends Error {}

export class CoverFetcher {
  private win: BrowserWindow | null = null;
  private running = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private resumeTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * 启动时「开关开着就延迟半分钟接着抓」的定时器。**和 resumeTimer 必须是两个字段**：
   * 窗口获焦时清的是 resumeTimer（8 秒失焦恢复，人回来了当然取消），
   * 连它一起清等于把「开机接着抓」整个取消——启动后一两秒内窗口必获焦，
   * 于是 30 秒延迟从来没活到过点上，批量冷启动后永不自启（实测）。
   */
  private launchTimer: ReturnType<typeof setTimeout> | null = null;
  /** 窗口现在有没有人看。启动延迟到点时拿它决定开跑还是挂起，见 resumeIfEnabled */
  private uiActive = true;
  /** 是不是「为了让界面流畅才停的」。用户自己关的开关不能被失焦重新打开，见 setUiActive */
  private yielded = false;
  private fails = 0;
  /** 连续多少本起点搜索 0 候选，见 EMPTY_SEARCH_LIMIT */
  private emptyStreak = 0;
  /**
   * 连续「没匹配上」的那几本的 id，见 MISS_PROBE_AT。
   * **存 id 不是存计数**：探针判定这一串是限流下拿到的时候，要拿它们回队列。
   */
  private missRun: number[] = [];
  /** 探针说站点不好时挂起，下一跳先探针再取书——别拿书去试一个已知在限流的站 */
  private throttleHold = false;
  private badProbes = 0;
  /** 每个页面请求之间的间隔基准，见 GAP_START_MS。存库里，撞限流翻倍、顺利跑一段减半，跨重启保留 */
  private gapMs = GAP_START_MS;
  /** 连续多少本没撞限流，见 SPEEDUP_AFTER */
  private cleanRun = 0;
  private pausedReason: string | null = null;
  /** 自动暂停的时刻。原因文案是**粘住的状态**，不标时间用户会把「上次为什么停」读成「现在还在限流」 */
  private pausedAt: number | null = null;
  /**
   * 自动暂停后慢探针复检的定时器。暂停后同一会话里不再探一次的话，
   * 限流解除了也永远挂着那句「已自动暂停」（实测挂了 5 小时）。
   * 用户关开关（stop(true)）要一起清掉；自动暂停的 stop(false) 在 arm 之前调。
   */
  private recoveryTimer: ReturnType<typeof setTimeout> | null = null;
  /** 已经连败多少次复检，决定下一跳等多久（recoveryDelay） */
  private recoveryAttempts = 0;
  private db: DatabaseSync;
  private userDataDir: string;
  /** 闲置一段时间后拆窗口的定时器，见 IDLE_TEARDOWN_MS */
  private idleTimer: ReturnType<typeof setTimeout> | null = null;

  /**
   * 隐藏窗口的访问队列。`fetchOne`（用户点「现在抓」）和后台 `tick()` 会同时
   * 想用同一个 `this.win`，不排队的话两次 `loadURL` 互相打断，先发的那次
   * `executeJavaScript` 读到的可能是后一个 URL 渲染出的页面。
   * 每次排队都挂在这条链后面，一次失败不卡住后面的任务。
   */
  private queue: Promise<void> = Promise.resolve();
  /** stop() 时自增。飞行中/排队中的任务回来发现代数变了就不碰窗口，直接放弃 */
  private generation = 0;
  /** 已经发过多少个页面请求，`requestPace` 拿它算「该不该长休息」 */
  private requestCount = 0;
  /** 上一个页面请求的时刻。**按墙上时间算间隔**：距上次请求已经够久就不用等 */
  private lastRequestAt = 0;
  /** 隐藏窗口的 UA 只在创建 session 时设置一次 */
  private uaConfigured = false;

  // ⚠️ 不能用 TS 参数属性简写（`constructor(private db: ...)`）：
  // 主进程没有构建步骤，Node 的类型剥离是 strip-only 模式，这个语法糖不支持，
  // 会在启动时直接抛 SyntaxError（实测）。这里老老实实声明字段再赋值
  constructor(db: DatabaseSync, userDataDir: string) {
    this.db = db;
    this.userDataDir = userDataDir;
    const saved = Number(getSetting(db, 'cover.gapMs'));
    if (Number.isFinite(saved) && saved >= GAP_START_MS) this.gapMs = Math.min(saved, MAX_GAP_MS);
  }

  /**
   * 撞到限流：把间隔翻倍并落库。**不知道对面的阈值就别猜一个常量**，
   * 让它自己收敛；跨重启保留，否则每次开应用都从 3.5 秒重新撞一遍。
   */
  private slowDown(): void {
    this.gapMs = Math.min(this.gapMs * 2, MAX_GAP_MS);
    setSetting(this.db, 'cover.gapMs', String(this.gapMs));
  }

  /** 顺利跑了一长段就提回来一点。**只涨不落等于一次偶发限流把剩下几千本永久钉死** */
  private speedUp(): void {
    if (this.gapMs <= GAP_START_MS) return;
    this.gapMs = Math.max(Math.round(this.gapMs / 2), GAP_START_MS);
    setSetting(this.db, 'cover.gapMs', String(this.gapMs));
  }

  /**
   * 发一个页面请求之前先等一会儿（抖动间隔 + 每 15 个请求长休息一次，算法在
   * `core/pacing.ts` 的 `requestPace`，测试也在那儿）。
   *
   * **按墙上时间算，不累积**：用户手动点一下「联网补全」时距上次请求早就过了间隔，
   * 就不用再等；后台连着跑时才是真正拉开间距。让路/暂停期间没有请求，时间自然流过。
   */
  private async pace(): Promise<void> {
    const { delayMs } = requestPace(this.gapMs, this.requestCount, Math.random);
    this.requestCount++;
    const wait = this.lastRequestAt + delayMs - Date.now();
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    this.lastRequestAt = Date.now();
  }

  /**
   * 隐藏窗口的 UA 必须**看起来像普通 Chrome**。
   *
   * Electron 默认 UA 带 `Electron/45.6.1`（和 app 名），起点 probe.js 这类验证脚本会据此
   * 把客户端带到验证页；验证页是一条没有候选、也不报错的正常响应，解析器只能说
   * 「没搜到」，而这个结论会被写进库。那套工具能稳定跑下去靠的是真实 Chrome，我们换不了
   * 内核，至少别在 UA 里自报家门（版本号取运行时真实的 Chromium，版本和行为对不上
   * 同样是破绽）。
   */
  private configureUserAgent(win: BrowserWindow): void {
    win.webContents.setUserAgent(BROWSER_UA);
    if (this.uaConfigured) return;
    this.uaConfigured = true;
    // 第二个参数是语言列表，q 值由 Chromium 自己补；写成「zh-CN,zh;q=0.9」会变成
    // 「zh-CN,zh;q=0.9;q=0.9」（实测）
    win.webContents.session.setUserAgent(BROWSER_UA, 'zh-CN,zh');
  }

  /**
   * `autofetch` 是用户那个开关（**意图**，落库、跨重启保留）；`running` 是此刻有没有
   * 真在跑——自动暂停让路、队列跑完时它都是 false，而开关仍然开着。
   *
   * 设置界面显示 autofetch，不是 running：绑 running 的话，自动暂停和「跑完了」
   * 会把勾选框视觉上取消掉，用户看到的是「开关自己关了」——而事实是开着。
   */
  status() {
    return {
      autofetch: getSetting(this.db, 'cover.autofetch') === '1',
      running: this.running,
      pausedReason: this.pausedReason,
      pausedAt: this.pausedAt,
      gapMs: this.gapMs,
      ...fetchStats(this.db),
    };
  }

  /**
   * 开跑。
   *
   * @param 新的 是不是「开一轮新的」。**失焦让路之后的恢复不是**——
   *
   *   原来恢复走的是同一个 `start()`，而 `start()` 里有两件「新一轮」才该做的事：
   *   把上一轮限流攒下的 failed 全放回队列（`resetFailed`）、
   *   把「连续 5 次失败就暂停」「连续 20 本空结果就暂停」那两道闸清零。
   *   于是「点一下窗口 → 几百本全部重新入队 → 立刻再轰一轮 → 更容易被限流 →
   *   再点一下」——**用户只是在切窗口，而站点在挨打**。
   *   设置页上「剩余 N 本」还会突然涨回几百本。
   *
   *   `resetFailed` 那条判据写着「只在 start() 清，一次应用启动最多重试一轮」，
   *   而失焦恢复也在调 `start()`——那句话当时就不成立。
   */
  start(新的 = true): void {
    if (this.running) return;
    this.running = true;
    // 手动/恢复开跑，启动延迟作废
    if (this.launchTimer) { clearTimeout(this.launchTimer); this.launchTimer = null; }
    if (新的) {
      // 限流证据：新的一轮从零数
      this.fails = 0;
      this.emptyStreak = 0;
      // 「正在被限流」那个标志 + 连败探针的次数 + 最近一串没匹配上的书
      // ——它们是**证据**，恢复时也该留着（窗口切了一下不等于站点缓过来了）
      this.throttleHold = false;
      this.badProbes = 0;
      this.missRun = [];
      // 上一轮限流留下的 failed 回队列——那不是「查过了没有」，是「没问出来」
      resetFailed(this.db);
    }
    this.pausedReason = null;
    this.pausedAt = null;
    this.recoveryAttempts = 0;
    if (this.recoveryTimer) { clearTimeout(this.recoveryTimer); this.recoveryTimer = null; }
    // 老库一次性回填：有在线地址但没简介的书，旧 verdict 清掉让新链读一遍详情页。
    // 标记落库就不再来——处理完行会重新落回，见 resetForInfoBackfill 的注释
    if (getSetting(this.db, 'cover.infoBackfill') !== '1') {
      resetForInfoBackfill(this.db);
      setSetting(this.db, 'cover.infoBackfill', '1');
    }

    // 老库一次性补封面：地址和简介都补上了、**封面却没下来**的那批（豆瓣图床 418 的
    // 受害者，真实库 622 本）清回队列。标记落库就不再来，队列重跑一遍后行会重新落回。
    // 见 cover-source.ts 的 resetForCoverBackfill。
    if (getSetting(this.db, 'cover.coverBackfill') !== '1') {
      resetForCoverBackfill(this.db);
      setSetting(this.db, 'cover.coverBackfill', '1');
    }

    // 老库一次性补简介：详情页那一跳当年失败、却按搜索结果记了 ok 的书（真实库 129 本）
    // 清回队列。搜索结果现在也认简介，正常一轮就能补上；见 resetForIntroBackfill。
    if (getSetting(this.db, 'cover.introBackfill') !== '1') {
      resetForIntroBackfill(this.db);
      setSetting(this.db, 'cover.introBackfill', '1');
    }
    setSetting(this.db, 'cover.autofetch', '1');
    this.schedule(0);
  }

  stop(persist = true): void {
    this.running = false;
    if (persist) {
      setSetting(this.db, 'cover.autofetch', '0');
      // **用户自己关的开关，失焦不能再把它打开**：失焦自启要求 yielded=true，
      // 不重置的话，先前让路停过、或启动延迟挂起（defer）置过它，
      // 用户关完开关一切走窗口就又自己开起来了（pacing 第 3 条判据靠这一行兑现）
      this.yielded = false;
      // 开关都关了，那句「已自动暂停」没有意义了——不清的话它会一直挂在界面上
      this.pausedReason = null;
      this.pausedAt = null;
      this.recoveryAttempts = 0;
    }
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.resumeTimer) clearTimeout(this.resumeTimer);
    this.resumeTimer = null;
    if (this.launchTimer) clearTimeout(this.launchTimer);
    this.launchTimer = null;
    // 自动暂停那条路 stop(false) 之后会重新 arm，在这儿清不影响；
    // 用户关开关（true）必须清，否则探针到点自己把队列又开起来
    if (this.recoveryTimer) clearTimeout(this.recoveryTimer);
    this.recoveryTimer = null;
    this.teardownWindow();
  }

  /**
   * 三处自动暂停共用这一条路：记下**原因和时刻**、停循环让路，然后挂慢探针。
   *
   * 原来三处各自写 `pausedReason=…; stop(false)`，而暂停之后同一会话里**再也没有
   * 任何东西去复检**——限流 5 小时前就解除了，那句「已自动暂停」还挂在界面上，
   * 它说的是「上次为什么停」，用户读成的却是「现在还在限流」。
   */
  private autoPause(reason: string): void {
    this.pausedAt = Date.now();
    this.pausedReason = reason;
    this.stop(false); // 不动用户那个开关
    this.recoveryAttempts = 0;
    this.armRecovery();
  }

  /** 挂上一跳慢探针复检。开关已被用户关掉就别挂 */
  private armRecovery(): void {
    if (this.recoveryTimer) clearTimeout(this.recoveryTimer);
    if (getSetting(this.db, 'cover.autofetch') !== '1') return;
    this.recoveryTimer = setTimeout(() => void this.recoveryProbe(), recoveryDelay(this.recoveryAttempts));
  }

  /**
   * 暂停后的复检：再搜一次那本已知一定在的书。
   * 好了就恢复，没好按退避序列再挂一跳（2/4/8 分钟，封顶 10 分钟，见 pacing.ts）。
   */
  private async recoveryProbe(): Promise<void> {
    this.recoveryTimer = null;
    if (this.running || !this.pausedReason) return; // 已经被手动恢复
    if (getSetting(this.db, 'cover.autofetch') !== '1') return;
    let healthy = false;
    try {
      healthy = await this.probeHealthy();
    } catch (e) {
      if (e instanceof AbortedError) {
        // 窗口被别的操作拆了（如手动补全的闲置拆除）：重挂一跳，别就此停摆。
        // 开关若已被关掉，armRecovery 自己会不挂。
        this.armRecovery();
        return;
      }
      healthy = false;
    }
    // await 期间用户可能手动开跑或关了开关——以当下状态为准，别拿着旧结论恢复
    if (this.running || !this.pausedReason) return;
    if (getSetting(this.db, 'cover.autofetch') !== '1') return;
    if (!healthy) {
      this.recoveryAttempts++;
      this.armRecovery();
      return;
    }
    this.resumeAfterRecovery();
  }

  /**
   * 证据表明站点恢复了（定时探针、手动补全、手动「检查三个源」）：清掉暂停状态。
   * 人正看着窗口就不立刻开跑——复用开机那份判据（`launchStartDecision`）：
   * 交给失焦 8 秒恢复那条路，别在这儿再抄一份「人在看就让路」。
   */
  private resumeAfterRecovery(): void {
    // 没在暂停（普通在跑、或队列跑空）就什么都别做：start() 会把 autofetch 置 1，
    // 不能因为用户点了一次单本补全，就把他没开过的批量开关打开
    if (!this.pausedReason) return;
    const clearPause = () => {
      this.pausedReason = null;
      this.pausedAt = null;
      this.recoveryAttempts = 0;
    };
    // 暂停之后用户自己关了开关：只把那句旧原因清掉，别重新打开
    if (getSetting(this.db, 'cover.autofetch') !== '1') { clearPause(); return; }
    const what = launchStartDecision(this.running, this.uiActive);
    clearPause();
    if (what === 'start') this.start();
    else if (what === 'defer') this.yielded = true;
  }

  /**
   * 手动操作成功时，如果队列正因疑似限流/连败挂着，别让它挂到下次重启。
   * 详情页直链成功不算搜索恢复的证据（限流挡的是搜索页，详情页照开），
   * 所以一律再问一次探针——只在暂停时多发这一次请求。
   */
  private async maybeRecover(): Promise<void> {
    if (!this.pausedReason) return;
    let healthy = false;
    try {
      healthy = await this.probeHealthy();
    } catch (e) {
      if (e instanceof AbortedError) return;
      healthy = false;
    }
    if (healthy && this.pausedReason) this.resumeAfterRecovery();
  }

  retryMisses(): number {
    return resetMisses(this.db);
  }

  /**
   * 「用一本热门书试一下」：拿一条自定义源的规则真跑一次，把抽出来的候选返回。
   *
   * **和正式抓取走同一条路**（同一个 `parseByRules`、同一个加载方式）——
   * 不然会出现「试的时候好使、真抓不出来」，那是最难查的一种。
   * 写正则没有这个按钮等于盲调。
   */
  async testSource(src: CustomSource, title: string): Promise<SourceTest> {
    try {
      const url = src.searchUrl.replace('{q}', encodeURIComponent(title));
      const html = src.needsBrowser
        ? await this.loadInHiddenWindow(url)
        : await this.getText(url, src.name);
      const candidates = parseByRules(html, src);
      return {
        ok: candidates.length > 0,
        found: candidates.length,
        candidates: candidates.slice(0, 5),
        ...(candidates.length === 0
          ? { error: html.length < 500 ? '页面几乎是空的：这个站多半要浏览器渲染，把上面那个开关打开' : '页面拿到了，但「结果块」的正则一条都没匹配上' }
          : {}),
      };
    } catch (e) {
      return { ok: false, found: 0, candidates: [], error: e instanceof Error ? e.message : String(e) };
    }
  }

  /**
   * 校验三个源：各搜一本**已知它一定有**的书，报告能不能搜到。
   *
   * 照着 legado 的「校验书源」做的。**源必然会坏**（改版、限流、下架），
   * 而坏了在我们这儿只表现为「命中率悄悄往下掉」——不主动查发现不了，
   * 等发现时错误结论已经写进库几百条了（这个月踩了三次，三次形状都不一样）。
   *
   * 区分三种结果，因为它们的处理办法完全不同：
   *   - 提取不到任何候选 → 被限流，或者选择器该修了
   *   - 有候选但没有那本 → 站点在返回模糊相关，多半是限流
   *   - 抛错 → 网络或站点挂了
   */
  async checkSources(): Promise<Array<{ site: string; label: string; ok: boolean; found: number; note: string }>> {
    const out = [];
    for (const p of SOURCE_PROBES) {
      try {
        const ad = adapterById(p.site);
        const url = ad.searchUrl!(p.title);
        const html = p.needsBrowser
          ? await this.loadInHiddenWindow(url)
          : await this.getText(url, ad.label);
        if (p.site === 'douban' && !doubanAnswered(html)) {
          throw new Error('返回的不是搜索结果页（反爬或改版）');
        }
        const cands = ad.parseCandidates?.(html) ?? [];
        const ok = cands.some((c) => c.title.trim() === p.title);
        out.push({
          site: p.site,
          label: p.label,
          ok,
          found: cands.length,
          note: ok ? '' : cands.length === 0 ? '一个候选都提取不到：被限流，或者选择器该修了' : '有候选但没有那本：站点在返回模糊相关，多半是限流',
        });
      } catch (e) {
        out.push({ site: p.site, label: p.label, ok: false, found: 0, note: e instanceof Error ? e.message : String(e) });
      }
      await new Promise((r) => setTimeout(r, 1500));
    }
    // 用户亲手查的：起点说它好了，而队列正因疑似限流挂着，就顺手恢复——
    // 这是和定时探针同一份证据，不必再探一次
    if (out.some((r) => r.site === 'qidian' && r.ok)) this.resumeAfterRecovery();
    return out;
  }

  /**
   * 应用启动时叫一次：开关开着就延迟半分钟再跑，别和启动扫描抢资源。
   *
   * 到点时**人还在窗口前**就不跑（抓封面书架慢二三十倍），但也不把这次启动
   * 作废——挂到失焦恢复那条路上（yielded=true），人切走 8 秒就开。
   * ⚠️ 这个定时器是独立的 launchTimer，获焦事件清的是 resumeTimer，
   * 别合回去——合了启动延迟必被获焦事件清掉，冷启动永不自启。
   */
  resumeIfEnabled(): void {
    if (getSetting(this.db, 'cover.autofetch') !== '1') return;
    this.launchTimer = setTimeout(() => {
      this.launchTimer = null;
      const d = launchStartDecision(this.running, this.uiActive);
      if (d === 'start') this.start();
      else if (d === 'defer') this.yielded = true;
    }, 30_000);
  }

  /**
   * **你在用应用的时候，抓取让路。**
   *
   * 抓一张封面 = 在隐藏窗口里**真的渲染一遍起点的页面**（那个站要浏览器才出数据），
   * 和应用自己的渲染进程抢 GPU 和合成器。真实书库上实测：
   * 抓取开着时书架要 **40.8 秒**才铺出来，停掉是 **1.9 秒**，再刷一次 **0.65 秒**——
   * 慢二三十倍。而这个库还有 6778 本待抓，按 6 秒一本要跑十几个小时，
   * 也就是说这十几个小时里应用基本没法用。
   *
   * 后台回填本来就该在**没人看的时候**做。窗口一失焦就接着抓，
   * 回到窗口就停——**不动用户那个开关**（`stop(false)`），
   * 所以设置里显示的还是「开着」，事实也确实是开着，只是此刻让路。
   */
  setUiActive(active: boolean): void {
    // 判据本身在 core/pacing.ts，那里有测试守着（这个文件 import electron，测不了）
    this.uiActive = active;
    const what = uiYieldDecision(active, this.running, this.yielded);
    if (active) {
      if (what === 'yield') {
        this.yielded = true;
        this.stop(false); // **false = 不动用户那个开关**，只是此刻让路
      }
      // 只取消「失焦 8 秒恢复」；启动延迟（launchTimer）到点自己会看 uiActive 决定挂起
      if (this.resumeTimer) { clearTimeout(this.resumeTimer); this.resumeTimer = null; }
      return;
    }
    if (what !== 'resume') return;
    this.resumeTimer = setTimeout(() => {
      this.resumeTimer = null;
      if (uiYieldDecision(false, this.running, this.yielded) === 'resume') {
        this.yielded = false;
        // **不是新一轮**（`新的 = false`）：用户只是切了个窗口，
        // 上一轮限流攒下的 failed 不该全放回队列、限流那两道闸也不该清零
        this.start(false);
      }
    }, 8_000); // 切出去 8 秒才算「真的走开了」，不然切个窗口就来回启停
  }

  /**
   * 单本联网补全。界面的「联网补全」和 e2e 验证都走这条；结果和 tick() 一样落表——
   * 不落的话这次尝试对队列「隐身」，没找到的书下次后台队列还会再打一次几乎必败的请求。
   * 链本身在 `enrichBook`，和后台 tick() 走的是同一条。
   */
  async fetchOne(bookId: number): Promise<FetchOneResult> {
    const book = this.db
      .prepare('select id, title, author from book where id = ?')
      .get(bookId) as { id: number; title: string; author: string | null } | undefined;
    if (!book) throw new Error(`没有这本书：${bookId}`);
    /**
     * **用户亲手点的补全不能排在后台 tick 后面**——窗口队列只有一条，tick 那本
     * 最坏要走「起点 → 书旗 → 自定义源 → 豆瓣」近两分钟，排在后面就是按钮一直转。
     * 点这一下说明人正在窗口前等：让后台循环让路（不动用户开关，同 setUiActive
     * 的手势），干完再按「人还在不在」决定接不接着跑。
     */
    const wasRunning = this.running;
    if (wasRunning) this.stop(false);
    try {
      const r = await this.enrichBook(book);
      /**
       * 手动点一下没有 tick() 那套连击探测，而单本拿到的 nomatch 可能就是起点
       * 反爬：详情页和搜索页都被挡时，只在起点有的新书必然「一本都找不到」，
       * 这类书就是这样（用户看着地址明明在，却报没找到）。探针搜一本已知一定
       * 在的书，搜不到就**别把假结论落库成 nomatch**——记 failed，「重试失败的」
       * 会连它一起重来，界面也照着探针说实话。同 tick() 里那条对照实验。
       */
      if (r.status === 'nomatch') {
        const healthy = await this.probeHealthy();
        if (!healthy) {
          recordResult(this.db, bookId, 'failed', undefined, '起点疑似限流（探针搜不到已知一定在的书）');
          return {
            status: 'nomatch',
            note: '起点现在疑似在限流、搜不出结果——过会儿再试；这本书的详情页地址已经记下了',
          };
        }
        // 探针刚证明站点是好的，这条 nomatch 才可信；队列若正因疑似限流挂着，
        // 同一份证据顺手把它恢复，别让那句暂停挂到下次重启
        recordResult(this.db, bookId, r.status, r.source);
        this.resumeAfterRecovery();
        return r;
      }
      recordResult(this.db, bookId, r.status, r.source);
      await this.maybeRecover();
      return r;
    } catch (e) {
      if (e instanceof AbortedError) throw e; // 被 stop() 打断，不算一次真尝试，不落表
      const msg = e instanceof Error ? e.message : String(e);
      recordResult(this.db, bookId, 'failed', undefined, msg.slice(0, 200));
      throw e;
    } finally {
      // 让路前后台在跑、且开关还开着（没被用户顺手关掉）：按「人在不在」恢复。
      // 人还在窗口前 → defer（yielded=true，失焦 8 秒那条路会接走）；
      // 人已走开 → 立刻接着跑。maybeRecover 已经 start() 过的话不重复启动。
      if (wasRunning && !this.running && getSetting(this.db, 'cover.autofetch') === '1') {
        // 同上：**是接着跑，不是开新一轮**——别把限流的账清零
        if (launchStartDecision(false, this.uiActive) === 'start') this.start(false);
        else this.yielded = true;
      }
    }
  }

  /**
   * 一本书的联网补全，**tick() 和单本「联网补全」走的同一条链**：
   *
   *   ① 这本书有主在线地址 → 读那个详情页（trustIdentity：身份由用户存的链接
   *      负责），封面/简介/作者/分类/标签按 `core/book-fields.ts` 的字段归属只补空缺
   *      （标签只在本书还没有标签时补）。**页读成功了就停**——
   *      地址就是目标，书大部分只在一个地址出现，详情页比搜索页可信，
   *      那一页真没图也不换站搜。
   *   ② 没地址、或那页彻底没认出来（抛错/认不出）→ 搜书源链（`searchAndEnrich`）：
   *      起点→书旗→自定义→豆瓣，命中后读命中的详情页再补。
   *
   * 限流计数（emptyStreak / missRun）只挂在②的搜索段：①不搜索，不碰计数器。
   */
  private async enrichBook(book: {
    id: number; title: string; author: string | null;
  }): Promise<{ status: 'ok' | 'nomatch'; source?: string; applied?: string[] }> {
    const primary = this.db
      .prepare('select url from online_link where book_id = ? order by is_primary desc, id limit 1')
      .get(book.id) as { url: string } | undefined;
    if (primary?.url) {
      try {
        const cand = await this.fetchDetailCandidate(primary.url);
        if (cand) {
          const res = await applyCandidate(this.db, this.userDataDir, book.id, cand, { trustIdentity: true });
          return { status: 'ok', source: cand.site || undefined, applied: res.applied };
        }
      } catch (e) {
        if (e instanceof AbortedError) throw e;
        // 反爬/改版/超时：这条路不通，安静回落书名搜索
      }
    }

    // 详情页这跳可能刚把作者补进来，而搜索匹配要求书名作者都对得上——重读这本书
    const fresh = this.db
      .prepare('select id, title, author from book where id = ?')
      .get(book.id) as { id: number; title: string; author: string | null };
    return this.searchAndEnrich(fresh);
  }

  /**
   * 更新检查（spec §4 的「看看对面更新到第几章」）。**复用封面这台隐藏窗口**——
   * 只有起点要浏览器渲染（番茄的 `latestRequest` 走普通 HTTP），不另开窗口
   * （窗口 `name` 那条禁忌照旧，见 doLoad 注释）。
   * 判据全在 core 的 `checkUpdates`，这里只提供两种传输：普通 fetch 和隐藏窗口。
   */
  async checkUpdates(opts: { bookId?: number } = {}): Promise<UpdateReport> {
    return checkUpdates(this.db, {
      fetchText: async (url) => {
        const res = await fetch(url, {
          headers: {
            'user-agent': BROWSER_UA,
            'accept-language': 'zh-CN,zh;q=0.9',
          },
          signal: AbortSignal.timeout(15_000),
        });
        // 晋江/飞卢是 GBK——按响应声明解码，UTF-8 站行为不变（decodeWebPage）
        const buf = new Uint8Array(await res.arrayBuffer());
        return { status: res.status, text: decodeWebPage(buf, res.headers.get('content-type')) };
      },
      // loadInHiddenWindow 自带队列和代数检查；排队期间封面循环也在用，互不打断
      browserText: (url) => this.loadInHiddenWindow(url),
    }, opts);
  }

  /**
   * 用户亲手粘了一个**详情页**链接（「输入链接一键取封面/信息」）：取那一页的
   * 封面/简介/作者/分类。身份由这个链接负责，不像搜索那样按书名找，所以**不跑**
   * isExactMatch；落库时「只补空缺」仍由 enrich.applyCandidate({trustIdentity}) 兜着。
   *
   * `ref` 是粘贴框原文或一条已存地址：先抽第一个 URL（抽法和批量导入同一份，
   * 不另写正则），抽不到就把整串当地址试。返回候选 + 书名是否对得上（对不上只
   * 在预览里警告，不拦——身份由链接负责）。
   */
  async fetchFromUrl(
    bookId: number,
    ref: string,
  ): Promise<{ candidate: Candidate; titleMismatch: boolean }> {
    const book = this.db
      .prepare('select title from book where id = ?')
      .get(bookId) as { title: string } | undefined;
    if (!book) throw new Error(`没有这本书：${bookId}`);
    const url = extractUrls(ref)[0] ?? ref.trim();
    if (!url) throw new Error('先粘一个这本书的网址');

    const cand = await this.fetchDetailCandidate(url);
    if (!cand) {
      throw new Error('这个页面里没认出一本书的信息——可能不是详情页，或站点改版了');
    }
    const titleMismatch =
      !!cand.title && normalizeForMatch(cand.title) !== normalizeForMatch(book.title);
    return { candidate: cand, titleMismatch };
  }

  /**
   * 读一个**详情页** URL → 这一页里那本书的候选信息（封面/简介/作者/分类）。
   * 走哪条传输只认适配器的 needsBrowser（起点详情页普通 fetch 是 202 空页，要隐藏
   * 窗口渲染，实测；其余普通 HTTP 就够），不在调用方各站特判。认不出返回 null。
   *
   * 两处共用：`fetchFromUrl`（用户粘链接，先预览再落库）和 `fetchOne`
   * （这本书已经记过在线地址，直接读主地址那一页，不用再按书名搜一遍）。
   */
  private async fetchDetailCandidate(url: string): Promise<Candidate | null> {
    const adapter = adapterForUrl(url);
    /** 取一页并先问一句「这一页到底是不是站点正常给的」 */
    const load = async (): Promise<string> => {
      const html = adapter?.needsBrowser
        ? await this.loadInHiddenWindow(url)
        : await this.getText(url, adapter?.label ?? '网页');
      // HTTP 200 的验证页/空壳页也是「没答」：认出来就抛，别把空页当成「这页不是书」，
      // 更别让调用方据此退回按书名搜索、再拿一个假的「没匹配上」落库
      const blocked = blockedPageReason(html);
      if (blocked) throw new Error(`${adapter?.label ?? '这个站'}没正常给页面：${blocked}`);
      return html;
    };
    let html = await load();
    let cand = detailCandidateFromHtml(url, html);
    // 要浏览器渲染的站（起点）偶发只渲染到一半：**再读一次**比「没认出→改按书名搜」
    // 便宜，也比丢掉详情页的简介/分类强。普通 HTTP 的站读两遍没意义，不重试。
    if (!cand && adapter?.needsBrowser) {
      html = await load();
      cand = detailCandidateFromHtml(url, html);
    }
    if (!cand) return null;
    /*
     * **详情页上明写的连载状态也认一下**（认不出就算了，零额外请求）。
     *
     * 之前这条路上连载状态永远是「未知」——候选里压根没这一项，
     * 而书表里明明有这一列。认页面和写进库分开：写按「只补 unknown」办。
     */
    const serial = adapter ? serialFromHtml(adapter, html, cand.title) : null;
    return serial ? { ...cand, serialStatus: serial } : cand;
  }

  // ── 内部 ──────────────────────────────────────────

  private schedule(ms: number): void {
    if (!this.running) return;
    this.timer = setTimeout(() => void this.tick(), ms);
  }

  private async tick(): Promise<void> {
    if (!this.running) return;

    // 上一跳的探针说起点在限流：先探，好了再继续取书。
    // **不能边等边抓**——那几本拿到的「没匹配上」是假的，而这个结论会持久化
    if (this.throttleHold) {
      const holdGen = this.generation;
      const healthy = await this.probeHealthy();
      if (holdGen !== this.generation) return;
      if (!healthy) {
        this.badProbes++;
        if (this.badProbes >= MAX_BAD_PROBES) {
          // 不改开关：autoPause 挂的慢探针会自动复检，重启后 resumeIfEnabled 也会再试
          this.autoPause(`起点连着 ${this.badProbes} 次搜不到已知一定在的书，多半在限流，已自动暂停`);
          return;
        }
        this.schedule(MAX_GAP_MS);
        return;
      }
      this.throttleHold = false;
      this.badProbes = 0;
      this.emptyStreak = 0;
    }

    const book = nextPending(this.db);
    if (!book) {
      // 全跑完了。开关开着就留个慢心跳（IDLE_RECHECK_MS）：同一次会话里扫描进的
      // 新书下一跳就捞得到，不用等下次启动。running 保持 true、让路/暂停那套机器
      // 照常工作；开关关着（stop(true) 会清定时器）才真正停。
      this.teardownWindow();
      if (getSetting(this.db, 'cover.autofetch') === '1') {
        this.schedule(IDLE_RECHECK_MS);
      } else {
        this.running = false;
      }
      return;
    }
    // stop() 可能恰好在下面的 await 期间发生（豆瓣/下载封面都有十几秒的网络等待）。
    // 那种情况下 doLoad 内部的代数检查不一定来得及拦——它只守窗口操作，不守
    // 豆瓣 fetch/downloadCover 这些跟窗口无关的 await。这里记一份代数快照，
    // 回来发现变了就当这条链已经过期，不再记录/重排，避免 stop()+start() 撞在
    // 一起时跑出两条并行的 tick 链
    const gen = this.generation;
    try {
      const r = await this.enrichBook(book);
      if (gen !== this.generation) return;

      /**
       * **起点连着好几本 0 候选时，「没匹配上」这个结论不可信。**
       *
       * 被限流时起点返回的是一个正常但空的搜索页，不是 HTTP 错误——所以走的是
       * 「没匹配上」这条路，而不是下面那个 catch。结果是在触发暂停之前，
       * 最多有 EMPTY_SEARCH_LIMIT 本书被**错误地持久化成 nomatch**。
       *
       * 实测：8172 本跑到 700 命中 / 1051 没匹配上时，命中率从早期的 82% 一路
       * 掉到 40% 并触发暂停——那是限流的曲线，不是「后面的书恰好都没有」。
       *
       * 落成 `failed` 而不是不落表：不落表的话 `nextPending` 会一直返回同一本，
       * 死循环。`failed` 的语义也更准——这不是「查过了没有」，是「没问出来」，
       * 而且「重试没匹配上的」那个按钮会连它一起清掉重来。
       */
      const throttled = r.status === 'nomatch' && this.emptyStreak >= EMPTY_SLOW_AT;

      /**
       * 上面那条只数「0 候选」，**拦不住「有候选但一本都不对」的限流**——
       * 实测那种形状一口气把 186 本写成了假的「没匹配上」（同一批事后重试 4/5 能中）。
       *
       * 连击长度本身分不出真假：队列按 id 走、id 就是扫描时的字母序，同来源的书
       * 天然聚堆，真的连着几十本都不在起点也发生过。**能分辨的只有对照组**——
       * 拿一本已知一定在的书去搜，搜不到就是站点的问题不是这些书的问题。
       */
      if (r.status === 'ok') this.missRun = [];
      else this.missRun.push(book.id);

      if (!throttled && this.missRun.length >= MISS_PROBE_AT) {
        const healthy = await this.probeHealthy();
        if (gen !== this.generation) return;
        if (healthy) {
          this.missRun = []; // 站点是好的，这一串「没匹配上」是真的，留着
        } else {
          // 这一串结论是限流下拿到的，全部回队列。当前这本落 failed 而不是不落表：
          // 不落表的话 nextPending 会一直返回同一本，死循环
          dropResults(this.db, this.missRun);
          this.missRun = [];
          this.throttleHold = true;
          this.badProbes = 1;
          this.slowDown();
          recordResult(this.db, book.id, 'failed', undefined, '起点疑似限流（探针搜不到已知一定在的书）');
          this.fails = 0;
          this.schedule(MAX_GAP_MS);
          return;
        }
      }

      if (throttled) {
        recordResult(this.db, book.id, 'failed', undefined, '起点连续空结果，可能被限流');
      } else {
        recordResult(this.db, book.id, r.status, r.source);
      }
      this.fails = 0;
      if (this.emptyStreak >= EMPTY_SEARCH_LIMIT) {
        // 起点连续一长串 0 候选：大概率是被限流而不是这些书真的都不存在，
        // 别用「没匹配上」这个假结论把剩下几千本也刷完
        this.slowDown();
        this.autoPause(`起点连续 ${this.emptyStreak} 次没有任何候选，可能被限流，已自动暂停（下次每本间隔 ${this.gapMs / 1000} 秒）`);
        return;
      }
      // 空结果连成串时**放慢**，给限流缓过来的机会。原来一直按 3 秒硬撞，
      // 20 本之后直接暂停——而慢下来往往能把这一轮救回来，不用等用户重开应用
      /**
       * **一段限流只翻一倍，不是每本翻一倍。**
       *
       * `throttled` 在整段限流里每本都为真（`emptyStreak` 一直 ≥ 阈值），
       * 无脑调 `slowDown()` 会在一段里翻十几次，一次就顶到 20 秒上限——
       * 那不是「收敛到跑得下去的速率」，是直接跳到最慢。所以只在**跨过阈值那一下**
       * 翻一倍。
       */
      if (throttled) {
        if (this.emptyStreak === EMPTY_SLOW_AT) this.slowDown();
        this.cleanRun = 0;
      } else if (++this.cleanRun >= SPEEDUP_AFTER) {
        // 顺利跑了这么多本，说明现在的速率是够慢的，试着提回来一点。
        // **只涨不落的话，一次偶发限流就把剩下几千本永久钉在 20 秒/请求**
        this.cleanRun = 0;
        this.speedUp();
      }
      // 请求之间的等待已经由 `pace()` 管了，这里不再按「每本书」多睡一觉
      this.schedule(throttled ? MAX_GAP_MS : 0);
    } catch (e) {
      if (e instanceof AbortedError) return; // 被 stop() 打断，不算失败，不落表，不重排
      if (gen !== this.generation) return; // 过期链的失败也不该算进新链的 fails/退避
      const msg = e instanceof Error ? e.message : String(e);
      recordResult(this.db, book.id, 'failed', undefined, msg.slice(0, 200));
      this.fails++;
      if (this.fails >= MAX_CONSECUTIVE_FAILS) {
        // 连败大概率是断网或被限流——**别默默地一直撞墙**，停下来把原因摆出来
        this.autoPause(`连续 ${this.fails} 次失败（最后一次：${msg.slice(0, 80)}），已自动暂停`);
        return;
      }
      this.schedule(BACKOFF_MS[Math.min(this.fails - 1, BACKOFF_MS.length - 1)]);
    }
  }

  private async searchAndEnrich(book: {
    id: number; title: string; author: string | null;
  }): Promise<{ status: 'ok' | 'nomatch'; source?: string; applied?: string[] }> {
    // 书源链：起点（窗口）→ 书旗（HTTP）。豆瓣兜底在自定义源之后，顺序不变。
    // ⚠️ 这个数组是有意硬编码的——链顺序固定就是起点→书旗，zongheng/fanqie
    // 故意不进链（实测补不到封面）。遍历 ADAPTERS 或按 coverSearch 过滤都会让
    // 「链顺序」和「适配器表」隐式耦合，加内置源不等于自动进链。
    let hit: Candidate | null = null;
    let source = '';
    /** 搜索页/详情页上明写的连载状态。**只认不写**——落库那步统一按「只补 unknown」办。 */
    let serial: SerialState | null = null;
    for (const ad of [qidianAdapter, shuqiAdapter]) {
      const url = ad.searchUrl!(book.title);
      let html: string;
      if (!ad.needsBrowser) {
        html = await this.getText(url, ad.label);
      } else if (ad.id === 'qidian') {
        // 起点这一页要问一句「真的是搜索结果页吗」：验证页/空壳页没有任何报错，
        // 直接解析的结局是把「没问出来」写成「站上没有」，而 nomatch 会落库
        html = await this.loadAnsweredInHiddenWindow(url, qidianAnswered, ad.label);
      } else {
        html = await this.loadInHiddenWindow(url);
      }
      const cands = ad.parseCandidates?.(html) ?? [];
      // 空结果连击计数只看起点（它是每本必问的那个，见 EMPTY_SEARCH_LIMIT）
      if (ad.id === 'qidian') this.emptyStreak = cands.length === 0 ? this.emptyStreak + 1 : 0;
      const found = matchWithAliases(book, cands);
      if (found) {
        hit = found;
        source = ad.id;
        // 搜索页已经在手里，顺手**认**连载状态（零额外请求）。
        // **只认不写**：由候选带下去，落库那步统一按「只补 unknown」办
        // （判据在 `core/enrich.ts` 的 `applySerialIfUnknown`）。
        // 认页面是 best-effort：它炸了不能连累封面落库。
        try { serial = serialFromHtml(ad, html, book.title); } catch { /* 认不出就算了 */ }
        break;
      }
    }

    /**
     * 用户自定义的源，排在内置之后。输入书名、输出书的主页地址；
     * 配了 urlRe 就和内置源一样再读详情页（下面那段统一处理）。
     * 绝不执行配置里的 JS（`cover-custom.ts` 顶上写了为什么）。一条源出错只跳过它。
     */
    if (!hit) {
      for (const src of parseSources(getSetting(this.db, 'cover.customSources'))) {
        if (!src.enabled) continue;
        try {
          const html = src.needsBrowser
            ? await this.loadInHiddenWindow(src.searchUrl.replace('{q}', encodeURIComponent(book.title)))
            : await this.getText(src.searchUrl.replace('{q}', encodeURIComponent(book.title)), src.name);
          hit = matchWithAliases(book, parseByRules(html, src));
          if (hit) { source = src.id; break; }
        } catch (e) {
          if (e instanceof AbortedError) throw e;
          // 自定义源是用户自己配的，坏了不该拖垮整条链——跳过它继续下一个
        }
      }
    }

    if (!hit) {
      // 豆瓣兜底：只对有实体出版的书有用（实测 10 本补 1 本）
      const html = await this.getText(doubanAdapter.searchUrl!(book.title), doubanAdapter.label);
      // 反爬页是 HTTP 200，光看状态码看不出来。**没答就是没答**，不能当「没搜到」
      // ——那会把结论写进库，见 `doubanAnswered` 上面那段实测
      if (!doubanAnswered(html)) throw new Error('豆瓣返回的不是搜索结果页（反爬或改版）');
      hit = matchWithAliases(book, doubanAdapter.parseCandidates!(html));
      source = doubanAdapter.id;
    }

    if (!hit) return { status: 'nomatch' };

    // 命中的候选带详情页地址就再读一页：简介/分类/标签只有详情页给得了，
    // 封面也优先用详情页的、搜索缩略图兜底（mergeCandidates）。
    // 读不了或认不出就直接落搜索候选——封面/作者/地址照拿，那是这条链的老行为。
    // 老自定义配置没有 urlRe → hit.url 为空，自然走这条老路，不破坏旧配置。
    let candidate: Candidate = { ...hit, title: book.title, ...(serial ? { serialStatus: serial } : {}) };
    if (hit.url) {
      try {
        const detail = await this.fetchDetailCandidate(hit.url);
        if (detail) candidate = { ...mergeCandidates(detail, candidate), title: book.title };
      } catch (e) {
        if (e instanceof AbortedError) throw e;
        // 详情页这跳失败不连累搜索已拿到的东西
      }
    }

    /*
     * **找到书不等于拿到了书的信息。** 详情页那一跳失败时会退回落搜索结果；搜索结果
     * 现在带着简介（见 `parseQidianCandidates`），但连它也没有时，这本书就只剩
     * 地址/封面——记成 ok 的话队列再也不回来（库里 129 本没简介的书就是这么被钉住的）。
     * 起点/书旗的详情页一定有简介，所以「找到了却没有简介」= 没问出来：记 failed，
     * 下次启动 `start()` 会把 failed 清回队列自动重试。
     */
    if ((source === 'qidian' || source === 'shuqi') && !candidate.intro) {
      const local = this.db.prepare('select intro from book where id = ?').get(book.id) as
        | { intro: string | null }
        | undefined;
      if (!local?.intro) {
        const label = source === 'qidian' ? qidianAdapter.label : shuqiAdapter.label;
        throw new Error(`找到了书，但没拿到简介（${label} 详情页没读成功），下次再试`);
      }
    }

    // applyCandidate 内部会再跑一次 isExactMatch（对整串书名），别名命中的要把
    // 候选书名换成本地书名喂进去才过得了——这不是绕过校验：matchWithAliases
    // 已经做过更宽的同一套严格判定
    const r = await applyCandidate(this.db, this.userDataDir, book.id, candidate);
    return { status: 'ok', source, applied: r.applied };
  }

  /**
   * 探针：搜一本已知一定在起点的书，搜得到才说明站点是好的。见 `HEALTH_PROBE`。
   * 加载本身出错也算不好——那同样意味着现在拿不到可信的结论。
   */
  private async probeHealthy(): Promise<boolean> {
    try {
      return probeSaysHealthy(
        await this.loadInHiddenWindow(qidianAdapter.searchUrl!(HEALTH_PROBE.title)),
      );
    } catch (e) {
      if (e instanceof AbortedError) throw e;
      return false;
    }
  }

  /**
   * 普通 HTTP 拿页面（书旗、豆瓣都够用，不用开窗口）。
   * **429/403 必须抛出去**（理由见原注释：放过的话连败暂停永远不触发）。
   */
  private async getText(url: string, site: string): Promise<string> {
    // 和隐藏窗口共用一个请求节拍：起点、书旗、豆瓣在同一个循环里，彼此不能抢
    await this.pace();
    const res = await fetch(url, {
      headers: {
        'user-agent': BROWSER_UA,
        'accept-language': 'zh-CN,zh;q=0.9',
      },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`${site} HTTP ${res.status}`);
    // 晋江/飞卢是 GBK——按响应头/页面 meta 声明解码，UTF-8 站行为不变（decodeWebPage）
    const buf = new Uint8Array(await res.arrayBuffer());
    return decodeWebPage(buf, res.headers.get('content-type'));
  }

  /**
   * 取一页，并确认这次**真的是搜索结果页**（判据在 `qidianAnswered`）。
   *
   * 限流/验证页是一条 HTTP 正常、没有候选、也不报错的响应——直接交给解析器，
   * 结局是把「没问出来」写成「站上没有」（`nomatch` 会落库，队列再也不回来）。
   * 不答先重读一次（SPA 偶发只渲染到一半）；还是不答就抛：tick 会记 failed（下次
   * 启动自动重试），连败会暂停，**不会刷一批假结论**。
   */
  private async loadAnsweredInHiddenWindow(
    url: string,
    answered: (html: string) => boolean,
    label: string,
  ): Promise<string> {
    const attempt = async (): Promise<string> => {
      const html = await this.loadInHiddenWindow(url);
      const blocked = blockedPageReason(html);
      if (blocked) throw new Error(`${label}没正常给页面：${blocked}`);
      return html;
    };
    let html = await attempt();
    if (answered(html)) return html;
    html = await attempt();
    if (answered(html)) return html;
    throw new Error(`${label}返回的不是搜索结果页（改版？）`);
  }

  /**
   * 排队去隐藏窗口加载搜索页，返回渲染后的 HTML。
   * 真正的窗口操作在 `doLoad` 里，这里只负责让同一时刻只有一个在跑。
   */
  private loadInHiddenWindow(url: string): Promise<string> {
    const gen = this.generation;
    const task = this.queue.then(() => this.doLoad(url, gen));
    // 排队链本身不能因为某一次失败就卡死——用 then(ok, ok) 把结果吸收掉，
    // 拒绝仍然通过 task 传给真正的调用方
    this.queue = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  /** 开（或复用）隐藏窗口，加载搜索页，返回渲染后的 HTML。注入的脚本是写死常量 */
  private async doLoad(url: string, gen: number): Promise<string> {
    // 排队排到一半 stop() 了：代数变了，窗口可能已经销毁，直接放弃，别去碰它
    if (gen !== this.generation) throw new AbortedError('封面抓取已停止');
    // 真正的限速在这里：**每个页面请求之前**按抖动间隔等一会儿（不是每本书）
    await this.pace();
    if (gen !== this.generation) throw new AbortedError('封面抓取已停止');
    // 要复用这个窗口了：取消上一次排的闲置拆除，不然可能刚复用完就被拆掉
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; }

    if (!this.win || this.win.isDestroyed()) {
      this.win = new BrowserWindow({
        // ⚠️ **这个窗口绝不能有 `name`。** `name` 要求全局唯一、销毁之前不许复用，
        // 重名会直接抛——而这扇窗是反复建反复销的。主窗口那边靠 `name` 开
        // `windowStatePersistence`，别顺手也给它加一个（`main.ts` 有对应的一句）。
        show: false,
        webPreferences: {
          partition: 'cover-fetch', // 独立存储，不和应用共享
          nodeIntegration: false,
          contextIsolation: true,
          sandbox: true,
        },
      });
      this.win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      // 隔离清单漏的一条：不拦的话 Electron 默认**批准**远程内容的权限请求
      // （摄像头/麦克风/通知……），而这是个不可见窗口，用户完全看不到、也没法拒绝
      this.win.webContents.session.setPermissionRequestHandler((_wc, _permission, cb) => cb(false));
      this.win.webContents.session.setPermissionCheckHandler(() => false);
      // UA 也在隔离清单里：Electron 默认 UA 自报家门，起点 probe.js 会据此给验证页
      this.configureUserAgent(this.win);
    }
    // 之后一律用这个局部变量，不再读 this.win——stop() 可能在下面的 await
    // 期间把 this.win 置空，读 this.win.webContents 会直接 TypeError
    const win = this.win;

    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    let html: string;
    try {
      html = await new Promise<string>((resolve, reject) => {
        timeoutId = setTimeout(() => {
          timedOut = true;
          reject(new Error('搜索页加载超时（25 秒）'));
        }, LOAD_TIMEOUT_MS);
        void win.loadURL(url).then(
          () => {
            // loadURL 已 resolve 后窗还可能被 stop()/闲置拆除销毁——
            // 直接读 webContents 会同步抛「Object has been destroyed」，
            // 那个 throw 落在 then 回调里会变成无人处理的拒绝，
            // 而且外面的 Promise 永远不 settle（queue 就又挂了）
            if (win.isDestroyed()) {
              reject(new AbortedError('搜索窗口已被拆除'));
              return;
            }
            void win.webContents.executeJavaScript(
              'document.documentElement.outerHTML',
            ).then((h) => resolve(h as string), reject);
          },
          reject,
        );
      });
    } catch (e) {
      clearTimeout(timeoutId);
      // stop()/teardown 已经把窗拆了（代数变了或窗已销毁）：按 aborted 报，
      // tick/fetchOne 都认得它，不会把一次「让路」记成失败
      if (gen !== this.generation || win.isDestroyed()) {
        throw new AbortedError('搜索窗口已被拆除');
      }
      // 超时是这扇窗自己的渲染进程卡死——不能留着复用，下一条 doLoad 还会卡。
      // 拆掉让排队中的下一条任务开新窗；**代数不动**，这样同一条 fetchOne 链上
      // 排在后面的加载不用陪死（它们会在开新窗的路上）
      if (timedOut && this.win === win) {
        this.win = null;
        if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; }
        win.destroy();
      }
      throw e;
    }
    clearTimeout(timeoutId);

    if (gen !== this.generation || win.isDestroyed()) throw new AbortedError('封面抓取已停止');
    // 第二个参数是 userGesture，这里不需要——传 true 等于白送页面一次用户激活
    // （下载、全屏这类操作平时靠它把关，不该被一次隐藏窗口的抓取动作绕过去）
    // 拿到手就掐断：起点是 SPA，不停的话页面自己的脚本会一直跑到下次 loadURL
    if (!win.isDestroyed()) win.webContents.stop();
    // tick() 抽干队列时会自己调 teardownWindow，这里单独兜 fetchOne 的情况：
    // 用户手动点一次「现在抓」，后台循环没开的话这个窗口不会被任何人拆掉，
    // 闲一段时间自动收掉，别让它变成永远也拆不掉的那个
    this.idleTimer = setTimeout(() => this.teardownWindow(), IDLE_TEARDOWN_MS);
    return html;
  }

  private teardownWindow(): void {
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; }
    this.generation++; // 让排队中/飞行中的任务发现自己过期了，不要再碰窗口
    this.win?.destroy();
    this.win = null;
  }
}
