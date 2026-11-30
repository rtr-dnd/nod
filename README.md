# うなずきカード (unazuki)

長文を「一度に頷ける単位」のカードに分けて、一枚ずつ頷きながら読むための実験。

- `Space` / `Enter` / `→`: うん(頷いて次へ)
- `?`: ん？(そのカードを LLM が噛み砕いて補足 → 補足カードが直後に入る)
- `←`: 戻る
- それ以外のキー: そのまま質問入力 → 回答カードが直後に入る(PC では質問欄を常にフォーカスしているので、日本語入力オンのままでも1文字目から変換できる。欄が空のときだけ上のキーがカード操作になる)
- アニメーションは Web Animations API。DevTools の Animations パネルや CDP `Animation.setPlaybackRate` でスロー再生して確認できる

## 仕組み
- `server.mjs`(依存なし Node)が Claude Code CLI を `claude -p --tools "" --output-format stream-json` で子プロセス起動し、JSONL を1行ずつカードとしてブラウザへ流す
- 認証は `~/claude-jobs/.oauth-token`(サブスクリプションの OAuth トークン)を `CLAUDE_CODE_OAUTH_TOKEN` で渡す → API 従量課金なし(プランの利用枠を消費)
- 「原文モード」(UI からは外した。API で mode: "verbatim" を渡すと使える): 原文を文/行単位の区切りに番号付けし、LLM は区切り方と見出し・確認ポイントだけ返す。本文は原文をサーバが切り出すので改変ゼロ。LLM が飛ばした区切りは「要注意」カードとして補う
- 「噛み砕くモード」(既定): LLM が言い直した本文 + 原文(折りたたみ。「原文を常に表示」にチェックすると常に展開、設定はブラウザに保存)
- ステートレス: 質問のたびに文書全体・カード一覧・これまでの質問をプロンプトに入れて呼ぶ
- ログ: `logs/<deckId>.jsonl`

## 起動
LaunchAgent `com.ritar.unazuki`(ポート 8787, ログ `~/Library/Logs/unazuki.log`)
再起動: `launchctl kickstart -k gui/$(id -u)/com.ritar.unazuki`
停止: `launchctl bootout gui/$(id -u)/com.ritar.unazuki`
