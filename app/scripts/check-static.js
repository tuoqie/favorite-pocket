/**
 * L0 静态检查脚本（零窗口启动、零网络连接、零字节码污染）
 * 检查范围严格限定在项目源码、测试与辅助脚本：
 *   包含：app/src/、app/scripts/、app/test/、app/package.json、agent-push-demo.py、测试工具/
 *   排除：release/、backups/、data/、runtime/、node_modules/、.git/、__pycache__/
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { execFileSync } = require('child_process');

const t0 = Date.now();
const appRoot = path.resolve(__dirname, '..');
const workspaceRoot = path.resolve(appRoot, '..');

const EXCLUDED_DIR_NAMES = new Set([
  'release',
  'backups',
  'data',
  'runtime',
  'node_modules',
  '.git',
  '__pycache__',
  'dist',
  'build',
  'out'
]);

const errors = [];
let checkedJsCount = 0;
let checkedHtmlCount = 0;
let checkedPyCount = 0;
let checkedPs1Count = 0;
let checkedRequireCount = 0;

function collectSourceFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (EXCLUDED_DIR_NAMES.has(ent.name)) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      collectSourceFiles(full, out);
    } else if (ent.isFile()) {
      out.push(full);
    }
  }
  return out;
}

function resolveLocalRequire(fromFile, reqSpec) {
  const base = path.resolve(path.dirname(fromFile), reqSpec);
  const candidates = [
    base,
    `${base}.js`,
    `${base}.json`,
    path.join(base, 'index.js')
  ];
  for (const c of candidates) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
  }
  return null;
}

// 1. 校验 app/package.json
const pkgPath = path.join(appRoot, 'package.json');
try {
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  const mainEntry = path.resolve(appRoot, pkg.main || '');
  if (!fs.existsSync(mainEntry)) {
    errors.push(`[package.json] main 入口文件不存在: ${pkg.main}`);
  }
  if (String(pkg.scripts?.test || '').includes('pack-portable')) {
    errors.push('[package.json] 自动化 test 命令严禁连带触发正式打包脚本 pack-portable.js');
  }
} catch (err) {
  errors.push(`[package.json] JSON 解析失败: ${err.message}`);
}

try {
  require('./check-test-entries').checkTestEntries(appRoot, require('./run-isolated').groups);
} catch (err) {
  errors.push('[测试隔离] ' + err.message);
}

// 2. 收集限定范围内的源码文件
const targetFiles = [
  ...collectSourceFiles(path.join(appRoot, 'src')),
  ...collectSourceFiles(path.join(appRoot, 'scripts')),
  ...collectSourceFiles(path.join(appRoot, 'test')),
  ...collectSourceFiles(path.join(workspaceRoot, '测试工具')),
  path.join(workspaceRoot, 'agent-push-demo.py')
].filter((fp) => fs.existsSync(fp));

try {
  errors.push(...require('./check-project-rules').checkProjectRules(appRoot, targetFiles));
} catch (err) {
  errors.push('[项目规则] ' + err.message);
}

const pyFiles = [];
const ps1Files = [];

for (const fp of targetFiles) {
  const rel = path.relative(workspaceRoot, fp).split(path.sep).join('/');
  // 确保没有任何受排除目录混入
  const topSeg = rel.split('/')[0];
  if (EXCLUDED_DIR_NAMES.has(topSeg)) {
    errors.push(`[范围越界] 静态检查误扫入了排除目录: ${rel}`);
    continue;
  }

  const ext = path.extname(fp).toLowerCase();
  if (ext === '.js') {
    checkedJsCount++;
    const code = fs.readFileSync(fp, 'utf8');
    try {
      new vm.Script(code, { filename: rel });
    } catch (err) {
      errors.push(`[JS语法错误] ${rel}: ${err.message}`);
      continue;
    }

    // 剥离单行与多行注释后再扫描本地相对路径 require()，避免把代码注释中的示例文本误判为真实调用
    const codeWithoutComments = code
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    const reqMatches = codeWithoutComments.matchAll(/\brequire\(\s*['"](\.\.?\/[^'"]+)['"]\s*\)/g);
    for (const m of reqMatches) {
      const spec = m[1];
      checkedRequireCount++;
      const resolved = resolveLocalRequire(fp, spec);
      if (!resolved) {
        errors.push(`[失效本地引用] ${rel} -> require('${spec}') 目标文件不存在`);
      }
    }
  } else if (ext === '.html') {
    checkedHtmlCount++;
    const html = fs.readFileSync(fp, 'utf8');
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
    if (scripts.length === 0) {
      errors.push(`[HTML检查] ${rel}: 未找到内联 <script> 脚本块`);
    }
    scripts.forEach((sc, idx) => {
      try {
        new vm.Script(sc, { filename: `${rel}#script-${idx + 1}` });
      } catch (err) {
        errors.push(`[HTML内联JS语法错误] ${rel}#script-${idx + 1}: ${err.message}`);
      }
    });
  } else if (ext === '.py') {
    pyFiles.push({ fp, rel });
  } else if (ext === '.ps1') {
    ps1Files.push({ fp, rel });
  }
}

// 3. Python AST 纯静态语法校验（不产生 __pycache__、不导入第三方库）
if (pyFiles.length > 0) {
  try {
    const pyCheckScript = [
      'import ast, json, sys',
      'files = json.loads(sys.stdin.read())',
      'errs = []',
      'for item in files:',
      '    try:',
      '        with open(item["fp"], "r", encoding="utf-8") as f:',
      '            ast.parse(f.read(), filename=item["rel"])',
      '    except SyntaxError as e:',
      '        errs.append(f"{item[\'rel\']}:{e.lineno}: {e.msg}")',
      'print(json.dumps(errs, ensure_ascii=False))'
    ].join('\n');

    const out = execFileSync('python', ['-I', '-S', '-B', '-X', 'utf8', '-c', pyCheckScript], {
      input: JSON.stringify(pyFiles),
      encoding: 'utf8',
      windowsHide: true,
      timeout: 8000
    });
    checkedPyCount = pyFiles.length;
    const pyErrs = JSON.parse(out.trim() || '[]');
    for (const pe of pyErrs) {
      errors.push(`[Python语法错误] ${pe}`);
    }
  } catch (err) {
    errors.push(`[Python静态检查执行失败] ${err.message}`);
  }
}

// 4. PowerShell 测试脚本语法与隔离红线静态校验
for (const item of ps1Files) {
  checkedPs1Count++;
  const raw = fs.readFileSync(item.fp, 'utf8');
  if (/Invoke-RestMethod\s+-Uri\s+['"]https?:\/\/127\.0\.0\.1:17890/i.test(raw)) {
    errors.push(`[隔离违规] ${item.rel} 仍硬编码直连正式版 17890 端口发送测试请求`);
  }
  if (process.platform === 'win32') {
    try {
      const psAstCmd = `
        $tokens = $null; $errs = $null;
        [void][System.Management.Automation.Language.Parser]::ParseFile('${item.fp.replace(/'/g, "''")}', [ref]$tokens, [ref]$errs);
        if ($errs -and $errs.Count -gt 0) {
          $errs | ForEach-Object { Write-Output $_.Message };
          exit 2
        }
      `;
      execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psAstCmd], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 8000
      });
    } catch (err) {
      errors.push(`[PowerShell语法错误] ${item.rel}: ${(err.stdout || err.message || '').toString().trim()}`);
    }
  }
}

const elapsedMs = Date.now() - t0;

if (errors.length > 0) {
  console.error(`[L0-FAIL] 静态检查发现 ${errors.length} 处问题（耗时 ${elapsedMs}ms）：`);
  for (const e of errors) {
    console.error('  ✗', e);
  }
  process.exit(1);
}

console.log(
  `[PASS] L0 静态检查通过（JS: ${checkedJsCount}, HTML: ${checkedHtmlCount}, Python: ${checkedPyCount}, PS1: ${checkedPs1Count}, 本地引用: ${checkedRequireCount}，已排除 release/backups/data/runtime/node_modules，耗时 ${elapsedMs}ms）`
);
