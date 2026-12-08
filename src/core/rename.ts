// 文件重命名（spec §3.3）。
//
// **这是会改用户磁盘文件的两组功能之一**（另一组是删除重复文件，同一套安全阀）。
// spec 给它配了一整套安全阀，
// 一条都不能省：预览、逐行可取消、冲突标红、超 50 个二次确认、写日志、可撤销。
// 判定和执行分成两步，中间隔着用户点的那一下——`preview` 不碰任何文件。
//
// Windows 的坑在这个功能上格外密，逐条都在下面的常量和注释里写明了出处。

import { lstat, readdir, stat } from 'node:fs/promises';
import { execFile, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { UNDO_BATCHES, CONFIRM_THRESHOLD } from './rename-options.ts';
export { UNDO_BATCHES, CONFIRM_THRESHOLD, PRESETS } from './rename-options.ts';
import { basename, dirname, extname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { FileCache } from './reader.ts';
import { fingerprint } from './scan.ts';

const fileOperations = new WeakMap<DatabaseSync, Promise<unknown>>();

/** 文件处置跨越 await，按连接串行复核和执行。 */
export function withFileMutation<T>(db: DatabaseSync, work: () => Promise<T>): Promise<T> {
  const previous = fileOperations.get(db) ?? Promise.resolve();
  const operation = previous.catch(() => {}).then(work);
  fileOperations.set(db, operation);
  return operation.finally(() => {
    if (fileOperations.get(db) === operation) fileOperations.delete(db);
  });
}

/** Windows 文件名里不允许的字符 */
const ILLEGAL = /[\\/:*?"<>|]/g;

/**
 * Windows 保留设备名。带不带扩展名都不行（`CON.txt` 一样建不出来），
 * 大小写不敏感。
 */
const RESERVED = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  ...Array.from({ length: 9 }, (_, i) => `COM${i + 1}`),
  ...Array.from({ length: 9 }, (_, i) => `LPT${i + 1}`),
]);

/** 传统 MAX_PATH。超了要截断书名部分并提示（spec §3.3） */
const MAX_PATH = 260;

const STATUS_CN: Record<string, string> = {
  ongoing: '连载中',
  finished: '已完结',
  abandoned: '太监',
  unknown: '未知',
};

export interface TemplateVars {
  title: string;
  author: string | null;
  status: string;
  wordcount: number | null;
  index: number;
  ext: string;
}

/** 套模板。缺失的变量替换成空串，不留下 `{author}` 这种字面量 */
export function renderTemplate(template: string, v: TemplateVars): string {
  return template.replace(/\{(\w+)\}/g, (_, key: string) => {
    switch (key) {
      case 'title': return v.title;
      case 'author': return v.author ?? '';
      case 'status': return STATUS_CN[v.status] ?? '';
      case 'wordcount': return v.wordcount === null ? '' : String(v.wordcount);
      case 'index': return String(v.index);
      case 'ext': return v.ext;
      default: return '';
    }
  });
}

export interface SanitizeResult {
  name: string;
  /** 有没有真的改动过。界面上要据此标「含非法字符」 */
  sanitized: boolean;
}

/**
 * 把一个文件名弄合法：
 *   - 非法字符换成占位符
 *   - **去掉整个文件名结尾的空格和点号**——Windows 会自己吃掉它们，
 *     于是「你以为改成了 `书名.`」和「磁盘上实际是 `书名`」对不上，
 *     下一次扫描就会判成又一次改名
 *   - 撞上保留设备名就加个下划线
 *
 * ⚠️ 那条「结尾」规则只对**整个文件名**成立，不是对主干名。
 * `书名...txt` 结尾是 `t`，完全合法，不该动它；一度按主干名去掉尾点，
 * 把它改成了 `书名.txt`——那是在改用户没让改的东西。
 */
export function sanitizeFilename(name: string, placeholder = '_'): SanitizeResult {
  let out = name.replace(ILLEGAL, placeholder).replace(/[ .]+$/, '');
  if (out === '') out = placeholder;

  const ext = extname(out);
  const stem = ext ? out.slice(0, -ext.length) : out;
  if (RESERVED.has(stem.toUpperCase())) out = `${stem}${placeholder}${ext}`;

  return { name: out, sanitized: out !== name };
}

/** 路径太长时截断**书名部分**而不是扩展名，扩展名丢了文件就打不开了 */
export function fitPathLength(dir: string, filename: string): { name: string; truncated: boolean } {
  const full = join(dir, filename);
  if (full.length <= MAX_PATH) return { name: filename, truncated: false };

  const ext = extname(filename);
  const room = MAX_PATH - dir.length - 1 - ext.length;
  if (room <= 0) return { name: filename, truncated: true }; // 目录本身就太深，救不了
  return { name: filename.slice(0, room) + ext, truncated: true };
}

export type RowStatus = 'ok' | 'unchanged' | 'conflict' | 'sanitized' | 'too-long' | 'missing' | 'bad-ext';

export interface RenameRow {
  expectedSize?: number;
  expectedMtimeMs?: number;
  fileId: number;
  bookId: number;
  dir: string;
  oldName: string;
  newName: string;
  status: RowStatus;
  /** 给用户看的一句话，冲突和非法字符都要说清为什么 */
  note?: string;
}

export interface PreviewOptions {
  template: string;
  placeholder?: string;
  /** 目标已存在时怎么办。默认跳过并标红（spec §3.3） */
  onConflict?: 'skip' | 'number';
}

interface BookFileRow {
  file_id: number;
  book_id: number;
  path: string;
  title: string;
  author: string | null;
  serial_status: string;
  word_count: number | null;
  file_status: string;
}

/**
 * 试算重命名结果。**只读磁盘做冲突检查，不改任何文件。**
 * 返回的每一行都带状态，界面按状态标色、逐行可取消勾选。
 */
export async function previewRename(
  db: DatabaseSync,
  bookIds: number[],
  opts: PreviewOptions,
): Promise<RenameRow[]> {
  if (bookIds.length === 0) return [];

  const rows = db
    .prepare(
      `select f.id as file_id, b.id as book_id, f.path, b.title, b.author,
              b.serial_status, f.word_count, f.status as file_status
         from book b join book_file f on f.book_id = b.id and f.is_primary = 1
        where b.id in (${bookIds.map(() => '?').join(',')})
        order by b.title`,
    )
    .all(...bookIds) as unknown as BookFileRow[];

  const out: RenameRow[] = [];
  // 同一批里两本书算出同一个名字，也是冲突——只查磁盘会漏掉这种
  const claimed = new Set<string>();

  for (const [i, r] of rows.entries()) {
    const dir = dirname(r.path);
    const oldName = basename(r.path);
    const ext = extname(oldName);

    const raw = renderTemplate(opts.template, {
      title: r.title,
      author: r.author,
      status: r.serial_status,
      wordcount: r.word_count,
      index: i + 1,
      ext,
    });

    const clean = sanitizeFilename(raw, opts.placeholder);
    const fitted = fitPathLength(dir, clean.name);
    let newName = fitted.name;

    const row: RenameRow = {
      fileId: r.file_id,
      bookId: r.book_id,
      dir,
      oldName,
      newName,
      status: 'ok',
    };
    const snapshot = await stat(r.path).catch(() => null);
    if (snapshot) {
      row.expectedSize = snapshot.size;
      row.expectedMtimeMs = snapshot.mtimeMs;
    }

    if (r.file_status === 'missing') {
      row.status = 'missing';
      row.note = '文件已不在原位置';
    } else if (newName === oldName) {
      row.status = 'unchanged';
    } else if (extname(newName).toLowerCase() !== ext.toLowerCase()) {
      /*
       * ⚠️ **扩展名不能变，更不能没有。**
       *
       * 判据仓库里早就有——`fitPathLength` 顶上那句「**扩展名丢了文件就打不开了**」。
       * 而模板是自由文本（预设之外没人拦），所以 `{title}` 这种不带 `{ext}` 的
       * 模板会把文件改成没有扩展名的名字：
       *
       *   - `book-format.ts` 按扩展名认格式 → 变成「只编目」那一类，
       *     正文那整套（章节、搜索、朗读、划线）当场失效；
       *   - `scan.ts` 的 `isBookFile` 判否 → **下一次扫描压根不收它**，
       *     那条记录直接被判成「文件不见了」，而扫描再也认不回来。
       *
       * 改扩展名（比如 .txt 改成 .pdf）也一样的后果：格式是扩展名说了算的，
       * 而改名这个动作不负责转换格式——扫过去会把章节表删掉。
       *
       * 所以：**扩展名必须原样留着**，变了就在预览里标出来、不让勾。
       */
      row.status = 'bad-ext';
      row.note = ext
        ? `扩展名不能改（原来 ${ext}）——书斋按扩展名认格式，改了它就认不出这本书了`
        : '改名后不能把扩展名去掉——书斋按扩展名认格式，去掉它就再也扫不回来了';
    } else {
      const from = join(dir, oldName);
      const to = join(dir, newName);
      const key = to.toLowerCase(); // 同批次保守地拦截大小写冲突
      let taken = claimed.has(key);

      if (!taken) {
        taken = await destinationOccupied(from, to);
      }

      if (taken) {
        if (opts.onConflict === 'number') {
          const stem = newName.slice(0, newName.length - ext.length);
          let n = 2;
          let candidate = `${stem}(${n})${ext}`;
          while (
            claimed.has(join(dir, candidate).toLowerCase()) ||
            (await stat(join(dir, candidate)).then(() => true, () => false))
          ) {
            candidate = `${stem}(${++n})${ext}`;
          }
          newName = candidate;
          row.newName = candidate;
          row.note = `目标已存在，自动加序号 (${n})`;
        } else {
          row.status = 'conflict';
          row.note = '目标文件名已存在';
        }
      }

      if (row.status === 'ok') {
        if (fitted.truncated) {
          row.status = 'too-long';
          row.note = `完整路径超过 ${MAX_PATH} 字符，书名已截断`;
        } else if (clean.sanitized) {
          row.status = 'sanitized';
          row.note = '含非法字符或结尾空格/点号，已替换';
        }
        claimed.add(join(dir, row.newName).toLowerCase());
      }
    }

    out.push(row);
  }

  return out;
}

export interface RenameReport {
  batchId: string;
  ok: number;
  failed: Array<{ oldName: string; error: string }>;
}

/**
 * 执行重命名。**逐个执行，一个失败不影响其它**（spec §3.3 的「原子性」那一条
 * 指的就是这个，不是全体回滚——半路回滚需要再改一次文件名，风险更大）。
 *
 * 每成功一个立刻做两件事：更新 `book_file.path`、写一条 `rename_log`。
 * 不等整批结束——中途崩了的话，已改的那些必须在库里对得上。
 */
const caseOnly = (from: string, to: string): boolean => from.toLowerCase() === to.toLowerCase();

async function entryAt(path: string) {
  try {
    return await lstat(path, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function sameFile(first: Awaited<ReturnType<typeof entryAt>>, second: Awaited<ReturnType<typeof entryAt>>): boolean {
  return Boolean(first && second && first.ino !== 0n && first.dev === second.dev && first.ino === second.ino);
}

async function destinationOccupied(from: string, to: string): Promise<boolean> {
  const destination = await entryAt(to);
  if (!destination) return false;
  if (!caseOnly(from, to)) return true;
  const source = await entryAt(from);
  if (!sameFile(source, destination)) return true;
  // 不区分大小写的卷会用两个拼法解析出同一目录项。两个硬链接也有相同 inode，
  // 所以还要确认目录没有单独存着目标名字。
  return (await readdir(dirname(to))).includes(basename(to));
}

/** 文件移动只完成了一部分，需要保留对应日志供恢复。 */
class PendingFileMove extends Error {}

function powershellPath(): string {
  if (process.platform !== 'win32' || !process.env.SystemRoot) throw new Error('当前平台不支持此安全文件操作');
  return join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

function powershellArgs(script: string): string[] {
  const command = Buffer.from("$ErrorActionPreference = 'Stop'; " + script, 'utf16le').toString('base64');
  return ['-NoProfile', '-NonInteractive', '-EncodedCommand', command];
}

function startMoveWorker() {
  // 文件名以 UTF-8 JSON 数据传入，每次只提交一项。停止接收请求后进程随管道关闭退出。
  const child = spawn(powershellPath(), powershellArgs(`
    [Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
    [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
    while ($null -ne ($line = [Console]::ReadLine())) {
      try {
        $request = ConvertFrom-Json -InputObject $line
        [IO.File]::Move($request.from, $request.to)
        [Console]::WriteLine('OK')
      } catch {
        [Console]::WriteLine('ERROR ' + ($_.Exception.Message -replace '[\r\n]+', ' '))
      }
    }
  `), { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  const responses = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
  let error: Error | undefined;
  let stopped = false;
  const exited = new Promise<void>((resolve) => child.once('close', () => { stopped = true; resolve(); }));
  child.on('error', (e) => { error = e; });
  child.stdin.on('error', (e) => { error = e; });
  return {
    get stopped() { return stopped; },
    async move(from: string, to: string) {
      child.stdin.write(JSON.stringify({ from, to }) + '\n');
      const reply = await responses.next();
      if (reply.done) {
        await exited;
        throw error ?? new Error('文件移动进程在返回结果前退出');
      }
      if (reply.value !== 'OK') throw new Error(reply.value.replace(/^ERROR /, ''));
    },
    async close() {
      child.stdin.end();
      await exited;
    },
  };
}

export class WindowsFileMover {
  private worker?: ReturnType<typeof startMoveWorker>;

  async move(from: string, to: string): Promise<void> {
    if (!this.worker || this.worker.stopped) this.worker = startMoveWorker();
    await this.worker.move(from, to);
  }

  async close(): Promise<void> {
    await this.worker?.close();
  }
}

function withMoveBatch<T>(db: DatabaseSync, work: (mover: WindowsFileMover) => Promise<T>): Promise<T> {
  return withFileMutation(db, async () => {
    const mover = new WindowsFileMover();
    try {
      return await work(mover);
    } finally {
      await mover.close();
    }
  });
}

async function windowsFileOperation(script: string, from: string, to: string): Promise<void> {
  await promisify(execFile)(powershellPath(), powershellArgs(script), {
    windowsHide: true,
    env: { ...process.env, SHUZHAI_MOVE_FROM: from, SHUZHAI_MOVE_TO: to },
  });
}

// 在 Windows 上，同卷 File.Move 由系统一次完成，目标存在时会失败。
async function moveToVacantName(mover: WindowsFileMover, from: string, to: string): Promise<void> {
  if (dirname(from) !== dirname(to)) throw new Error('安全改名只允许在同一目录内执行');
  const source = await entryAt(from);
  try {
    await mover.move(from, to);
  } catch (error) {
    let destination, current;
    try { [destination, current] = await Promise.all([entryAt(to), entryAt(from)]); }
    catch { throw new PendingFileMove(`无法核对改名结果，已保留撤销记录：${to}`); }
    if (sameFile(source, destination) && !sameFile(source, current)) {
      throw new PendingFileMove(`改名已移动文件，但未收到完成结果；请从撤销记录恢复 ${to}`);
    }
    if (destination) throw new Error(`目标已经有一个 ${basename(to)} 了——不覆盖，这一个跳过了`);
    throw error;
  }
}

// 只恢复旧版本的硬链接中断。核对和移除使用同一组句柄，避免按路径删除后来换入的文件。
const removeLegacyAlias = `
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class LegacyRename {
  [StructLayout(LayoutKind.Sequential)]
  struct FileInfo {
    public uint Attributes, CreatedLow, CreatedHigh, AccessedLow, AccessedHigh,
      WrittenLow, WrittenHigh, Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
  }
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern SafeFileHandle CreateFile(string path, uint access, uint share, IntPtr security,
    uint mode, uint flags, IntPtr template);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetFileInformationByHandle(SafeFileHandle file, out FileInfo info);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetFileInformationByHandle(SafeFileHandle file, int kind, ref int value, int size);
  public static void Remove(string alias, string keeper) {
    const uint ReadAttributes = 0x80, Delete = 0x10000, OpenReparsePoint = 0x200000;
    const uint ShareReadWrite = 3, ShareDelete = 4, OpenExisting = 3;
    using (var drop = CreateFile(alias, Delete | ReadAttributes, ShareReadWrite, IntPtr.Zero, OpenExisting, OpenReparsePoint, IntPtr.Zero))
    using (var keep = CreateFile(keeper, ReadAttributes, ShareReadWrite | ShareDelete, IntPtr.Zero, OpenExisting, OpenReparsePoint, IntPtr.Zero)) {
      FileInfo a, b;
      if (drop.IsInvalid || keep.IsInvalid || !GetFileInformationByHandle(drop, out a) || !GetFileInformationByHandle(keep, out b))
        throw new Win32Exception(Marshal.GetLastWin32Error());
      if ((a.Attributes & 0x410) != 0 || (b.Attributes & 0x410) != 0 || a.Links < 2
        || (a.IndexHigh == 0 && a.IndexLow == 0)
        || a.Volume != b.Volume || a.IndexHigh != b.IndexHigh || a.IndexLow != b.IndexLow)
        throw new InvalidOperationException("The paths are no longer hard links to one file.");
      int delete = 1;
      if (!SetFileInformationByHandle(drop, 4, ref delete, sizeof(int)))
        throw new Win32Exception(Marshal.GetLastWin32Error());
    }
  }
}
'@
[LegacyRename]::Remove($env:SHUZHAI_MOVE_FROM, $env:SHUZHAI_MOVE_TO)
`;

/**
 * 把文件挪到新名字上。**改名和撤销都从这儿走**——两边要的是同一件事，
 * 而下面那两条判据抄成两份必然分叉（本仓库栽过好几次）。
 *
 * **目标已经被别的文件占着就不动。** `fs.rename` 在 Windows 上是静默覆盖的
 * （当场量过：a.txt 改成已存在的 b.txt，不报错、不进回收站，b.txt 原来的内容没了）。
 * 而被毁的那个**根本不在这一批里**：`rename_log` 里没有它，撤销把文件名改回去
 * 也换不回内容。删除那条路为了同一件事一律走 `shell.trashItem`
 * （见 `deletion.ts` 顶部：删错了还能拖回来，那才是让破例可控的根本原因），
 * 覆盖比它更狠。
 *
 * `previewRename` 早就标了 `conflict`、界面也把那些行的勾选框禁掉了——但那是**界面**。
 * rpc 对外开放（AGENTS.md §13），调用方自己算出来的 rows 走不到那道预览；
 * 而且预览和执行之间隔着一次用户点击，那期间目标位置可能刚被占上
 * （扫描、别的程序、上一批改名）。**撤销那头更要查**：把文件放回原路径时，
 * 原路径已经被重新占用是很平常的事。
 */
async function moveFile(mover: WindowsFileMover, from: string, to: string, operationId?: string): Promise<void> {
  // 只改大小写时通过临时名绕过不区分大小写的文件系统的同名判断。
  if (caseOnly(from, to)) {
    if (await destinationOccupied(from, to)) {
      throw new Error(`目标已经有一个 ${basename(to)} 了——不覆盖，这一个跳过了`);
    }
    const tmp = `${to}.renaming-${operationId ?? Date.now()}`;
    await moveToVacantName(mover, from, tmp);
    try {
      await moveToVacantName(mover, tmp, to);
    } catch (error) {
      if (error instanceof PendingFileMove) throw error;
      try {
        await moveToVacantName(mover, tmp, from);
      }
      catch (recoveryError) {
        throw new PendingFileMove(`改名未完成，原文件保留在 ${tmp}；恢复到 ${from} 失败：${String(recoveryError)}`);
      }
      throw error;
    }
  } else {
    await moveToVacantName(mover, from, to);
  }
}

export async function applyRename(
  db: DatabaseSync,
  cache: FileCache | null,
  rows: RenameRow[],
  batchId: string,
): Promise<RenameReport> {
  return withMoveBatch(db, (mover) => applyRenameRows(db, cache, rows, batchId, mover));
}

async function applyRenameRows(db: DatabaseSync, cache: FileCache | null, rows: RenameRow[], batchId: string, mover: WindowsFileMover): Promise<RenameReport> {
  const report: RenameReport = { batchId, ok: 0, failed: [] };

  for (const row of rows) {
    const from = join(row.dir, row.oldName);
    const to = join(row.dir, row.newName);
    if (from === to) continue;

    try {
      const registered = db.prepare('select path from book_file where id = ?').get(row.fileId) as { path: string } | undefined;
      if (!registered || registered.path !== from || basename(row.oldName) !== row.oldName || basename(row.newName) !== row.newName || /[\\/:*?"<>|]/.test(row.newName)) {
        throw new Error('预览与当前文件不一致，请重新预览');
      }
      /*
       * ⚠️ **扩展名不许变。** 预览已经标了（`bad-ext`），但预览是**界面**——
       * rpc 对外开放（§13），调用方自己算出来的 rows 走不到那道预览。
       * 而这一条的下场不是「改得不理想」，是**这本书再也读不了了**：
       * 没有扩展名 → 扫不回来、格式也认不出（判据写在 `previewRename` 那段）。
       */
      if (extname(row.newName).toLowerCase() !== extname(row.oldName).toLowerCase()) {
        report.failed.push({
          oldName: row.oldName,
          error: '扩展名不能改——书斋按扩展名认格式，改了它就再也认不出这本书了',
        });
        continue;
      }
      // 阅读器可能正开着这本书。Windows 上不先放开句柄，rename 会直接失败
      await cache?.release(from);
      const snapshot = await stat(from);
      if ((row.expectedSize !== undefined && row.expectedSize !== snapshot.size)
        || (row.expectedMtimeMs !== undefined && row.expectedMtimeMs !== snapshot.mtimeMs)) throw new Error('文件在预览后已变化，请重新预览');
      // 先留下可撤销记录，进程在磁盘动作后中断也能从原路径和目标路径核对。
      const log = db.prepare(
        'insert into rename_log(batch_id, file_id, old_path, new_path) values(?,?,?,?)',
      ).run(batchId, row.fileId, from, to);
      let moved = false;
      try {
        await moveFile(mover, from, to, String(log.lastInsertRowid));
        moved = true;
        db.prepare('update book_file set path = ? where id = ?').run(to, row.fileId);
      } catch (error) {
        if (moved) await moveFile(mover, to, from);
        if (!(error instanceof PendingFileMove)) db.prepare('delete from rename_log where id=?').run(log.lastInsertRowid);
        throw error;
      }
      report.ok++;
    } catch (e) {
      report.failed.push({
        oldName: row.oldName,
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }

  await pruneLog(db);
  return report;
}

/** 普通撤销只留最近 UNDO_BATCHES 批；尚有中转文件或两条硬链接的记录保留。 */
async function pruneLog(db: DatabaseSync): Promise<void> {
  const old = db.prepare(
    `select id,old_path,new_path,
       (undone = 0 and exists(select 1 from book_file f where f.id = file_id and f.path = old_path)) as awaiting_update
       from rename_log where batch_id not in (
       select batch_id from rename_log group by batch_id
        order by max(id) desc limit ?
     )`,
  ).all(UNDO_BATCHES) as Array<{id:number;old_path:string;new_path:string;awaiting_update:number}>;
  for (const entry of old) {
    const pending = [`${entry.new_path}.renaming-${entry.id}`, `${entry.old_path}.renaming-undo-${entry.id}`];
    if ((await Promise.all(pending.map(path=>stat(path).then(()=>true,()=>false)))).some(Boolean)) continue;
    const [source, destination] = await Promise.all([
      entryAt(entry.old_path).catch(() => undefined),
      entryAt(entry.new_path).catch(() => undefined),
    ]);
    if (entry.awaiting_update && !source && destination) continue;
    if (sameFile(source, destination)) {
      if (!caseOnly(entry.old_path, entry.new_path)) continue;
      const names = await readdir(dirname(entry.old_path)).catch(() => undefined);
      if (!names || (names.includes(basename(entry.old_path)) && names.includes(basename(entry.new_path)))) continue;
    }
    db.prepare('delete from rename_log where id=?').run(entry.id);
  }
}

export interface BatchInfo {
  batchId: string;
  count: number;
  renamedAt: string;
}

/** 可撤销的批次，最近的在前 */
export function undoableBatches(db: DatabaseSync): BatchInfo[] {
  return db
    .prepare(
      `select batch_id as batchId, count(*) as count, max(renamed_at) as renamedAt
         from rename_log where undone = 0
        group by batch_id order by max(id) desc limit ?`,
    )
    .all(UNDO_BATCHES) as unknown as BatchInfo[];
}

/**
 * 撤销一批重命名：按日志**逆序**把文件名改回去。
 * 逆序很重要——正序撤销时，前面那个改回去的名字可能正是后面那个当前占着的名字。
 */
export async function undoBatch(
  db: DatabaseSync,
  cache: FileCache | null,
  batchId: string,
): Promise<RenameReport> {
  return withMoveBatch(db, (mover) => undoBatchRows(db, cache, batchId, mover));
}

async function undoBatchRows(db: DatabaseSync, cache: FileCache | null, batchId: string, mover: WindowsFileMover): Promise<RenameReport> {
  const entries = db
    .prepare('select id, file_id, old_path, new_path, undo_fingerprint from rename_log where batch_id = ? and undone = 0 order by id desc')
    .all(batchId) as Array<{ id: number; file_id: number; old_path: string; new_path: string; undo_fingerprint: string | null }>;

  const report: RenameReport = { batchId, ok: 0, failed: [] };

  const readFileRecord = db.prepare('select path, content_hash from book_file where id = ?');
  const recordUndoFingerprint = db.prepare('update rename_log set undo_fingerprint = ? where id = ?');
  for (const e of entries) {
    try {
      const current = readFileRecord.get(e.file_id) as { path: string; content_hash: string | null } | undefined;
      if (!current || (current.path !== e.new_path && current.path !== e.old_path)) {
        throw new Error('书库中的文件位置已变化，请先撤回后续改名。');
      }
      const temporary = [`${e.new_path}.renaming-${e.id}`, `${e.old_path}.renaming-undo-${e.id}`];
      for (const path of temporary) {
        const pending = await entryAt(path);
        if (pending && sameFile(pending, await entryAt(e.old_path))) {
          await windowsFileOperation(removeLegacyAlias, path, e.old_path);
        } else if (pending) {
          await moveFile(mover, path, e.old_path);
        }
      }
      // 在不区分大小写的卷上，查两个拼法都会命中。恢复时按实际目录项判断改名到了哪一步。
      const names = caseOnly(e.old_path, e.new_path) ? await readdir(dirname(e.old_path)) : null;
      const oldExists = names ? names.includes(basename(e.old_path)) : Boolean(await entryAt(e.old_path));
      const newExists = names ? names.includes(basename(e.new_path)) : Boolean(await entryAt(e.new_path));
      if (oldExists && newExists && sameFile(await entryAt(e.old_path), await entryAt(e.new_path))) {
        await cache?.release(e.new_path);
        await windowsFileOperation(removeLegacyAlias, e.new_path, e.old_path);
      } else if (!oldExists || newExists) {
        await cache?.release(e.new_path);
        if (!oldExists && newExists) {
          const source = await entryAt(e.new_path);
          if (!source?.isFile()) throw new Error('找不到可撤回的原文件。');
          recordUndoFingerprint.run(await fingerprint(e.new_path, Number(source.size)), e.id);
        }
        await moveFile(mover, e.new_path, e.old_path, `undo-${e.id}`);
      } else if (current.path !== e.old_path) {
        // 上次撤销可能已移动成功。旧路径上出现的也可能是另一个文件。
        const old = await entryAt(e.old_path);
        const expected = e.undo_fingerprint ?? current.content_hash;
        if (!old?.isFile() || !expected || await fingerprint(e.old_path, Number(old.size)) !== expected) {
          throw new Error('原路径的文件与书库记录不符，无法安全撤销。');
        }
      }
      db.prepare('update book_file set path = ? where id = ?').run(e.old_path, e.file_id);
      db.prepare('update rename_log set undone = 1 where id = ?').run(e.id);
      report.ok++;
    } catch (err) {
      report.failed.push({
        oldName: basename(e.new_path),
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return report;
}
