# -*- coding: utf-8 -*-
"""
收藏之间 · 拉链口袋 — 本机外部 Agent 对接 SDK 与测试演示脚本 (Python 3 标准库零依赖)

使用方式区分（环境隔离规范）：
  1. 【正式业务对接（被你的外部 Agent 代码 import 调用）】：
     调用 push_tasks(...) / push_codex_raw_output(...) / fetch_notes_for_review(...) 时，
     默认读取正式 endpoint.json 与同目录的短期权限票据。登记或票据缺失时立即停止，不猜测端口。
  2. 【直接运行本文件测试演示（python agent-push-demo.py）或 require_isolated=True】：
     - 日常手动运行：默认只允许连接当前项目的日常开发环境（runtime/dev-data，envMode=development），
       严禁盲扫端口误连恢复演练环境（drill）或其他自动化测试实例（test）。
     - 自动化测试调用：必须显式传入 --url、--expected-env test 与 --expected-instance-id 精确绑定本轮自身测试实例。
     - 统一校验本机回环地址、17990~18000 允许端口区间、服务身份（favorite-pocket-desktop）、环境类型及实例归属；
       无法准确确认目标时立即报错停止，严禁自动回退正式版！
"""

import argparse
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request

FORMAL_PORT_RANGE = (17890, 17910)
ISOLATED_PORT_RANGE = (17990, 18000)
EXPECTED_SERVICE_ID = "favorite-pocket-desktop"

class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise urllib.error.HTTPError(req.full_url, code, "安全拦截：接口禁止重定向", headers, fp)


# 本机接口强制直连且禁止重定向，避免代理劫持或把票据转发到其他地址。
_DIRECT_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect())


def _validate_base_url(base_url: str) -> str:
    clean = (base_url or "").strip().rstrip("/")
    parsed = urllib.parse.urlparse(clean)
    if (
        parsed.scheme.lower() != "http"
        or (parsed.hostname or "").lower() != "127.0.0.1"
        or parsed.username is not None
        or parsed.password is not None
        or parsed.port is None
        or parsed.path not in ("", "/")
        or parsed.params
        or parsed.query
        or parsed.fragment
    ):
        raise RuntimeError("安全拦截：接口地址必须是带端口的 http://127.0.0.1 回环根地址。")
    return clean


def _read_json_file(path: str, label: str):
    try:
        with open(path, "r", encoding="utf-8") as stream:
            value = json.load(stream)
    except Exception as exc:
        raise RuntimeError(f"{label}读取失败，已停止。") from exc
    if not isinstance(value, dict):
        raise RuntimeError(f"{label}格式异常，已停止。")
    return value


def _authorization_headers(credentials):
    client_id = str(credentials.get("clientId") or "").strip()
    token = str(credentials.get("token") or "").strip().lower()
    if not client_id or len(token) != 64 or any(ch not in "0123456789abcdef" for ch in token):
        raise RuntimeError("接口权限票据格式异常，已停止。")
    return {
        "Authorization": f"Bearer {token}",
        "X-Pocket-Client": client_id,
    }


def _require_successful_receipt(receipt):
    if not isinstance(receipt, dict):
        raise RuntimeError("接口回执格式异常，无法确认是否写入。")
    rejected = int(receipt.get("rejectedCount") or 0)
    failed = int(receipt.get("failedCount") or 0)
    pending = int(receipt.get("pendingCount") or 0)
    if receipt.get("ok") is not True or rejected or failed or pending:
        raise RuntimeError(
            "接口未明确完成全部投递"
            f"（拒收 {rejected}，失败 {failed}，待核对 {pending}），请保留原件并按逐条回执处理。"
        )
    return receipt


def _load_registration(endpoint_file: str, action: str):
    endpoint_file = os.path.realpath(os.path.abspath(endpoint_file))
    if not os.path.isfile(endpoint_file):
        raise RuntimeError(f"未找到接口登记文件 ({endpoint_file})，已停止，不猜测端口。")
    endpoint = _read_json_file(endpoint_file, "接口登记文件")
    credential_name = "api-read.json" if action == "read" else "api-ingest.json"
    credential_file = os.path.join(os.path.dirname(endpoint_file), credential_name)
    if not os.path.isfile(credential_file):
        raise RuntimeError(f"未找到 {action} 权限票据 ({credential_file})，已停止。")
    credentials = _read_json_file(credential_file, f"{action} 权限票据")
    for key in ("instanceId", "envMode", "isolated"):
        if credentials.get(key) != endpoint.get(key):
            raise RuntimeError(f"{action} 权限票据与接口登记的 {key} 不一致，已停止。")
    base_url = _validate_base_url(str(endpoint.get("url") or ""))
    return endpoint, credentials, base_url, endpoint_file


def _normalize_path_key(raw_path: str) -> str:
    if not raw_path:
        return ""
    try:
        real = os.path.realpath(os.path.abspath(raw_path))
        return os.path.normcase(real).rstrip("\\/")
    except Exception:
        return os.path.normcase(raw_path.strip()).rstrip("\\/")


def _assert_not_protected_formal_path(candidate_path: str, root_dir: str, label: str):
    if not candidate_path:
        return
    norm_cand = _normalize_path_key(candidate_path)
    for sub in ("data", "release", "backups"):
        forb = _normalize_path_key(os.path.join(root_dir, sub))
        if norm_cand == forb or norm_cand.startswith(forb + os.sep):
            raise RuntimeError(f"安全拦截：{label} 指向受保护的正式或备份目录 ({candidate_path})，已拒绝执行！")


def _fetch_health(base_url: str, credentials, timeout: float = 3.0):
    clean = _validate_base_url(base_url)
    req = urllib.request.Request(
        f"{clean}/api/health", headers=_authorization_headers(credentials), method="GET"
    )
    with _DIRECT_OPENER.open(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def _verify_target_isolated_instance(
    base_url: str,
    root_dir: str,
    expected_env: str,
    expected_instance_id: str = "",
    expected_data_dir: str = "",
    endpoint_file: str = "",
    action: str = "ingest",
) -> str:
    endpoint, credentials, registered_url, _ = _load_registration(endpoint_file, action)
    clean = _validate_base_url(base_url)
    if not clean:
        raise RuntimeError("未提供目标实例地址，无法确认推送目标。")
    if clean != registered_url:
        raise RuntimeError("安全拦截：目标地址与接口登记文件不一致，已停止。")

    parsed = urllib.parse.urlparse(clean)

    port = parsed.port
    if port is None:
        raise RuntimeError(f"安全拦截：目标地址 {clean} 未显式指定端口号，已停止发送。")
    if FORMAL_PORT_RANGE[0] <= port <= FORMAL_PORT_RANGE[1]:
        raise RuntimeError(
            f"安全拦截：目标端口 {port} 属于正式版保护区间 ({FORMAL_PORT_RANGE[0]}~{FORMAL_PORT_RANGE[1]})，禁止推送测试样本！"
        )
    if not (ISOLATED_PORT_RANGE[0] <= port <= ISOLATED_PORT_RANGE[1]):
        raise RuntimeError(
            f"安全拦截：目标端口 {port} 不在隔离环境允许区间 ({ISOLATED_PORT_RANGE[0]}~{ISOLATED_PORT_RANGE[1]}) 内，已停止发送！"
        )

    try:
        health = _fetch_health(clean, credentials)
    except Exception as exc:
        raise RuntimeError(f"目标隔离实例 ({clean}) 无法连接或未响应：{exc}") from exc

    if not health or health.get("ok") is not True:
        raise RuntimeError(f"目标地址 {clean} 健康检查未通过，无法确认实例身份。")

    if health.get("isolated") is not True or health.get("envMode") == "production":
        raise RuntimeError(
            f"安全拦截：目标地址 {clean} 运行的是非隔离正式实例 (envMode={health.get('envMode')})，已拒绝发送测试数据！"
        )

    if health.get("service") != EXPECTED_SERVICE_ID:
        raise RuntimeError(
            f"安全拦截：目标地址 {clean} 服务身份不匹配 (service={health.get('service')})，并非收藏口袋桌面端实例！"
        )

    if health.get("envMode") == "drill" or expected_env == "drill":
        raise RuntimeError("安全拦截：目标实例属于恢复演练环境 (envMode=drill)，严禁向恢复演练环境推送测试数据！")

    if health.get("envMode") != expected_env:
        raise RuntimeError(
            f"安全拦截：目标实例环境类型不匹配（期望 envMode={expected_env}，实际为 envMode={health.get('envMode')}），已停止发送！"
        )

    actual_inst_id = str(health.get("instanceId") or "").strip()
    if not actual_inst_id:
        raise RuntimeError("安全拦截：目标实例缺少 instanceId 实例归属标识，无法确认身份，已停止发送！")
    if expected_instance_id and actual_inst_id != expected_instance_id:
        raise RuntimeError(
            f"安全拦截：目标实例归属 ID 不匹配（期望 instanceId={expected_instance_id}，实际为 {actual_inst_id}），防止误推至其他隔离实例，已停止发送！"
        )

    actual_data_dir = str(health.get("dataDir") or "").strip()
    if not actual_data_dir:
        raise RuntimeError("安全拦截：目标实例未返回 dataDir 归属目录，已停止发送！")
    _assert_not_protected_formal_path(actual_data_dir, root_dir, "目标实例 dataDir")

    if expected_data_dir:
        if _normalize_path_key(actual_data_dir) != _normalize_path_key(expected_data_dir):
            raise RuntimeError(
                f"安全拦截：目标实例数据目录归属不匹配（期望 dataDir={expected_data_dir}，实际为 {actual_data_dir}），已停止发送！"
            )

    for key in ("instanceId", "envMode", "isolated"):
        if health.get(key) != endpoint.get(key):
            raise RuntimeError(f"安全拦截：健康检查与登记文件的 {key} 不一致，已停止。")
    if _normalize_path_key(actual_data_dir) != _normalize_path_key(str(endpoint.get("dataDir") or "")):
        raise RuntimeError("安全拦截：健康检查与登记文件的数据目录不一致，已停止。")

    return clean


def resolve_isolated_pocket_base_url(
    explicit_url: str = None,
    expected_env: str = None,
    expected_instance_id: str = None,
    expected_data_dir: str = None,
    dev_endpoint_file: str = None,
    action: str = "ingest",
) -> str:
    """
    严格核验【目标隔离环境】实例地址、身份与实例归属（严禁回退正式版，严禁盲扫误推至演练或其他测试实例）。
    """
    root_dir = os.path.dirname(os.path.abspath(__file__))
    mode = (expected_env or os.environ.get("POCKET_TEST_EXPECTED_ENV") or "development").strip().lower()
    target = (explicit_url or os.environ.get("POCKET_TEST_URL") or "").strip()
    req_inst_id = (expected_instance_id or os.environ.get("POCKET_TEST_INSTANCE_ID") or "").strip()
    req_data_dir = (expected_data_dir or os.environ.get("POCKET_TEST_EXPECTED_DATA_DIR") or "").strip()
    ep_file = (
        dev_endpoint_file
        or os.environ.get("POCKET_DEV_ENDPOINT_FILE")
        or os.path.join(root_dir, "runtime", "dev-data", "endpoint.json")
    )
    _assert_not_protected_formal_path(ep_file, root_dir, "开发环境 endpoint 登记文件")

    if mode == "drill":
        raise RuntimeError("安全拦截：禁止向恢复演练环境 (drill) 推送测试样本！")
    if mode not in ("development", "test"):
        raise RuntimeError(f"安全拦截：不支持的目标环境类型 '{mode}'（仅允许 development 或显式绑定的 test 实例）。")

    if mode == "test":
        if not target or not req_inst_id:
            raise RuntimeError(
                "安全拦截：自动化测试推送 (envMode=test) 必须同时显式绑定目标地址 (--url) 与本轮实例 ID (--expected-instance-id)，禁止盲目探测！"
            )
        return _verify_target_isolated_instance(
            base_url=target,
            root_dir=root_dir,
            expected_env="test",
            expected_instance_id=req_inst_id,
            expected_data_dir=req_data_dir,
            endpoint_file=ep_file,
            action=action,
        )

    # 日常手动开发模式：仅允许当前登记的日常开发环境，禁止盲扫端口
    ep_data = None
    if os.path.exists(ep_file):
        try:
            with open(ep_file, "r", encoding="utf-8") as f:
                ep_data = json.load(f)
        except Exception as exc:
            raise RuntimeError(f"开发环境登记文件 ({ep_file}) 解析失败，无法确认开发环境身份：{exc}") from exc

    if not target:
        if not ep_data or not ep_data.get("url"):
            raise RuntimeError(
                f"未找到运行中的日常开发环境登记信息 ({ep_file})。"
                "请先在 app 目录运行 `npm run dev` 启动开发版；为防止误连正式版或其他测试/演练实例，已禁止自动扫描端口。"
            )
        if ep_data.get("isolated") is not True or ep_data.get("envMode") != "development":
            raise RuntimeError(
                f"安全拦截：登记文件 ({ep_file}) 记录的环境不是日常开发隔离版 (envMode={ep_data.get('envMode')})，已停止发送！"
            )
        target = str(ep_data["url"]).strip()

    if not req_inst_id and ep_data and ep_data.get("instanceId"):
        req_inst_id = str(ep_data["instanceId"]).strip()
    if not req_data_dir:
        if ep_data and ep_data.get("dataDir"):
            req_data_dir = str(ep_data["dataDir"]).strip()
        else:
            req_data_dir = os.path.dirname(os.path.abspath(ep_file))

    if not req_inst_id:
        raise RuntimeError(f"无法从开发环境登记文件 ({ep_file}) 或参数中确认目标开发实例的 instanceId，已安全停止发送。")

    return _verify_target_isolated_instance(
        base_url=target,
        root_dir=root_dir,
        expected_env="development",
        expected_instance_id=req_inst_id,
        expected_data_dir=req_data_dir,
        endpoint_file=ep_file,
        action=action,
    )


def get_pocket_base_url(
    require_isolated: bool = False,
    explicit_url: str = None,
    expected_env: str = None,
    expected_instance_id: str = None,
    expected_data_dir: str = None,
    dev_endpoint_file: str = None,
    action: str = "ingest",
) -> str:
    """
    获取收藏口袋接口地址：
    - require_isolated=True（测试/演示模式）：强制核验目标隔离实例身份与归属，失败报错停止，绝不回退正式版。
    - require_isolated=False（外部正式业务 Agent 调用）：保持正式环境读取兼容。
    """
    if require_isolated or os.environ.get("POCKET_ISOLATED_MODE") == "1":
        return resolve_isolated_pocket_base_url(
            explicit_url=explicit_url,
            expected_env=expected_env,
            expected_instance_id=expected_instance_id,
            expected_data_dir=expected_data_dir,
            dev_endpoint_file=dev_endpoint_file,
            action=action,
        )

    root_dir = os.path.dirname(os.path.abspath(__file__))
    formal_ep_candidates = [
        os.path.join(root_dir, "data", "endpoint.json"),
        os.path.join(root_dir, "release", "收藏口袋-win32-x64", "data", "endpoint.json"),
    ]
    existing = [path for path in formal_ep_candidates if os.path.isfile(path)]
    if not existing:
        raise RuntimeError("未找到正式版 endpoint.json，已停止，不猜测端口。")
    last_error = None
    for endpoint_file in existing:
        try:
            endpoint, credentials, registered_url, _ = _load_registration(endpoint_file, action)
            if explicit_url and _validate_base_url(explicit_url) != registered_url:
                raise RuntimeError("指定地址与正式接口登记文件不一致，已停止。")
            health = _fetch_health(registered_url, credentials, timeout=1.5)
            if (
                health.get("ok") is True
                and health.get("isolated") is False
                and health.get("envMode") == "production"
                and health.get("instanceId") == endpoint.get("instanceId")
                and _normalize_path_key(str(health.get("dataDir") or ""))
                == _normalize_path_key(str(endpoint.get("dataDir") or ""))
            ):
                return registered_url
            raise RuntimeError("正式实例健康信息与登记不一致，已停止。")
        except Exception as exc:
            last_error = exc
    raise RuntimeError("无法核验正式接口登记及权限，已停止。") from last_error


def _credentials_for_request(base_url: str, require_isolated: bool, action: str, dev_endpoint_file: str = None):
    root_dir = os.path.dirname(os.path.abspath(__file__))
    if require_isolated or os.environ.get("POCKET_ISOLATED_MODE") == "1":
        endpoint_file = (
            dev_endpoint_file
            or os.environ.get("POCKET_DEV_ENDPOINT_FILE")
            or os.path.join(root_dir, "runtime", "dev-data", "endpoint.json")
        )
    else:
        candidates = [
            os.path.join(root_dir, "data", "endpoint.json"),
            os.path.join(root_dir, "release", "收藏口袋-win32-x64", "data", "endpoint.json"),
        ]
        target = _validate_base_url(base_url)
        for candidate in candidates:
            if not os.path.isfile(candidate):
                continue
            try:
                endpoint, credentials, registered_url, _ = _load_registration(candidate, action)
            except RuntimeError:
                continue
            if target == registered_url:
                return credentials
        raise RuntimeError("请求地址与正式接口登记或权限不一致，已停止。")
    endpoint, credentials, registered_url, _ = _load_registration(endpoint_file, action)
    if _validate_base_url(base_url) != registered_url:
        raise RuntimeError("请求地址与接口登记文件不一致，已停止。")
    return credentials


def push_tasks(
    tasks,
    source="my-local-agent",
    base_url: str = None,
    require_isolated: bool = False,
    expected_env: str = None,
    expected_instance_id: str = None,
    expected_data_dir: str = None,
    dev_endpoint_file: str = None,
):
    """
    推送单条任务字典或任意长度的任务列表（条数无上限）
    """
    resolved_base = get_pocket_base_url(
        require_isolated=require_isolated,
        explicit_url=base_url,
        expected_env=expected_env,
        expected_instance_id=expected_instance_id,
        expected_data_dir=expected_data_dir,
        dev_endpoint_file=dev_endpoint_file,
        action="ingest",
    )
    credentials = _credentials_for_request(resolved_base, require_isolated, "ingest", dev_endpoint_file)
    url = f"{resolved_base}/api/tasks"
    payload = {"source": source, "tasks": tasks if isinstance(tasks, list) else [tasks]}
    req = urllib.request.Request(
        url,
        data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
        headers={"Content-Type": "application/json; charset=utf-8", **_authorization_headers(credentials)},
        method="POST",
    )
    with _DIRECT_OPENER.open(req, timeout=10) as resp:
        return _require_successful_receipt(json.loads(resp.read().decode("utf-8")))


def push_codex_raw_output(
    raw_text: str,
    source="codex-favorites",
    base_url: str = None,
    require_isolated: bool = False,
    expected_env: str = None,
    expected_instance_id: str = None,
    expected_data_dir: str = None,
    dev_endpoint_file: str = None,
):
    """
    直接把上游 Codex / CLI 输出的多条编号视频文本传给收藏口袋解析入库
    """
    resolved_base = get_pocket_base_url(
        require_isolated=require_isolated,
        explicit_url=base_url,
        expected_env=expected_env,
        expected_instance_id=expected_instance_id,
        expected_data_dir=expected_data_dir,
        dev_endpoint_file=dev_endpoint_file,
        action="ingest",
    )
    credentials = _credentials_for_request(resolved_base, require_isolated, "ingest", dev_endpoint_file)
    url = f"{resolved_base}/api/tasks"
    payload = {"source": source, "rawBatchText": raw_text}
    req = urllib.request.Request(
        url,
        data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
        headers={"Content-Type": "application/json; charset=utf-8", **_authorization_headers(credentials)},
        method="POST",
    )
    with _DIRECT_OPENER.open(req, timeout=10) as resp:
        return _require_successful_receipt(json.loads(resp.read().decode("utf-8")))


def fetch_notes_for_review(base_url: str = None, require_isolated: bool = False, dev_endpoint_file: str = None):
    """读取所有写有「我的记录」笔记的任务，供外部 Agent 做周期复盘"""
    resolved_base = get_pocket_base_url(
        require_isolated=require_isolated,
        explicit_url=base_url,
        dev_endpoint_file=dev_endpoint_file,
        action="read",
    )
    credentials = _credentials_for_request(resolved_base, require_isolated, "read", dev_endpoint_file)
    url = f"{resolved_base}/api/tasks?hasNote=true"
    req = urllib.request.Request(url, headers=_authorization_headers(credentials), method="GET")
    with _DIRECT_OPENER.open(req, timeout=10) as resp:
        return json.loads(resp.read().decode("utf-8"))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="收藏口袋本地接口测试演示（默认强制仅连接日常开发隔离版）")
    parser.add_argument("--url", default="", help="指定目标实例地址（默认读取 runtime/dev-data/endpoint.json）")
    parser.add_argument("--expected-env", default="", help="期望环境类型：development（默认）或 test（需配合 --expected-instance-id）")
    parser.add_argument("--expected-instance-id", default="", help="期望的目标实例唯一 instanceId")
    parser.add_argument("--expected-data-dir", default="", help="期望的目标实例 dataDir 归属目录")
    parser.add_argument("--dev-endpoint-file", default="", help="指定日常开发环境 endpoint.json 登记文件路径")
    args = parser.parse_args()

    sample_batch = [
        {
            "title": "隔离测试样本：三步构建高可靠工作流",
            "category": "AI 实践",
            "author": "@本地隔离测试",
            "duration": "03:24",
            "videoUrl": "https://www.douyin.com/search/AI%E5%B7%A5%E4%BD%9C%E6%B5%81",
            "summary": "将复杂任务拆为确定性预处理、单点模型推理与结构化校验三步，稳定性显著高于单次长提示词。",
            "points": [
                "前置过滤无效输入，减少上下文噪声",
                "模型输出统一约束为可校验的 JSON 结构",
                "落点直接推送至隔离开发版验证，不污染正式个人数据",
            ],
        },
        {
            "videoInput": "https://www.douyin.com/search/%E6%9E%81%E7%AE%80%E6%A1%8C%E9%9D%A2%E6%95%88%E7%8E%87",
            "category": "效率方法",
            "summarize": True,
        },
    ]

    try:
        verified_url = resolve_isolated_pocket_base_url(
            explicit_url=args.url or None,
            expected_env=args.expected_env or None,
            expected_instance_id=args.expected_instance_id or None,
            expected_data_dir=args.expected_data_dir or None,
            dev_endpoint_file=args.dev_endpoint_file or None,
        )
        result = push_tasks(
            sample_batch,
            source="agent-demo-isolated-test",
            base_url=verified_url,
            require_isolated=True,
            expected_env=args.expected_env or None,
            expected_instance_id=args.expected_instance_id or None,
            expected_data_dir=args.expected_data_dir or None,
            dev_endpoint_file=args.dev_endpoint_file or None,
        )
        print(f"✓ [隔离身份已核验: {verified_url}] 演示推送成功:", json.dumps(result, ensure_ascii=False, indent=2))
    except Exception as exc:
        print("✗ [测试推送已安全拦截]:", exc, file=sys.stderr)
        sys.exit(1)
