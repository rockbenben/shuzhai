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
    }).then((data) => { if (alive) setResult({ view, report: data }); },
      () => { if (alive) setResult({ view }); });
    return () => { alive = false; };
  }, [view]);

  useEffect(() => {
    const keyword = search.trim();
    if (!keyword) return;
    let alive = true;
    const timer = setTimeout(() => {
      void rpc<Book[]>('reading.statsBooks', { search: keyword })
        .then((books) => { if (alive) setBookSearch({ query: keyword, books }); },
          () => { if (alive) setBookSearch({ query: keyword }); });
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

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <section className="modal reading-statistics" onClick={(e) => e.stopPropagation()}>
        <header className="stats-controls">
          <div className="row stats-heading">
            <h2>阅读统计</h2>
            <button type="button" onClick={onClose}>关闭</button>
          </div>
          <div className="row stats-filters">
            {history.length > 0 && <button type="button" onClick={goBack}>返回上一级</button>}
            {(Object.entries(periods) as Array<[Period, string]>).filter(([key]) => key !== 'all' || view.book)
              .map(([key, name]) => (
                <button type="button" key={key} aria-pressed={view.period === key}
                  onClick={() => setView({ ...view, period: key })}>{name}</button>
              ))}
            {view.period !== 'all' && <>
              <button type="button" onClick={() => setView({ ...view, date: nextPeriod(view.date, view.period, -1) })}>上一期</button>
              <label className="stats-date">
                <span>日期</span>
                <input type="date" value={view.date} min="0001-01-01" max={today}
                  onChange={(e) => { if (e.target.value && e.target.validity.valid) setView({ ...view, date: e.target.value }); }} />
              </label>
              <button type="button" disabled={nextPeriod(view.date, view.period) > today}
                onClick={() => setView({ ...view, date: nextPeriod(view.date, view.period) })}>下一期</button>
              <button type="button" onClick={() => setView({ ...view, date: today })}>回到本期</button>
            </>}
          </div>
          <div className="row stats-filters">
            {view.book ? <>
              <strong>{view.book.title}</strong>
              <button type="button" onClick={() => setView({ ...view, book: undefined, period: view.period === 'all' ? 'month' : view.period })}>
                全部书籍
              </button>
            </> : <span>全部书籍</span>}
            <label className="stats-search">
              <span>筛选书籍</span>
              <input type="search" value={search} placeholder="书名或作者" onChange={(e) => setSearch(e.target.value)} />
            </label>
          </div>
          {!!search.trim() && <div className="stats-search-results">
            {!searchResult && <p role="status">正在查找书籍…</p>}
            {searchResult && !searchResult.books && <p role="alert">书籍查询失败</p>}
            {searchResult?.books?.length === 0 && <p role="status">没有匹配的书籍</p>}
            {searchResult?.books?.map((book) => <button type="button" key={book.id} onClick={() => openDetail({ ...view, book })}>
              {book.title}{book.author ? ` · ${book.author}` : ''}
            </button>)}
          </div>}
        </header>
        {hasError && <p role="alert">读取统计失败 <button type="button" onClick={() => setView({ ...view })}>重试</button></p>}
        {!report && !hasError && <p role="status">正在读取统计…</p>}
        {report && <div aria-live="polite" className="stats-totals">
          {!beforeStart && <>
            <strong>估算阅读时长 {duration(report.durationMs)}</strong>
            {view.period !== 'day' && <span>阅读 {report.readingDays} 天</span>}
          </>}
          {report.since && <small className="muted">统计起始日 {report.since}</small>}
        </div>}
        {report && !report.durationMs && <p>{beforeStart ? '尚未开始统计' : '没有阅读记录'}</p>}
        {report && report.durationMs > 0 && view.period !== 'day' && (
          <div className="stats-chart-scroll">
            <div className="stats-chart" role="group" aria-label="阅读时长趋势"
              style={{ gridTemplateColumns: `repeat(${bins.length}, minmax(1.6rem, 1fr))` }}>
              {bins.map(({ date, durationMs }) => {
                const fullDate = date.length === 7 ? date + '-01' : date;
                const name = `${date} · ${duration(durationMs)}`;
                return <button type="button" key={date} title={name} aria-label={name}
                  disabled={fullDate > today}
                  onClick={() => openDetail({ ...view, date: fullDate, period: date.length === 7 ? 'month' : 'day' })}>
                  <span className="stats-plot" aria-hidden="true">
                    <span style={{ height: `${100 * durationMs / max}%` }} />
                  </span>
                  <span aria-hidden="true">{view.period === 'all' ? date : Number(date.slice(-2))}</span>
                </button>;
              })}
            </div>
          </div>
        )}
        {!!report?.books.length && <table className="stats-books">
          <thead><tr><th scope="col">书籍</th><th scope="col">估算阅读时长</th></tr></thead>
          <tbody>{report.books.map((book) => <tr key={book.id}>
            <th scope="row">
              {view.book ? book.title : <button type="button" onClick={() => openDetail({ ...view, book })}>{book.title}</button>}
              {book.author && <small className="muted">{book.author}</small>}
            </th>
            <td>{duration(book.durationMs)}</td>
          </tr>)}</tbody>
        </table>}
        {report && <p className="muted stats-note">按前台阅读动作估算。连续 {READING_IDLE_MS / 1000} 秒没有阅读动作会暂停计时，长时间停在同一页时可能少计。</p>}
      </section>
    </div>
  );
}
