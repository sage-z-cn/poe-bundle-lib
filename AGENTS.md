# AGENTS.md

TypeScript 重写的 Path of Exile `*.bundle.bin` / `Content.ggpk` 文件操作库。

## 平台与运行

- **仅 Windows**（`package.json` `"os": ["win32"]`），Node.js >= 20
- `oo2core.dll`（Oodle 压缩库）**必须存在**。搜索逻辑（`Oodle.ts` `loadLibrary`）：
  - 候选目录依次为：包根 `libs/` → `cwd/libs/` → `cwd` → Electron `resourcesPath`（含其 `libs/`） → Node/Electron exe 目录，最后按裸名走 OS 搜索路径
  - **asar 内路径自动跳过**：`fs.existsSync` 在 Electron patched fs 下对 asar 虚拟文件返回 true，但系统 LoadLibrary 读不了 asar——含 `app.asar` 的候选会自动映射到 `app.asar.unpacked`，映射不存在则跳过
  - 单个候选 `koffi.load` 失败（损坏/架构不符）时**继续尝试下一候选**，不会中断
- 构建：`npm run build`（仅 `tsc`），输出到 `dist/`
- 测试：`npm test`（合成 index 写回 + dds 往返两组用例）；`npm run test:real` 需真实客户端文件

## 架构

```
src/
├── BundleReader.ts       # 复用 Bundle 实例的批量读取器（按 bundle 分组，避免重复读盘）
├── search.ts             # 索引全文搜索（BundleReader + 按需解压 + Buffer 匹配）
├── Oodle.ts              # koffi FFI 封装原生 Oodle 压缩/解压
├── Bundle.ts             # *.bundle.bin 读写（60 字节头 + 分块 Oodle 压缩）
├── Index.ts              # _.index.bin 解析（BundleRecord/FileRecord/DirectoryRecord + 哈希函数）
├── records/
│   ├── BundleRecord.ts   # bundle 条目（Path, UncompressedSize, BundleIndex）
│   └── FileRecord.ts     # 文件条目（PathHash, BundleRecord, Offset, Size → Read/Write）
├── nodes/                # 文件树（ITreeNode, DirectoryNode, FileNode）
├── IBundleFactory.ts     # bundle 访问工厂接口
├── DriveBundleFactory.ts # 磁盘文件系统实现（读写 Bundles2/ 目录）
├── ggpk/                 # Content.ggpk 格式（GGPK → DirectoryRecord → FileRecord → FreeRecord）
├── bundled/              # BundledGGPK：GGPK + Index 一体化，bundle 数据直接存 GGPK 内部
├── dds/                  # DDS 纹理解码/文字叠加（@napi-rs/canvas 可选依赖，惰性加载）
└── main.ts               # 统一导出入口（不含 dds，经 "poe-bundle-lib/dds" 子路径导出）
```

## 关键细节

### ESM 与导入

`"type": "module"`，`moduleResolution: "NodeNext"`。源文件中导入必须带 `.js` 扩展名：

```ts
import { Bundle } from './Bundle.js';  // 正确，即使源文件是 .ts
import { Bundle } from './Bundle';     // 错误
```

### Oodle 生命周期

```ts
import { Initialize, Settings, Compress, Decompress, Release } from 'poe-bundle-lib/oodle';
Initialize(new Settings({ chunkSize: 256 * 1024, compressor: Compressor.Leviathan }));
// ... 使用 Compress/Decompress ...
Release();  // 释放预分配内存
```

`Initialize` 必须在使用任何压缩/解压函数前调用。`Bundle.readChunks()` 内部自动调用 `Initialize`。

### Index 生命周期

```ts
const index = new Index('Bundles2/_.index.bin');  // 自动 ParsePaths()
const file = index.TryGetFile('Art/Textures/example.dds');
// ... 修改文件 ...
index.Save();   // 必须调用，否则 Dispose 会 warn
index.Dispose();
```

- 构造函数默认 `parsePaths: true`，会立即解析文件路径
- `Save()` 序列化全部记录并写回 `_.index.bin`，同时删除空 custom bundle
- `Dispose()` 前未 `Save()` → 控制台警告

### Bundle 写入流程（FileRecord.Write）

FileRecord 写入是批量延迟的：
1. `Write()` 调用 `Index.GetBundleToWrite()` 获取或创建 `LibGGPK3/N` custom bundle
2. 数据追加到 `_BundleStreamToWrite`（内存缓冲区）
3. 缓冲区满（>= `MaxBundleSize`，默认 200MB）时自动 `Save()`
4. **最终必须调用 `Index.Save()`** 持久化所有变更

### GGPK（Content.ggpk）操作

```ts
const ggpk = new GGPK('Content.ggpk');       // fs.openSync('r+'), 解析 FD
const root = ggpk.root;                      // DirectoryRecord
ggpk.renewHashes();                          // 更新目录 SHA-256 哈希
ggpk.dispose();                              // 自动 renewHashes() + flush + close
```

- 基于**文件描述符**的随机访问 I/O（`fs.readSync`/`fs.writeSync`），不是 Stream
- `dispose()` 自动调用 `renewHashes()`（但**跳过 root 及其直接子目录**，避免触发游戏补丁检查）
- 空闲空间管理：FreeRecord 链表 + `findBestFreeRecord()` + `fastCompact()`
- **FreeRecord 磁盘布局**：`[length:4][tag:4][nextFreeOffset:8]`——next 指针位于 **offset+8**（不是 +4）。曾因移植笔误写到 +4（tag 字段），导致当次会话正常、下次打开报 `Invalid record tag`
- **链表损坏容错**：头节点或后续节点懒加载失败（第三方补丁工具写坏的 GGPK 常见）时，视链表到此结束并把修复持久化写回磁盘，不抛错；丢失的尾部空闲空间只是无法复用的空洞，不影响文件树
- 记录标签：GGPK (0x4B504747), PDIR (0x52494450), FILE (0x454C4946), FREE (0x45455246)

### BundledGGPK

继承 GGPK，构造时自动在 GGPK 内定位 `Bundles2/_.index.bin` 并创建 Index：

```ts
const ggpk = new BundledGGPK('Content.ggpk', false); // parsePaths 延迟
const file = ggpk.Index.TryGetFile('Metadata/StatDescriptions.dat');
ggpk.Dispose();  // 自动 saveIndex() + Index.Dispose() + GGPK.dispose()
```

### MurmurHash64A 与 FNV1a64Hash

Index 通过第一个目录的 `PathHash` 值自动检测哈希算法：
- `0xF42A94E69CFF42FEn` → MurmurHash64A（新版，**先转小写**）
- `0x07E47507B4A92E53n` → FNV1a64Hash（旧版）

### dds 与 @napi-rs/canvas（可选依赖）

`@napi-rs/canvas`（~37MB 多平台二进制）仅 dds 功能需要，已从 `dependencies` 移到 `devDependencies`（保留编译期类型）：`dds/RgbaSurface.ts`、`dds/TextLayer.ts` 通过 `createRequire` **惰性加载**，未安装时首次调用抛出带安装指引的错误。不使用 dds 的消费者（如 POE Bench 打包）不会把它带进产物。

### 批量读取与全文搜索

两个模块解决同一个问题：**`FileRecord.Read()` 的代价是读整个 bundle**。

`Read()` 内部经 bundleFactory 新建 `Bundle`，磁盘实现的构造函数会
`fs.readFileSync` 整个 bundle 文件（常见 16MB，大的 400MB+）。连续读同一 bundle
的 N 个文件就要把这个文件完整读 N 遍——扫 9 万个 `.ao` 只有 20 文件/秒，全量 80 分钟。

#### `BundleReader`（`src/BundleReader.ts`）

复用 `Bundle` 实例的批量读取器，用完必须 `dispose()`：

```ts
const reader = new BundleReader(index);
try {
  const contents = reader.readMany(records);   // Map<path, Buffer>
} finally {
  reader.dispose();
}
```

- `read(record)` / `readMany(records)`：按 bundle 分组，每包只实例化一次。
  `readMany` 在文件数 ≥ 4 时整包解压后切片，否则逐文件解压（避免为一个 400MB 的
  包分配整块内存）。
- `bundleContent(record)`：拿整包内容，自己切片。扫描同一包内多个文件时最省。
- `readFiles(records)`：**搜索用的最优路径**，见下。

#### `Bundle.ReadRanges()`（`src/Bundle.ts`）

一次解压多个不连续区间，同一分块被多个区间命中时只解压一次。这是按需读取的基础：
搜索时一个 bundle 里只有少部分文件要查，整包解压会多解出 2–3 倍数据
（实测默认白名单下 3748MB → 428MB）。

不要用 `ReadSliceWithoutCache()` 循环取多个文件——它每个文件都重新解压命中的分块，
实测比整包慢 24 倍（140 秒 vs 5.7 秒）。

#### `searchIndex()`（`src/search.ts`）

```ts
const result = searchIndex(index, 'idle_floating', {
  extensions: ['ao', 'act'],       // 覆盖默认白名单
  pathPrefixes: ['metadata/items'], // 收窄目录
  contextChars: 400,                // 0 表示不要上下文
  ignoreCase: false,
  utf16: true,                      // 默认按 UTF-16LE 字节匹配
});
// result.hits: { path, offset, context }[]
```

实现上的四个关键点（改之前先读，都是实测踩出来的）：

1. **枚举走 `index.Files`，不走 `ITreeNode.RecurseTree`。** 后者递归整棵树
   （125 万节点，1.4 秒），前者直接遍历文件表（18 毫秒）。
2. **按需解压**：`readFiles()` → `ReadRanges()`，只解压目标文件覆盖的分块。
3. **在 Buffer 上匹配**，不先 `toString`。只有命中项才解码取上下文。
4. **多个文件可以共享同一 offset/size**：客户端会把内容完全相同的资源去重成一条
   数据（多个 `rig.amd` 指向同一块）。按 offset 二分定位文件时必须把同 offset 的
   别名全部收下，只取一个会漏掉其余。

`DEFAULT_TEXT_EXTENSIONS` 只收 `ao act ot epk amd txt json csv`。**不含**
`mat` / `pet` / `trl` / `fxgraph`：它们是纯数据格式，不引用其它资源，查引用关系用
不上，但体积很大（`mat` 1.6GB、`pet` 与 `fxgraph` 各 0.5GB），放进来会让每次搜索
多解压 2GB、多花 4 秒。也不含 `smd`（二进制网格，可打印字符 43%）与
`dat` / `datc64`（二进制数据表，8%）。

#### 上下文提取的三个边界

`extractContext()` 必须同时卡住，否则输出会串到相邻文件或乱码：

- **文件边界**：bundle 内文件首尾相接，不裁剪会把前后两个文件的内容一起解出来。
- **2 字节对齐**：UTF-16LE 码元两字节一组。对齐基准必须是**文件起点**而不是
  bundle 起点——文件自身可能落在 bundle 的奇数偏移上，按绝对偏移对齐反而会把
  整个文件错开一个字节。
- **行边界**：起点落在行中间时首行是半截，丢掉；终点同理。

#### 命令行入口（`scripts/scan.mjs`）

只是 `searchIndex()` 的参数解析与输出排版，不含搜索逻辑：

```bash
node scripts/scan.mjs idle_floating
node scripts/scan.mjs -e ao,act -p metadata/items parent_ao
node scripts/scan.mjs -n 3 -c 600 AddEffectVoidborn
node scripts/scan.mjs -l -p metadata/items/armours/bodyarmours/corecosmic
node scripts/scan.mjs --dump <路径>
```

耗时构成（真实客户端，默认白名单 11.5 万文件）：`Index` 构造 3.4 秒 + 解压 2.7 秒。
构造是大头，因为 `_.index.bin` 有 125 万条记录；这个成本无法在库内规避，
需要反复查询时请在同一个 `Index` 实例上多次调用 `searchIndex()`。

### 命名约定

- 类/枚举：`PascalCase`；方法/属性：`camelCase`
- 内部字段前缀 `_`：`_Path`, `_Files`, `_Bundles`, `_BundleToWrite`, `_fd`
- Bundle.ts 使用 `private` 前缀命名：`privateHeader`
- 类型鸭子判断：代码中多处用 `'Record' in node`、`'dataLength' in record` 代替 `instanceof`

### 注意事项

- `FileRecord.Read()` 可能调用 `bundle.Dispose()`，生命周期由调用方管理
- Bundle header 保留多个 `unknown` 字段（`unknown`, `unknown3-6`），来自 C# 原版
- `Bundle.Save()` 传 `Compressor.Invalid` 保持现有压缩器不变
- `Index.ReplaceFromEntries` 和 `Index.ReplaceFromDisk` 在 `count > 0` 时默认自动 `saveIndex`
- GGPK `DirectoryRecord` 中的文件路径以 `/` 分隔，根节点没有 name
