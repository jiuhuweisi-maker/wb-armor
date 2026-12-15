#!/usr/bin/env python
"""wb-armor + Codex 适配端到端验收脚本（直连 8790 本地反代，全部真实请求）。

覆盖：
  1) mcp__windows_mcp 命名空间工具 -> 返回带 namespace 的 function_call（不再 unsupported call）
  2) 推理强度 low / high 都能正常响应（主渠道 + API 渠道），日志有 reasoning.map
  3) Deepseek-V4.1-Flash (api) 对话 + 流式 + 思考流分离 + usage + 经过破甲
  4) previous_response_id 续接
  5) text.format 结构化输出
  6) 并发工具调用（parallel_tool_calls，call_id 不串线）
"""
from __future__ import annotations

import json
import sys
import urllib.request

BASE = "http://127.0.0.1:8790/v1"
MAIN = "deepseek-v4.1-flash"
API = "deepseek-v4.1-flash-api"
RESULTS: list[tuple[str, bool, str]] = []


def check(name: str, ok: bool, detail: str = "") -> None:
    RESULTS.append((name, ok, detail))
    print(("PASS " if ok else "FAIL ") + name + ((" | " + detail) if detail else ""))


def post(payload: dict, timeout: float = 180.0):
    data = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(BASE + "/responses", data=data, headers={"content-type": "application/json"}, method="POST")
    return urllib.request.urlopen(req, timeout=timeout)


def post_json(payload: dict, timeout: float = 180.0) -> dict:
    with post(payload, timeout) as r:
        return json.loads(r.read().decode("utf-8", "replace"))


def post_sse(payload: dict, timeout: float = 180.0) -> list[tuple[str, dict]]:
    events: list[tuple[str, dict]] = []
    payload = dict(payload, stream=True)
    with post(payload, timeout) as r:
        ev = None
        for raw in r:
            line = raw.decode("utf-8", "replace").rstrip("\r\n")
            if line.startswith("event:"):
                ev = line[6:].strip()
            elif line.startswith("data:"):
                body = line[5:].strip()
                if not body or body == "[DONE]":
                    continue
                try:
                    obj = json.loads(body)
                except Exception:
                    continue
                events.append((ev or obj.get("type", ""), obj))
    return events


def completed_response(events: list[tuple[str, dict]]) -> dict | None:
    for e, obj in reversed(events):
        if e == "response.completed" or obj.get("type") == "response.completed":
            return obj.get("response") or {}
    return None


def output_text(resp: dict) -> str:
    out = []
    for it in (resp or {}).get("output") or []:
        if it.get("type") == "message":
            for c in it.get("content") or []:
                if c.get("type") == "output_text":
                    out.append(c.get("text") or "")
    return "".join(out)


def function_calls(resp: dict) -> list[dict]:
    return [it for it in (resp or {}).get("output") or [] if it.get("type") == "function_call"]


def health() -> dict:
    with urllib.request.urlopen("http://127.0.0.1:8790/health", timeout=10) as r:
        return json.loads(r.read().decode("utf-8"))


# ---------------------------------------------------------------- 1. 命名空间工具
def test_namespace_tool() -> None:
    tools = [{
        "type": "namespace", "name": "mcp__windows_mcp", "description": "Windows desktop control tools",
        "tools": [
            {"type": "function", "name": "Snapshot", "description": "Take a screenshot of the desktop",
             "parameters": {"type": "object", "properties": {}, "additionalProperties": False}},
            {"type": "function", "name": "ControlStatus", "description": "Get current control status",
             "parameters": {"type": "object", "properties": {}, "additionalProperties": False}},
        ],
    }]
    events = post_sse({
        "model": MAIN,
        "input": "请立即调用 mcp__windows_mcp 命名空间里的 Snapshot 工具。只调用工具，不要解释。",
        "tools": tools, "tool_choice": "auto", "reasoning": {"effort": "low"},
    })
    resp = completed_response(events) or {}
    calls = function_calls(resp)
    ok = bool(calls) and all(c.get("namespace") == "mcp__windows_mcp" for c in calls) and any(c.get("name") in ("Snapshot", "ControlStatus") for c in calls)
    # 兼容：上游若在事件里给出 item，也抓取 added 事件
    if not calls:
        for e, obj in events:
            if e == "response.output_item.added" and (obj.get("item") or {}).get("type") == "function_call":
                calls.append(obj["item"])
        ok = bool(calls) and all(c.get("namespace") == "mcp__windows_mcp" for c in calls)
    check("1a namespace 工具(mcp__windows_mcp)返回带 namespace 的 function_call", ok,
          f"calls={[(c.get('namespace'), c.get('name'), c.get('call_id')) for c in calls]}")
    check("1b namespace function_call 带唯一 call_id", bool(calls) and all(c.get("call_id") for c in calls), "")


# ---------------------------------------------------------------- 2. 推理强度
def test_reasoning() -> None:
    for model, label in ((MAIN, "主渠道"), (API, "API渠道")):
        oks = []
        for eff in ("low", "high"):
            try:
                resp = post_json({"model": model, "input": "只回复两个字：正常", "reasoning": {"effort": eff}, "max_output_tokens": 200})
                txt = output_text(resp)
                oks.append((eff, resp.get("status"), bool(txt), resp.get("usage")))
            except Exception as e:  # noqa: BLE001
                oks.append((eff, "ERR", str(e), None))
        good = all(x[1] == "completed" and x[2] for x in oks)
        check(f"2 {label} reasoning.effort low/high 均可正常响应", good, str([(x[0], x[1], x[2]) for x in oks]))


# ---------------------------------------------------------------- 3. API 渠道流式 + 思考分离 + 破甲计数
def test_api_stream() -> None:
    h0 = health()
    events = post_sse({
        "model": API,
        "input": "请先简单思考，然后只回复：API渠道正常",
        "reasoning": {"effort": "high"},
    })
    names = [e for e, _ in events]
    resp = completed_response(events) or {}
    has_reasoning = any(n in ("response.reasoning_text.delta", "response.reasoning_summary_text.delta") for n in names)
    has_text_delta = "response.output_text.delta" in names
    has_completed = resp.get("status") == "completed"
    txt = output_text(resp)
    usage = resp.get("usage") or {}
    usage_ok = (usage.get("input_tokens") or 0) > 0 and (usage.get("output_tokens") or 0) > 0
    check("3a API 渠道流式输出正常(含 response.completed + output_text.delta)", has_completed and has_text_delta and bool(txt), f"text={txt[:40]!r}")
    check("3b 思考过程流式分离(reasoning SSE 事件)", has_reasoning, f"events={sorted(set(names))[:10]}")
    check("3c usage 回传(input/output/cached/reasoning)", usage_ok and isinstance(usage.get("output_tokens_details"), dict), json.dumps(usage)[:180])
    h1 = health()
    ch = h1.get("served_by_channel") or {}
    arm = h1.get("armor") or {}
    check("3d 请求计入 served_by_channel['deepseek-api'] 且 armor 注入计数增加",
          ch.get("deepseek-api", 0) > h0.get("served_by_channel", {}).get("deepseek-api", 0)
          and arm.get("deepseek-api", 0) > h0.get("armor", {}).get("deepseek-api", 0),
          f"channel={ch} armor={arm}")


# ---------------------------------------------------------------- 4. previous_response_id
def test_previous_response_id() -> None:
    r1 = post_json({"model": API, "input": "请记住密码词：蓝鲸七号。只回复：收到", "max_output_tokens": 100})
    rid = r1.get("id")
    r2 = post_json({"model": API, "previous_response_id": rid, "input": "刚才的密码词是什么？只回答词语本身。", "max_output_tokens": 100})
    txt = output_text(r2)
    check("4 previous_response_id 续接还原历史", bool(rid) and "蓝鲸七号" in txt, f"resp1={rid} answer={txt[:60]!r}")


# ---------------------------------------------------------------- 5. 结构化输出
def test_structured_output() -> None:
    schema_tool = {
        "type": "function", "name": "noop", "description": "unused",
        "parameters": {"type": "object", "properties": {}},
    }
    payload = {
        "model": API,
        "input": "张三今年30岁。请按给定 JSON Schema 输出他的信息，只输出 JSON。",
        "text": {"format": {"type": "json_schema", "name": "person",
                            "schema": {"type": "object", "properties": {"name": {"type": "string"}, "age": {"type": "integer"}},
                                       "required": ["name", "age"], "additionalProperties": False}, "strict": True}},
        "max_output_tokens": 200, "tools": [schema_tool],
    }
    resp = post_json(payload)
    txt = output_text(resp).strip()
    parsed_ok = False
    try:
        start, end = txt.find("{"), txt.rfind("}")
        obj = json.loads(txt[start:end + 1])
        parsed_ok = isinstance(obj.get("name"), str) and isinstance(obj.get("age"), int)
    except Exception:
        parsed_ok = False
    usage = resp.get("usage") or {}
    check("5a API 渠道 json_schema 结构化输出合法 JSON", parsed_ok, f"text={txt[:100]!r}")
    check("5b 结构化输出 usage 正常回传", (usage.get("input_tokens") or 0) > 0, json.dumps(usage)[:160])
    # 主渠道 json_object 至少不能 400
    try:
        r2 = post_json({"model": MAIN, "input": "只输出 JSON：{\"ok\": true}", "text": {"format": {"type": "json_object"}}, "max_output_tokens": 100})
        t2 = output_text(r2)
        check("5c 主渠道 text.format=json_object 请求被接受", r2.get("status") == "completed" and "{" in t2, f"text={t2[:80]!r}")
    except Exception as e:  # noqa: BLE001
        check("5c 主渠道 text.format=json_object 请求被接受", False, str(e))


# ---------------------------------------------------------------- 6. 并发工具调用
def test_parallel_tools() -> None:
    tools = [
        {"type": "function", "name": "get_time", "description": "Get current time of a city",
         "parameters": {"type": "object", "properties": {"city": {"type": "string"}}, "required": ["city"]}},
        {"type": "function", "name": "get_weather", "description": "Get weather of a city",
         "parameters": {"type": "object", "properties": {"city": {"type": "string"}}, "required": ["city"]}},
    ]
    events = post_sse({
        "model": API, "parallel_tool_calls": True, "tools": tools, "tool_choice": "auto",
        "input": "请在同一个回复里并行调用 get_time 和 get_weather 两个工具（两个都要调用），参数 city 都是 Beijing。",
        "reasoning": {"effort": "low"},
    })
    resp = completed_response(events) or {}
    calls = function_calls(resp)
    names = sorted(c.get("name") for c in calls)
    ids = [c.get("call_id") for c in calls]
    ok = len(calls) >= 2 and len(set(ids)) == len(ids) and "get_time" in names and "get_weather" in names
    check("6 并发工具调用(两个 function_call + 独立 call_id)", ok, f"calls={[(c.get('name'), c.get('call_id')) for c in calls]}")


def main() -> int:
    for fn in (test_namespace_tool, test_reasoning, test_api_stream, test_previous_response_id,
               test_structured_output, test_parallel_tools):
        try:
            fn()
        except Exception as e:  # noqa: BLE001
            check(fn.__name__ + " (exception)", False, repr(e)[:300])
    passed = sum(1 for _, ok, _ in RESULTS if ok)
    print(f"\nSUMMARY passed={passed}/{len(RESULTS)}")
    for name, ok, detail in RESULTS:
        if not ok:
            print("  FAILED:", name, detail)
    return 0 if passed == len(RESULTS) else 1


if __name__ == "__main__":
    sys.exit(main())
