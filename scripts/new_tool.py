#!/usr/bin/env python3
"""
店舗ツール公開キット ― ツール作成・更新スクリプト

使い方(リポジトリのルートで実行):
  # 初回だけ:公開URLの土台を登録
  python3 scripts/new_tool.py init --base-url https://<GitHubユーザー名>.github.io/store-tools/

  # 新しいツールを作る(テンプレートをコピーし、合言葉・QR・手順書まで自動生成)
  python3 scripts/new_tool.py create --id haiki-sozai --title "惣菜 廃棄ロス管理" \
      --stores "A店,B店,C店" --modes label,jan --default-mode label

  # Apps ScriptのURLが届いたら登録
  python3 scripts/new_tool.py set-url --id haiki-sozai --gas-url https://script.google.com/macros/s/.../exec

  # 設定の変更(店舗・モード・タイトルなど、指定した項目だけ上書き)
  python3 scripts/new_tool.py config --id haiki-sozai --stores "A店,B店,D店"

  # テンプレートを直したあと、全ツールに反映(各ツールの設定はそのまま)
  python3 scripts/new_tool.py update --all

  python3 scripts/new_tool.py list

ツールの設定はすべて tools.json に保存され、各ツールの config.js・Code.gs・手順書・
トップページ(index.html)はそこから自動生成されます。手で編集するのは tools.json だけで十分です。
"""
import argparse, json, re, secrets, shutil, sys, html
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
TEMPLATES = ROOT / "templates"
REGISTRY = ROOT / "tools.json"
ID_RE = re.compile(r"^[a-z0-9][a-z0-9-]{1,40}$")
# テンプレートからツールへコピーするファイル(config.js 等の生成物は含めない)
TEMPLATE_FILES = ["index.html", "admin.html", "icon-192.png", "icon-512.png"]
TEMPLATE_DEFAULTS = {
    "haiki-label": {"sheetName": "廃棄記録_ラベル", "modes": ["label", "jan"], "defaultMode": "label", "taxRate": 0.08},
}


# ---------------- registry ----------------
def load():
    if REGISTRY.exists():
        return json.loads(REGISTRY.read_text(encoding="utf-8"))
    return {"baseUrl": "", "tools": {}}


def save(reg):
    REGISTRY.write_text(json.dumps(reg, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def tool_url(reg, tid):
    base = reg.get("baseUrl", "")
    if not base:
        return ""
    return base.rstrip("/") + "/" + tid + "/"


# ---------------- generators ----------------
def extract_gas_code(template_html):
    """テンプレートの index.html に埋め込まれた Apps Script コードを取り出す(唯一の原本)"""
    m = re.search(r"const GAS_CODE = String\.raw`(.*?)`;\n", template_html, re.S)
    if not m:
        sys.exit("テンプレートに GAS_CODE が見つかりません")
    return m.group(1).replace("` + '```' + String.raw`", "```")


def js_str(s):
    return "'" + str(s).replace("\\", "\\\\").replace("'", "\\'") + "'"


def write_config_js(dst, tid, t, url=""):
    cfg = {
        "toolId": tid,
        "toolUrl": url,
        "appTitle": t["title"],
        "gasUrl": t.get("gasUrl", ""),
        "appToken": t["appToken"],
        "storagePrefix": "st_" + tid.replace("-", "_"),
        "sheetName": t["sheetName"],
        "stores": t.get("stores") or [],
        "modes": t["modes"],
        "defaultMode": t["defaultMode"],
        "taxRate": t["taxRate"],
    }
    body = json.dumps(cfg, ensure_ascii=False, indent=2)
    (dst / "config.js").write_text(
        "// このツールの設定です(scripts/new_tool.py が tools.json から自動生成)。\n"
        "// 変更は new_tool.py config / set-url で行うと、Code.gs や手順書も一緒に更新されます。\n"
        f"window.APP_CONFIG = {body};\n", encoding="utf-8")


def write_code_gs(dst, t):
    src = (TEMPLATES / t["template"] / "index.html").read_text(encoding="utf-8")
    code = extract_gas_code(src)
    code = code.replace("var APP_TOKEN = '';", "var APP_TOKEN = " + js_str(t["appToken"]) + ";", 1)
    code = re.sub(r"var SHEET_NAME = '[^']*';", lambda _: "var SHEET_NAME = " + js_str(t["sheetName"]) + ";", code, count=1)
    seed = "[" + ", ".join(js_str(x) for x in (t.get("stores") or [])) + "]"
    code = code.replace("var STORE_SEED = [];", "var STORE_SEED = " + seed + ";", 1)
    (dst / "Code.gs").write_text(code + "\n", encoding="utf-8")


def write_manifest(dst, tid, t):
    m = {
        "name": t["title"], "short_name": t["title"][:12],
        "start_url": "./", "scope": "./", "display": "standalone",
        "background_color": "#0A0F0D", "theme_color": "#0A0F0D",
        "icons": [{"src": "icon-192.png", "sizes": "192x192", "type": "image/png"},
                  {"src": "icon-512.png", "sizes": "512x512", "type": "image/png"}],
    }
    (dst / "manifest.json").write_text(json.dumps(m, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def write_qr(dst, url):
    if not url:
        return False
    try:
        import qrcode
    except ImportError:
        print("  (qrcode ライブラリが無いためQRは省略: pip install qrcode pillow)")
        return False
    img = qrcode.make(url, box_size=10, border=3)
    img.save(dst / "qr.png")
    return True


def write_setup_md(dst, tid, t, url):
    needs_ai = "label" in t["modes"]
    lines = [
        f"# {t['title']} ― スプレッドシート接続手順",
        "",
        f"- ツールURL: {url or '(未公開)'}",
        f"- 本部画面(店舗名・店舗別URL・QR印刷): {url + 'admin.html' if url else '(未公開)'}",
        f"- 書き込み先シート名: {t['sheetName']}",
        f"- 合言葉: Code.gs と config.js に自動で埋め込み済み(作業不要)",
        "",
        "## 手順(5分ほど・ツールごとに1回だけ)",
        "1. Googleスプレッドシートを新規作成し、名前を付ける(例: " + t["title"] + ")",
        "2. 「拡張機能」→「Apps Script」を開き、最初からあるコードを全部消して、このフォルダの **Code.gs** の中身を貼り付けて保存",
    ]
    n = 3
    if needs_ai:
        lines.append(f"{n}. 左の歯車「プロジェクトの設定」→ 一番下「スクリプト プロパティを追加」→ プロパティ `GEMINI_API_KEY`、値にGeminiのAPIキー(全ツール共通で同じキーでOK)")
        n += 1
    lines += [
        f"{n}. エディタ上部の関数選択で **setup** を選び「実行」→ 権限の確認画面で許可(初回のみ。「安全ではないページ」→「詳細」→「移動」)",
        f"{n+1}. 「デプロイ」→「新しいデプロイ」→ 種類「ウェブアプリ」、実行ユーザー「自分」、アクセスできるユーザー「全員」→「デプロイ」",
        f"{n+2}. 表示された **/exec で終わるURL** をコピーして、Claudeに送る(Claudeがツールに登録して公開し直します)",
        "",
        "自分で登録する場合: `python3 scripts/new_tool.py set-url --id " + tid + " --gas-url <URL>` を実行してコミット。",
        "",
        "## 確認",
        "ツールの ⚙設定 →「接続テスト」で「接続OK」と出れば完了です。",
        "",
        "## 本部画面",
        "setup を実行すると、スプレッドシートに「店舗マスタ」と「管理設定」シートができます。",
        "「管理設定」シートの **本部画面のパスワード** で本部画面にログインし、店舗名の変更・受付停止・店舗別URL/QRの発行ができます。",
        "スタッフには店舗別URL(末尾が ?store=S01 など)のQRを配ると、店舗の選び間違いが起きません。",
        "",
        "## Apps Scriptを更新するとき",
        "新しい Code.gs を貼り付けて保存 → setup を実行 →「デプロイ」→「デプロイを管理」→ 鉛筆 → バージョン「新しいバージョン」→「デプロイ」(URLは変わりません)。",
    ]
    if not needs_ai:
        lines.insert(lines.index("## 確認"), "(このツールはJANスキャンのみのため、Gemini APIキーは不要です)\n")
    (dst / "SETUP.md").write_text("\n".join(lines) + "\n", encoding="utf-8")


def build_tool(reg, tid, copy_template=True):
    t = reg["tools"][tid]
    dst = ROOT / tid
    dst.mkdir(exist_ok=True)
    if copy_template:
        for f in TEMPLATE_FILES:
            shutil.copy2(TEMPLATES / t["template"] / f, dst / f)
    url = tool_url(reg, tid)
    write_config_js(dst, tid, t, url)
    write_code_gs(dst, t)
    write_manifest(dst, tid, t)
    write_qr(dst, url)
    write_setup_md(dst, tid, t, url)
    return dst, url


def write_portal(reg):
    rows = []
    for tid, t in sorted(reg["tools"].items()):
        url = f"{tid}/"
        status = "接続済み" if t.get("gasUrl") else "スプレッドシート未接続"
        cls = "ok" if t.get("gasUrl") else "warn"
        qr = f'<img src="{tid}/qr.png" alt="QR">' if (ROOT / tid / "qr.png").exists() else ""
        rows.append(f'''<div class="card"><a href="{url}">{qr}</a><div><a class="t" href="{url}">{html.escape(t["title"])}</a>
<div class="m">{html.escape(tid)} ・ {", ".join(t["modes"])}</div><div class="s {cls}">{status}</div>
<a class="adm" href="{tid}/admin.html">本部画面 →</a></div></div>''')
    body = "\n".join(rows) or '<p class="m">まだツールがありません</p>'
    (ROOT / "index.html").write_text(f'''<!DOCTYPE html>
<html lang="ja"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>店舗ツール一覧</title>
<style>
body{{margin:0;background:#0A0F0D;color:#EAF2ED;font-family:system-ui,'Noto Sans JP',sans-serif;padding:20px 16px}}
h1{{font-size:18px;margin:0 0 4px}} p.m,.m{{color:#7C9088;font-size:12px}}
.card{{display:flex;gap:14px;align-items:center;background:#121A16;border:1px solid #213028;border-radius:12px;padding:12px;margin:10px 0;color:inherit;text-decoration:none}}
.card img{{width:84px;height:84px;border-radius:6px;background:#fff}}
.t{{font-weight:700;font-size:15px;color:inherit;text-decoration:none;display:block}} .adm{{font-size:11.5px;color:#7C9088;display:inline-block;margin-top:6px}} .s{{font-size:11px;margin-top:4px;font-family:monospace}}
.ok{{color:#39FF88}} .warn{{color:#FFB020}}
</style></head><body>
<h1>店舗ツール一覧</h1><p class="m">このページは scripts/new_tool.py が自動生成しています。QRをスタッフのスマホで読み取って配布してください。</p>
{body}
</body></html>
''', encoding="utf-8")


def parse_list(s):
    return [x.strip() for x in re.split(r"[,、\n]", s or "") if x.strip()]


# ---------------- commands ----------------
def cmd_init(a):
    reg = load()
    base = a.base_url.strip()
    if not base.startswith("https://"):
        sys.exit("--base-url は https:// で始まる公開URLを指定してください")
    reg["baseUrl"] = base.rstrip("/") + "/"
    save(reg)
    for tid in reg["tools"]:
        build_tool(reg, tid, copy_template=False)
    write_portal(reg)
    print("baseUrl:", reg["baseUrl"])


def cmd_create(a):
    reg = load()
    tid = a.id
    if not ID_RE.match(tid):
        sys.exit("--id は半角英小文字・数字・ハイフン(2〜41文字)にしてください。例: haiki-sozai")
    if tid in reg["tools"] or (ROOT / tid).exists():
        sys.exit(f"{tid} は既にあります。設定変更は config コマンドを使ってください")
    if tid in ("templates", "scripts"):
        sys.exit("その名前は使えません")
    tpl = a.template
    if not (TEMPLATES / tpl).is_dir():
        sys.exit(f"テンプレート {tpl} がありません。利用可能: {', '.join(p.name for p in TEMPLATES.iterdir() if p.is_dir())}")
    d = TEMPLATE_DEFAULTS.get(tpl, {})
    modes = parse_list(a.modes) or d.get("modes", ["label", "jan"])
    bad = [m for m in modes if m not in ("label", "jan")]
    if bad:
        sys.exit(f"--modes は label / jan のみ指定できます: {bad}")
    t = {
        "template": tpl,
        "title": a.title,
        "stores": parse_list(a.stores),
        "modes": modes,
        "defaultMode": a.default_mode if a.default_mode in modes else modes[0],
        "sheetName": a.sheet_name or d.get("sheetName", "記録"),
        "taxRate": d.get("taxRate", 0.08),
        "appToken": secrets.token_urlsafe(18),
        "gasUrl": "",
    }
    reg["tools"][tid] = t
    save(reg)
    dst, url = build_tool(reg, tid)
    write_portal(reg)
    print(json.dumps({"created": tid, "folder": str(dst.relative_to(ROOT)), "url": url,
                      "qr": str((dst / 'qr.png').relative_to(ROOT)) if (dst / 'qr.png').exists() else None,
                      "setup": str((dst / 'SETUP.md').relative_to(ROOT))}, ensure_ascii=False, indent=2))


def cmd_set_url(a):
    reg = load()
    if a.id not in reg["tools"]:
        sys.exit(f"{a.id} がありません")
    u = a.gas_url.strip()
    if not re.match(r"^https://script\.google\.com/macros/s/[A-Za-z0-9_-]+/exec$", u):
        sys.exit("Apps Scriptの /exec で終わるURLを指定してください(例: https://script.google.com/macros/s/AKfy.../exec)")
    reg["tools"][a.id]["gasUrl"] = u
    save(reg)
    build_tool(reg, a.id, copy_template=False)
    write_portal(reg)
    print("登録しました:", a.id)


def cmd_config(a):
    reg = load()
    if a.id not in reg["tools"]:
        sys.exit(f"{a.id} がありません")
    t = reg["tools"][a.id]
    if a.title: t["title"] = a.title
    if a.stores is not None: t["stores"] = parse_list(a.stores)
    if a.modes:
        modes = parse_list(a.modes)
        if not modes or any(m not in ("label", "jan") for m in modes):
            sys.exit("--modes は label / jan のみ指定できます")
        t["modes"] = modes
    if a.default_mode: t["defaultMode"] = a.default_mode
    if t["defaultMode"] not in t["modes"]: t["defaultMode"] = t["modes"][0]
    if a.sheet_name: t["sheetName"] = a.sheet_name
    if a.new_token: t["appToken"] = secrets.token_urlsafe(18)
    save(reg)
    build_tool(reg, a.id, copy_template=False)
    write_portal(reg)
    note = ""
    if a.sheet_name or a.new_token:
        note = "\n※シート名か合言葉を変えたので、Apps Scriptに新しい Code.gs を貼り直して「新しいバージョン」でデプロイが必要です"
    print("更新しました:", a.id, note)


def cmd_update(a):
    reg = load()
    ids = list(reg["tools"]) if a.all else [a.id]
    for tid in ids:
        if tid not in reg["tools"]:
            sys.exit(f"{tid} がありません")
        build_tool(reg, tid, copy_template=True)
        print("テンプレートを反映:", tid)
    write_portal(reg)
    print("※Apps Scriptのコード(Code.gs)が変わった場合は、各スプレッドシートで貼り直し・再デプロイが必要です")


def cmd_list(a):
    reg = load()
    print("baseUrl:", reg.get("baseUrl") or "(未設定)")
    for tid, t in reg["tools"].items():
        print(f"- {tid}: {t['title']} | {','.join(t['modes'])} | {'接続済み' if t.get('gasUrl') else '未接続'} | {tool_url(reg, tid)}")


def main():
    p = argparse.ArgumentParser(description="店舗ツール公開キット")
    sp = p.add_subparsers(dest="cmd", required=True)
    s = sp.add_parser("init"); s.add_argument("--base-url", required=True); s.set_defaults(f=cmd_init)
    s = sp.add_parser("create")
    s.add_argument("--id", required=True); s.add_argument("--title", required=True)
    s.add_argument("--template", default="haiki-label"); s.add_argument("--stores", default="")
    s.add_argument("--modes", default=""); s.add_argument("--default-mode", default="")
    s.add_argument("--sheet-name", default=""); s.set_defaults(f=cmd_create)
    s = sp.add_parser("set-url"); s.add_argument("--id", required=True); s.add_argument("--gas-url", required=True); s.set_defaults(f=cmd_set_url)
    s = sp.add_parser("config")
    s.add_argument("--id", required=True); s.add_argument("--title"); s.add_argument("--stores")
    s.add_argument("--modes"); s.add_argument("--default-mode"); s.add_argument("--sheet-name")
    s.add_argument("--new-token", action="store_true"); s.set_defaults(f=cmd_config)
    s = sp.add_parser("update"); g = s.add_mutually_exclusive_group(required=True)
    g.add_argument("--id"); g.add_argument("--all", action="store_true"); s.set_defaults(f=cmd_update)
    s = sp.add_parser("list"); s.set_defaults(f=cmd_list)
    a = p.parse_args(); a.f(a)


if __name__ == "__main__":
    main()
