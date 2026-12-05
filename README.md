# prefledger

Language: 日本語 | [English](README.en.md)

ローカルLLMアプリ向けに、単一ユーザーの**好み**を構造化フィードバックとメタデータから学習する軽量ライブラリです。入力は OK/NG のような明示フィードバックや保存・却下といった暗黙の行動で、出力は「今どの好みを適用すべきか」の選択結果です。事実や会話内容を思い出すための記憶システムではありません。

好みの学習は、追記のみの観測ログに対する **Discounted Beta-Binomial**（減衰付きベータ二項）モデルで行います。コアはLLMを一切呼びません。主要な信号はLLMによる解釈を必要としない行動データで、すべての結論はログから再計算でき、根拠を追跡できます。

## 動作要件とクイックスタート

- Node.js >= 24（永続化に `node:sqlite` を使用します）
- 実行時依存ゼロ（純粋な TypeScript 実装です）

```ts
import { PrefLedger } from "prefledger";

const ledger = PrefLedger.open("./prefs.db"); // node:sqlite で永続化
// または: new PrefLedger() でインメモリ

ledger.registerDimension({ context: "image.generation", name: "style", mode: "exclusive" });
ledger.registerDimension({ context: "image.generation", name: "motif", mode: "multi_label" });

ledger.observe({
  event_id: "evt-1",
  observed_at: new Date().toISOString(),
  context: "image.generation",
  outcome: "positive",           // negative / implicit_positive / implicit_negative も可
  source: "feedback_button",     // implicit_action / llm_extract も可
  injected_prefs: [],            // システムが注入していた属性
  attributes: [{ dimension: "style", value: "anime" }],
});

const sel = ledger.select("image.generation");
// sel.pins / sel.active / sel.exploration
console.log(ledger.listPreferences("image.generation")); // 根拠つきの一覧
```

ホストアプリ（ブリッジ）は、自アプリのフィードバックやメタデータを観測イベントに変換し、次元スキーマを登録し、返却された好みを注入します。表記揺れを `value` キーへ寄せる語彙正規化は、寄せたい語彙が製品ごとに異なるため、ブリッジ側の責務としています。

## 例：リファレンス・ブリッジ

`examples/reference-bridge/` は、架空のホストアプリ（ダミーのお絵描きアプリ）で統合の全体像を示すサンプルです。次元スキーマの登録（exclusive と multi_label、2つの文脈）、明示評価・暗黙シグナル・注入提案・`blamed` つき評価の観測への変換、`pin()`、`select()` の結果をプロンプト文へ描画すること、`listPreferences()` による根拠つき一覧までを含みます。

```sh
npm run build && node examples/reference-bridge/main.mjs
```

## なぜ一般的なLLM記憶フレームワークを使わないのか

汎用のエージェント記憶フレームワークは、入力のたびにLLMで会話テキストから事実を抽出します。しかし、その抽出品質は実測で低く出ています（HaluMem 評価では抽出リコール60%未満、正しい更新は50%未満。PersonaMem-v2 では最先端LLMでも暗黙のパーソナライズは37〜48%）。また、本人が口で言った好みと行動に現れる好みの相関は弱い（ρ ≈ 0.22）ことも報告されています。

prefledger は逆に、**LLMによる解釈を必要としない行動信号**から学習し、結論のすべてをログから再計算可能な形に保ちます。

## 設計ハイライト

- **2層構造**：Pin層（固定ルール）と学習層を分けています。Pin は本人が明示登録したルールだけで、減衰せず、探索で外れることもなく、LLM抽出から書き込まれることもありません。
- **Discounted Beta-Binomial**：`(文脈, 次元, 値)` ごとに α/β を持ちます。重み `w` の観測は加算前に `γ^w` で割り引くため、実効的な窓の広さが重みのスケールに依存しません。γ の既定値は 0.90 です。
- **状態の保存とヒステリシス**：`provisional | official | retired` は、ログからの射影として永続化されます。判定には順方向の正則化不完全ベータ関数を使い、正式化は `ibeta(0.65, α+1, β+1) ≤ 0.05` かつ `α+β ≥ 8`、引退は `ibeta(0.45, α+1, β+1) ≥ 0.95` です。
- **帰属配分（credit assignment）**：1イベントの強さは、関与した属性へ 1/K で配分するか、任意の `blamed` リストへ集中させます。システムが注入した属性への評価は非対称に割り引きます（受容は 0.3 倍、明示的な否定による上書きは 1.0 倍）。
- **exclusive 次元の競合処理**：排他的な次元で肯定の観測が入ると、同じ次元の他の正式値へ暗黙の否定を同時にかけます。古い勝者が二度と触られずに残り続けることを防ぎます。
- **探索（exploration）**：様子見の値に対する Thompson Sampling に加え、引退した値を確率 ε（既定 0.04）で再評価します。Pin と明示的な強い嫌悪は探索の対象にしません。
- **LLM抽出は候補止まり**：LLM由来の信号は候補プールに分離され、実観測2件の裏付けで集計へ合流し、同文脈で50観測が流れると自動で消滅します。
- **訂正の仕組み**：イベントには `voids: <event_id>`（墓石）や `incognito: true`（記録しない）を指定できます。`rebuild()` は現在のパラメータでログから集計と状態をすべて再計算します。
- **保存層の分離**：保存はインターフェースの背後にあり、インメモリ実装と `node:sqlite` 実装が付属します。

## バックテストとパラメータ調整のCLI

JSONL形式の観測ログに対して動く、依存ゼロのCLIが2本あります。決定的な合成フィクスチャ生成器も付属します。

```sh
npm run make-fixture -- fixture.jsonl 42     # fixture.jsonl + fixture.dims.json を生成
npm run backtest -- fixture.jsonl --dims fixture.dims.json
npm run tune -- fixture.jsonl --dims fixture.dims.json
```

backtest は時系列リプレイ（prequential：予測→照合→学習）で log loss と Brier スコアを測り、記憶なし・減衰なしBeta集計・直近窓（sliding window）の3ベースラインと比較します。tune はパラメータのグリッド探索を行い、既定値を2%以上上回った場合にだけ変更を推奨します。

## スコープ外としていること（設計上の割り切り）

prefledger は軽量さと予測可能性を優先し、意図的に以下を行いません。

- **ゼロ設定・完全自動のパーソナライズは目指していません**。暗黙の文脈からすべてを自動推測するのではなく、構造化フィードバックを受け取ることで、検証と制御がしやすい更新を行います。誤学習時に止めるための Pin／mute の逃げ道も用意しています。
- **自然言語の会話からLLMで好みを高精度に抽出する機能は内蔵していません**。入力の解釈にLLM推論を挟まないことで、抽出コストや揺らぎを持ち込まず、構造化データの集計と状態管理に専念します。LLM由来の信号は、裏付けのない候補として扱います。
- **事実記憶（episodic / semantic memory）の代替ではありません**。「過去に何を言ったか」の検索・保持は既存の記憶レイヤーや RAG の担当であり、本ライブラリは「どの傾向が好まれているか」の重み付けと探索だけを担当します。

## 仕様書

言語非依存の仕様（イベントスキーマと計算式）は `docs/SPEC.md` にあります。他言語への移植はこの文書を正として起こす想定です。設計経緯は `DESIGN.md` にあります。

## 開発

```sh
npm test          # vitest による単体テスト
npm run build     # tsc
npm run sim       # 合成シミュレータ（反転追従／誤正式化／1/K帰属の確認）
```

## ライセンス

MIT
