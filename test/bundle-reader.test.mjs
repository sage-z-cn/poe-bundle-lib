/**
 * BundleReader 与 searchIndex 的回归测试（合成索引，不依赖真实客户端）。
 *
 * 合成一个包含多个文件、分布在多个 bundle 的索引，覆盖：
 *  1. readMany 的内容与逐文件 Read() 一致
 *  2. readMany 按 bundle 分组：同一个 bundle 只实例化一次 Bundle
 *  3. 视图语义：readMany 返回的是零拷贝视图
 *  4. searchIndex 的扩展名白名单与路径前缀过滤
 *  5. searchIndex 的 UTF-16 上下文提取：文件边界、2 字节对齐、行边界
 *  6. ignoreCase 与 utf16=false 两种匹配模式
 *  7. dispose 后的行为
 *
 * 所有产物落在 %TEMP%/opencode 下，测试结束不清理（便于排查）。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';

if (!existsSync(new URL('../dist/Index.js', import.meta.url))) {
  console.error('dist/Index.js not found - run `npm run build` first');
  process.exit(1);
}

const { Index } = await import('../dist/Index.js');
const { Bundle } = await import('../dist/Bundle.js');
const { BundleReader } = await import('../dist/BundleReader.js');
const { searchIndex, DEFAULT_TEXT_EXTENSIONS } = await import('../dist/search.js');

const TMP = join(tmpdir(), 'opencode');
mkdirSync(TMP, { recursive: true });

const MURMUR_SENTINEL = 0xF42A94E69CFF42FEn;

let checks = 0;
function check(cond, msg) {
  checks++;
  assert.ok(cond, msg);
}

// ---------- 合成索引 ----------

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

function fileRecord(hash, bundleIndex, offset, size) {
  const buf = Buffer.alloc(20);
  buf.writeBigUInt64LE(hash, 0);
  buf.writeInt32LE(bundleIndex, 8);
  buf.writeInt32LE(offset, 12);
  buf.writeInt32LE(size, 16);
  return buf;
}

function directoryRecord(offset, size) {
  const buf = Buffer.alloc(20);
  buf.writeBigUInt64LE(MURMUR_SENTINEL, 0);
  buf.writeInt32LE(offset, 8);
  buf.writeInt32LE(size, 12);
  buf.writeInt32LE(size, 16);
  return buf;
}

function directoryData(fileNames) {
  const parts = [];
  for (const name of fileNames) {
    const head = Buffer.alloc(4);
    head.writeInt32LE(1, 0);
    parts.push(head, Buffer.from(name, 'utf8'), Buffer.from([0]));
  }
  return Buffer.concat(parts);
}

function buildIndexRaw(files, dirPayload, bundles) {
  const parts = [];
  const bc = Buffer.alloc(4);
  bc.writeUInt32LE(bundles.length);
  parts.push(bc);
  for (const b of bundles) parts.push(bundleRecord(b.path, b.uncompressedSize));

  const fc = Buffer.alloc(4);
  fc.writeUInt32LE(files.length);
  parts.push(fc);
  for (const f of files) parts.push(fileRecord(f.hash, f.bundleIndex, f.offset, f.size));

  const dc = Buffer.alloc(4);
  dc.writeUInt32LE(1);
  parts.push(dc, directoryRecord(0, dirPayload.length));
  parts.push(packBundle(dirPayload));
  return Buffer.concat(parts);
}

function nameHashes(names) {
  const files = names.map(() => ({ hash: 0n, bundleIndex: 0, offset: 0, size: 0 }));
  const probe = new Index(
    packBundle(buildIndexRaw(files, directoryData(names), [{ path: 'Data/0', uncompressedSize: 0 }])),
    { parsePaths: false },
  );
  try {
    return names.map(n => probe.NameHash(n));
  } finally {
    probe.Dispose();
  }
}

/**
 * 建一个多 bundle 环境。`layout` 是 `{ bundleName: { path: Buffer } }`，
 * 每个 bundle 一个目录，便于验证按 bundle 分组的行为。
 */
function makeEnv(root, layout) {
  rmSync(root, { recursive: true, force: true });
  mkdirSync(join(root, 'Bundles2'), { recursive: true });

  const bundleNames = Object.keys(layout);
  const allPaths = bundleNames.flatMap(b => Object.keys(layout[b]));
  const hashes = nameHashes(allPaths);
  const hashOf = new Map(allPaths.map((p, i) => [p, hashes[i]]));

  const files = [];
  const bundles = [];

  bundleNames.forEach((bundleName, bundleIndex) => {
    const entries = Object.entries(layout[bundleName]);
    let offset = 0;
    const parts = [];
    for (const [filePath, content] of entries) {
      files.push({ hash: hashOf.get(filePath), bundleIndex, offset, size: content.length });
      parts.push(content);
      offset += content.length;
    }
    const content = Buffer.concat(parts);
    const diskPath = join(root, 'Bundles2', `${bundleName}.bundle.bin`);
    mkdirSync(dirname(diskPath), { recursive: true });
    writeFileSync(diskPath, packBundle(content));
    bundles.push({ path: bundleName, uncompressedSize: content.length });
  });

  const raw = buildIndexRaw(files, directoryData(allPaths), bundles);
  const indexPath = join(root, 'Bundles2', '_.index.bin');
  writeFileSync(indexPath, packBundle(raw));
  return indexPath;
}

function freshDir(name) {
  const dir = join(TMP, 'bundle-reader', name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** 把字符串编成 UTF-16LE，模拟客户端的文本资源 */
function utf16(text) {
  return Buffer.from(text, 'utf16le');
}

// ---------- 测试 ----------

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test('readMany: 内容与逐文件 Read() 完全一致', () => {
  const root = freshDir('readmany-equal');
  const files = {
    'a.ao': utf16('version 3\nextends "Metadata/Parent"\n'),
    'b.ao': utf16('client\n{\n\tSkinMesh\n\t{\n\t}\n}\n'),
    'c.epk': utf16('ParticleEffect "x" "y.pet"\n'),
  };
  const idxPath = makeEnv(root, { 'Data/0': files });
  const index = new Index(idxPath);
  const reader = new BundleReader(index);

  try {
    const records = Object.keys(files).map(p => index.TryGetFile(p));
    check(records.every(Boolean), '所有文件都能查到');

    const batch = reader.readMany(records);
    check(batch.size === 3, 'readMany 返回 3 个文件');
    for (const [p, content] of Object.entries(files)) {
      check(batch.get(p).equals(content), `readMany(${p}) 与原始内容一致`);
      check(reader.read(index.TryGetFile(p)).equals(content), `read(${p}) 与原始内容一致`);
    }
  } finally {
    reader.dispose();
    index.Dispose();
  }
});

test('readMany: 同一 bundle 只实例化一次 Bundle', () => {
  const root = freshDir('readmany-grouping');
  const files = {};
  for (let i = 0; i < 6; i++) files[`f${i}.ao`] = utf16(`file ${i}\n`);
  const idxPath = makeEnv(root, { 'Data/0': files });

  const index = new Index(idxPath);
  const calls = [];
  const original = index.bundleFactory.GetBundle.bind(index.bundleFactory);
  index.bundleFactory.GetBundle = (record) => {
    calls.push(record.Path);
    return original(record);
  };

  const reader = new BundleReader(index);
  try {
    reader.readMany(Object.keys(files).map(p => index.TryGetFile(p)));
    check(calls.length === 1, `6 个文件在同一 bundle 内应只取一次 Bundle，实际 ${calls.length} 次`);
    check(reader.bundleCount === 1, 'reader 只缓存 1 个 bundle');
  } finally {
    reader.dispose();
    index.Dispose();
  }
});

test('readMany: 跨 bundle 时每个 bundle 各取一次', () => {
  const root = freshDir('readmany-multi');
  const idxPath = makeEnv(root, {
    'Data/0': { 'a.ao': utf16('a\n'), 'b.ao': utf16('b\n') },
    'Data/1': { 'c.ao': utf16('c\n'), 'd.ao': utf16('d\n') },
  });

  const index = new Index(idxPath);
  const reader = new BundleReader(index);
  try {
    const batch = reader.readMany(['a.ao', 'b.ao', 'c.ao', 'd.ao'].map(p => index.TryGetFile(p)));
    check(batch.size === 4, '四个文件全部返回');
    check(reader.bundleCount === 2, `应缓存 2 个 bundle，实际 ${reader.bundleCount}`);
  } finally {
    reader.dispose();
    index.Dispose();
  }
});

test('readMany: 文件集中时返回整包视图（零拷贝）', () => {
  const root = freshDir('readmany-view');
  // 达到 WHOLE_BUNDLE_THRESHOLD(4)，走整包解压 + 切片分支
  const layout = {};
  for (let i = 0; i < 5; i++) layout[`f${i}.ao`] = utf16(`file ${i} content\n`);
  const idxPath = makeEnv(root, { 'Data/0': layout });

  const index = new Index(idxPath);
  const reader = new BundleReader(index);
  const batch = reader.readMany(Object.keys(layout).map(p => index.TryGetFile(p)));
  const view = batch.get('f0.ao');

  check(view.equals(layout['f0.ao']), '视图内容正确');
  // 整包视图：底层 buffer 是整包内容，比单个文件大
  check(view.buffer.byteLength > view.byteLength, '整包视图共享底层 buffer');

  reader.dispose();
  check(view.toString('utf16le').startsWith('file 0 content'), 'dispose 后视图仍可读');
  index.Dispose();
});

test('readMany: 文件稀疏时只解压各自 chunk，不整包读入', () => {
  const root = freshDir('readmany-sparse');
  const idxPath = makeEnv(root, {
    'Data/0': { 'a.ao': utf16('sparse one\n'), 'b.ao': utf16('sparse two\n') },
  });

  const index = new Index(idxPath);
  const reader = new BundleReader(index);
  try {
    const batch = reader.readMany(['a.ao', 'b.ao'].map(p => index.TryGetFile(p)));
    check(batch.get('a.ao').toString('utf16le') === 'sparse one\n', '稀疏路径内容正确');
    check(batch.get('b.ao').toString('utf16le') === 'sparse two\n', '稀疏路径内容正确');
    check(reader.bundleCount === 1, '仍然只实例化一次 Bundle');
  } finally {
    reader.dispose();
    index.Dispose();
  }
});

test('dispose: 重复调用安全，之后使用会抛错', () => {
  const root = freshDir('dispose');
  const idxPath = makeEnv(root, { 'Data/0': { 'a.ao': utf16('x\n') } });

  const index = new Index(idxPath);
  const reader = new BundleReader(index);
  reader.readMany([index.TryGetFile('a.ao')]);

  reader.dispose();
  reader.dispose();
  check(true, '重复 dispose 不抛错');

  let threw = false;
  try {
    reader.read(index.TryGetFile('a.ao'));
  } catch {
    threw = true;
  }
  check(threw, 'dispose 后 read 应抛错');
  index.Dispose();
});

test('searchIndex: 命中、计数与默认扩展名白名单', () => {
  const root = freshDir('search-basic');
  const idxPath = makeEnv(root, {
    'Data/0': {
      'a.ao': utf16('on_attachment_chain_complete\n{\n\tparent_ao.PlayAdditiveAnimation( idle_floating );\n}\n'),
      'b.ao': utf16('nothing here\n'),
      'c.dds': Buffer.from('idle_floating', 'utf16le'), // 默认白名单外
    },
  });

  const index = new Index(idxPath);
  try {
    const r = searchIndex(index, 'idle_floating');
    check(r.hits.length === 1, `只应命中 1 个，实际 ${r.hits.length}`);
    check(r.hits[0].path === 'a.ao', '命中的是 a.ao');
    check(r.scanned === 2, `只扫描白名单内 2 个文件，实际 ${r.scanned}`);
    check(r.hits[0].context.includes('idle_floating'), '上下文包含关键字');
    check(!DEFAULT_TEXT_EXTENSIONS.includes('dds'), 'dds 不在默认白名单内');
  } finally {
    index.Dispose();
  }
});

test('searchIndex: extensions 覆盖默认白名单', () => {
  const root = freshDir('search-ext');
  const idxPath = makeEnv(root, {
    'Data/0': {
      'a.ao': utf16('idle_floating\n'),
      'b.dds': Buffer.from('idle_floating', 'utf16le'),
    },
  });

  const index = new Index(idxPath);
  try {
    const r = searchIndex(index, 'idle_floating', { extensions: ['dds'] });
    check(r.hits.length === 1 && r.hits[0].path === 'b.dds', '指定 dds 后命中 b.dds');
  } finally {
    index.Dispose();
  }
});

test('searchIndex: pathPrefixes 收窄范围', () => {
  const root = freshDir('search-prefix');
  const idxPath = makeEnv(root, {
    'Data/0': {
      'metadata/items/a.ao': utf16('idle_floating\n'),
      'art/models/b.ao': utf16('idle_floating\n'),
    },
  });

  const index = new Index(idxPath);
  try {
    const r = searchIndex(index, 'idle_floating', { pathPrefixes: ['metadata/'] });
    check(r.hits.length === 1 && r.hits[0].path === 'metadata/items/a.ao', '前缀过滤生效');

    const r2 = searchIndex(index, 'idle_floating', { pathPrefixes: ['METADATA/'] });
    check(r2.hits.length === 1, '前缀大小写不敏感');
  } finally {
    index.Dispose();
  }
});

test('searchIndex: 上下文不越出文件边界', () => {
  const root = freshDir('search-boundary');
  // 两个文件首尾相接，前一个文件末尾与后一个文件开头都有关键字
  const first = utf16('AAA\ntail idle_floating tail\n');
  const second = utf16('head idle_floating head\nBBB\n');
  const idxPath = makeEnv(root, { 'Data/0': { 'a.ao': first, 'b.ao': second } });

  const index = new Index(idxPath);
  try {
    const r = searchIndex(index, 'idle_floating', { contextChars: 500 });
    check(r.hits.length === 2, '两个文件各命中一次');

    const a = r.hits.find(h => h.path === 'a.ao');
    const b = r.hits.find(h => h.path === 'b.ao');
    check(!a.context.includes('BBB'), 'a.ao 的上下文不含后一个文件的内容');
    check(!b.context.includes('AAA'), 'b.ao 的上下文不含前一个文件的内容');
    check(a.context.includes('AAA'), 'a.ao 的上下文包含自身开头');
    check(b.context.includes('BBB'), 'b.ao 的上下文包含自身结尾');
  } finally {
    index.Dispose();
  }
});

test('searchIndex: 奇数偏移的文件仍能正确解码上下文', () => {
  const root = freshDir('search-odd');
  // 第一个文件长度是奇数，使第二个文件在 bundle 内落在奇数偏移上
  const odd = utf16('x\n'); // 4 字节，偶数；改用 3 字节构造奇数
  const filler = Buffer.concat([utf16('ab\n'), Buffer.from([0x00])]); // 6+1 = 7 字节
  const target = utf16('before idle_floating after\n');
  const idxPath = makeEnv(root, { 'Data/0': { 'odd.ao': filler, 'target.ao': target } });

  const index = new Index(idxPath);
  try {
    const rec = index.TryGetFile('target.ao');
    check(rec.Offset % 2 === 1, `target.ao 应落在奇数偏移，实际 ${rec.Offset}`);

    const r = searchIndex(index, 'idle_floating', { contextChars: 100 });
    const hit = r.hits.find(h => h.path === 'target.ao');
    check(!!hit, '奇数偏移的文件也能命中');
    check(hit.context.includes('before idle_floating after'), '上下文按文件起点对齐，未错位');
  } finally {
    index.Dispose();
  }
});

test('searchIndex: ignoreCase', () => {
  const root = freshDir('search-case');
  const idxPath = makeEnv(root, { 'Data/0': { 'a.ao': utf16('PlayAdditiveAnimation\n') } });

  const index = new Index(idxPath);
  try {
    const exact = searchIndex(index, 'playadditive');
    check(exact.hits.length === 0, '区分大小写时不应命中');

    const loose = searchIndex(index, 'playadditive', { ignoreCase: true });
    check(loose.hits.length === 1, 'ignoreCase 时命中');
    check(loose.hits[0].context.includes('PlayAdditiveAnimation'), '上下文保留原始大小写');
  } finally {
    index.Dispose();
  }
});

test('searchIndex: utf16=false 匹配 UTF-8', () => {
  const root = freshDir('search-utf8');
  const idxPath = makeEnv(root, {
    'Data/0': { 'a.json': Buffer.from('{"name":"idle_floating"}', 'utf8') },
  });

  const index = new Index(idxPath);
  try {
    const r = searchIndex(index, 'idle_floating', { utf16: false });
    check(r.hits.length === 1, 'UTF-8 模式命中');
    check(r.hits[0].context.includes('idle_floating'), 'UTF-8 上下文正确');
  } finally {
    index.Dispose();
  }
});

test('searchIndex: contextChars=0 时不做上下文', () => {
  const root = freshDir('search-noctx');
  const idxPath = makeEnv(root, { 'Data/0': { 'a.ao': utf16('idle_floating\n') } });

  const index = new Index(idxPath);
  try {
    const r = searchIndex(index, 'idle_floating', { contextChars: 0 });
    check(r.hits.length === 1, '仍能命中');
    check(r.hits[0].context === null, 'context 为 null');
  } finally {
    index.Dispose();
  }
});

test('searchIndex: 无命中时返回空结果', () => {
  const root = freshDir('search-miss');
  const idxPath = makeEnv(root, { 'Data/0': { 'a.ao': utf16('hello\n') } });

  const index = new Index(idxPath);
  try {
    const r = searchIndex(index, 'not-present-anywhere');
    check(r.hits.length === 0, '无命中');
    check(r.scanned === 1, '仍然扫描了文件');
    check(typeof r.elapsedMs === 'number', 'elapsedMs 是数字');
  } finally {
    index.Dispose();
  }
});

test('searchIndex: 多个文件共享同一 offset 时全部命中', () => {
  const root = freshDir('search-shared-offset');
  const shared = utf16('shared idle_floating content\n');
  const idxPath = makeEnv(root, { 'Data/0': { 'a.ao': shared } });

  // 手工把同一份内容登记成三个路径（客户端对内容相同的资源做去重，
  // 多个 rig.amd 会指向同一块数据）
  const index = new Index(idxPath);
  try {
    const base = index.TryGetFile('a.ao');
    for (const alias of ['b.ao', 'c.ao']) {
      const hash = index.NameHash(alias);
      const clone = Object.create(Object.getPrototypeOf(base));
      Object.assign(clone, base, { Path: alias, PathHash: hash });
      index.Files.set(hash, clone);
    }

    const r = searchIndex(index, 'idle_floating', { contextChars: 0 });
    const paths = r.hits.map(h => h.path).sort();
    check(paths.length === 3, `三个别名都应命中，实际 ${paths.length}`);
    check(
      paths.join(',') === 'a.ao,b.ao,c.ao',
      `命中的是 a.ao/b.ao/c.ao，实际 ${paths.join(',')}`,
    );
  } finally {
    index.Dispose();
  }
});

test('Bundle.ReadRanges: 跨分块区间与逐字节读取一致', () => {
  const root = freshDir('readranges');
  // 内容超过一个分块（合成 bundle 的 chunkSize 是 256KB），确保跨块
  const big = Buffer.alloc(600 * 1024);
  for (let i = 0; i < big.length; i++) big[i] = i % 251;
  const idxPath = makeEnv(root, { 'Data/0': { 'big.bin': big, 'small.bin': Buffer.from('tail\n') } });

  const index = new Index(idxPath);
  const reader = new BundleReader(index);
  try {
    const record = index.TryGetFile('big.bin');
    check(record.Size === big.length, '文件大小正确');

    // 跨分块的区间
    const slice = reader.read(record);
    check(slice.equals(big), '整文件读取与原始内容一致');

    // 一次取多个不连续区间
    const bundle = index.bundleFactory.GetBundle(record.BundleRecord);
    const ranges = [
      { offset: 0, length: 10 },
      { offset: 256 * 1024 - 5, length: 10 },  // 跨第一个分块边界
      { offset: 500 * 1024, length: 20 },
    ];
    const got = bundle.ReadRanges(ranges);
    check(got.length === 3, '返回三个区间');
    ranges.forEach((r, i) => {
      check(got[i].equals(big.subarray(r.offset, r.offset + r.length)), `区间 ${i} 内容正确`);
    });
    bundle.Dispose();
  } finally {
    reader.dispose();
    index.Dispose();
  }
});

test('Bundle.ReadRanges: 空区间与越界', () => {
  const root = freshDir('readranges-edge');
  const idxPath = makeEnv(root, { 'Data/0': { 'a.ao': utf16('abc\n') } });

  const index = new Index(idxPath);
  const reader = new BundleReader(index);
  try {
    const record = index.TryGetFile('a.ao');
    const bundle = index.bundleFactory.GetBundle(record.BundleRecord);

    const empty = bundle.ReadRanges([{ offset: 0, length: 0 }]);
    check(empty[0].length === 0, '零长度区间返回空 buffer');

    let threw = false;
    try {
      bundle.ReadRanges([{ offset: 100, length: 10 }]);
    } catch {
      threw = true;
    }
    check(threw, '越界区间抛错');
    bundle.Dispose();
  } finally {
    reader.dispose();
    index.Dispose();
  }
});

// ---------- 运行 ----------

let passed = 0;
for (const { name, fn } of tests) {
  try {
    fn();
    console.log(`ok   ${name}`);
    passed++;
  } catch (e) {
    console.error(`FAIL ${name}`);
    console.error(`     ${e.message}`);
  }
}

console.log(`\n${passed}/${tests.length} tests passed, ${checks} checks total`);
process.exit(passed === tests.length ? 0 : 1);
