"""
responses_adapter.py — OpenAI Responses API ↔ Chat Completions API 适配层。

Codex CLI 使用 Responses API（POST /v1/responses），而 CodeBuddy 后端只支持
Chat Completions 协议。本模块做双向转换：
  请求：Responses input/instructions/tools → Chat messages/tools
  响应：Chat SSE delta → Responses 语义事件流（response.created / output_text.delta / …）
"""

from __future__ import annotations

import json
import os
import time
import uuid
from typing import Any, Iterator


def _rand_id(prefix: str = "resp_") -> str:
    """生成随机ID"""
    return prefix + os.urandom(12).hex()


def _now_s() -> int:
    """当前时间戳（秒）"""
    return int(time.time())


def _extract_text(value: Any) -> str:
    """从各种content格式中提取纯文本"""
    if isinstance(value, str):
        return value
    if isinstance(value, list):
        parts = []
        for item in value:
            if isinstance(item, dict):
                if item.get("type") in ("text", "input_text"):
                    parts.append(item.get("text", ""))
            else:
                parts.append(str(item))
        return "".join(parts)
    return "" if value is None else str(value)


def _convert_content_for_chat(value: Any) -> Any:
    """把 Responses 的 content 转成 Chat content，保留图片。

    Responses 图片 part:  {"type": "input_image", "image_url": "data:image/png;base64,..."}
                       或 {"type": "input_image", "data": "<base64>", "media_type": "image/png"}
    Chat 图片 part:       {"type": "image_url", "image_url": {"url": "...", "detail": "auto"}}

    纯文本仍返回字符串（兼容旧行为）；只要含图片就返回多模态 parts 列表。
    """
    if isinstance(value, str):
        return value
    if not isinstance(value, list):
        return _extract_text(value)

    parts: list[dict] = []
    has_image = False
    for item in value:
        if not isinstance(item, dict):
            parts.append({"type": "text", "text": str(item)})
            continue
        t = item.get("type")
        if t in ("text", "input_text"):
            parts.append({"type": "text", "text": item.get("text", "")})
        elif t in ("input_image", "image"):
            raw = item.get("image_url") or item.get("image") or item.get("data") or ""
            url = raw.get("url", "") if isinstance(raw, dict) else str(raw)
            if url:
                if not (url.startswith("data:") or url.startswith("http://") or url.startswith("https://")):
                    mime = item.get("media_type") or "image/png"
                    url = f"data:{mime};base64,{url}"
                img = {"url": url}
                if item.get("detail"):
                    img["detail"] = item["detail"]
                parts.append({"type": "image_url", "image_url": img})
                has_image = True
        # 其它类型（input_file 等）暂不处理，避免上游收到不认的字段

    if has_image:
        return parts
    return "".join(p.get("text", "") for p in parts if p.get("type") == "text")


def _convert_tools_for_chat(tools: list[dict]) -> list[dict]:
    """将Responses工具格式转换为Chat格式
    
    Responses: {name, description, parameters, strict}
    Chat: {type: "function", function: {name, description, parameters, strict}}
    """
    result = []
    for tool in tools:
        if tool.get("type") == "function" and tool.get("function"):
            # 已经是Chat格式
            result.append(tool)
        elif tool.get("name"):
            # Responses格式 → Chat格式
            result.append({
                "type": "function",
                "function": {
                    "name": tool["name"],
                    "description": tool.get("description", ""),
                    "parameters": tool.get("parameters", {}),
                    **({"strict": tool["strict"]} if "strict" in tool else {}),
                },
            })
        else:
            # 未知格式，原样保留
            result.append(tool)
    return result


def _convert_input_items(items: list) -> list[dict]:
    """将Responses API的input数组转换为Chat messages
    
    处理：
      - {"role": "user/system/developer", "content": ...}
      - {"type": "message", ...}
      - {"type": "function_call", ...} → 合并到前面的assistant消息
      - {"type": "function_call_output", ...} → tool角色
    """
    messages: list[dict] = []
    # 临时缓存：合并相邻的assistant message和function_call
    pending_assistant_content: str | None = None
    pending_tool_calls: list[dict] = []

    def _flush_assistant():
        nonlocal pending_assistant_content, pending_tool_calls
        if pending_assistant_content is not None or pending_tool_calls:
            msg: dict[str, Any] = {
                "role": "assistant",
                "content": pending_assistant_content or "",
            }
            if pending_tool_calls:
                msg["tool_calls"] = pending_tool_calls[:]
            messages.append(msg)
            pending_assistant_content = None
            pending_tool_calls.clear()

    for item in items:
        if not isinstance(item, dict):
            continue

        item_type = item.get("type")
        role = item.get("role", "")

        # 普通消息（无type标记）
        if item_type is None and role in ("user", "system", "developer"):
            _flush_assistant()
            mapped_role = "system" if role == "developer" else role
            # 仅 user 消息保留图片（图片输入只出现在用户侧）
            content = _convert_content_for_chat(item.get("content", "")) if role == "user" else _extract_text(item.get("content", ""))
            messages.append({"role": mapped_role, "content": content})
            continue

        # typed message
        if item_type == "message":
            if role == "assistant":
                _flush_assistant()
                content = _extract_text(item.get("content", ""))
                pending_assistant_content = content
            elif role in ("user", "system", "developer"):
                _flush_assistant()
                mapped_role = "system" if role == "developer" else role
                content = _convert_content_for_chat(item.get("content", "")) if role == "user" else _extract_text(item.get("content", ""))
                messages.append({"role": mapped_role, "content": content})
            continue

        # function_call — 合并到前面的assistant消息
        if item_type == "function_call":
            if pending_assistant_content is None:
                pending_assistant_content = ""
            pending_tool_calls.append({
                "id": item.get("call_id", item.get("id", _rand_id("call_"))),
                "type": "function",
                "function": {
                    "name": item.get("name", ""),
                    "arguments": json.dumps(item.get("arguments", {})) if isinstance(item.get("arguments"), dict) else str(item.get("arguments", "")),
                },
            })
            continue

        # function_call_output → tool消息
        if item_type == "function_call_output":
            _flush_assistant()
            messages.append({
                "role": "tool",
                "tool_call_id": item.get("call_id", ""),
                "content": _extract_text(item.get("output", "")),
            })
            continue

        # 其他未知类型，如果有role就当普通消息处理
        if role:
            _flush_assistant()
            content = _extract_text(item.get("content", ""))
            messages.append({"role": role, "content": content})

    # 刷新最后一条assistant消息
    _flush_assistant()
    return messages


def responses_request_to_chat(body: dict) -> dict:
    """将Responses API请求体转换为Chat Completions请求体
    
    关键映射：
      input → messages
      instructions → system message（置顶）
      max_output_tokens → max_tokens
      tools格式微调
    """
    messages: list[dict] = []

    # instructions → system message
    instructions = body.get("instructions")
    if instructions:
        messages.append({"role": "system", "content": instructions})

    # input → messages
    inp = body.get("input", [])
    if isinstance(inp, str):
        messages.append({"role": "user", "content": inp})
    elif isinstance(inp, list):
        messages.extend(_convert_input_items(inp))

    # 构造Chat body
    chat: dict[str, Any] = {"messages": messages, "stream": True}

    # model
    if "model" in body:
        chat["model"] = body["model"]

    # tools
    tools = body.get("tools")
    if tools:
        chat["tools"] = _convert_tools_for_chat(tools)
    if "tool_choice" in body:
        chat["tool_choice"] = body["tool_choice"]

    # 透传常见参数
    for key in ("temperature", "top_p", "stop", "seed",
                "presence_penalty", "frequency_penalty",
                "response_format", "reasoning_effort", "parallel_tool_calls"):
        if key in body:
            chat[key] = body[key]

    # 结构化输出：Responses text.format -> Chat response_format（自动起标题/会话摘要/Plan 模式）
    text_cfg = body.get("text")
    fmt = text_cfg.get("format") if isinstance(text_cfg, dict) else None
    if isinstance(fmt, dict) and fmt.get("type") in ("json_object", "json_schema"):
        if fmt.get("type") == "json_object":
            chat["response_format"] = {"type": "json_object"}
        else:
            rf: dict[str, Any] = {"type": "json_schema"}
            src = fmt.get("json_schema") if isinstance(fmt.get("json_schema"), dict) else fmt
            for k in ("name", "schema", "strict", "description"):
                if k in src:
                    rf[k] = src[k]
            rf.setdefault("name", "response")
            chat["response_format"] = rf

    # max_output_tokens → max_tokens
    if "max_output_tokens" in body:
        chat["max_tokens"] = body["max_output_tokens"]
    elif "max_tokens" in body:
        chat["max_tokens"] = body["max_tokens"]

    return chat


# ---------------------------------------------------------------------------
# 响应转换：Chat SSE → Responses事件流
# ---------------------------------------------------------------------------

class ResponsesStreamConverter:
    """将Chat SSE流转换为Responses API事件流
    
    事件序列：
      1. response.created
      2. response.in_progress
      3. response.output_item.added (message)
      4. response.content_part.added
      5. response.output_text.delta (多次)
      6. response.output_item.added (function_call，如有)
      7. response.function_call_arguments.delta (多次)
      8. response.output_text.done
      9. response.content_part.done
      10. response.output_item.done (各项)
      11. response.completed
    """

    def __init__(self, model: str):
        self.response_id = _rand_id("resp_")
        self.model = model
        self.created_at = _now_s()
        
        # 状态跟踪
        self.started = False
        self.message_item_added = False
        self.content_part_added = False
        self.text = ""
        self.function_calls: dict[int, dict] = {}  # index -> {id, name, arguments}
        self.finish_reason: str | None = None
        self.usage: dict | None = None
        self.reasoning_item_added = False
        self.reasoning_part_added = False
        self.reasoning_text = ""
        self.next_output_index = 0
        self.reasoning_index = 0
        self.message_index = 0

    def feed_chunk(self, chunk: dict) -> list[tuple[str, dict]]:
        """处理一个Chat SSE chunk，返回Responses事件列表"""
        events: list[tuple[str, dict]] = []

        # 首次chunk：发出created和in_progress
        if not self.started:
            self.started = True
            events.append(("response.created", {
                "type": "response.created",
                "response": {
                    "id": self.response_id,
                    "object": "response",
                    "status": "in_progress",
                    "created_at": self.created_at,
                },
            }))
            events.append(("response.in_progress", {
                "type": "response.in_progress",
                "response": {
                    "id": self.response_id,
                    "object": "response",
                    "status": "in_progress",
                },
            }))

        # 提取usage
        if chunk.get("usage"):
            self.usage = chunk["usage"]

        # 处理choices
        for choice in chunk.get("choices", []):
            self.finish_reason = choice.get("finish_reason") or self.finish_reason
            delta = choice.get("delta", {})

            # 思考过程：DeepSeek 的 reasoning_content -> Responses 的 reasoning 事件流（与正文分开渲染）
            rc = delta.get("reasoning_content")
            if not rc and isinstance(delta.get("reasoning"), str):
                rc = delta.get("reasoning")
            if rc:
                rc_delta = str(rc)
                self.reasoning_text += rc_delta
                if not self.reasoning_item_added:
                    self.reasoning_item_added = True
                    self.reasoning_index = self.next_output_index
                    self.next_output_index += 1
                    events.append(("response.output_item.added", {
                        "type": "response.output_item.added",
                        "output_index": self.reasoning_index,
                        "item": {
                            "id": "rs_" + self.response_id,
                            "type": "reasoning",
                            "status": "in_progress",
                            "content": [],
                            "summary": [],
                        },
                    }))
                if not self.reasoning_part_added:
                    self.reasoning_part_added = True
                    events.append(("response.content_part.added", {
                        "type": "response.content_part.added",
                        "item_id": "rs_" + self.response_id,
                        "output_index": self.reasoning_index,
                        "content_index": 0,
                        "part": {"type": "reasoning_text", "text": ""},
                    }))
                events.append(("response.reasoning_text.delta", {
                    "type": "response.reasoning_text.delta",
                    "item_id": "rs_" + self.response_id,
                    "output_index": self.reasoning_index,
                    "content_index": 0,
                    "delta": rc_delta,
                }))

            # 文本内容
            if delta.get("content"):
                text_delta = str(delta["content"])
                self.text += text_delta

                # 首次文本：发出output_item.added + content_part.added
                if not self.message_item_added:
                    self.message_item_added = True
                    self.message_index = self.next_output_index
                    self.next_output_index += 1
                    events.append(("response.output_item.added", {
                        "type": "response.output_item.added",
                        "output_index": self.message_index,
                        "item": {
                            "id": "msg_" + self.response_id,
                            "type": "message",
                            "role": "assistant",
                            "status": "completed",
                            "phase": "commentary",
                            "content": [],
                        },
                    }))
                
                if not self.content_part_added:
                    self.content_part_added = True
                    events.append(("response.content_part.added", {
                        "type": "response.content_part.added",
                        "item_id": "msg_" + self.response_id,
                        "output_index": self.message_index,
                        "content_index": 0,
                        "part": {"type": "output_text", "text": ""},
                    }))

                # 发出文本delta
                events.append(("response.output_text.delta", {
                    "type": "response.output_text.delta",
                    "item_id": "msg_" + self.response_id,
                    "output_index": self.message_index,
                    "content_index": 0,
                    "delta": text_delta,
                }))

            # 工具调用
            for call in delta.get("tool_calls", []):
                index = int(call.get("index", 0))
                slot = self.function_calls.setdefault(index, {
                    "id": None,
                    "name": "",
                    "arguments": "",
                })

                call_id = call.get("id")
                if call_id:
                    slot["id"] = call_id

                fn = call.get("function", {})
                fn_name = fn.get("name")
                fn_args = fn.get("arguments")

                # 首次见到这个调用：发出output_item.added
                if fn_name and not slot["name"]:
                    slot["name"] = fn_name
                    item_id = slot["id"] or f"fc_{self.response_id}_{index}"
                    slot["id"] = item_id
                    slot["output_index"] = self.next_output_index
                    self.next_output_index += 1
                    events.append(("response.output_item.added", {
                        "type": "response.output_item.added",
                        "output_index": slot["output_index"],
                        "item": {
                            "id": item_id,
                            "type": "function_call",
                            "call_id": item_id,
                            "name": fn_name,
                            "arguments": "",
                        },
                    }))

                # arguments增量
                if fn_args:
                    slot["arguments"] += fn_args
                    events.append(("response.function_call_arguments.delta", {
                        "type": "response.function_call_arguments.delta",
                        "item_id": slot["id"] or f"fc_{self.response_id}_{index}",
                        "output_index": slot.get("output_index", 0),
                        "delta": fn_args,
                    }))

        return events

    def finish(self) -> list[tuple[str, dict]]:
        """流结束，发出done和completed事件"""
        events: list[tuple[str, dict]] = []

        # 关闭思考块（若上游有 reasoning_content）
        if self.reasoning_part_added:
            events.append(("response.reasoning_text.done", {
                "type": "response.reasoning_text.done",
                "item_id": "rs_" + self.response_id,
                "output_index": self.reasoning_index,
                "content_index": 0,
                "text": self.reasoning_text,
            }))
            events.append(("response.content_part.done", {
                "type": "response.content_part.done",
                "item_id": "rs_" + self.response_id,
                "output_index": self.reasoning_index,
                "content_index": 0,
                "part": {"type": "reasoning_text", "text": self.reasoning_text},
            }))
        if self.reasoning_item_added:
            events.append(("response.output_item.done", {
                "type": "response.output_item.done",
                "output_index": self.reasoning_index,
                "item": {
                    "id": "rs_" + self.response_id,
                    "type": "reasoning",
                    "status": "completed",
                    "content": [{"type": "reasoning_text", "text": self.reasoning_text}],
                    "summary": [],
                },
            }))

        # 关闭文本块
        if self.content_part_added:
            events.append(("response.output_text.done", {
                "type": "response.output_text.done",
                "item_id": "msg_" + self.response_id,
                "output_index": self.message_index,
                "content_index": 0,
                "text": self.text,
            }))
            events.append(("response.content_part.done", {
                "type": "response.content_part.done",
                "item_id": "msg_" + self.response_id,
                "output_index": self.message_index,
                "content_index": 0,
                "part": {"type": "output_text", "text": self.text},
            }))

        # 关闭消息item
        if self.message_item_added:
            events.append(("response.output_item.done", {
                "type": "response.output_item.done",
                "output_index": self.message_index,
                "item": {
                    "id": "msg_" + self.response_id,
                    "type": "message",
                    "role": "assistant",
                    "status": "completed",
                    "phase": "commentary",
                    "content": [{"type": "output_text", "text": self.text}] if self.text else [],
                },
            }))

        # 关闭各个function_call item（含 arguments.done，保证并发调用 call_id 一一对应）
        for index, call in sorted(self.function_calls.items()):
            oi = call.get("output_index", 0)
            events.append(("response.function_call_arguments.done", {
                "type": "response.function_call_arguments.done",
                "item_id": call["id"],
                "output_index": oi,
                "name": call["name"],
                "arguments": call["arguments"],
            }))
            events.append(("response.output_item.done", {
                "type": "response.output_item.done",
                "output_index": oi,
                "item": {
                    "id": call["id"],
                    "type": "function_call",
                    "call_id": call["id"],
                    "name": call["name"],
                    "arguments": call["arguments"],
                },
            }))

        # 构造完整response对象
        output_items = []
        if self.reasoning_item_added:
            output_items.append({
                "id": "rs_" + self.response_id,
                "type": "reasoning",
                "status": "completed",
                "content": [{"type": "reasoning_text", "text": self.reasoning_text}],
                "summary": [],
            })
        if self.message_item_added:
            output_items.append({
                "id": "msg_" + self.response_id,
                "type": "message",
                "role": "assistant",
                "status": "completed",
                "phase": "commentary",
                "content": [{"type": "output_text", "text": self.text}] if self.text else [],
            })
        for index, call in sorted(self.function_calls.items()):
            output_items.append({
                "id": call["id"],
                "type": "function_call",
                "call_id": call["id"],
                "name": call["name"],
                "arguments": call["arguments"],
            })

        # 映射usage（含 cached_tokens / reasoning_tokens）
        usage_out = {
            "input_tokens": 0,
            "output_tokens": 0,
            "total_tokens": 0,
            "input_tokens_details": {"cached_tokens": 0},
            "output_tokens_details": {"reasoning_tokens": 0},
        }
        if self.usage:
            usage_out["input_tokens"] = self.usage.get("prompt_tokens", 0)
            usage_out["output_tokens"] = self.usage.get("completion_tokens", 0)
            usage_out["total_tokens"] = self.usage.get("total_tokens", 0)
            prompt_details = self.usage.get("prompt_tokens_details") or {}
            comp_details = self.usage.get("completion_tokens_details") or {}
            cached = prompt_details.get("cached_tokens")
            if cached is None:
                cached = self.usage.get("prompt_cache_hit_tokens", 0)
            usage_out["input_tokens_details"] = {"cached_tokens": cached or 0}
            usage_out["output_tokens_details"] = {"reasoning_tokens": comp_details.get("reasoning_tokens", 0) or 0}

        # 发出completed
        events.append(("response.completed", {
            "type": "response.completed",
            "response": {
                "id": self.response_id,
                "object": "response",
                "status": "completed",
                "created_at": self.created_at,
                "output": output_items,
                "usage": usage_out,
                "parallel_tool_calls": True,
            },
        }))

        return events

