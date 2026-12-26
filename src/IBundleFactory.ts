import type { BundleRecord } from './records/BundleRecord.js';
import type { Bundle } from './Bundle.js';

/**
 * Interface for bundle factory.
 */
export interface IBundleFactory {
  /**
   * Create a Bundle instance of the given record.
   */
  GetBundle(record: BundleRecord): Bundle;

  /**
   * Create a new bundle stream/buffer for writing.
   * @param bundlePath - Relative path ending with ".bundle.bin"
   */
  CreateBundle(bundlePath: string): Buffer;

  /**
   * Persist a bundle's file buffer for the given record.
   * For disk-based factories this may be a no-op (data already on disk).
   * For GGPK-based factories this writes the data to the GGPK FileRecord.
   * @param bundlePath - Relative path ending with ".bundle.bin"
   * @param data - The complete bundle file buffer
   */
  WriteBundleData?(bundlePath: string, data: Buffer): void;

  /**
   * Remove a bundle file.
   * @param bundlePath - Relative path ending with ".bundle.bin"
   * @returns true if removed, false if not found
   */
  DeleteBundle(bundlePath: string): boolean;

  /**
   * Whether a bundle file holding data already exists at the given path.
   *
   * Used when picking a new custom bundle name: a file left on disk by an
   * earlier index (e.g. after restoring an index backup) is unknown to the
   * index but still holds data, so its name must be skipped instead of being
   * re-created (which would truncate it). A bare empty-header stub (60 bytes)
   * counts as absent and may be reused.
   *
   * @param bundlePath - Relative path ending with ".bundle.bin"
   */
  BundleExists?(bundlePath: string): boolean;
}
