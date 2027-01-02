import { randomBytes } from "node:crypto";
import { link, unlink, writeFile } from "node:fs/promises";

/**
 * 将文件内容写入同目录临时文件，再通过硬链接原子发布到目标路径。
 *
 * - 目标文件只会在完整内容写完后出现，其他进程不会读到半成品；
 * - 目标已存在时 link 返回 EEXIST，调用方自行读取现有文件；
 * - 临时文件无论成功失败都会清理。
 */
export async function publishFileExclusive(
  filePath: string,
  data: string,
  mode = 0o600
): Promise<boolean> {
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(tmpPath, data, { encoding: "utf8", mode });
    try {
      await link(tmpPath, filePath);
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw err;
    }
  } finally {
    await unlink(tmpPath).catch(() => undefined);
  }
}
