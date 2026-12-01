import type { Bundle } from './Bundle.js';
import type { Index } from './Index.js';
import type { BundleRecord } from './records/BundleRecord.js';
import type { FileRecord } from './records/FileRecord.js';

/**
 * 一个 bundle 内要读的文件数达到这个值时，整包解压一次再切片；
 * 低于这个值则只解压各自命中的 chunk。
 *
 * 整包解压要分配 `uncompressedSize` 大小的内存（大 bundle 可达数百 MB），
 * 但只解压一次；逐文件解压省内存，但同一个 chunk 会被重复解压。文件越集中，
 * 整包越划算。
 */
const WHOLE_BUNDLE_THRESHOLD = 4;

/**
 * 复用 `Bundle` 实例的批量读取器。
 *
 * ## 为什么需要它
 *
 * `FileRecord.Read()` 每次都会通过 bundleFactory 新建一个 `Bundle`，而磁盘实现
 * （`DriveBundleFactory`）的构造函数会 `fs.readFileSync` 整个 bundle 文件
 * ——常见 16MB，大的 400MB 以上。于是连续读同一 bundle 里的 N 个文件，就会把
 * 同一个文件完整读 N 遍。
 *
 * 实测扫 9 万个 `.ao` 时这是唯一的瓶颈：逐文件读只有 20 文件/秒，全量要 80 分钟；
 * 改成每个 bundle 只实例化一次后，同样的扫描是 3 秒。
 *
 * ## 用法
 *
 * ```ts
 * const reader = new BundleReader(index);
 * try {
 *   const contents = reader.readMany(paths.map(p => index.TryGetFile(p)!).filter(Boolean));
 *   // ...
 * } finally {
 *   reader.dispose();
 * }
 * ```
 *
 * `dispose()` 必须调用：它释放每个 Bundle 缓存的内容，否则大 bundle 会一直占着内存。
 * 实例不支持 `dispose()` 之后继续使用。
 */
export class BundleReader {
  private readonly index: Index;
  private readonly bundles = new Map<string, Bundle>();
  private disposed = false;

  constructor(index: Index) {
    this.index = index;
  }

  /**
   * 取（并缓存）bundle 实例。key 用 `BundleRecord.Path` 而不是记录对象本身：
   * 同一个 bundle 的多个文件共享同一个 BundleRecord 实例，但 Path 更便于调试。
   */
  private getBundle(record: BundleRecord): Bundle {
    if (this.disposed) throw new Error('BundleReader 已 dispose');
    const key = record.Path;
    let bundle = this.bundles.get(key);
    if (!bundle) {
      bundle = this.index.bundleFactory.GetBundle(record);
      this.bundles.set(key, bundle);
    }
    return bundle;
  }

  /**
   * 读单个文件。只解压该文件覆盖的 chunk，不会把整个 bundle 读进内存。
   */
  read(record: FileRecord): Buffer {
    if (record.Size === 0) return Buffer.alloc(0);
    return this.getBundle(record.BundleRecord).ReadSliceWithoutCache(record.Offset, record.Size);
  }

  /**
   * 取整个 bundle 的内容（缓存在 Bundle 内部，重复调用不重复解压）。
   *
   * 返回的 Buffer 是**共享视图**，不要就地修改。需要扫描同一 bundle 内多个文件时，
   * 拿到它再自己 `subarray(record.Offset, record.Offset + record.Size)` 比逐个
   * `read()` 快得多——后者会为每个文件重复解压同一个 chunk。
   *
   * 大 bundle 可达数百 MB，注意 `dispose()` 及时释放。
   */
  bundleContent(record: BundleRecord): Buffer {
    return this.getBundle(record).Read();
  }

  /**
   * 批量读。按 bundle 分组，每个 bundle 只实例化一次。
   *
   * 返回的 Buffer 是 bundle 内容的**视图**（`subarray`，零拷贝），不是副本。
   * 需要长期持有或就地修改时请自行 `Buffer.from(...)` 复制。视图本身在
   * `dispose()` 之后依然有效——`Bundle.Dispose()` 只是丢弃自己的缓存引用，
   * 已经切出来的 Buffer 仍持有底层内存。
   *
   * `Path` 为 null 的记录（`parsePaths: false` 时）会被跳过。
   */
  readMany(records: Iterable<FileRecord>): Map<string, Buffer> {
    if (this.disposed) throw new Error('BundleReader 已 dispose');

    // 先按 bundle 归并：同一 bundle 的文件共用一次读取
    const groups = new Map<BundleRecord, FileRecord[]>();
    for (const record of records) {
      if (!record.Path) continue;
      let list = groups.get(record.BundleRecord);
      if (!list) groups.set(record.BundleRecord, (list = []));
      list.push(record);
    }

    const result = new Map<string, Buffer>();

    for (const [bundleRecord, list] of groups) {
      if (list.length >= WHOLE_BUNDLE_THRESHOLD) {
        // 文件集中：整包解压一次，后续全是切片
        const content = this.bundleContent(bundleRecord);
        for (const record of list) {
          result.set(record.Path!, content.subarray(record.Offset, record.Offset + record.Size));
        }
      } else {
        // 文件稀疏：只解压各自命中的 chunk，避免为一个 400MB 的 bundle 分配整块内存
        for (const record of list) {
          result.set(record.Path!, this.read(record));
        }
      }
    }

    return result;
  }

  /**
   * 按需读取：只解压这些文件覆盖的分块，不分配整个 bundle。
   *
   * 这是搜索场景的最优路径——一个 bundle 里往往只有少部分文件需要检查，
   * 整包解压会多解出 2–3 倍的数据。同一分块被多个文件命中时只解压一次。
   *
   * 返回的 Buffer 各自独立（跨分块时是拼接出的新缓冲区），可以自由持有。
   */
  readFiles(records: readonly FileRecord[]): Map<string, Buffer> {
    if (this.disposed) throw new Error('BundleReader 已 dispose');

    const groups = new Map<BundleRecord, FileRecord[]>();
    for (const record of records) {
      if (!record.Path) continue;
      let list = groups.get(record.BundleRecord);
      if (!list) groups.set(record.BundleRecord, (list = []));
      list.push(record);
    }

    const result = new Map<string, Buffer>();
    for (const [bundleRecord, list] of groups) {
      const bundle = this.getBundle(bundleRecord);
      const buffers = bundle.ReadRanges(list.map(r => ({ offset: r.Offset, length: r.Size })));
      list.forEach((record, i) => result.set(record.Path!, buffers[i]));
    }
    return result;
  }

  /** 已缓存的 bundle 数量，便于观察内存占用 */
  get bundleCount(): number {
    return this.bundles.size;
  }

  /** 释放所有缓存的 bundle 内容。可重复调用。 */
  dispose(): void {
    if (this.disposed) return;
    for (const bundle of this.bundles.values()) bundle.Dispose();
    this.bundles.clear();
    this.disposed = true;
  }
}
