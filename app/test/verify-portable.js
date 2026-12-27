'use strict';
require('../scripts/test-sandbox').assertTestSandbox();
// 只对本次测试创建的微型假项目运行打包命令。假项目的 npm test 只写一条测试记录。
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const test = require('node:test');
const assert = require('node:assert/strict');
const {spawnSync} = require('node:child_process');
const {resolveRuntimeEnvConfig} = require('../src/main/env-config');
const appName = '收藏口袋-win32-x64';
const exeName = '收藏口袋.exe';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pocket-test-pack-'));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true, maxRetries:3}));
  const p = (...parts) => path.join(dir, ...parts);
  const put = (name, content) => {
    fs.mkdirSync(path.dirname(p(name)), {recursive:true});
    fs.writeFileSync(p(name), content);
  };
  put('app/scripts/pack-portable.js', fs.readFileSync(path.resolve(__dirname, '../scripts/pack-portable.js')));
  put('app/package.json', JSON.stringify({name:'pocket-test', version:'1.0.0', main:'src/main/main.js',
    scripts:{test:'node check.js',pack:'node scripts/pack-portable.js'}}));
  put('app/check.js', "const fs=require('node:fs');fs.appendFileSync('tested.txt','once\\n');if(fs.existsSync('fail.txt'))process.exit(17)");
  put('app/python/requirements.lock', 'verified dependency lock');
  put('app/python/README.md', 'installation guide');
  put('app/scripts/install-python-runtime.py', '# installer');
  put('app/python/runtime/Scripts/python.exe', 'host-specific environment');
  put('app/src/main/main.js', '// fake staged program');
  put('app/src/main/transcription-policy.json', '{"segmentSeconds":37}');
  put('app/src/main/private.json', 'exclude this unrelated file');
  put('app/src/main/env-config.js', '// dummy env');
  put('app/src/main/preload.js', '// dummy preload');
  put('app/src/renderer/index.html', '<p>fake renderer</p>');
  put('app/node_modules/electron/dist/electron.exe', 'dummy runtime');
  put('app/node_modules/electron/dist/resources/default_app.asar', 'unused');
  put('app/node_modules/sample/index.js', 'dummy dependency');
  put('app/src/main/__pycache__/example.pyc', 'compiled');
  put('app/node_modules/sample/__pycache__/old.pyc', 'compiled');
  put('启动收藏口袋.bat', 'custom launcher');
  put('release/' + appName + '/data/tasks.json', '[{"id":"keep-my-note"}]');
  put('release/' + appName + '/' + exeName, 'old program');
  put('data/images/old.png', 'my original image');
  put('backups/keep', 'my backup');
  const original = () => {
    for (const [file, expected] of [
      ['release/' + appName + '/data/tasks.json', '[{"id":"keep-my-note"}]'],
      ['release/' + appName + '/' + exeName, 'old program'],
      ['启动收藏口袋.bat', 'custom launcher'], ['data/images/old.png', 'my original image'], ['backups/keep', 'my backup']
    ]) {
      assert(fs.existsSync(p(file)), '原有文件被删除 ' + file);
      assert.equal(fs.readFileSync(p(file),'utf8'), expected, '原有文件被覆盖 ' + file);
    }
  };
  const run = (args = [], preload = []) => {
    const env = {...require('../scripts/test-sandbox').childEnvironment(dir), NPM_CONFIG_OFFLINE:'true', NPM_CONFIG_UPDATE_NOTIFIER:'false'};
    const r = spawnSync(process.execPath, [...preload, p('app/scripts/pack-portable.js'), ...args], {
      cwd:p('app'),env, encoding:'utf8', windowsHide:true, timeout:30000
    });
    if (r.error) throw r.error;
    return {code:r.status, output:r.stdout + r.stderr};
  };
  const stages = () => fs.readdirSync(p('release')).filter(n => n.startsWith('.staging-')).map(n => p('release', n));
  return {dir,p,put,run,stages,original};
}

test('便携版缺少离线材料时明确阻止打包，不会交付缺少转写环境的程序', t => {
  const f = fixture(t);
  const run = f.run(['--embedded']);
  assert.notEqual(run.code, 0);
  assert.match(run.output, /POCKET_PORTABLE_KIT/);
  assert.deepEqual(f.stages(), []);
  f.original();
});

test('便携构建拒绝缺少或被替换的 TAS 压缩包与残缺组件，剔除旧 FFmpeg', t => {
  const f = fixture(t);
  const check = String.raw`
import pathlib, runpy, sys, zipfile
root = pathlib.Path(sys.argv[1])
builder = runpy.run_path(sys.argv[2])
def reject(fn, expected):
    try:
        fn()
    except (FileNotFoundError, ValueError) as exc:
        assert expected in str(exc), exc
    else:
        raise AssertionError(expected)
archive = root / 'tas-ffmpeg-9.0.2-win64.zip'
reject(lambda: builder['verify_tas_archive'](archive), 'tas-ffmpeg')
archive.write_bytes(b'wrong')
reject(lambda: builder['verify_tas_archive'](archive), 'SHA-256')
wheel = root / 'imageio_ffmpeg-0.8.2-py3-none-win_amd64.whl'
old = 'imageio_ffmpeg/binaries/ffmpeg-win-x86_64-v9.0.2.exe'
record = 'imageio_ffmpeg-0.8.2.dist-info/RECORD'
with zipfile.ZipFile(wheel, 'w') as z:
    z.writestr(old, b'old')
    z.writestr('imageio_ffmpeg/__init__.py', b'wrapper')
    z.writestr(record, old + ',,3\nimageio_ffmpeg/__init__.py,,7\n')
target = root / 'runtime'
builder['install_wheels']([wheel], target)
site = target / 'Scripts/Lib/site-packages'
assert not (site / old).exists()
assert (site / record).read_text().splitlines() == ['imageio_ffmpeg/__init__.py,,7']
assert (site / 'imageio_ffmpeg/__init__.py').read_bytes() == b'wrapper'
bin_dir = target / 'Scripts/ffmpeg-tas'
bin_dir.mkdir()
(bin_dir / 'ffmpeg.exe').write_bytes(b'partial')
reject(lambda: builder['verify_tas_files'](bin_dir), 'TAS')
`;
  const result = spawnSync('python', ['-I', '-B', '-X', 'utf8', '-c', check, f.dir,
    path.resolve(__dirname, '../scripts/build-embedded-python.py')], {
    cwd:f.dir, env:require('../scripts/test-sandbox').childEnvironment(f.dir),
    encoding:'utf8', windowsHide:true, timeout:30000
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr);
  f.original();
});

test('日常入口只启动本项目的正式程序，不关闭进程或继承测试环境', t => {
  const f = fixture(t);
  const calls = [];
  const childProcess = {
    execFileSync: file => calls.push({file}),
    spawn: (file, args, options) => {
      calls.push({file, args, options});
      return {unref() {}};
    }
  };
  const env = {
    APPDATA: 'user-profile', POCKET_ENV: 'test', POCKET_HEADLESS_TEST: '1',
    POCKET_TEST_DATA_DIR: 'test-copy', POCKET_ISOLATED_MODE: '1',
    ELECTRON_RUN_AS_NODE: '1', NODE_OPTIONS: '--trace-warnings'
  };
  const script = fs.readFileSync(path.resolve(__dirname, '../scripts/restart-pocket.js'), 'utf8');
  require('node:vm').runInNewContext(script, {
    __dirname: f.p('app/scripts'), process: {env}, setTimeout: run => run(),
    require(name) {
      if (name === 'child_process' || name === 'node:child_process') return childProcess;
      if (name === 'path' || name === 'node:path') return path;
      throw new Error('意外依赖 ' + name);
    }
  });
  assert.deepEqual(calls.map(call => call.file), [f.p('release', appName, exeName)]);
  assert.equal(calls[0].args.length, 0);
  assert.deepEqual({...calls[0].options.env}, {APPDATA: 'user-profile'});
  assert.equal(env.POCKET_ENV, 'test');
});

test('重复启动未拿到单实例锁时退出，不初始化存储或改写主进程连接地址', () => {
  const events = [];
  const app = {
    isPackaged: true,
    requestSingleInstanceLock() { events.push('lock'); return false; },
    quit() { events.push('quit'); },
    on() {},
    whenReady() { throw new Error('副进程不应注册启动逻辑，否则可能改写 endpoint.json'); }
  };
  const main = fs.readFileSync(path.resolve(__dirname, '../src/main/main.js'), 'utf8');
  require('node:vm').runInNewContext(main, {
    process: {env: {}, execPath: exeName},
    require(name) {
      if (name === 'electron') return {app};
      if (name === './env-config') return {resolveRuntimeEnvConfig: () => ({isolated: false})};
      if (name === './video-transcriber') return {setTranscriberEnvConfig() {}};
      if (name === './store') return {toLocalDateStr: () => '2026-12-20'};
      return {};
    }
  });
  assert.deepEqual(events, ['lock', 'quit']);
});

test('重复打包只在独立临时目录生成新版，旧程序、数据和启动脚本原样保留', t => {
  const f = fixture(t);
  for (let i=1; i<=2; i++) {
    const run = f.run();
    assert.equal(run.code, 0, run.output);
    f.original();
    const stages = f.stages();
    assert.equal(stages.length, i);
    assert.equal(fs.readFileSync(f.p('app/tested.txt'), 'utf8'), 'once\n'.repeat(i));
    for (const root of stages) {
      const pkg = path.join(root, appName);
      const app = path.join(pkg, 'resources/app');
      const info = JSON.parse(fs.readFileSync(path.join(root, 'stage-ready.json')));
      assert.equal(info.format, 1);
      assert.equal(info.executable, appName + '/' + exeName);
      assert.equal(fs.readFileSync(path.join(pkg, exeName), 'utf8'), 'dummy runtime');
      assert.equal(fs.readFileSync(path.join(app, 'src/main/main.js'), 'utf8'), '// fake staged program');
      assert.equal(fs.readFileSync(path.join(app, 'src/main/transcription-policy.json'), 'utf8'), '{"segmentSeconds":37}');
      assert.equal(fs.existsSync(path.join(app, 'src/main/private.json')), false);
      assert.equal(fs.readFileSync(path.join(app, 'node_modules/sample/index.js'), 'utf8'), 'dummy dependency');
      assert.equal(fs.readFileSync(path.join(app, 'python/requirements.lock'), 'utf8'), 'verified dependency lock');
      assert.equal(fs.readFileSync(path.join(app, 'python/README.md'), 'utf8'), 'installation guide');
      assert.equal(fs.readFileSync(path.join(app, 'scripts/install-python-runtime.py'), 'utf8'), '# installer');
      for (const file of ['resources/app/python/runtime','resources/default_app.asar','data','resources/app/src/main/__pycache__',
        'resources/app/node_modules/sample/__pycache__','resources/app/node_modules/electron']) {
        assert.equal(fs.existsSync(path.join(pkg,file)),false,file);
      }
    }
  }
});

test('测试失败要真正拦截，不能先创建临时包', t => {
  const f = fixture(t);
  f.put('app/fail.txt','intentional');
  const run = f.run();
  assert.notEqual(run.code,0,run.output);
  assert.match(run.output,/PACK-BLOCKED/);
  assert.equal(fs.readFileSync(f.p('app/tested.txt'),'utf8'), 'once\n');
  assert.deepEqual(f.stages(),[]);
  f.original();
});

test('中途复制失败，不产生可启动的成品或完成标记', t => {
  const f = fixture(t);
  f.put('app/copy-failure.js', [
    "const fs=require('node:fs');const copy=fs.copyFileSync;",
    "fs.copyFileSync=function(from,...args) {",
    " if (String(from).endsWith('main.js')) throw Object.assign(new Error('fixture interrupted copy'),{code:'EIO'});",
    " return copy.call(fs,from,...args);",
    "};"
  ].join('\n'));
  const run = f.run([], ['--require', f.p('app/copy-failure.js')]);
  assert.notEqual(run.code,0);
  assert.match(run.output,/fixture interrupted copy/);
  f.original();
  const [stage] = f.stages();
  assert(fs.existsSync(path.join(stage, appName, 'resources/app/package.json')));
  for (const file of ['stage-ready.json', appName + '/' + exeName, appName + '/electron.exe']) {
    assert(!fs.existsSync(path.join(stage,file)));
  }
});

test('明确指定已有数据目录作输出时拒绝打包，不把数据、密钥或临时文件带入产物', t => {
  const f = fixture(t);
  const invalid = f.run(['--out',f.p('release',appName)]);
  assert.notEqual(invalid.code,0);
  assert.deepEqual(f.stages(),[]);
  f.original();
  f.put('app/src/main/data/tasks.json','private-test-records');
  f.put('app/src/.env.local','sample only');
  f.put('app/src/main/auth.json.bak','private fixture');
  f.put('app/src/renderer/settings.corrupt-123.json','private settings');
  f.put('app/src/main/test.tmp.abc','test');
  f.put('app/src/main/personal-note.txt','personal note');
  f.put('app/src/main/private-photo.png','fake image');
  const run=f.run();
  assert.equal(run.code,0,run.output);
  const [stage] = f.stages();
  const src=path.join(stage, appName, 'resources/app/src');
  for (const file of ['main/data','main/auth.json.bak','.env.local','renderer/settings.corrupt-123.json',
    'main/test.tmp.abc','main/personal-note.txt','main/private-photo.png']) {
    assert.equal(fs.existsSync(path.join(src,file)),false,file);
  }
  f.original();
});

test('临时包误双击、冒充正式版、缺少验收标记时直接停止；仅显式隔离测试可以启动', t => {
  const f = fixture(t);
  const root = path.join('release', '.staging-example');
  const exe = path.join(root, appName, exeName);
  const ready = path.join(root, 'stage-ready.json');
  f.put(exe, 'dummy staged program');
  const open = env => resolveRuntimeEnvConfig({
    isPackaged:true, execPath:f.p(exe), workspaceRoot:f.p(root,appName,'resources'), env
  });
  const testEnv = {
    POCKET_ENV:'test', POCKET_ISOLATED_MODE:'1',
    POCKET_TEST_DATA_DIR:f.p('test-data'), POCKET_TEST_USER_DATA_DIR:f.p('test-profile')
  };
  for (const marker of [null, 'incomplete', '{"format":1,"executable":"wrong"}']) {
    if (marker) f.put(ready,marker);
    assert.throws(() => open(testEnv),{code:'ENV_STAGE_UNSAFE'});
  }
  f.put(ready, JSON.stringify({format:1,executable:appName + '/' + exeName}));
  for (const env of [{}, {POCKET_ENV:'production'}, {POCKET_ISOLATED_MODE:'1'},
    {POCKET_ENV:'test', POCKET_ISOLATED_MODE:'1'}, {...testEnv,POCKET_ISOLATED_MODE:'0'},
    {...testEnv,POCKET_ENV:'development'}, {...testEnv,POCKET_TEST_USER_DATA_DIR:testEnv.POCKET_TEST_DATA_DIR}]) {
    assert.throws(() => open(env), {code:'ENV_STAGE_UNSAFE'});
  }
  assert(!fs.existsSync(f.p('test-data')));
  assert(!fs.existsSync(f.p(root,appName,'data')));
  assert(!fs.existsSync(f.p('release','data')));
  const cfg = open(testEnv);
  assert.equal(cfg.envMode,'test');
  assert(cfg.isolated && !cfg.allowExternalNetwork && !cfg.allowRealCredentials && !cfg.allowDouyinAutoSync && !cfg.allowAutoLaunch);
  assert.equal(cfg.dataDir,testEnv.POCKET_TEST_DATA_DIR);
  assert.equal(cfg.userDataDir,testEnv.POCKET_TEST_USER_DATA_DIR);
  f.original();
});

test('缺少窗口入口时打包失败，不给缺少文件的临时包标记完成', t => {
  const f = fixture(t);
  fs.unlinkSync(f.p('app/src/renderer/index.html'));
  const run = f.run();
  assert.notEqual(run.code, 0, run.output);
  assert.match(run.output, /PACK-BLOCKED/);
  for (const stage of f.stages()) assert(!fs.existsSync(path.join(stage, 'stage-ready.json')));
  f.original();
});

test('拒绝把临时包写进指向其他目录的 release 链接', t => {
  const f = fixture(t);
  fs.renameSync(f.p('release'), f.p('protected'));
  fs.symlinkSync(f.p('protected'), f.p('release'), 'junction');
  const run = f.run();
  assert.notEqual(run.code, 0, run.output);
  assert.match(run.output, /PACK-BLOCKED/);
  assert.deepEqual(f.stages(), []);
  f.original();
});

test('项目正式包只认项目根目录数据，缺失或不合格立即停；独立便携包只认程序旁的数据', t => {
  const f = fixture(t);
  const exe = f.p('release', appName, exeName);
  const launch = execPath => resolveRuntimeEnvConfig({
    isPackaged:true, execPath, defaultUserDataDir:f.p('other-profile'),
    env:{POCKET_DATA_DIR:f.p('polluted-env')}
  });
  fs.renameSync(f.p('data'), f.p('saved-data'));
  assert.throws(() => launch(exe), {code:'ENV_PRODUCTION_DATA_REQUIRED'});
  assert(!fs.existsSync(f.p('data')));
  fs.mkdirSync(f.p('data'));
  assert.throws(() => launch(exe), {code:'ENV_PRODUCTION_DATA_REQUIRED'});
  fs.rmdirSync(f.p('data'));
  fs.renameSync(f.p('saved-data'), f.p('data'));
  f.put('data/tasks.json.bak', '[{"id":"restore-from-backup"}]');
  assert.equal(launch(exe).dataDir,f.p('data'));
  f.put('data/tasks.json','[{"id":"migrated"}]');
  assert.equal(launch(exe).dataDir,f.p('data'));
  const portable = f.p('standalone',appName,exeName);
  assert.equal(launch(portable).dataDir,f.p('standalone',appName,'data'));
  assert(!fs.existsSync(f.p('polluted-env')));
  assert(!fs.existsSync(f.p('other-profile','data')));
  f.original();
});

test('正式数据目录缺失或为空时在退出前告知原因和恢复方法，不误报其他错误', t => {
  const f = fixture(t);
  const entry = path.resolve(__dirname, '../src/main/main.js');
  // 用真实启动入口和目录判定。子进程只替换 Electron 外壳，不弹系统窗口、不申请单实例锁。
  const probe = () => {
    const Module = require('node:module');
    const load = Module._load;
    Module._load = function (name, ...args) {
      if (name === './env-config' && args[0]?.filename === process.argv[1]) {
        const real = load.call(this, name, ...args);
        return { ...real, resolveRuntimeEnvConfig: ({ isPackaged, execPath }) =>
          real.resolveRuntimeEnvConfig({ isPackaged, execPath, env: {} }) };
      }
      if (name !== 'electron') return load.call(this, name, ...args);
      return {
        app: { isPackaged: true, requestSingleInstanceLock: () => process.exit(9) },
        dialog: { showErrorBox: (title, message) => require('node:fs').writeSync(1, JSON.stringify({ title, message })) }
      };
    };
    process.execPath = process.argv[2];
    require(process.argv[1]);
  };
  const run = exe => {
    const result = spawnSync(process.execPath, ['-e', '(' + probe.toString() + ')()', entry, exe], {
      cwd: f.dir, windowsHide: true, timeout: 10000, encoding: 'utf8',
      env: require('../scripts/test-sandbox').childEnvironment(f.dir)
    });
    if (result.error) throw result.error;
    assert.equal(result.status, 1, result.stderr);
    return result;
  };
  fs.renameSync(f.p('data'), f.p('saved-data'));
  for (const empty of [false, true]) {
    if (empty) fs.mkdirSync(f.p('data'));
    const result = run(f.p('release', appName, exeName));
    assert.match(result.stderr, /ENV_PRODUCTION_DATA_REQUIRED/);
    assert.ok(result.stdout, '没有向用户显示启动失败的原因');
    const { title, message } = JSON.parse(result.stdout);
    assert.equal(title, '收藏口袋无法启动');
    assert.match(message, /没有创建或覆盖任何记录/);
    assert.match(message, /核对.*data.*备份恢复/);
    assert.match(message, /ENV_PRODUCTION_DATA_REQUIRED/);
    assert.equal(fs.existsSync(f.p('data')), empty);
    if (empty) assert.deepEqual(fs.readdirSync(f.p('data')), []);
  }
  const other = run(f.p('release', '.staging-incomplete', appName, exeName));
  assert.match(other.stderr, /ENV_STAGE_UNSAFE/);
  assert.equal(other.stdout, '');
});

test('正式端口即使被占满也不能越界，不连接任何真实端口', async () => {
  const {LocalAgentServer} = require('../src/main/server');
  for (const port of [17900,17990,17801,'invalid']) {
    const tried=[];
    const simulatedPortRange = {isolated:false};
    const server=new LocalAgentServer({store:{settings:{port}}, envConfig:simulatedPortRange});
    server.listenOn=async p=>{
      tried.push(p);
      throw Object.assign(new Error('occupied'),{code:'EADDRINUSE'});
    };
    await assert.rejects(server.start(),/17890~17910/);
    assert.equal(tried.length,21);
    assert.equal(new Set(tried).size,21);
    assert.equal(tried[0],port===17900?17900:17890);
    assert(tried.every(p=>p>=17890 && p<=17910));
  }
});

test('普通查看和验收操作分开，只有当前测试实例可发起界面操作，保护时拒绝写入', async () => {
  const {LocalAgentServer}=require('../src/main/server');
  const calls=[];
  const store={settings:{port:17990},readOnly:false};
  const envConfig={envMode:'development',isolated:true,instanceId:'fixture-id'};
  const server=new LocalAgentServer({store,envConfig,onInspectRuntime:args=>{calls.push(args);return {};}});
  server.activateApiSecurity(false);
  const inspect='/api/dev/runtime-inspect';
  const action=inspect+'?uiAction=pick-image-and-create';
  const headers={'x-pocket-test-instance':'fixture-id'};
  async function invoke(method,url,h={}) {
    let code;
    await server.handleRequest({method,url,headers:{host:'127.0.0.1:'+server.port,...h}},{writeHead(n){code=n;},end(){}});
    return code;
  }
  assert.equal(await invoke('GET',action),403);
  assert.equal(await invoke('GET',inspect+'?selectId=abc'),403);
  for(const mode of ['development','drill']) {
    envConfig.envMode=mode;
    assert.equal(await invoke('POST',action,headers),403);
  }
  envConfig.envMode='test';
  assert.equal(await invoke('POST',action),403);
  assert.equal(await invoke('POST',action,{'x-pocket-test-instance':'another-id'}),403);
  assert.equal(await invoke('POST',action,{...headers,origin:'http://localhost'}),403);
  assert.equal(await invoke('POST','/api/dev/shutdown'),403);
  store.readOnly=true;
  assert.equal(await invoke('POST',action,headers),423);
  assert.equal(calls.length,0);
  assert.equal(await invoke('GET',inspect),200);
  assert.equal(calls[0].uiAction,'');
  store.readOnly=false;
  assert.equal(await invoke('POST',action,headers),200);
  assert.equal(calls[1].uiAction,'pick-image-and-create');
  await server.stop();
});
