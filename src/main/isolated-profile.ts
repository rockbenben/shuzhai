import { accessSync, constants, lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, join, parse, relative, resolve, sep } from 'node:path';

export const ISOLATED_PROFILE_SWITCH = 'shuzhai-test-profile';

function pathOnDisk(path: string): string {
  try {
    return realpathSync.native(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return resolve(path);
  }
}

function inside(root: string, path: string): boolean {
  const rest = relative(root, path);
  return !isAbsolute(rest) && rest !== '..' && !rest.startsWith('..' + sep);
}

/** 可从 Electron 和启动脚本调用。遇到无效档案时，此处只读并抛错。 */
export function requireIsolatedProfile(path: string | undefined, appData: string): string {
  if (!path) throw new Error(`缺少隔离档案路径（--${ISOLATED_PROFILE_SWITCH}）`);
  if (path !== path.trim() || !isAbsolute(path) ||
      (process.platform === 'win32' && parse(path).root.length < 3)) {
    throw new Error('隔离档案路径必须是完整的绝对路径，首尾不能有空格');
  }
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info?.isDirectory()) throw new Error('隔离档案必须是已存在的普通目录');
  const profile = realpathSync.native(path);
  for (const name of ['shuzhai', 'novel-manager']) {
    const live = pathOnDisk(join(pathOnDisk(appData), name));
    if (inside(live, profile) || inside(profile, live)) throw new Error('隔离档案不能指向真实书库目录或与其嵌套');
  }
  accessSync(profile, constants.R_OK | constants.W_OK | constants.X_OK);
  for (const name of ['library.db', 'library.db-wal', 'library.db-shm', 'library.db-journal']) {
    const file = lstatSync(join(profile, name), { throwIfNoEntry: false });
    if (file && (!file.isFile() || file.nlink !== 1)) {
      throw new Error(`隔离档案里的 ${name} 必须是普通文件，不能是软链接或硬链接`);
    }
  }
  return profile;
}
