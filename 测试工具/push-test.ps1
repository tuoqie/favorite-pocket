# 方式二测试（安全隔离版）：仅允许将「测试样本-Codex输出.txt」推送给经过精确身份与实例归属确认的目标隔离环境
# - 日常手动运行：默认只允许连接当前项目的日常开发环境（runtime/dev-data，envMode=development），严禁盲扫端口误连恢复演练或其他测试实例
# - 自动化测试调用：必须显式传入 -TargetBaseUrl、-ExpectedEnvMode test 与 -ExpectedInstanceId 精确绑定本轮自身测试实例
# - 严禁连接正式版（17890~17910 / production）及恢复演练环境（drill）
param(
  [string]$TargetBaseUrl = "",
  [string]$ExpectedEnvMode = "development",
  [string]$ExpectedInstanceId = "",
  [string]$ExpectedDataDir = "",
  [string]$DevEndpointPath = "",
  [switch]$NoPause
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
# 本机回环接口强制直连，避免被 Windows 全局系统代理劫持 127.0.0.1 请求
[System.Net.WebRequest]::DefaultWebProxy = $null

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$workspaceRoot = Split-Path -Parent $here
$txtPath = Join-Path $here '测试样本-Codex输出.txt'
$defaultDevDataDir = Join-Path $workspaceRoot 'runtime\dev-data'
$devEndpointFile = if ($DevEndpointPath) {
  $DevEndpointPath
} elseif ($env:POCKET_DEV_ENDPOINT_FILE) {
  $env:POCKET_DEV_ENDPOINT_FILE
} else {
  Join-Path $defaultDevDataDir 'endpoint.json'
}

function Normalize-PathKey([string]$RawPath) {
  if (-not $RawPath) { return "" }
  try {
    return [IO.Path]::GetFullPath($RawPath).TrimEnd('\', '/').ToLowerInvariant()
  } catch {
    return $RawPath.Trim().TrimEnd('\', '/').ToLowerInvariant()
  }
}

function Assert-NotProtectedFormalPath([string]$CandidatePath, [string]$Label) {
  if (-not $CandidatePath) { return }
  $normCand = Normalize-PathKey $CandidatePath
  $forbiddenPrefixes = @(
    (Normalize-PathKey (Join-Path $workspaceRoot 'data')),
    (Normalize-PathKey (Join-Path $workspaceRoot 'release')),
    (Normalize-PathKey (Join-Path $workspaceRoot 'backups'))
  )
  foreach ($fp in $forbiddenPrefixes) {
    if ($normCand -eq $fp -or $normCand.StartsWith("$fp\")) {
      throw "安全拦截：$Label 指向受保护的正式或备份目录 ($CandidatePath)，已拒绝执行！"
    }
  }
}

function Verify-TargetPocketInstance {
  param(
    [string]$BaseUrl,
    [string]$ReqEnvMode,
    [string]$ReqInstanceId,
    [string]$ReqDataDir,
    [hashtable]$AuthHeaders,
    [object]$RegisteredEndpoint
  )

  if (-not $BaseUrl) {
    throw "未提供目标实例地址，无法确认推送目标。"
  }
  $cleanBase = $BaseUrl.Trim().TrimEnd('/')
  $uriObj = $null
  try {
    $uriObj = [Uri]$cleanBase
  } catch {
    throw "目标地址格式非法: $cleanBase"
  }

  # 1. 校验协议与本机回环地址
  if ($uriObj.Scheme -ne 'http') {
    throw "安全拦截：测试推送仅允许本机 http 回环协议，已拒绝地址 $cleanBase"
  }
  $hostLower = $uriObj.Host.ToLowerInvariant()
  if ($hostLower -ne '127.0.0.1') {
    throw "安全拦截：测试推送仅允许本机回环地址 127.0.0.1，已拒绝外部主机 $($uriObj.Host)"
  }
  if ([string]$RegisteredEndpoint.url -ne $cleanBase) {
    throw "安全拦截：目标地址与 endpoint.json 登记不一致，已在发送权限票据前停止。"
  }

  # 2. 校验允许的端口范围
  if ($uriObj.Port -ge 17890 -and $uriObj.Port -le 17910) {
    throw "检测到目标端口 $($uriObj.Port) 属于正式版保护区间 (17890~17910)，已拒绝连接！"
  }
  if ($uriObj.Port -lt 17990 -or $uriObj.Port -gt 18000) {
    throw "安全拦截：目标端口 $($uriObj.Port) 不在隔离环境允许区间 (17990~18000) 内，已停止发送！"
  }

  # 3. 校验服务身份与隔离状态
  $health = $null
  try {
    $health = Invoke-RestMethod -Uri "$cleanBase/api/health" -Method Get -Headers $AuthHeaders -MaximumRedirection 0 -TimeoutSec 3
  } catch {
    throw "目标隔离实例 ($cleanBase) 未响应或无法连接：$($_.Exception.Message)"
  }

  if (-not $health -or $health.ok -ne $true) {
    throw "目标地址 $cleanBase 健康检查未通过，无法确认实例身份。"
  }
  if ($health.isolated -ne $true -or $health.envMode -eq 'production') {
    throw "目标地址 $cleanBase 的实例身份为非隔离正式环境 (envMode=$($health.envMode), isolated=$($health.isolated))，已阻止发送测试数据！"
  }
  if ($health.service -ne 'favorite-pocket-desktop') {
    throw "安全拦截：目标地址 $cleanBase 服务身份不匹配 (service=$($health.service))，并非收藏口袋桌面端实例！"
  }

  # 4. 严禁向恢复演练环境 (drill) 发送测试推送
  if ($health.envMode -eq 'drill' -or $ReqEnvMode -eq 'drill') {
    throw "安全拦截：目标实例属于恢复演练环境 (envMode=drill)，严禁向恢复演练环境推送测试数据！"
  }

  # 5. 校验环境类型匹配 (development vs test)
  if ($health.envMode -ne $ReqEnvMode) {
    throw "安全拦截：目标实例环境类型不匹配（期望 envMode=$ReqEnvMode，实际为 envMode=$($health.envMode)），已停止发送！"
  }

  # 6. 校验实例唯一归属 ID 与数据目录归属
  if (-not $health.instanceId) {
    throw "安全拦截：目标实例缺少 instanceId 实例归属标识，无法确认身份，已停止发送！"
  }
  if ($ReqInstanceId -and ([string]$health.instanceId -ne [string]$ReqInstanceId)) {
    throw "安全拦截：目标实例归属 ID 不匹配（期望 instanceId=$ReqInstanceId，实际为 $($health.instanceId)），防止误推至其他隔离实例，已停止发送！"
  }

  if (-not $health.dataDir) {
    throw "安全拦截：目标实例未返回 dataDir 归属目录，已停止发送！"
  }
  Assert-NotProtectedFormalPath -CandidatePath ([string]$health.dataDir) -Label "目标实例 dataDir"

  if ($ReqDataDir) {
    $normActualDir = Normalize-PathKey ([string]$health.dataDir)
    $normExpectedDir = Normalize-PathKey $ReqDataDir
    if ($normActualDir -ne $normExpectedDir) {
      throw "安全拦截：目标实例数据目录归属不匹配（期望 dataDir=$ReqDataDir，实际为 $($health.dataDir)），已停止发送！"
    }
  }
  if ([string]$RegisteredEndpoint.instanceId -ne [string]$health.instanceId -or
      [string]$RegisteredEndpoint.envMode -ne [string]$health.envMode -or
      [bool]$RegisteredEndpoint.isolated -ne [bool]$health.isolated -or
      (Normalize-PathKey ([string]$RegisteredEndpoint.dataDir)) -ne (Normalize-PathKey ([string]$health.dataDir))) {
    throw "安全拦截：健康检查结果与 endpoint.json 登记不一致，已停止发送！"
  }

  return @{
    baseUrl = $cleanBase
    health  = $health
  }
}

function Read-ApiAccessFiles([string]$EndpointPath) {
  Assert-NotProtectedFormalPath -CandidatePath $EndpointPath -Label "接口 endpoint 登记文件"
  if (-not (Test-Path -LiteralPath $EndpointPath -PathType Leaf)) {
    throw "未找到接口登记文件 ($EndpointPath)，已停止，不猜测端口。"
  }
  try {
    $endpoint = Get-Content -LiteralPath $EndpointPath -Raw -Encoding UTF8 | ConvertFrom-Json
    $credentialPath = Join-Path (Split-Path -Parent $EndpointPath) 'api-ingest.json'
    $credential = Get-Content -LiteralPath $credentialPath -Raw -Encoding UTF8 | ConvertFrom-Json
  } catch {
    throw "接口登记或 ingest 权限票据读取失败，已停止。"
  }
  if (-not $credential.clientId -or [string]$credential.token -notmatch '^[a-fA-F0-9]{64}$') {
    throw "接口 ingest 权限票据格式异常，已停止。"
  }
  foreach ($key in @('instanceId', 'envMode', 'isolated')) {
    if ([string]$credential.$key -ne [string]$endpoint.$key) {
      throw "接口 ingest 权限票据与登记信息不一致，已停止。"
    }
  }
  return @{
    endpoint = $endpoint
    headers = @{
      Authorization = "Bearer $($credential.token)"
      'X-Pocket-Client' = [string]$credential.clientId
    }
  }
}

try {
  $mode = if ($ExpectedEnvMode) { $ExpectedEnvMode.Trim().ToLowerInvariant() } elseif ($env:POCKET_TEST_EXPECTED_ENV) { $env:POCKET_TEST_EXPECTED_ENV.Trim().ToLowerInvariant() } else { "development" }
  $explicitUrl = if ($TargetBaseUrl) { $TargetBaseUrl.Trim() } elseif ($env:POCKET_TEST_URL) { $env:POCKET_TEST_URL.Trim() } else { "" }
  $reqInstId = if ($ExpectedInstanceId) { $ExpectedInstanceId.Trim() } elseif ($env:POCKET_TEST_INSTANCE_ID) { $env:POCKET_TEST_INSTANCE_ID.Trim() } else { "" }
  $reqDataDir = if ($ExpectedDataDir) { $ExpectedDataDir.Trim() } elseif ($env:POCKET_TEST_EXPECTED_DATA_DIR) { $env:POCKET_TEST_EXPECTED_DATA_DIR.Trim() } else { "" }

  if ($mode -eq 'drill') {
    throw "安全拦截：禁止向恢复演练环境 (drill) 推送测试样本！"
  }
  if ($mode -ne 'development' -and $mode -ne 'test') {
    throw "安全拦截：不支持的目标环境类型 '$mode'（仅允许 development 或显式绑定的 test 实例）。"
  }

  $verified = $null
  $accessFiles = Read-ApiAccessFiles -EndpointPath $devEndpointFile

  if ($mode -eq 'test') {
    # 自动化测试模式：必须显式绑定本轮自己的 URL 与 instanceId，严禁盲扫
    if (-not $explicitUrl -or -not $reqInstId) {
      throw "安全拦截：自动化测试推送 (envMode=test) 必须同时显式绑定目标地址 (-TargetBaseUrl) 与本轮实例 ID (-ExpectedInstanceId)，禁止盲目探测！"
    }
    $verified = Verify-TargetPocketInstance -BaseUrl $explicitUrl -ReqEnvMode 'test' -ReqInstanceId $reqInstId -ReqDataDir $reqDataDir -AuthHeaders $accessFiles.headers -RegisteredEndpoint $accessFiles.endpoint
  } else {
    # 日常手动开发模式：默认只允许当前指定的开发环境实例，禁止盲扫端口（防止开发版未启动时误连后台 test/drill 实例）
    Assert-NotProtectedFormalPath -CandidatePath $devEndpointFile -Label "开发环境 endpoint 登记文件"
    $epData = $null
    if (Test-Path -LiteralPath $devEndpointFile) {
      try {
        $epData = Get-Content -LiteralPath $devEndpointFile -Raw -Encoding UTF8 | ConvertFrom-Json
      } catch {
        throw "开发环境登记文件 ($devEndpointFile) 解析失败，无法确认开发环境身份：$($_.Exception.Message)"
      }
    }

    if (-not $explicitUrl) {
      if (-not $epData -or -not $epData.url) {
        throw "未找到运行中的日常开发环境登记信息 ($devEndpointFile)。请先在 app 目录执行 npm run dev 启动开发版；为防止误连正式版或其他测试/演练实例，已禁止自动扫描端口。"
      }
      if ($epData.isolated -ne $true -or $epData.envMode -ne 'development') {
        throw "安全拦截：登记文件 ($devEndpointFile) 记录的环境不是日常开发隔离版 (envMode=$($epData.envMode))，已停止发送！"
      }
      $explicitUrl = [string]$epData.url
    }

    if (-not $reqInstId -and $epData -and $epData.instanceId) {
      $reqInstId = [string]$epData.instanceId
    }
    if (-not $reqDataDir) {
      if ($epData -and $epData.dataDir) {
        $reqDataDir = [string]$epData.dataDir
      } else {
        $reqDataDir = Split-Path -Parent $devEndpointFile
      }
    }
    if (-not $reqInstId) {
      throw "无法从开发环境登记文件 ($devEndpointFile) 或参数中确认目标开发实例的 instanceId，已安全停止发送。"
    }

    $verified = Verify-TargetPocketInstance -BaseUrl $explicitUrl -ReqEnvMode 'development' -ReqInstanceId $reqInstId -ReqDataDir $reqDataDir -AuthHeaders $accessFiles.headers -RegisteredEndpoint $accessFiles.endpoint
  }

  $raw = [IO.File]::ReadAllText($txtPath, [Text.Encoding]::UTF8)
  $payload = @{ source = 'codex-favorites-test'; rawBatchText = $raw } | ConvertTo-Json -Depth 5
  $bytes = [Text.Encoding]::UTF8.GetBytes($payload)

  $targetApi = "$($verified.baseUrl)/api/tasks"
  $resp = Invoke-RestMethod -Uri $targetApi -Method Post -Headers $accessFiles.headers -MaximumRedirection 0 -ContentType 'application/json; charset=utf-8' -Body $bytes -TimeoutSec 10
  $rejected = if ($null -ne $resp.rejectedCount) { [int]$resp.rejectedCount } else { 0 }
  $failed = if ($null -ne $resp.failedCount) { [int]$resp.failedCount } else { 0 }
  $pending = if ($null -ne $resp.pendingCount) { [int]$resp.pendingCount } else { 0 }
  if ($resp.ok -ne $true -or $rejected -ne 0 -or $failed -ne 0 -or $pending -ne 0) {
    throw "接口未明确完成全部投递（拒收 $rejected，失败 $failed，待核对 $pending）。请保留原件并按逐条回执处理。"
  }
  Write-Host ''
  Write-Host ("[隔离验证通过] 目标环境: {0} (端口 {1}, 实例 {2})" -f $verified.health.envMode, $verified.health.port, $verified.health.instanceId) -ForegroundColor Cyan
  Write-Host ("推送成功：拆解出 {0} 条模拟任务，已入队离线模拟总结 {1} 条。" -f $resp.ingestedCount, $resp.queuedSummarizeCount) -ForegroundColor Green
  if (-not $NoPause) {
    Write-Host ''
    Read-Host '按回车键关闭'
  }
  exit 0
} catch {
  Write-Host ''
  Write-Host '[测试推送已安全中止]' -ForegroundColor Red
  Write-Host $_.Exception.Message -ForegroundColor Yellow
  if (-not $NoPause) {
    Write-Host ''
    Read-Host '按回车键关闭'
  }
  exit 1
}
