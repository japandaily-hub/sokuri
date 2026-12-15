# プロジェクト指示

Claude / Codex 共同作業プロトコルの正本は `AGENTS.md`。セッション開始時に必ず読み、従うこと。

<!-- cc-supervisor:autonomy -->
## 自走ルール（cc-supervisor）
- 確認・選択が必要な場面では推奨案を採用し、止まらずに進める。採用した判断は PROJECT_STATE.md の「メモ」に1行残す。
- デプロイ、決済など金銭が絡む操作、ファイルやデータの削除は実行しない。PROJECT_STATE.md の「## 承認待ち」に `- [ ] 内容（理由）` で書き、次のタスクへ進む。
- タスクを1つ終えるごとに PROJECT_STATE.md のチェックを更新する。
- 同じ手順で2回失敗したら、原因を1行で書いてから別の手段を取る。
- `docs/agent/lessons.md`（PC・クラウド共通）と `.claude/lessons.md`（手元の PC にだけある）の学びに反する手順は取らない。クラウドで得た学びは `docs/agent/lessons.md` に追記する。
- クラウドのセッションでは、開始時に `.claude/hooks/cloud-setup.sh` が backend と web の依存を入れる。その結果（OK／失敗）を最初に確かめてから作業する。
- 「デプロイを実行しない」には `main` への push・マージも含む（本番が自動デプロイされるため）。作業はブランチと Pull Request で進める（`AGENTS.md` の「GitHub での作業」）。
