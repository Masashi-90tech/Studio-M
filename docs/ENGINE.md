# Studio M Engine（PC 上の本計算エンジン）

Studio M Lite はブラウザの中で動く 2D の解析で、答えがすぐ出ます。その代わり、格子の細かさや物理モデルには限りがあります。
**Studio M Engine** は、この PC の上で動く小さな Node.js のサーバーです。Studio M の画面から形と条件を受け取り、
実績のある解析ソフト（強度は CalculiX、流れは OpenFOAM）を**別プロセスとして**走らせて、結果を画面に返します。
画面では Lite の結果と「Lite ⇄ 本計算」で切り替え、代表値を並べて比べられます。

```
ブラウザ（Studio M）  ──HTTP + 合言葉──▶  Studio M Engine  ──別プロセス──▶  CalculiX / OpenFOAM
  127.0.0.1 のこの PC だけ                   127.0.0.1:47800                     （GPL。同梱しない）
```

## 起動

Node.js 22 以上が必要です（追加の npm パッケージは要りません）。

```bash
npm run engine            # ビルドして起動（dist-engine/main.js）
npm run engine:dev        # 開発用（vite-node でそのまま実行）
npm run engine -- --port 47801 --max-jobs 2 --keep
```

起動すると、URL と**合言葉**が画面に出ます。合言葉は起動のたびに作り直され、`~/.studio-m/engine-token` にも保存されます（自分だけが読める権限）。

| オプション | 意味 |
|---|---|
| `--port <番号>` | 待ち受けるポート（既定 47800） |
| `--max-jobs <数>` | 同時に走らせる計算の数（既定 1）。待っている計算は順番に走ります |
| `--keep` | 終了時に一時フォルダ（`<一時フォルダ>/studio-m-engine/<id>`）を消さない。入力ファイルを確かめたいときに |
| `--ttl-hours <時間>` | 終わった計算を覚えておく時間（既定 24） |
| `--timeout-min <分>` | 1 つのコマンドの時間切れ（既定 60） |

`ccx` が PATH になく、`ccx_2.23` のような名前の実行ファイルしかないときは、環境変数 `STUDIO_M_CCX` に、その実行ファイルの絶対パス（空白や日本語を含んでもよい）を入れて起動します（例: `STUDIO_M_CCX=/opt/ccx/ccx_2.23 npm run engine`）。アダプターは今までどおり `ctx.run('ccx', …)` / `ctx.probe('ccx', …)` と書き、サーバーが名前を指定のパスに置き換えます（`createEngineService` の `commandPaths`。native のときだけ有効で、Docker では無視）。Studio M Pro は同梱の ccx の場所をこの仕組みで渡します。ccx は、連立方程式を解く部分を 1 スレッドに固定して走らせ、支持の反力と荷重の釣り合いを検算します（合わなければ全部 1 スレッドで 1 回だけやり直し、それでも合わなければ日本語のエラー。`docs/EXPERIMENT-4.md`）。

## Studio M につなぐ

1. エンジンを起動する
2. **ダウンロードした HTML**（リリースの `index.html`）か、開発版（`npm run dev`）で Studio M を開く
3. ヘッダーの ⚙（設定）→「PCのエンジン」に、URL と合言葉を貼り付けて「接続を確認」を押す
4. `✓ CalculiX 2.21` のように、見つかったエンジンが並ぶ
5. 強度（片持ち梁など）や流れ（円柱のカルマン渦など）を開くと、結果の下に「本計算で解く（CalculiX）」が出る

URL と合言葉は、このブラウザの localStorage にだけ保存されます。

> claude.ai に公開した Studio M（Artifact）からは、ブラウザの制限（CSP）で PC のエンジンに届きません。設定欄にもその旨が出ます。

## 見つからないときは: 入れ方

エンジンは、PC に**直接入っているコマンド**（native）を先に探し、なければ **Docker のイメージ**（手元に pull 済みのもの）を使います。

### Ubuntu / Debian

```bash
sudo apt install calculix-ccx            # CalculiX（ccx）
sudo apt install openfoam                # OpenFOAM（Debian/Ubuntu の版。古い）
# openfoam.com の最新版を使うなら公式の apt リポジトリを追加する: https://www.openfoam.com/download/
# Debian/Ubuntu のパッケージでは WM_PROJECT_DIR=/usr/share/openfoam の設定が必要なことがある
```

### Docker（Linux・macOS・Windows 共通で、いちばん手軽）

```bash
docker pull opencfd/openfoam-default:2406     # OpenFOAM
```

エンジンは `docker run --rm -v <作業フォルダ>:/work -w /work ... <イメージ> <コマンド>` で実行します（`--network none` なので、計算ソフトは外に通信しません）。
CalculiX の Docker イメージは今のところ使っていません（Linux は apt、Windows は WSL2 の中で apt）。

### Windows

- **WSL2（Ubuntu）**の中に Node.js と上の apt のパッケージを入れ、WSL の中で `npm run engine` を起動する（Windows のブラウザから `http://127.0.0.1:47800` で届く）
- または **Docker Desktop** を入れて OpenFOAM のイメージを使う

### macOS

- **Docker Desktop**（または colima）を入れ、OpenFOAM のイメージを使う
- CalculiX は Homebrew にもあるが（`brew install calculix-ccx` など、版に注意）、まずは Docker 経由が確実

### 作業フォルダーのパス

計算の作業フォルダーは、既定では一時フォルダーの下の `studio-m-engine` です。OpenFOAM は、作業フォルダーのパスに日本語・空白・引用符などがあると動きません（Windows のユーザー名が日本語だと、一時フォルダーがそうなります）。そのため Engine は、起動時にパスが「英数字と `. _ - / \ :` だけ」かを確かめ、違えば自動で安全な場所（Mac・Linux は `/tmp`、Windows は `%ProgramData%`、`C:\Users\Public`、`C:\studio-m-work` の順）の `studio-m-engine` に移して、起動表示に知らせます。場所を自分で決めたいときは、環境変数 `STUDIO_M_WORK_ROOT` に英数字だけのフォルダー（例 `C:\studio-m-work`）を指定してください。

## 安全のしくみ

- **127.0.0.1 だけで待ち受けます。** 同じネットワークの他の PC からは届きません
- 起動のたびに作る**合言葉**（Bearer トークン）がないと、`GET /status` の最小限の情報以外は答えません
- 接続元は、`file://` で開いた HTML（Origin `null`）と `http://localhost` / `http://127.0.0.1` のページだけ許します。Host ヘッダーも確かめます（DNS リバインディング対策）
- 画面から受け取るのは JSON の「解析の種類・エンジン・プロジェクト・オプション」だけです。ファイルのパスや実行するコマンドは**受け取りません**（コマンドはアダプターが決め、シェルを通さず引数の配列で実行）
- 本文は 20 MB まで。配るファイルは、アダプターが一覧に挙げた名前だけ（作業フォルダの外へは出られません）
- 合言葉は他の人に教えないでください。PC を共有している場合は、使い終わったらエンジンを止めてください

## 通信の要約（プロトコル）

型は `src/core/engine-protocol.ts`、結果の JSON の形は `src/core/engine-wire.ts`。

| 要求 | 内容 |
|---|---|
| `GET /status[?refresh=1]` | `EngineStatus`。合言葉なしだと `engines: []` の最小限の返事（`authorized: false`）。`refresh=1` でエンジンを探し直す |
| `POST /jobs` | `JobRequest`（JSON）→ `{ id }`。順番待ちに入る |
| `GET /jobs/:id` | `JobState`。`status` は queued → meshing / running / reading → done / failed / cancelled。`log` は末尾 200 行 |
| `POST /jobs/:id/cancel` | 中止（走っているソフトを子プロセスごと止める） |
| `GET /jobs/:id/files/:name` | 計算に使った入力・出力ファイル（ParaView などで開く用） |

すべての要求に `Authorization: Bearer <合言葉>` を付けます。`result`（ResultSet）の場（Float32Array / Uint8Array）は
`{ "$typed": "f32" | "u8", "length": N, "b64": "…" }` に直して送ります（JSON の数値配列より小さく、NaN も壊れません）。
失敗は `{ "error": "日本語の説明" }`（401 合言葉、403 接続元、400 検査、409 エンジンなし、413 大きすぎる、429 待ちが多い）。

## アダプターを足す

解析ソフト 1 つ = アダプター 1 つ。`engine/adapters/<名前>/index.ts` が `EngineAdapter`（`engine/types.ts`）を export すれば、
サーバーが起動時に自動で拾います（登録表への追加は要りません）。

1. `id`（`EngineId`）、`capabilities`（どの解析をどう解くか。`options` はプロモードに出る）、`dockerImage`（あれば）を決める
2. `detect(ctx)`: `ctx.probe('ccx', ['-v'])` のようにコマンドを確かめ、`EngineInfo`（見つからなければ入れ方の `note`）を返す。`probe` の `ok` は「終了コードが 0」で、0 以外でも `output`（標準出力と標準エラー）は返る（`ccx -v` は版を出して 0 以外で終わるので、`output` の中身で判断する）
3. `solve(req, ctx)`: `req.project` をソフトの入力ファイルにして `ctx.workDir` に書き、`ctx.run(コマンド名, 引数の配列)` で実行し、`ctx.progress(0〜1, 日本語のメッセージ)` で進み具合を知らせ、結果を `ResultSet`（格子は Lite と同じ nx × ny）に直して返す。ユーザーに渡すファイルは `files` に挙げる
4. 失敗は、何が起きてどうすれば直るかを書いた**日本語の Error** を投げる（そのまま画面に出る）
5. 守ること:
   - **自分で `spawn` しない。** 実行は必ず `ctx.run`（native でも Docker でも同じ書き方になり、中止・時間切れ・ログも効く）
   - ファイルは `ctx.workDir` の中だけに書く。プロジェクトの文字列（形の名前など）をコマンドやファイル名に使わない
   - 長い処理では `ctx.signal`（中止）を見る
   - `engine/` が import してよいのは `src/core` だけ
   - **GPL のソフトは別プロセスとして呼ぶだけ。Studio M に同梱・リンクしない。** `docs/oss-ledger.json` に記録する
6. テスト: 入力ファイルの組み立てや結果の読み取りは単体テスト、ソフトが入っていれば理論値との照合テスト

サーバー側のテストは、本物のソフトなしで動く偽のアダプター（`engine/server/testing.ts`）を使っています。

Mac に OpenFOAM.app（`brew install gerlero/openfoam/openfoam@2606`）が入っていると、Engine は `/Applications`・`~/Applications` から見つけ、blockMesh・simpleFoam などを、そのラッパー（`Contents/Resources/etc/openfoam`）に `-c "コマンド"` を渡す形で起動します（`createEngineService` の `commandLaunchers`。native のときだけ有効）。別の場所に入れたときは `STUDIO_M_OPENFOAM_APP`（`.app` かラッパーのパス）で指定します。シェルを通る起動なので、引数は英数字と `. _ / : = , + @ % -` だけを許し、それ以外は断ります。

ccx のスレッド数は、既定では CPU の数（最大 8）です。環境変数 `STUDIO_M_CCX_THREADS`（1〜64 の整数）で指定できます。計算時間を測る道具は `npx vite-node engine/tools/bench-beam.ts` です（`STUDIO_M_CCX` と組み合わせて、同梱の ccx と PATH の ccx を比べられます）。

### OpenFOAM のオプション（速さと精度）

流れ解析（層流・LES は pimpleFoam、RANS は simpleFoam）で、プロモードから次のオプションを選べます。「速さ優先」（draft）の既定は、旧設定より約 10 倍速くなる見込みで作ってあります（実測は下の `bench-flow` で確かめます）。

| オプション | 既定（新） | 旧設定 | 意味 |
|---|---|---|---|
| `procs` | 0（自動） | 1 | 並列プロセス数。0 = 自動（直接起動のときだけ `min(4, floor(CPU 数 / 2))`。流体セルが 5,000 未満と Docker は 1）、1 = 並列なし、2〜16。`decomposePar` → `mpirun -np N <solver> -parallel` → `reconstructPar` の順に動く。`mpirun` が使えない・領域分割に失敗したときは、自動で 1 プロセスにやり直して計算を終わらせ、画面の注意に「並列にできなかったため、時間がかかります」を出す。Mac の OpenFOAM.app 経由では `decomposePar`・`reconstructPar`・`mpirun` もラッパーで起動する |
| `pTolerance` | 1e-6 | 1e-7 | 圧力（p・pFinal）の絶対許容誤差。大きいほど反復が減る（層流・LES のみ。RANS は変えない） |
| `maxCo` | 層流 2、LES・RANS 0.7（0 = この既定） | 0.7 | 目標クーラン数。時間刻みの上限（`maxDeltaT`）も `max(1, maxCo) × h / U` に合わせる。LES は上げると精度が落ちやすいので既定は据え置き |
| `nOuterCorrectors` | `maxCo > 1` なら 3、そうでなければ 1（0 = この既定） | 1 | PIMPLE の外側の反復。クーラン数を 1 より大きくして安定に解くために増やす |
| `outlet` | `inletOutlet` | `inletOutlet` | 速度の出口の条件。`advective` は渦を流し出す条件（実験的）。Mac の実機で未確認の書き方があるため、起動に失敗したら自動で `inletOutlet` に戻してやり直し、注意に理由を出す |

範囲外の値は丸めて、注意（`warnings`）に理由を出します（`procs` 16 まで、`maxCo` 10 まで、`nOuterCorrectors` 10 まで、`pTolerance` は 1e-12〜1e-3）。

**精度を優先する設定（旧設定）に戻すには**、`procs: 1, pTolerance: 1e-7, maxCo: 0.7, nOuterCorrectors: 1, outlet: inletOutlet` を指定します（画面では、速さ優先ではなく、プロモードでこの 5 項目を入れる）。

**A/B の測り方**: `npx vite-node engine/tools/bench-flow.ts` は、本物の Engine を立てて「翼型（NACA 0012, 迎角 8°）」と同じプロジェクトを、`baseline`（旧設定）・`fast`（新しい既定）・`fast+advective`・`parallel only`（並列だけ新しく、他は旧設定）の順に層流で解き、経過時間・ステップ数・抗力と揚力の後半平均（と振幅）・実際の `procs`・注意・baseline との差を表で出します。`STUDIO_M_BENCH_FLOWTHROUGHS`（通り抜けの回数。既定 2）と `STUDIO_M_BENCH_ONLY`（`baseline,fast` のように設定を絞る）で調整できます。合格の目安は、`fast` の抗力の後半平均が `baseline` と 2% 以内、揚力の後半平均が 5% 以内（揺れる量なので）、時間が `baseline` の 1/5 以下です。

2026-11-30 の Mac（M1）の実測（翼型・通り抜け 2 回・層流）: 旧設定は約 900 秒。並列 4 プロセス + クーラン数 2 + 外側の反復 3 回は約 300 秒（約 3 倍）。並列だけで約 3 倍速くなり、クーラン数 2 の効果は、外側の反復 3 回で 1 ステップが 3 倍重くなって相殺された。そのため層流の既定は、クーラン数 1・外側の反復 1 回（PISO）にした。`bench-flow` は、スリープすると途中で止まるので、`caffeinate -i` を付けて動かす。

2026-11-30 の Mac（M1）の実測（翼型・通り抜け 2 回・層流。`bench-flow`）:

| 設定 | 時間 | 倍速 | 抗力の差 | 揚力の差 |
|---|---|---|---|---|
| 旧設定（1 プロセス、圧力 1e-7、クーラン数 0.7） | 889 秒 | 1.0 倍 | — | — |
| 並列 4 + 圧力 1e-6 + クーラン数 1 + 外側 1 回 | 242 秒 | 3.7 倍 | +0.6% | +1.2% |
| 上に pFinalRelTol 0.01 を足したもの（**今の既定**） | 186 秒 | 4.8 倍 | +0.6% | +1.2% |
| クーラン数 1.5（外側の反復が自動で 3 回になる） | 448 秒 | 2.0 倍 | −1.4% | −2.0% |

クーラン数を 1 より大きくすると、外側の反復の既定が 3 回になり、1 ステップが 3 倍重くなるので、かえって遅くなる。上げるなら `nOuterCorrectors` も 1 に指定する（`bench-flow` の `fast+co1.5piso`）。旧設定に戻すには `procs: 1, pTolerance: 1e-7, pFinalRelTol: 0, maxCo: 0.7, nOuterCorrectors: 1`。
