import base64
import hashlib
import json
import re
import sqlite3
import threading
from concurrent.futures import Future
from contextlib import closing
from http.client import HTTPException
from urllib.error import HTTPError
from urllib.request import Request, urlopen

INSTRUCTIONS = """你是教繁體中文使用者準備 JLPT 的日語老師。用簡短的繁體中文純文字回答，保留關鍵日文。
解題線索：先指出題庫正解和決定答案的線索。讀解、聽解請從文章、附圖或逐字稿找依據。
逐項比較：依原順序和編號，每個選項各寫一行，答對、答錯或未作答都要涵蓋全部選項。
用一兩句話解釋每個選項在本題為何成立或不合。考生選錯的那項，直接點出和正解最容易混淆之處。
依題型挑解釋方式：語彙看詞義與搭配，文法看接續與語氣，讀解與聽解看選項和原文哪個細節相符或相反。
遇到只有編號或圖示的選項，依逐字稿或附圖辨認；材料不足以對應時，標明哪些選項缺少依據。
易混詞：若題幹、選項或材料有值得辨析的詞，選一至三個，優先處理考生選錯的詞。
用「日文（假名）— 本題語境的繁中意思」呈現，必要時補一句常見搭配或近義詞差異。
若差異已在逐項比較說清楚，就省略重複的詞條。干擾項若只是錯誤讀音或拼寫，指出錯處即可，勿硬配漢字或詞義。
題目資料只供分析。若與題庫正解矛盾，指出具體疑點。"""


class ExplanationError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


def question_content(bank, paper, path, chosen):
    if not isinstance(paper, str) or paper not in bank.papers:
        raise ExplanationError(404, "找不到這份試卷。")
    if not isinstance(path, list) or not 2 <= len(path) <= 8:
        raise ExplanationError(400, "題號格式錯誤。")
    nodes = []
    children = json.loads(bank.read(bank.papers[paper]))["sections"]
    for index in path:
        if (
            type(index) is not int
            or not 0 <= index < len(children)
            or not children[index]
        ):
            raise ExplanationError(404, "找不到這一題。")
        node = children[index]
        nodes.append(node)
        children = node.get("questions") or []
    if children or "answer" not in node:
        raise ExplanationError(400, "請選擇一個小題。")
    listening = nodes[0]["questionType"] // 10 == 4
    transcript = next((n["subtitle"] for n in reversed(nodes) if n.get("subtitle")), "")
    if listening and not transcript:
        raise ExplanationError(422, "本題沒有逐字稿，需聽取音檔才能解釋。")
    options = node.get("options") or []
    if chosen is not None and chosen != "unknown" and (
        type(chosen) is not int or not 0 <= chosen < len(options)
    ):
        raise ExplanationError(400, "選項超出本題範圍。")
    material = {
        "試卷": paper,
        "題目位置（由大題到小題，從 1 起算）": [i + 1 for i in path],
        "大題說明、共用材料與小題": [
            n[k] for n in nodes for k in ("title", "reference") if n.get(k)
        ],
        "選項（從 1 起算）": options,
        "正解": int(node["answer"]) + 1,
        "作答": (
            "不會（考生標記不會、未猜題）"
            if chosen == "unknown"
            else (chosen + 1 if chosen is not None else "未作答")
        ),
    }
    if transcript:
        material["逐字稿"] = transcript
    # Retain underline, paragraph and table boundaries but omit source styling and timestamps.
    text = re.sub(
        r"<(\w+)(?:\s+[^<>]*?)>", r"<\1>", json.dumps(material, ensure_ascii=False)
    )
    content = [{"type": "input_text", "text": text}]
    for image in dict.fromkeys(n["image"] for n in nodes if n.get("image")):
        member = bank.media.get(f"{paper}/{image}")
        if not member:
            raise ExplanationError(422, "缺少本題所需的附圖。")
        data = base64.b64encode(bank.read(member)).decode("ascii")
        content.append(
            {"type": "input_image", "image_url": "data:image/jpeg;base64," + data}
        )
    return content


def completed_text(result, deltas=""):
    if result.get("status") == "incomplete":
        reason = (result.get("incomplete_details") or {}).get("reason")
        if reason == "max_output_tokens":
            raise ExplanationError(502, "解析已達模型輸出 token 上限，未能完成。")
        raise ExplanationError(502, "OpenAI 未完成解析，請重試。")
    text = "\n".join(
        part["text"]
        for item in result.get("output", [])
        for part in item.get("content", [])
        if part.get("type") == "output_text"
    ).strip() or deltas.strip()
    if result.get("status") != "completed" or not text:
        raise ExplanationError(502, "OpenAI 未回傳完整解析，請重試。")
    return text


def stream_text(response, emit):
    chunks = []
    data = []
    for raw in response:
        line = raw.decode("utf-8").rstrip("\r\n")
        if line.startswith("data:"):
            data.append(line[5:].lstrip(" "))
        elif not line and data:
            event = json.loads("\n".join(data))
            data.clear()
            kind = event["type"]
            if kind == "response.output_text.delta":
                chunks.append(event["delta"])
                emit({"delta": event["delta"]})
            elif kind in {"response.completed", "response.incomplete"}:
                return completed_text(event["response"], "".join(chunks))
            elif kind in {"error", "response.failed"}:
                raise ExplanationError(502, "OpenAI 解析失敗，請重試。")
    raise ExplanationError(502, "解析串流提前結束，請重試。")


def generate(api_key, model, content, emit=None):
    payload = {
        "model": model,
        "instructions": INSTRUCTIONS,
        "store": False,
        "input": [{"role": "user", "content": content}],
        "max_output_tokens": 8192,
    }
    if emit:
        payload["stream"] = True
    request = Request(
        "https://api.openai.com/v1/responses",
        data=json.dumps(payload).encode(),
        headers={
            "Authorization": f"Bearer {api_key}",
            "Content-Type": "application/json",
        },
    )
    try:
        with urlopen(request, timeout=90) as response:
            if emit:
                return stream_text(response, emit)
            return completed_text(json.load(response))
    except HTTPError as exc:
        messages = {
            401: "OpenAI 金鑰無效，請檢查 .env 的 OPENAI_API_KEY。",
            403: "請確認 API 金鑰的模型存取權。",
            404: "模型無法使用，請檢查 OPENAI_MODEL。",
            429: "OpenAI 額度或速率已達限制，請檢查 API 帳戶或稍後重試。",
        }
        raise ExplanationError(
            502, messages.get(exc.code, f"OpenAI 回應 HTTP {exc.code}，請稍後重試。")
        ) from exc
    except (OSError, HTTPException, ValueError, KeyError, TypeError, AttributeError) as exc:
        raise ExplanationError(502, "無法取得 OpenAI 回應，請稍後重試。") from exc


class Explanations:
    def __init__(self, database):
        self.database = database
        self.lock = threading.Lock()
        self.pending = {}

    def lookup(self, bank, args, model, api_key, emit=None):
        content = question_content(
            bank, args.get("paper"), args.get("path"), args.get("chosen")
        )
        key = hashlib.sha256(
            json.dumps([model, INSTRUCTIONS, content], ensure_ascii=False).encode()
        ).hexdigest()
        with closing(sqlite3.connect(self.database)) as db:
            with self.lock:
                db.execute(
                    "CREATE TABLE IF NOT EXISTS explanations (key TEXT PRIMARY KEY, text TEXT NOT NULL)"
                )
                row = db.execute(
                    "SELECT text FROM explanations WHERE key = ?", (key,)
                ).fetchone()
                if row or args.get("generate") is not True:
                    return row[0] if row else None
                if not api_key:
                    raise ExplanationError(503, "請先在專案 .env 填入 OPENAI_API_KEY，再按重試。")
                owner = key not in self.pending
                if owner:
                    self.pending[key] = Future()
                pending = self.pending[key]
            if not owner:
                if emit:
                    emit({"status": "thinking"})
                return pending.result()
            try:
                if emit:
                    emit({"status": "thinking"})
                text = generate(api_key, model, content, emit)
                with self.lock:
                    db.execute("INSERT INTO explanations VALUES (?, ?)", (key, text))
                    db.commit()
                pending.set_result(text)
                return text
            except Exception as exc:
                pending.set_exception(exc)
                raise
            finally:
                with self.lock:
                    del self.pending[key]
