# 店舗ツール公開キット(store-tools)

廃棄ロス管理ツールをテンプレートにして、店舗・部門ごとのツールを
**コマンド1つで作成 → GitHub Pagesで公開 → 配布用QRまで自動生成**するためのリポジトリです。
Claudeに「〇〇用のツールを作って公開して」と頼めば、Claudeがこの手順を実行します。

```
store-tools/
├─ index.html          … ツール一覧ページ(自動生成・QR付き)
├─ tools.json          … 全ツールの設定(これが原本)
├─ scripts/new_tool.py … ツールの作成・更新スクリプト
├─ templates/
│   └─ haiki-label/    … 廃棄ロス管理(ラベル読取+JANスキャン)のテンプレート
└─ <ツールID>/          … 作成された各ツール(自動生成)
    ├─ index.html / config.js / manifest.json / アイコン
    ├─ admin.html      … 本部画面(店舗名・受付停止・店舗別URL/QR・印刷)
    ├─ Code.gs         … このツール専用のApps Script(合言葉入り)
    ├─ SETUP.md        … スプレッドシート接続手順
    └─ qr.png          … スタッフ配布用QR
```

---

## 初回セットアップ(1回だけ・約15分)

1. **GitHubにリポジトリを作る**
   GitHubで新しいリポジトリ `store-tools` を **Public** で作成し、このフォルダの中身を全部アップロード
   (「Add file」→「Upload files」にドラッグ&ドロップ)。
   ※無料プランのGitHub Pagesは公開リポジトリが必要です。
2. **GitHub Pagesを有効にする**
   リポジトリの「Settings」→「Pages」→ Source「Deploy from a branch」、Branch「main」/「/(root)」→「Save」。
   数分後に `https://<ユーザー名>.github.io/store-tools/` が公開されます。
3. **ClaudeにGitHubを接続する**
   claude.ai の設定からGitHubを接続し、`store-tools` へのアクセスを許可。
4. **Gemini APIキーを1つ用意する**(ラベル読取を使う場合)
   Google AI Studio(aistudio.google.com)で発行。全ツールで同じキーを使い回せます。

1〜2はGitHubを接続したあとならClaudeに任せることもできます。

---

## ツールを1つ増やす流れ

| 担当 | 作業 | 時間 |
|---|---|---|
| あなた | Claudeに「〇〇のツールを作って公開して」(タイトル・店舗・使うモード) | 1分 |
| Claude | ツール作成 → GitHubに公開 → URL・QR・Code.gs・手順書を渡す | 自動 |
| あなた | 新しいスプレッドシートにCode.gsを貼る → `setup` 実行 → デプロイ → /exec URLをClaudeに送る(手順は各ツールの SETUP.md) | 5分 |
| Claude | URLを登録して公開し直す | 自動 |
| あなた | ツールの ⚙ →「接続テスト」で確認 → QRをスタッフに配布 | 1分 |

Apps Scriptのデプロイだけは、あなたのGoogleアカウントでの承認が必要なため手作業になります。
合言葉はCode.gsとツールの両方に自動で入るので、合わせる作業はありません。

---

## 手動で操作する場合(コマンド)

```bash
pip install qrcode pillow            # QR生成用(初回のみ)
python3 scripts/new_tool.py init --base-url https://<ユーザー名>.github.io/store-tools/
python3 scripts/new_tool.py create --id haiki-sozai --title "惣菜 廃棄ロス管理" --stores "A店,B店" --modes label,jan
python3 scripts/new_tool.py set-url --id haiki-sozai --gas-url https://script.google.com/macros/s/.../exec
python3 scripts/new_tool.py config --id haiki-sozai --stores "A店,B店,C店"   # 設定変更
python3 scripts/new_tool.py update --all                                     # テンプレート修正を全ツールへ反映
python3 scripts/new_tool.py list
git add -A && git commit -m "update tools" && git push
```

- `--modes`: `label`(ラベル読取・AI使用)、`jan`(JANスキャン・AI不使用)。`jan` だけならGeminiキー不要。
- ツールIDは半角英小文字・数字・ハイフン。公開URLの末尾になります。

## 本部画面(店舗マスタ)

各ツールの `admin.html` が本部画面です。店舗名・並び順・受付中/停止はスプレッドシートの「店舗マスタ」シートに保存され、
各店舗のツールは開くたびに最新の店舗マスタを読み込みます。
- ログインのパスワードはスプレッドシートの「管理設定」シートにあります(setup 実行時に自動発行)
- 店舗別URL(`?store=S01` など)で開くと店舗が固定され、選び間違いが起きません
- 記録には店舗コードも保存されるので、店名を変えても集計は途切れません

## 注意

- リポジトリは公開なので、ツールのHTML・合言葉・Apps ScriptのURLは誰でも見られます。
  記録データ(スプレッドシート)とGemini APIキーは公開されません。
  合言葉は「URLだけ知っている第三者」からの書き込みを防ぐためのものです。
- テンプレートの Apps Script を変えた場合、既存ツールは各スプレッドシートで Code.gs を貼り直し、
  「デプロイを管理」→「新しいバージョン」で更新してください(URLは変わりません)。
