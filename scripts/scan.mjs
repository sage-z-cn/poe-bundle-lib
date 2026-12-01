#!/usr/bin/env node
/**
 * 客户端资源探查的命令行入口：在 `Bundles2/_.index.bin` 里按关键字全文搜索。
 *
 * 核心逻辑在库的 `searchIndex()`（`src/search.ts`），这里只负责参数解析与输出排版。
 * 两者分开的原因：搜索能力对任何消费方都有用（例如补丁工具需要确认资源存在、
 * 被谁引用），而参数解析与终端排版只是本仓库的调试便利。
 *
 *   node scripts/scan.mjs idle_floating
 *   node scripts/scan.mjs -e ao,act -p metadata/items parent_ao
 *   node scripts/scan.mjs -n 5 -c 600 AddEffectVoidborn
 *   node scripts/scan.mjs -l -p metadata/items/armours/bodyarmours/corecosmic
 *   node scripts/scan.mjs --dump metadata/items/armours/bodyarmours/corecosmicarmour/corecosmicarmourbodyint.ao
 */

import fs from 'node:fs';
import { Index, searchIndex, DEFAULT_TEXT_EXTENSIONS } from '../dist/main.js';

const DEFAULT_INDEX = 'D:/WeGameApps/rail_apps/流放之路(511)/Bundles2/_.index.bin';

const USAGE = `用法: node scripts/scan.mjs [选项] <关键字>

在客户端资源里做全文搜索。

选项:
  -e, --ext <列表>      只看这些扩展名，逗号分隔（如 ao,act,epk）
  -p, --prefix <前缀>   只看路径以此开头的文件（可重复）
  --index <路径>        _.index.bin 路径，默认 ${DEFAULT_INDEX}
  -n, --show <数量>     打印前多少个命中项的上下文，0 表示只列路径（默认 0）
  -c, --chars <字符数>  上下文各取多少字符（默认 400）
  -i, --ignore-case     大小写不敏感（需解码比较，明显更慢）
  --utf8                按 UTF-8 匹配而非 UTF-16LE
  -l, --list            不搜内容，只按选项列出匹配路径
  --dump <路径>         直接打印单个文件的全文（不搜索）
  -h, --help            显示本帮助

默认只搜这些扩展名: ${DEFAULT_TEXT_EXTENSIONS.join(', ')}

示例:
  node scripts/scan.mjs idle_floating
  node scripts/scan.mjs -e ao,act -p metadata/items parent_ao
  node scripts/scan.mjs -n 3 -c 600 AddEffectVoidborn
  node scripts/scan.mjs -l -p metadata/items/armours/bodyarmours/corecosmic
`;

function parseArgs(argv) {
  const opts = {
    keyword: null,
    extensions: null,
    prefixes: [],
    index: DEFAULT_INDEX,
    show: 0,
    chars: 400,
    ignoreCase: false,
    utf16: true,
    listOnly: false,
    dump: null,
  };

  const splitList = v => v.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`选项 ${a} 缺少参数`);
      return v;
    };
    switch (a) {
      case '-e': case '--ext': opts.extensions = splitList(next()); break;
      case '-p': case '--prefix': opts.prefixes.push(next().toLowerCase().replace(/^\/+/, '')); break;
      case '--index': opts.index = next(); break;
      case '-n': case '--show': opts.show = Number(next()); break;
      case '-c': case '--chars': opts.chars = Number(next()); break;
      case '-i': case '--ignore-case': opts.ignoreCase = true; break;
      case '--utf8': opts.utf16 = false; break;
      case '-l': case '--list': opts.listOnly = true; break;
      case '--dump': opts.dump = next(); break;
      case '-h': case '--help': process.stdout.write(USAGE); process.exit(0); break;
      default:
        if (a.startsWith('-')) throw new Error(`未知选项: ${a}`);
        if (opts.keyword !== null) throw new Error(`只接受一个关键字，多余参数: ${a}`);
        opts.keyword = a;
    }
  }

  if (opts.keyword === null && !opts.listOnly && !opts.dump) {
    process.stderr.write(USAGE);
    process.exit(1);
  }
  return opts;
}

function printContext(context) {
  for (const line of context.split('\n')) {
    const clean = line.replace(/\r/g, '');
    if (clean.trim()) console.log(`    ${clean}`);
  }
  console.log();
}

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (e) {
    // 参数错误是用户输入问题，打堆栈只会淹没真正的原因
    process.stderr.write(`${e.message}\n\n${USAGE}`);
    process.exit(1);
  }

  if (!fs.existsSync(opts.index)) {
    process.stderr.write(`找不到索引文件: ${opts.index}\n`);
    process.exit(1);
  }

  const started = Date.now();
  const index = new Index(opts.index, { parsePaths: true });

  try {
    // 单文件全文打印：不搜索，直接读出来
    if (opts.dump) {
      const record = index.TryGetFile(opts.dump);
      if (!record) {
        process.stderr.write(`找不到文件: ${opts.dump}\n`);
        process.exit(1);
      }
      process.stdout.write(record.Read().toString(opts.utf16 ? 'utf16le' : 'utf8').replace(/^\uFEFF/, ''));
      return;
    }

    // 只列路径：借 searchIndex 的同一套过滤规则，关键字传空串恒命中
    if (opts.listOnly) {
      const result = searchIndex(index, '', {
        extensions: opts.extensions ?? undefined,
        pathPrefixes: opts.prefixes,
        contextChars: 0,
      });
      for (const hit of result.hits) console.log(hit.path);
      process.stderr.write(
        `\n${result.scanned} 个文件（${result.bundles} 个 bundle），用时 ${Date.now() - started}ms\n`,
      );
      return;
    }

    const result = searchIndex(index, opts.keyword, {
      extensions: opts.extensions ?? undefined,
      pathPrefixes: opts.prefixes,
      utf16: opts.utf16,
      ignoreCase: opts.ignoreCase,
      contextChars: opts.chars,
    });

    result.hits.forEach((hit, i) => {
      console.log(hit.path);
      if (i < opts.show && hit.context !== null) printContext(hit.context);
    });

    process.stderr.write(
      result.hits.length === 0
        ? `\n扫描 ${result.scanned} 个文件（${result.bundles} 个 bundle），未命中，用时 ${Date.now() - started}ms\n`
        : `\n扫描 ${result.scanned} 个文件（${result.bundles} 个 bundle），命中 ${result.hits.length} 个，用时 ${Date.now() - started}ms\n`,
    );
  } finally {
    index.Dispose();
  }
}

try {
  main();
} catch (e) {
  process.stderr.write(`${e.stack ?? e.message}\n`);
  process.exit(1);
}
