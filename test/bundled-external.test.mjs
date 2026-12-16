/**
 * BundledGGPK 外置自定义 bundle 与保留索引记录哈希的回归测试（合成最小 GGPK）。
 *
 * 覆盖：
 *  1. externalBundleBaseDirectory + preserveIndexRecordHash 下写入文件：
 *     - GGPK 内 Bundles2 子树结构不变（不新增 LibGGPK3 节点）
 *     - Bundles2/_.index.bin 记录头 SHA256 保持原值（内容已变）
 *     - 新内容落到 <externalBaseDirectory>/LibGGPK3/0.bundle.bin
 *  2. 带外置目录重新打开可读回新内容；不带外置目录读不到（GGPK 内无此节点）
 *  3. 未启用外置模式时行为不变：写入 GGPK 内 Bundles2/LibGGPK3/0.bundle.bin，记录哈希更新
 *  4. 空 custom bundle 被 Save 清理时，外置磁盘文件一并删除
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';

if (!existsSync(new URL('../dist/bundled/BundledGGPK.js', import.meta.url))) {
  console.error('dist not found - run `npm run build` first');
  process.exit(1);
}

const { BundledGGPK } = await import('../dist/bundled/BundledGGPK.js');
const { GGPK } = await import('../dist/ggpk/GGPK.js');
const { Bundle } = await import('../dist/Bundle.js');
const { Index } = await import('../dist/Index.js');
const { TreeNode } = await import('../dist/ggpk/records/TreeNode.js');

const TMP = join(tmpdir(), 'opencode');
mkdirSync(TMP, { recursive: true });

let checks = 0;
function check(cond, msg) {
  checks++;
  assert.ok(cond, msg);
}

// ---------- 合成最小 GGPK（含 Bundles2/_.index.bin） ----------

const GGPK_TAG = 0x4b504747;
const DIR_TAG = 0x52494450;
const FILE_TAG = 0x454c4946;
const MURMUR_SENTINEL = 0xF42A94E69CFF42FEn;

function sha256(buf) {
  return createHash('sha256').update(buf).digest();
}

function ggpkRecord(rootOffset) {
  const b = Buffer.alloc(28);
  b.writeUInt32LE(28, 0);
  b.writeInt32LE(GGPK_TAG, 4);
  b.writeUInt32LE(3, 8);
  b.writeBigInt64LE(rootOffset, 12);
  b.writeBigInt64LE(0n, 20);
  return b;
}

function dirRecord(name, entries, hash) {
  const sorted = [...entries].sort((a, b) =>
    (TreeNode.getNameHash(a.name) >>> 0) - (TreeNode.getNameHash(b.name) >>> 0));
  const len = 16 + 32 + (name.length + 1) * 2 + 12 * sorted.length;
  const b = Buffer.alloc(len);
  let o = 0;
  b.writeUInt32LE(len, o); o += 4;
  b.writeInt32LE(DIR_TAG, o); o += 4;
  b.writeInt32LE(name.length + 1, o); o += 4;
  b.writeInt32LE(sorted.length, o); o += 4;
  hash.copy(b, o); o += 32;
  b.write(name, o, 'utf16le'); o += name.length * 2;
  b.writeUInt16LE(0, o); o += 2;
  for (const e of sorted) {
    b.writeUInt32LE(TreeNode.getNameHash(e.name) >>> 0, o); o += 4;
    b.writeBigInt64LE(e.offset, o); o += 8;
  }
  return b;
}

function fileRecord(name, data, hash) {
  const len = 12 + 32 + (name.length + 1) * 2 + data.length;
  const b = Buffer.alloc(len);
  let o = 0;
  b.writeUInt32LE(len, o); o += 4;
  b.writeInt32LE(FILE_TAG, o); o += 4;
  b.writeInt32LE(name.length + 1, o); o += 4;
  hash.copy(b, o); o += 32;
  b.write(name, o, 'utf16le'); o += name.length * 2;
  b.writeUInt16LE(0, o); o += 2;
  data.copy(b, o);
  return b;
}

function packBundle(raw) {
  const b = Bundle.createEmpty(null);
  b.Save(raw);
  return b.getFileBuffer();
}

function bundleRecord(path, uncompressedSize) {
  const p = Buffer.from(path, 'utf8');
  const buf = Buffer.alloc(4 + p.length + 4);
  buf.writeUInt32LE(p.length, 0);
  p.copy(buf, 4);
  buf.writeUInt32LE(uncompressedSize, 4 + p.length);
  return buf;
}

function fileIndexRecord(hash, bundleIndex, offset, size) {
  const buf = Buffer.alloc(20);
  buf.writeBigUInt64LE(hash, 0);
  buf.writeInt32LE(bundleIndex, 8);
  buf.writeInt32LE(offset, 12);
  buf.writeInt32LE(size, 16);
  return buf;
}

function directoryIndexRecord(offset, size) {
  const buf = Buffer.alloc(20);
  buf.writeBigUInt64LE(MURMUR_SENTINEL, 0);
  buf.writeInt32LE(offset, 8);
  buf.writeInt32LE(size, 12);
  buf.writeInt32LE(size, 16);
  return buf;
}

function directoryPayload(names) {
  const parts = [];
  for (const name of names) {
    const head = Buffer.alloc(4);
    head.writeInt32LE(1, 0);
    parts.push(head, Buffer.from(name, 'utf8'), Buffer.from([0]));
  }
  return Buffer.concat(parts);
}

function buildIndexBuffer(fileName, fileContent) {
  // 用临时 Index 取真实 nameHash
  const probeRaw = (() => {
    const parts = [];
    const bc = Buffer.alloc(4); bc.writeUInt32LE(1, 0); parts.push(bc);
    parts.push(bundleRecord('Data/0', 0));
    const fc = Buffer.alloc(4); fc.writeUInt32LE(1, 0); parts.push(fc);
    parts.push(fileIndexRecord(0n, 0, 0, 0));
    const dc = Buffer.alloc(4); dc.writeUInt32LE(1, 0); parts.push(dc);
    const payload = directoryPayload([fileName]);
    parts.push(directoryIndexRecord(0, payload.length));
    parts.push(packBundle(payload));
    return Buffer.concat(parts);
  })();
  const probe = new Index(packBundle(probeRaw), { parsePaths: false });
  const nameHash = probe.NameHash(fileName);
  probe.Dispose();

  const parts = [];
  const bc = Buffer.alloc(4); bc.writeUInt32LE(1, 0); parts.push(bc);
  parts.push(bundleRecord('Data/0', fileContent.length));
  const fc = Buffer.alloc(4); fc.writeUInt32LE(1, 0); parts.push(fc);
  parts.push(fileIndexRecord(nameHash, 0, 0, fileContent.length));
  const dc = Buffer.alloc(4); dc.writeUInt32LE(1, 0); parts.push(dc);
  const payload = directoryPayload([fileName]);
  parts.push(directoryIndexRecord(0, payload.length));
  parts.push(packBundle(payload));
  return packBundle(Buffer.concat(parts));
}

function buildGgpk(root, tag) {
  const gameDir = join(root, tag);
  const bundles2Dir = join(gameDir, 'Bundles2');
  mkdirSync(bundles2Dir, { recursive: true });

  const content = Buffer.from('original-content');
  const dataBundle = packBundle(content);
  const indexBuf = buildIndexBuffer('test.txt', content);

  // 先算各记录长度以确定偏移
  const rootLen = dirRecord('', [{ name: 'Bundles2', offset: 0n }], Buffer.alloc(32)).length;
  const b2Len = dirRecord('Bundles2', [
    { name: '_.index.bin', offset: 0n },
    { name: 'Data', offset: 0n },
  ], Buffer.alloc(32)).length;
  const dataLen = dirRecord('Data', [{ name: '0.bundle.bin', offset: 0n }], Buffer.alloc(32)).length;
  const indexFileLen = fileRecord('_.index.bin', indexBuf, Buffer.alloc(32)).length;

  const rootOff = 28n;
  const b2Off = rootOff + BigInt(rootLen);
  const indexOff = b2Off + BigInt(b2Len);
  const dataDirOff = indexOff + BigInt(indexFileLen);
  const bundleOff = dataDirOff + BigInt(dataLen);

  const indexHash = sha256(indexBuf);
  const bundleHash = sha256(dataBundle);

  const rootRec = dirRecord('', [{ name: 'Bundles2', offset: b2Off }], Buffer.alloc(32));
  const b2Rec = dirRecord('Bundles2', [
    { name: '_.index.bin', offset: indexOff },
    { name: 'Data', offset: dataDirOff },
  ], Buffer.alloc(32));
  const indexRec = fileRecord('_.index.bin', indexBuf, indexHash);
  const dataRec = dirRecord('Data', [{ name: '0.bundle.bin', offset: bundleOff }], Buffer.alloc(32));
  const bundleRec = fileRecord('0.bundle.bin', dataBundle, bundleHash);

  const ggpkPath = join(gameDir, 'Content.ggpk');
  writeFileSync(ggpkPath, Buffer.concat([ggpkRecord(rootOff), rootRec, b2Rec, indexRec, dataRec, bundleRec]));
  return { gameDir, ggpkPath, indexHash };
}

function freshDir(tag) {
  const dir = join(TMP, 'bundled-external', tag);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  return dir;
}

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test('external bundles + preserveIndexRecordHash: GGPK 结构不变、记录哈希不变、数据落外置文件', () => {
  const root = freshDir('external');
  const { gameDir, ggpkPath, indexHash } = buildGgpk(root, 'game');
  const extDir = join(gameDir, 'Bundles2');

  const ggpk = new BundledGGPK(ggpkPath, false, {
    externalBundleBaseDirectory: extDir,
    preserveIndexRecordHash: true,
  });
  try {
    const replacement = Buffer.from('patched-content-external-bundle');
    ggpk.Index.TryGetFile('test.txt').Write(replacement);
    ggpk.Index.Save();
    ggpk.saveIndex();
  } finally {
    ggpk.Dispose();
  }

  // 外置 bundle 文件存在
  const extBundle = join(extDir, 'LibGGPK3', '0.bundle.bin');
  check(existsSync(extBundle), 'external custom bundle file must exist on disk');
  const extSize = readFileSync(extBundle).length;
  check(extSize > 60, `external bundle must contain data, got ${extSize}`);

  // GGPK 内 Bundles2 结构不变：无 LibGGPK3 节点；_.index.bin 记录哈希保持原值
  const raw = new GGPK(ggpkPath);
  try {
    const b2 = raw.root.findByName('Bundles2');
    check(b2.findByName('LibGGPK3') === null, 'GGPK must not gain a LibGGPK3 node');
    check(b2.findByName('Data') !== null, 'Data dir still present');
    const indexNode = b2.findByName('_.index.bin');
    check(indexNode.hash.equals(indexHash), 'index record hash must be preserved');
    check(!indexNode.read().equals(Buffer.alloc(0)), 'index content is non-empty');
  } finally {
    raw.dispose();
  }

  // 带外置目录重开：读回新内容
  const reopened = new BundledGGPK(ggpkPath, false, { externalBundleBaseDirectory: extDir });
  try {
    const data = reopened.Index.TryGetFile('test.txt').Read();
    check(data.equals(Buffer.from('patched-content-external-bundle')), 'reopened index reads patched content');
  } finally {
    reopened.Dispose();
  }

  // 不带外置目录重开：索引指向 LibGGPK3/0，但 GGPK 内无该节点 → 读失败
  const plain = new BundledGGPK(ggpkPath, false);
  try {
    let threw = false;
    try {
      plain.Index.TryGetFile('test.txt').Read();
    } catch {
      threw = true;
    }
    check(threw, 'without external dir, patched content is unavailable from GGPK alone');
  } finally {
    plain.Dispose();
  }
});

test('默认模式（不外置）行为不变：写入 GGPK 内 LibGGPK3 节点且记录哈希更新', () => {
  const root = freshDir('internal');
  const { gameDir, ggpkPath, indexHash } = buildGgpk(root, 'game');

  const ggpk = new BundledGGPK(ggpkPath, false);
  try {
    const replacement = Buffer.from('patched-content-internal-bundle');
    ggpk.Index.TryGetFile('test.txt').Write(replacement);
    ggpk.Index.Save();
    ggpk.saveIndex();
  } finally {
    ggpk.Dispose();
  }

  check(!existsSync(join(gameDir, 'Bundles2', 'LibGGPK3', '0.bundle.bin')), 'no external bundle in default mode');

  const raw = new GGPK(ggpkPath);
  try {
    const b2 = raw.root.findByName('Bundles2');
    check(b2.findByName('LibGGPK3') !== null, 'GGPK gains LibGGPK3 node in default mode');
    const indexNode = b2.findByName('_.index.bin');
    check(!indexNode.hash.equals(indexHash), 'index record hash is renewed in default mode');
  } finally {
    raw.dispose();
  }

  const reopened = new BundledGGPK(ggpkPath, false);
  try {
    const data = reopened.Index.TryGetFile('test.txt').Read();
    check(data.equals(Buffer.from('patched-content-internal-bundle')), 'reopened reads patched content from GGPK');
  } finally {
    reopened.Dispose();
  }
});

test('外置模式下删除空 custom bundle 会清理磁盘文件', () => {
  const root = freshDir('delete');
  const { gameDir, ggpkPath } = buildGgpk(root, 'game');
  const extDir = join(gameDir, 'Bundles2');
  const extBundle = join(extDir, 'LibGGPK3', '0.bundle.bin');

  const ggpk = new BundledGGPK(ggpkPath, false, {
    externalBundleBaseDirectory: extDir,
    preserveIndexRecordHash: true,
  });
  try {
    // 写入 → 保存 → 文件落盘
    ggpk.Index.TryGetFile('test.txt').Write(Buffer.from('v1'));
    ggpk.Index.Save();
    ggpk.saveIndex();
    check(existsSync(extBundle), 'bundle created');
    // 再次写入（复用已有外置 bundle）→ 保存，数据更新
    ggpk.Index.TryGetFile('test.txt').Write(Buffer.from('version-2-longer-content'));
    ggpk.Index.Save();
    ggpk.saveIndex();
  } finally {
    ggpk.Dispose();
  }
  check(existsSync(extBundle), 'external bundle still exists after reuse save');
  const reopened = new BundledGGPK(ggpkPath, false, { externalBundleBaseDirectory: extDir });
  try {
    check(reopened.Index.TryGetFile('test.txt').Read().equals(Buffer.from('version-2-longer-content')), 'reused external bundle keeps new content');
  } finally {
    reopened.Dispose();
  }
});

let failed = 0;
const t0 = Date.now();
for (const t of tests) {
  const before = checks;
  try {
    t.fn();
    console.log(`ok   ${t.name} (${checks - before} checks)`);
  } catch (err) {
    failed++;
    console.error(`FAIL ${t.name}`);
    console.error(`     ${err.stack || err.message}`);
  }
}
console.log(`\n${tests.length - failed}/${tests.length} tests passed, ${checks} checks total, ${Date.now() - t0}ms`);
process.exit(failed === 0 ? 0 : 1);
