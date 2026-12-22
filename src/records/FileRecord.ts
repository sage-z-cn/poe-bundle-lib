import type { Index, MemoryStream } from '../Index.js';
import type { Bundle } from '../Bundle.js';
import type { BundleRecord } from './BundleRecord.js';

/**
 * FileRecord - represents a file entry in the index.
 */
export class FileRecord {
  PathHash: bigint;
  BundleRecord: BundleRecord;
  Offset: number;
  Size: number;

  /**
   * Full path of the file (set by Index.ParsePaths)
   */
  Path: string | null;

  static RecordLength: number = 20; // 8 + 4*3

  constructor(pathHash: bigint, bundleRecord: BundleRecord, offset: number, size: number) {
    this.PathHash = pathHash;
    this.BundleRecord = bundleRecord;
    this.Offset = offset;
    this.Size = size;
    this.Path = null;
  }

  /**
   * Read the content of the file.
   * @param bundle - Optional bundle to read from
   */
  Read(bundle?: Bundle): Buffer {
    const index = this.BundleRecord.Index;
    const pendingBundle = index._BundleToWrite;
    if (pendingBundle && pendingBundle.Record === this.BundleRecord && (!bundle || bundle === pendingBundle)) {
      // Write redirects the record immediately; the compressed bundle is only
      // updated on Flush. Read the staging stream, including reused bundle data.
      const stream = index._BundleStreamToWrite;
      if (!stream) throw new Error('Pending bundle has no write stream');
      if (!Number.isSafeInteger(this.Offset) || !Number.isSafeInteger(this.Size)
        || this.Offset < 0 || this.Size < 0
        || this.Offset > stream.length || this.Size > stream.length - this.Offset) {
        throw new RangeError('File range exceeds pending bundle data');
      }
      // Callers may mutate the returned bytes without changing a pending write.
      return Buffer.from(stream.buffer.subarray(this.Offset, this.Offset + this.Size));
    }

    if (bundle) {
      return bundle.ReadSlice(this.Offset, this.Size);
    }

    const { bundle: b, exception, success } = this.BundleRecord.TryGetBundle();
    if (success && b) {
      try {
        return b.ReadSliceWithoutCache(this.Offset, this.Size);
      } finally {
        b.Dispose();
      }
    }
    if (exception) throw exception;
    throw new Error('Failed to get bundle: ' + this.BundleRecord.Path);
  }

  /**
   * Replace the content of the file.
   */
  Write(newContent: Buffer, saveIndex: boolean = false): void {
    const index = this.BundleRecord.Index;
    let b = index._BundleToWrite;
    let ms = index._BundleStreamToWrite;

    if (!b) {
      const { bundle, originalSize } = index.GetBundleToWrite();
      b = bundle;
      index._BundleToWrite = b;
      const msBuffer = Buffer.concat([b.ReadSliceWithoutCache(0, originalSize), Buffer.alloc(0)]);
      // Store as { buffer, length } since we don't have MemoryStream
      index._BundleStreamToWrite = { buffer: msBuffer, length: originalSize } as MemoryStream;
      ms = index._BundleStreamToWrite;
    }

    this.Redirect(b.Record!, ms!.length, newContent.length);

    // Append new content to the memory stream buffer (with exponential growth)
    const needed = ms!.length + newContent.length;
    if (needed > ms!.buffer.length) {
      const newCapacity = Math.max(needed, ms!.buffer.length * 2);
      const newBuf = Buffer.alloc(newCapacity);
      ms!.buffer.copy(newBuf, 0, 0, ms!.length);
      ms!.buffer = newBuf;
    }
    newContent.copy(ms!.buffer, ms!.length);
    ms!.length += newContent.length;

    if (ms!.length >= index.MaxBundleSize) {
      // 压缩并通过工厂持久化（磁盘写文件 / GGPK 写回内部 FileRecord），
      // 不能只压缩内存 Bundle，否则最终 Save 时 _BundleToWrite 已为 null，数据丢失
      index.FlushBundleToWrite();
    }

    if (saveIndex) {
      index.Save();
    }
  }

  /**
   * Redirect the FileRecord to another section in specified bundle.
   * Must call Index.Save() to save changes after editing.
   */
  Redirect(bundle: BundleRecord, offset: number, size: number): void {
    if (this.BundleRecord !== bundle) {
      if (bundle.Index !== this.BundleRecord.Index) {
        throw new Error('Attempt to redirect the file to a bundle in another index');
      }
      const idx = this.BundleRecord._Files.indexOf(this);
      if (idx !== -1) this.BundleRecord._Files.splice(idx, 1);
      this.BundleRecord = bundle;
      bundle._Files.push(this);
    }
    this.BundleRecord.Index._Dirty = true;
    this.Offset = offset;
    this.Size = size;
  }

  /**
   * Serialize this record to a buffer.
   */
  Serialize(): Buffer {
    const result = Buffer.alloc(FileRecord.RecordLength);
    result.writeBigUInt64LE(this.PathHash, 0);
    result.writeInt32LE(this.BundleRecord.BundleIndex, 8);
    result.writeInt32LE(this.Offset, 12);
    result.writeInt32LE(this.Size, 16);
    return result;
  }
}
