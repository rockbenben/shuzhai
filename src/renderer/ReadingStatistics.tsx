import { ToolTitle } from './ToolTitle.tsx';
import { useEffect, useState } from 'react';
import { READING_IDLE_MS, localDay } from '../core/reading-clock.ts';
import type { ReadingStatsReport } from '../core/reading-statistics.ts';
import { rpc } from './rpc.ts';

type Period = 'day' | 'month' | 'year' | 'all';
type Book = Pick<ReadingStatsReport['books'][number], 'id' | 'title' | 'author'>;
interface View { date: string; period: Period; book?: Book }

const periods = { day: '日', month: '月', year: '年', all: '累计' } as const;
const initialView = (): View => ({ date: localDay(), period: 'month' });

function periodStart(date: string, period: Period): string {
  if (period === 'year') return date.slice(0, 4) + '-01-01';
  if (period === 'month') return date.slice(0, 7) + '-01';
  return date;
}

function nextPeriod(date: string, period: Period, direction = 1): string {
  const d = new Date(periodStart(date, period));
  if (period === 'year') d.setUTCFullYear(d.getUTCFullYear() + direction);
  else if (period === 'month') d.setUTCMonth(d.getUTCMonth() + direction);
  else d.setUTCDate(d.getUTCDate() + direction);
  return d.toISOString().slice(0, 10);
}

function duration(ms: number): string {
  if (!ms) return '0 分钟';
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return '不足 1 分钟';
  const hours = Math.floor(minutes / 60);
  return hours ? `${hours} 小时 ${minutes % 60} 分钟` : `${minutes} 分钟`;
}

function periodLabel(view: View): string {
  if (view.period === 'all') return '累计全部';
  if (view.period === 'year') return `${view.date.slice(0, 4)} 年`;
  if (view.period === 'month') return `${view.date.slice(0, 4)} 年 ${Number(view.date.slice(5, 7))} 月`;
  return view.date;
}

function chartPeriods(view: View, report: ReadingStatsReport) {
  if (view.period === 'all' || view.period === 'day') return report.periods;
  const recorded = new Map(report.periods.map((p) => [p.date, p.durationMs]));
  const start = periodStart(view.date, view.period);
  const end = nextPeriod(view.date, view.period);
  const unit = view.period === 'year' ? 'month' : 'day';
  const bins = [];
  for (let day = start; day < end; day = nextPeriod(day, unit)) {
    const date = unit === 'month' ? day.slice(0, 7) : day;
    bins.push({ date, durationMs: recorded.get(date) ?? 0 });
  }
  return bins;
}

export function ReadingStatistics({ onClose }: { onClose: () => void }) {
  const [view, setView] = useState(initialView);
  const [history, setHistory] = useState<View[]>([]);
  const [search, setSearch] = useState('');
  const [bookSearch, setBookSearch] = useState<{ query: string; books?: Book[] }>();
  const [result, setResult] = useState<{ view: View; report?: ReadingStatsReport }>();
  const report = result?.view === view ? result.report : undefined;
  const hasError = result?.view === view && !report;

  useEffect(() => {
    let alive = true;
    void rpc<ReadingStatsReport>('reading.stats', {
      bookId: view.book?.id,
      start: view.period === 'all' ? undefined : periodStart(view.date, view.period),
      end: view.period === 'all' ? undefined : nextPeriod(view.date, view.period),
      monthly: view.period === 'year' || view.period === 'all',
    }).then(
      (data) => { if (alive) setResult({ view, report: data }); },
      () => { if (alive) setResult({ view }); },
    );
    return () => { alive = false; };
  }, [view]);

  useEffect(() => {
    const keyword = search.trim();
    if (!keyword) return;
    let alive = true;
    const timer = setTimeout(() => {
      void rpc<Book[]>('reading.statsBooks', { search: keyword })
        .then(
          (books) => { if (alive) setBookSearch({ query: keyword, books }); },
          () => { if (alive) setBookSearch({ query: keyword }); },
        );
    }, 180);
    return () => { alive = false; clearTimeout(timer); };
  }, [search]);

  const openDetail = (next: View) => {
    setHistory([...history, view]);
    setView(next);
    setSearch('');
  };
  const goBack = () => {
    const previous = history.at(-1);
    if (!previous) return;
    setHistory(history.slice(0, -1));
    setView(previous);
  };

  const today = localDay();
  const searchResult = bookSearch?.query === search.trim() ? bookSearch : undefined;
  const beforeStart = report?.since && view.period !== 'all' && nextPeriod(view.date, view.period) <= report.since;
  const bins = report ? chartPeriods(view, report) : [];
  const max = Math.max(1, ...bins.map((p) => p.durationMs));
  const topBookMs = Math.max(1, ...(report?.books.map((b) => b.durationMs) ?? [0]));
  const avgPerDayMs = report && report.readingDays > 0 ? Math.round(report.durationMs / report.readingDays) : 0;

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <section className="modal reading-statistics" onClick={(e) => e.stopPropagation()}>
        <header className="stats-head">
          <div className="stats-head-top">
            <div className="stats-head-title">
              <ToolTitle icon="chart">阅读统计</ToolTitle>
              {history.length > 0 && <button type="button" onClick={goBack}>返回上一级</button>}
              {view.book && (
                <span className="stats-scope-pill">
                  <strong title={view.book.title}>{view.book.title}</strong>
                  <button
                    type="button"
                    onClick={() => setView({ ...view, book: undefined, period: view.period === 'all' ? 'month' : view.period })}
                  >
                    全部书籍
                  </button>
                </span>
              )}
            </div>
            <label className="stats-search">
              <input
                className="search-box"
                type="search"
                value={search}
                aria-label="筛选书籍"
                placeholder="筛选书籍：书名或作者"
                onChange={(e) => setSearch(e.target.value)}
              />
            </label>
          </div>

          <div className="stats-toolbar">
            <div className="stats-segmented" role="group" aria-label="统计周期">
              {(Object.entries(periods) as Array<[Period, string]>)
                .filter(([key]) => key !== 'all' || view.book)
                .map(([key, name]) => (
                  <button
                    type="button"
                    key={key}
                    aria-pressed={view.period === key}
                    onClick={() => setView({ ...view, period: key })}
                  >
                    {name}
                  </button>
                ))}
            </div>

            {view.period !== 'all' && (
              <div className="stats-nav">
                <button type="button" onClick={() => setView({ ...view, date: nextPeriod(view.date, view.period, -1) })}>
                  上一期
                </button>
                <label className="stats-date">
                  <span>日期</span>
                  <input
                    type="date"
                    value={view.date}
                    min="0001-01-01"
                    max={today}
                    onChange={(e) => { if (e.target.value && e.target.validity.valid) setView({ ...view, date: e.target.value }); }}
                  />
                </label>
                <button
                  type="button"
                  disabled={nextPeriod(view.date, view.period) > today}
                  onClick={() => setView({ ...view, date: nextPeriod(view.date, view.period) })}
                >
                  下一期
                </button>
                <button type="button" onClick={() => setView({ ...view, date: today })}>回到本期</button>
              </div>
            )}
          </div>

          {!!search.trim() && (
            <div className="stats-search-results">
              {!searchResult && <p className="muted" role="status">正在查找书籍…</p>}
              {searchResult && !searchResult.books && <p className="danger" role="alert">书籍查询失败</p>}
              {searchResult?.books?.length === 0 && <p className="muted" role="status">没有匹配的书籍</p>}
              {searchResult?.books?.map((book) => (
                <button type="button" key={book.id} onClick={() => openDetail({ ...view, book })}>
                  <span>{book.title}</span>
                  {book.author && <span className="muted">{book.author}</span>}
                </button>
              ))}
            </div>
          )}
        </header>

        <div className="stats-body">
          {hasError && (
            <p className="danger" role="alert" style={{ margin: 0 }}>
              读取统计失败 <button type="button" onClick={() => setView({ ...view })}>重试</button>
            </p>
          )}
          {!report && !hasError && <p className="muted" role="status" style={{ margin: 0 }}>正在读取统计…</p>}

          {report && !beforeStart && (
            <div aria-live="polite" className="stats-kpi-grid">
              <div className="stats-kpi accent">
                <span className="stats-kpi-label">估算阅读时长</span>
                <strong className="stats-kpi-value">{duration(report.durationMs)}</strong>
                <span className="stats-kpi-sub">{periodLabel(view)}</span>
              </div>
              {view.period !== 'day' && (
                <div className="stats-kpi">
                  <span className="stats-kpi-label">阅读天数</span>
                  <strong className="stats-kpi-value">{report.readingDays} 天</strong>
                  <span className="stats-kpi-sub">
                    {report.readingDays > 0 ? `日均 ${duration(avgPerDayMs)}` : '本期暂无记录'}
                  </span>
                </div>
              )}
              <div className="stats-kpi">
                <span className="stats-kpi-label">{view.book ? '统计起始日' : '读过的书'}</span>
                <strong className="stats-kpi-value">
                  {view.book ? (report.since ?? '—') : `${report.books.length} 本`}
                </strong>
                <span className="stats-kpi-sub">
                  {!view.book && report.since ? `始于 ${report.since}` : view.book ? '单本阅读统计' : '按估算时长汇总'}
                </span>
              </div>
            </div>
          )}

          {report && !report.durationMs && (
            <div className="panel-section stats-empty">
              <p>{beforeStart ? '尚未开始统计' : '这段时间还没有阅读记录'}</p>
              {report.since && <p className="muted">统计起始日 {report.since}</p>}
            </div>
          )}

          {report && report.durationMs > 0 && view.period !== 'day' && (
            <section className="stats-card" aria-label="阅读时长趋势">
              <div className="stats-card-head">
                <h3>阅读时长趋势</h3>
                <span className="stats-card-hint">峰值 {duration(max)} · 点击柱子看明细</span>
              </div>
              <div className="stats-chart-wrap">
                <div className="stats-gridlines" aria-hidden="true">
                  <i />
                  <i />
                  <i />
                  <i />
                </div>
                <div className="stats-chart-scroll">
                  <div
                    className="stats-chart"
                    role="group"
                    aria-label="阅读时长趋势柱状图"
                    style={{ gridTemplateColumns: `repeat(${bins.length}, minmax(1.5rem, 1fr))` }}
                  >
                    {bins.map(({ date, durationMs }) => {
                      const fullDate = date.length === 7 ? date + '-01' : date;
                      const name = `${date} · ${duration(durationMs)}`;
                      const heightPct = durationMs > 0 ? Math.max(4, Math.round((100 * durationMs) / max)) : 0;
                      return (
                        <button
                          type="button"
                          key={date}
                          title={name}
                          aria-label={name}
                          disabled={fullDate > today}
                          onClick={() => openDetail({ ...view, date: fullDate, period: date.length === 7 ? 'month' : 'day' })}
                        >
                          <span className="stats-plot" aria-hidden="true">
                            <span style={{ height: `${heightPct}%` }} />
                          </span>
                          <span className="stats-axis" aria-hidden="true">
                            {view.period === 'all' ? date : Number(date.slice(-2))}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>
            </section>
          )}

          {!!report?.books.length && (
            <section className="stats-card" aria-label="书籍明细">
              <div className="stats-card-head">
                <h3>书籍明细</h3>
                <span className="stats-card-hint">{report.books.length} 本</span>
              </div>
              <table className="stats-books">
                <thead>
                  <tr>
                    <th scope="col" className="stats-rank">#</th>
                    <th scope="col">书籍</th>
                    <th scope="col">估算阅读时长</th>
                  </tr>
                </thead>
                <tbody>
                  {report.books.map((book, i) => {
                    const barPct = Math.max(4, Math.round((100 * book.durationMs) / topBookMs));
                    return (
                      <tr key={book.id}>
                        <td className={`stats-rank${i < 3 ? ' top' : ''}`}>{i + 1}</td>
                        <th scope="row">
                          {view.book ? book.title : (
                            <button type="button" className="stats-book-btn" onClick={() => openDetail({ ...view, book })}>
                              {book.title}
                            </button>
                          )}
                          {book.author && <small className="muted">{book.author}</small>}
                        </th>
                        <td className="stats-duration-cell">
                          <span>{duration(book.durationMs)}</span>
                          <span className="stats-book-bar" aria-hidden="true">
                            <i style={{ width: `${barPct}%` }} />
                          </span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </section>
          )}

          {report && (
            <p className="muted stats-note">
              按前台阅读动作估算。连续 {READING_IDLE_MS / 1000} 秒没有阅读动作会暂停计时，长时间停在同一页时可能少计。
            </p>
          )}
        </div>

        <div className="modal-actions stats-foot">
          <button type="button" onClick={onClose}>关闭</button>
        </div>
      </section>
    </div>
  );
}
