import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { IBundleFactory } from '../IBundleFactory.js';
import type { GGPK } from '../ggpk/GGPK.js';
import type { DirectoryRecord } from '../ggpk/records/DirectoryRecord.js';
import type { FileRecord } from '../ggpk/records/FileRecord.js';
import { Bundle } from '../Bundle.js';
import type { BundleRecord } from '../records/BundleRecord.js';

export interface GGPKBundleFactoryOptions {
  /**
   * 自定义 bundle 路径前缀（默认 `LibGGPK3/`）。外置模式下该前缀下的 bundle 不写入 GGPK。
   */
  customBundleBasePath?: string;

  /**
   * 自定义 bundle 的外置根目录（通常是 `<游戏目录>/Bundles2`）。
   * 为空时所有 bundle 都读写 GGPK 内部节点。
   */
  externalBaseDirectory?: string | null;
}

function atomicWriteFile(filePath: string, data: Buffer): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(filePath)}.${crypto.randomUUID()}.tmp`);
  try {
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, filePath);
  } catch (e) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // 忽略临时文件清理失败
    }
    throw e;
  }
}

function removeEmptyParentDirs(startDir: string, stopDir: string): void {
  const stop = path.resolve(stopDir);
  let cur = path.resolve(startDir);
  while (cur.length > stop.length && cur.startsWith(stop + path.sep)) {
    try {
      if (fs.readdirSync(cur).length === 0) {
        fs.rmdirSync(cur);
        cur = path.dirname(cur);
      } else {
        break;
      }
    } catch {
      break;
    }
  }
}

/** An empty bundle file is just its 60-byte header; anything larger holds data. */
const EMPTY_BUNDLE_HEADER_SIZE = 60;

/**
 * Factory that provides access to bundle files stored inside a GGPK archive.
 *
 * Used by {@link BundledGGPK} to read/write bundle data directly from the
 * GGPK's internal `Bundles2/` directory, avoiding the need for separate
 * `.bundle.bin` files on disk.
 *
 * 配置 `externalBaseDirectory` 后，`customBundleBasePath` 前缀下的自定义 bundle
 * 不写入 GGPK，而是读写 `<externalBaseDirectory>/<bundlePath>`，GGPK 内的
 * `Bundles2` 结构保持不变。
 */
export class GGPKBundleFactory implements IBundleFactory {
  /** GGPK archive containing the bundle files. */
  readonly ggpk: GGPK;

  /** The "Bundles2" directory record within the GGPK archive. */
  readonly bundles2: DirectoryRecord;

  /** 自定义 bundle 前缀（已规范化为小写、带结尾 `/`）。 */
  private readonly customBundlePrefix: string;

  /** 自定义 bundle 外置根目录；null 表示全部走 GGPK 内部节点。 */
  private readonly externalBaseDirectory: string | null;

  /**
   * @param ggpk - Open GGPK archive
   * @param bundles2 - The `Bundles2` directory record inside the GGPK
   * @param options - 自定义 bundle 前缀与外置目录
   */
  constructor(ggpk: GGPK, bundles2: DirectoryRecord, options: GGPKBundleFactoryOptions = {}) {
    this.ggpk = ggpk;
    this.bundles2 = bundles2;
    const prefix = options.customBundleBasePath || 'LibGGPK3/';
    this.customBundlePrefix = (prefix.endsWith('/') ? prefix : prefix + '/').toLowerCase();
    this.externalBaseDirectory = options.externalBaseDirectory
      ? path.resolve(options.externalBaseDirectory)
      : null;
  }

  /**
   * 解析外置 bundle 的磁盘路径；不属于外置前缀或路径不安全时返回 null。
   */
  private externalPath(bundlePath: string): string | null {
    if (!this.externalBaseDirectory) return null;
    const normalized = bundlePath.replace(/\\/g, '/');
    if (!normalized.toLowerCase().startsWith(this.customBundlePrefix)) return null;
    const segments = normalized.split('/');
    if (segments.some(s => !s || s === '.' || s === '..' || s.includes(':'))) return null;
    const fullPath = path.resolve(this.externalBaseDirectory, ...segments);
    if (!fullPath.startsWith(this.externalBaseDirectory + path.sep)) return null;
    return fullPath;
  }

  /**
   * Retrieve a bundle stored inside the GGPK archive.
   *
   * Looks up the bundle file by name in the `Bundles2` directory,
   * reads its content as a Buffer, and passes it to {@link Bundle}.
   * 外置模式下优先读取磁盘上的自定义 bundle 文件。
   *
   * @param record - BundleRecord with the relative path (e.g. `Data/0.bundle.bin`)
   */
  GetBundle(record: BundleRecord): Bundle {
    const ext = this.externalPath(record.Path);
    if (ext && fs.existsSync(ext)) {
      return new Bundle(fs.readFileSync(ext), record);
    }
    // tryFindNode 支持嵌套路径（如 "Data/0.bundle.bin"）且触发懒加载
    const node = this.bundles2.tryFindNode(record.Path);
    const file = node as FileRecord | null;
    if (!file || !('dataLength' in file)) {
      throw new Error(`Cannot find bundle file "${record.Path}" in the ggpk`);
    }
    const data = file.read();
    return new Bundle(data, record);
  }

  /**
   * Whether a bundle holding data already exists at the given path: the external
   * file in external mode, otherwise the `Bundles2/` node inside the GGPK.
   * A bare empty-header stub (60 bytes) counts as absent.
   */
  BundleExists(bundlePath: string): boolean {
    const ext = this.externalPath(bundlePath);
    if (ext) {
      try {
        return fs.statSync(ext).size > EMPTY_BUNDLE_HEADER_SIZE;
      } catch {
        return false;
      }
    }
    const node = this.bundles2.tryFindNode(bundlePath) as FileRecord | null;
    return !!node && 'dataLength' in node && node.dataLength > EMPTY_BUNDLE_HEADER_SIZE;
  }

  /**
   * Create a new bundle file entry inside the GGPK archive.
   *
   * Adds a {@link FileRecord} under `Bundles2/` for the given path.
   * The returned Buffer is empty — the caller is responsible for writing
   * the actual bundle data through {@link Index} / {@link Bundle}.
   * 外置模式下不创建 GGPK 节点，直接返回空 Buffer。
   * 已有同名 bundle 持有数据时拒绝创建：它可能不在索引里（索引被还原过），
   * 但数据仍可能被再次还原的索引引用，不能就地覆盖。
   *
   * @param bundlePath - Relative path ending with `.bundle.bin`
   * @returns Empty Buffer (caller handles the write)
   */
  CreateBundle(bundlePath: string): Buffer {
    const ext = this.externalPath(bundlePath);
    if (ext) {
      if (this.BundleExists(bundlePath)) {
        throw new Error(`Refusing to overwrite existing bundle file: ${ext}`);
      }
      return Buffer.alloc(0);
    }
    if (this.BundleExists(bundlePath)) {
      throw new Error(`Refusing to overwrite existing bundle in ggpk: Bundles2/${bundlePath}`);
    }
    this.bundles2.findOrAddFile(bundlePath);
    return Buffer.alloc(0);
  }

  /**
   * Write the complete bundle file buffer to the GGPK FileRecord.
   * Used by {@link Index.Save} to persist custom bundle data.
   * 外置模式下原子写入磁盘文件。
   *
   * @param bundlePath - Relative path (e.g. "LibGGPK3/0.bundle.bin")
   * @param data - Complete bundle file buffer (header + compressed data)
   */
  WriteBundleData(bundlePath: string, data: Buffer): void {
    const ext = this.externalPath(bundlePath);
    if (ext) {
      atomicWriteFile(ext, data);
      return;
    }
    const { record: file } = this.bundles2.findOrAddFile(bundlePath, data.length);
    file.write(data);
  }

  DeleteBundle(bundlePath: string): boolean {
    const ext = this.externalPath(bundlePath);
    if (ext) {
      if (fs.existsSync(ext)) {
        fs.unlinkSync(ext);
        removeEmptyParentDirs(path.dirname(ext), this.externalBaseDirectory!);
        return true;
      }
      return this.deleteGgpkNode(bundlePath);
    }
    return this.deleteGgpkNode(bundlePath);
  }

  /**
   * 删除 GGPK 内部节点（外置文件不存在时回退清理旧数据）。
   */
  private deleteGgpkNode(bundlePath: string): boolean {
    const node = this.bundles2.tryFindNode(bundlePath);
    const file = node as FileRecord | null;
    if (!file || !('dataLength' in file)) return false;
    file.remove();

    // Clean up empty parent directory
    const parent = file.parent;
    if (parent && parent.children.every(c => c === null || c === undefined)) {
      parent.remove();
    }
    return true;
  }
}
