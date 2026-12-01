import { BundleReader } from './BundleReader.js';
import type { Index } from './Index.js';
import type { BundleRecord } from './records/BundleRecord.js';
import type { FileRecord } from './records/FileRecord.js';

/**
 * 默认只搜这些扩展名。
 *
 * 选型的依据是「实际会去查什么」而不是「哪些是文本」：
 *
 * - `ao` / `act` / `ot`：对象定义与动作集，资源引用（谁挂了什么特效、用了哪个动画）
 *   全在这里，是绝大多数调研的目标。
 * - `epk`：效果包，定义粒子与拖尾挂载点。
 * - `amd`：动画元数据。
 * - `txt` / `json` / `csv`：配置类文本。
 *
 * **不含** `mat` / `pet` / `trl` / `fxgraph`：它们是纯数据格式，只描述材质参数、
 * 粒子参数与渲染图，不引用其它资源，查引用关系时用不上。它们体积却很大
 * （`mat` 1.6GB、`pet` 与 `fxgraph` 各 0.5GB），放进默认集合会让每次搜索都
 * 多解压 2GB、多花 4 秒。需要时用 `extensions` 显式指定。
 *
 * 同样不含 `smd`（二进制网格，可打印字符仅 43%）与 `dat` / `datc64`（二进制数据表，
 * 仅 8%）——放进来只会让匹配结果变成噪声。
 */
export const DEFAULT_TEXT_EXTENSIONS: readonly string[] = [
  'ao', 'act', 'ot', 'epk', 'amd',
  'txt', 'json', 'csv',
];

export interface SearchOptions {
  /**
   * 只搜这些扩展名（不含点，大小写不敏感）。传入后覆盖默认白名单。
   */
  extensions?: readonly string[];

  /**
   * 只搜路径以这些前缀开头的文件，大小写不敏感。可用来把范围收窄到某个目录，
   * 显著减少要读的 bundle。
   */
  pathPrefixes?: readonly string[];

  /**
   * 关键字是否按 UTF-16LE 编码后做字节级匹配。默认 `true`。
   *
   * 客户端资源是 UTF-16LE 文本，字节匹配不需要先解码整个文件，快得多。
   * 置为 `false` 时按 UTF-8 匹配，适用于 `.json` / `.txt` 这类可能存 UTF-8 的文件。
   */
  utf16?: boolean;

  /** 大小写不敏感。会先解码成字符串再比较，明显慢于字节匹配。 */
  ignoreCase?: boolean;

  /** 命中项的上下文各取多少字符，默认 200。设为 0 表示不需要上下文。 */
  contextChars?: number;
}

export interface SearchHit {
  /** 文件路径 */
  path: string;
  /** 命中位置在文件内的字节偏移 */
  offset: number;
  /** 命中位置前后的文本；`contextChars` 为 0 时为 null */
  context: string | null;
}

export interface SearchResult {
  /** 命中项，按路径排序 */
  hits: SearchHit[];
  /** 实际搜索过的文件数 */
  scanned: number;
  /** 涉及到的 bundle 数 */
  bundles: number;
  /** 耗时（毫秒） */
  elapsedMs: number;
}

/**
 * 取命中位置附近的文本。
 *
 * 三个边界都要卡住，否则输出会串到相邻文件或变成乱码：
 * - **文件边界**：bundle 内文件首尾相接，不裁剪会把前后两个文件的内容一起解出来。
 * - **2 字节对齐**：UTF-16LE 码元两字节一组，从奇数偏移解码会整体错位。对齐基准
 *   必须是**文件起点**而不是 bundle 起点——文件自身可能落在 bundle 的奇数偏移上，
 *   按绝对偏移对齐反而会把整个文件错开一个字节。
 * - **行边界**：起点落在行中间时首行是半截，丢掉；终点同理。
 */
function extractContext(
  content: Buffer,
  fileOffset: number,
  fileSize: number,
  matchOffset: number,
  chars: number,
  utf16: boolean,
): string {
  const width = utf16 ? 2 : 1;
  const hitAt = fileOffset + matchOffset;
  const fileEnd = fileOffset + fileSize;

  // 相对文件起点的偏移才参与对齐
  const rawStart = Math.max(fileOffset, hitAt - chars * width);
  const relative = rawStart - fileOffset;
  const start = utf16 ? fileOffset + relative - (relative % 2) : rawStart;
  const end = Math.min(fileEnd, hitAt + chars * width);

  const text = content.subarray(start, end).toString(utf16 ? 'utf16le' : 'utf8').replace(/^\uFEFF/, '');
  const firstBreak = text.indexOf('\n');
  const head = start > fileOffset && firstBreak >= 0 ? text.slice(firstBreak + 1) : text;
  const lastBreak = head.lastIndexOf('\n');
  return end < fileEnd && lastBreak >= 0 ? head.slice(0, lastBreak) : head;
}

/**
 * 在索引覆盖的全部文件里按关键字做全文搜索。
 *
 * 用途是在写补丁前确认某个资源是否存在、被谁引用。实现上的关键取舍：
 *
 * - **枚举走 `index.Files`，不走 `ITreeNode.RecurseTree`。** 后者要递归整棵树
 *   （125 万节点，约 1.4 秒），前者直接遍历文件表（约 18 毫秒）。
 * - **按 bundle 分组读**，每个 bundle 只实例化一次 `Bundle`，详见 {@link BundleReader}。
 * - **在 Buffer 上匹配**，不先 `toString`。命中项才解码取上下文。
 *
 * 不做跨进程缓存：单次调用的固定成本只有 `Index` 构造（约 3 秒），
 * 磁盘缓存带来的失效判断与清理问题不值得。
 */
export function searchIndex(index: Index, keyword: string, options: SearchOptions = {}): SearchResult {
  const started = Date.now();
  const {
    extensions,
    pathPrefixes,
    utf16 = true,
    ignoreCase = false,
    contextChars = 200,
  } = options;

  const allowedExt = extensions ? new Set(extensions.map(e => e.toLowerCase())) : null;
  const prefixes = pathPrefixes?.map(p => p.toLowerCase());
  const needle = Buffer.from(keyword, utf16 ? 'utf16le' : 'utf8');
  const loweredNeedle = ignoreCase ? keyword.toLowerCase() : null;
  const unit = utf16 ? 2 : 1;

  const findIn = (slice: Buffer): number => {
    if (loweredNeedle === null) return slice.indexOf(needle);
    const text = slice.toString(utf16 ? 'utf16le' : 'utf8').toLowerCase();
    const at = text.indexOf(loweredNeedle);
    return at < 0 ? -1 : at * unit;
  };

  // 1. 枚举并预筛：只保留路径命中的文件，按 bundle 分组
  const groups = new Map<BundleRecord, FileRecord[]>();
  for (const record of index.Files.values()) {
    const filePath = record.Path;
    if (!filePath) continue;

    const lower = filePath.toLowerCase();
    const dot = lower.lastIndexOf('.');
    const ext = dot < 0 ? '' : lower.slice(dot + 1);
    if (allowedExt) {
      if (!allowedExt.has(ext)) continue;
    } else if (!DEFAULT_TEXT_EXTENSIONS.includes(ext)) {
      continue;
    }
    if (prefixes && prefixes.length > 0 && !prefixes.some(pre => lower.startsWith(pre))) continue;

    let list = groups.get(record.BundleRecord);
    if (!list) groups.set(record.BundleRecord, (list = []));
    list.push(record);
  }

  // 2. 逐 bundle 按需解压并匹配。
  //
  //    不用整包 Read()：一个 bundle 里往往只有少部分文件需要检查，整包解压会
  //    多解出 2–3 倍数据（实测默认白名单下 3748MB → 1307MB）。
  //
  //    也不用逐文件 ReadSliceWithoutCache：那会把同一个分块重复解压几十次
  //    （实测 140 秒 vs 5.7 秒）。`ReadRanges` 一次解压所有需要的分块，两边的好处都占。
  const reader = new BundleReader(index);
  const hits: SearchHit[] = [];
  let scanned = 0;

  try {
    for (const [, records] of groups) {
      const contents = reader.readFiles(records);
      scanned += records.length;

      for (const record of records) {
        const slice = contents.get(record.Path!)!;
        const at = findIn(slice);
        if (at < 0) continue;

        hits.push({
          path: record.Path!,
          offset: at,
          context: contextChars > 0
            ? extractContext(slice, 0, slice.length, at, contextChars, utf16)
            : null,
        });
      }
    }
  } finally {
    reader.dispose();
  }

  hits.sort((a, b) => a.path.localeCompare(b.path));

  return { hits, scanned, bundles: groups.size, elapsedMs: Date.now() - started };
}
