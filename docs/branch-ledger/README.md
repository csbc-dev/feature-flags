# 分岐台帳による仕様漏れの検出: 結果と決定

`@csbc-dev/feature-flags` 0.3.0(421bbc4)に「分岐台帳」を当てた記録です。分岐台帳は、仕様の条項ごとに「条件が崩れたら何が起きるべきか」を問い、根拠のない行を質問として人間に返す手法です。

- 実施: 2026-12-15。検出、照合、重さの判定、修正は Claude が行った。
- 決定: 2026-12-15、メンテナーが 27 項目すべてについて推奨案(既定案)の採用を決めた。
- 台帳の全行: [rows.md](rows.md)

## 結果

README だけから 173 行の台帳を作って固定し、CLAUDE.md、実装、既存のテストの順に照らした。

| 見たこと | 数 |
| --- | --- |
| README が黙っていた行 | 143(83%)。うち 80 行は実装だけが決めていて、56 行はどこにも答えがなかった |
| README に根拠のあった行 | 30。うち 3 行は実装が違った |
| 当たり(食い違いか未決) | 62 行。実装を読んで足した 3 行と合わせて 27 項目 |
| 重さ | 高 4、中 11、低 12 |

検出した時点で、既存の単体テスト 732 件はすべて通っていて、カバレッジは 100% だった。

## 決定と対応

「検査」は、直した動きを固定しているテストの場所です。`lifecycle` は `__tests__/FlagsCore.lifecycle.test.ts`、そのほかは `__tests__/` の下のファイル名です。

### 高

| 項目 | 0.3.0 で起きていたこと | 決定と対応 | 検査 |
| --- | --- | --- | --- |
| H1 | README の構成(`userContext` を渡すだけ)では、誰も評価を始めず、flag が一度も届かない。エラーも出ない | Core が、生成の直後に自分で始める | lifecycle「the identify a user context starts」、Flags.remote「a Core given only a user context …」 |
| H2 | 切断しても Core を片付ける人がいない。`Core.dispose()` を呼ぶと、全接続で共有している provider まで閉じる | `Core.dispose()` は自分の購読と再試行だけを終える。provider は作った人が閉じる。README のサンプルに、切断時の片付けを足した | FlagsCore「dispose」 |
| H3 | 接続した人なら誰でも、`identify()` で別人や `roles: ["admin"]` を名乗れる。同じ ID で roles だけ偽ると、トークンが更新されても残る | `userContext` を持つ Core は断る(`FLAGS_IDENTIFY_NOT_ALLOWED`)。許すのは `allowIdentify: true` を書いたときだけ。トークンの更新では属性も比べる | lifecycle「allowIdentify」、FlagsCore「re-identifies when only the traits were overridden」 |
| H4 | Flagsmith のローカル評価で、最初の環境取得が 1 回失敗すると、再起動まで全員が失敗する | 一度も答えていない client を捨て、次の呼び出しで作り直す | FlagsmithProvider「a local-evaluation client that failed to start」 |

### 中

| 項目 | 0.3.0 で起きていたこと | 決定と対応 | 検査 |
| --- | --- | --- | --- |
| M1 | 片方のタブが `reload()` すると、同じ人のもう片方が古い値のまま固まる | 新しい値を、同じ本人の購読者すべてに流す。比べる相手は購読者ごとに持つ | FlagsmithProvider「reload() reaches every subscriber …」「a late subscriber's initial is its own baseline …」 |
| M2 | 利用者の関数の例外が、ほかの人の更新を止める(Unleash)。プロセスを終了させる(LaunchDarkly の `flagFilter`) | 1 人ずつ囲み、log に 1 回出す | UnleashProvider「a contextBuilder that throws …」、LaunchDarklyProvider「a flagFilter that throws …」 |
| M3 | Unleash は、404、429、5xx、無応答、`refreshInterval: 0` で、エラーも出さずに待ち続ける | `initializationTimeoutMs`(既定 5 秒)を足し、0 は生成時に断る | UnleashProvider「gives up when the SDK never becomes ready …」「rejects intervals …」 |
| M4 | README は配列の trait を `IN` で照合できると書くが、role を 2 つ持つ人に当たらない | README を直した。`REGEX` を勧め、`CONTAINS` の注意を添えた | 文書 |
| M5 | session の要素を作り直すと、古い要素を見続ける。エラーも出ない | 要素が消えたら、同じ id の要素を探し直す | Flags「when the session element changes under it」 |
| M6 | 2^31 以上の間隔が 1 ミリ秒とみなされ、毎秒数百件を送る | 上限を超えたら生成時に例外にする。下限の目安は README に書いた | 各 provider の「construction」 |
| M7 | つないだときに一時的に失敗すると、自分では戻らない | 1 秒から 60 秒まで間隔を広げながら、Core がやり直す | lifecycle「retrying a failed identify」 |
| M8 | Flagsmith の鍵が失効しても、古い flag が出続け、どこにも出ない | 3 回続けて失敗したら `error` に出す。flags は残す | FlagsmithProvider「reports polls that keep failing …」、lifecycle「recovering updates」 |
| M9 | 隠したい flag の名前がすべてブラウザーに届く。Flagsmith には絞る手段がない | `FlagsmithProvider` に `flagFilter` を足し、Unleash の `toggleFilter` も README に書いた | FlagsmithProvider「respects flagFilter …」 |
| M10 | `BigInt` の trait を渡すと、購読が張られず更新が届かない | 本人の鍵を作るときも文字列にする | _identityKey「a bigint keys as …」 |
| M11 | 再接続のたびに flags が空になり、古い画面が一瞬出る | 新しい session が identified になるまで、Shell が前の flags を残す | Flags「across a reconnect」 |

### 低

| 項目 | 0.3.0 で起きていたこと | 決定と対応 |
| --- | --- | --- |
| L1 | `identify()` などの事前条件の違反は、README の「同期で throw」ではなく reject になる | README を直した |
| L2 | 正しい更新が届いても、前の `error` が残る | 更新を受け取ったら消す |
| L3 | SDK のエラー文(内部の URL、サーバーのファイルパス)がブラウザーに届く | このパッケージが書いた文だけを送り、ほかは定型文にする。元の文は `originalError` にある |
| L4 | Flagsmith の定期取得が重なり、古い答えが `reload()` の結果を上書きする | 前の答えを待ち、`reload()` より前に始めた取得の答えは捨てる |
| L5 | 本人の切り替え中も `identified: true` のまま。リスナーからの再入で、状態が食い違い購読が残る | 切り替えの始めに false にする。状態を書くたびに、まだ自分の番かを確かめる |
| L6 | 購読だけ失敗した後の `reload()` が、エラーを消すだけで購読を張り直さない | 張り直す |
| L7 | 答えの来ない呼び出しがあると `dispose()` が終わらず、購読も残る | 待たずに解除する |
| L8 | 数値の userId、文字列の attrs、`sub` のない userContext が通る | 断る |
| L9 | target の変更や取り外しの後も、前の session の `identified: true` が残る | false に戻す |
| L10 | map が 1 MiB を超えると、黙って届かない | Core が送る前に測り、`error` にする(`maxFlagsBytes`) |
| L11 | README に書いていない制約が 9 つある | 書いた |
| L12 | 渡した attrs を後から書き換えると評価に効く。`{ plan: undefined }` と `{}` が別の本人になる | 受け取ったときに深く写す。undefined は無いものとして扱う |

### 推奨案から変えたところ

実装しながら確かめた結果、3 か所は推奨案の文面と違う形にした。

- **H2:** 推奨案は、auth0 側に「切断した接続の Core を渡す口」を足すとしていた。`createCores` と `connection:close` に渡る `user` は同じオブジェクトなので、`WeakMap` で引けば auth0 0.6.0 のまま片付けられる。auth0 は変えていない。
- **M4:** 推奨案の `CONTAINS` は `not-admin` にも当たる。`REGEX` の `(^|,)admin(,|$)` なら role を正確に照合できたので、こちらを勧めた。
- **M8:** 3 回で `error` に出すのは Flagsmith だけである。Unleash と LaunchDarkly は SDK の中で取り直し、「直った」を知らせるイベントがないので、README に「SDK の log にしか出ない」と書いた。

### 利用者から見て変わるところ

- `userContext` を持つ Core への `identify()` は拒否される。
- `Core.dispose()` は provider を閉じない。接続ごとに provider を作っている場合は、自分で閉じる。
- `error.message` は、SDK や独自の provider の文を含まなくなる。`name` と `code` は残る。
- Unleash の `refreshInterval: 0` と、2^31 - 1 ミリ秒を超える間隔は例外になる。Unleash の `refreshInterval` の上限は 195,225,786 ミリ秒である(SDK が失敗の後に 11 倍まで延ばすため)。
- 本人を切り替えている間は `identified` が false になる。
- 独自の provider は、`subscribe` の 4 番目の引数 `onHealth` を受け取る。無視してよい。

## 手法の効き方

| 出どころ | 行 | 当たり | 中以上の行 |
| --- | --- | --- | --- |
| 入力の構造(数値の端) | 8 | 5(63%) | 5 |
| 待ちの表 | 24 | 14(58%) | 7 |
| 待ち(相手側の状態) | 6 | 3(50%) | 1 |
| 値の一覧 | 14 | 6(43%) | 3 |
| コールバック(例外と再入) | 11 | 4(36%) | 2 |
| 否定形の言い切り × ほかの機能 | 16 | 5(31%) | 2 |
| 自由に挙げた行 | 78 | 22(28%) | 7 |
| 入力の構造(そのほか) | 16 | 3(19%) | 1 |

- **いちばん重い H1 は、台帳の問いから出なかった。** 台帳には「userContext を渡さなければ?」の行があり、渡した側は成り立つものとして閉じていた。見つけたのは、実装を読んだときである。「A すると自動で B になる」という条項には、「そのきっかけを誰が起こすか。誰も起こさなければ?」の行が要る。
- **値の一覧は、これまでの試行より当たった。** 1 つの provider を全部の接続で共有する構成だったことが理由の候補だが、確かめていない。
- **根拠のある行も動かす価値があった。** 30 行のうち 3 行は、README の言い切りが実装と違っていた。

### 既存のテストが通っていた理由

- H1: テストは `ensureIdentified()` を直接呼び、examples は `identify("guest")` を自分で呼んでいた。README の構成を通すテストがなかった。
- H2、M1: 問題の動きそのものを、正しいものとして固定していた。
- M10: provider の `identify` だけを呼び、購読まで進んでいなかった。
- L2: 回復の後の flags だけを見て、`error` を見ていなかった。

カバレッジ 100% は、書かれたコードが実行されたことを示すだけで、書かれていない分岐については何も言わない。

### 先に書いた予想

| 予想 | 結果 |
| --- | --- |
| 既存のテストはすべて通る | 当たり(732 件) |
| README が黙っている行は 60% 以上 | 当たり(83%) |
| 待ちの当たりは、自由な行より高い | 当たり(58% 対 28%) |
| CLAUDE.md が、黙っている行の 20% 以上を決めている | 外れ(143 行中 1 行) |
| 値の一覧の当たりは 10% 未満 | 外れ(43%) |
| 中以上が 1 つ以上あり、SDK との境目から出る | 当たり(H4、M3) |
| 高は 0〜1 項目 | 外れ(4 項目) |
| 根拠のある行のうち、違うのは 5〜15% | 当たり(10%) |

## 修正の確かめ方

- 単体テストは 834 件、カバレッジは 100%。このうち 171 件は、修正前のソースに当てると落ちる(契約が変わって期待値を書き換えたものを含む)。Playwright の統合テスト 6 件も通る。
- README の Flagsmith のサンプルを文書から抜き出し、本物の `createAuthenticatedWSS`(auth0 0.6.0)につないで動かした。自動の評価、失敗からの回復、`identify()` の拒否、トークンの更新、切断時の片付けを確かめた。
- 本物の SDK(flagsmith-nodejs 5.1.1、unleash-client 6.12.2、node-server-sdk 9.17.3)を、手元の偽サーバーに向けて動かした。
- Chromium 147 で、`<feature-flags>` の差し替えと再接続、examples の React、Vue、vanilla を動かした。

## 条件

- **本物の Flagsmith、Unleash、LaunchDarkly のサービスにはつないでいない。** 偽サーバーの応答の形は Claude が作った。
- flagsmith-nodejs は @flagsmith/nodejs への移行が案内されているが、新しいほうでは確かめていない。
- ブラウザー側の `<auth0-session>` は、公開の形だけをまねた代役で確かめた。
- 台帳は、過去の作業メモとコミットの題名を見たうえで書いた。実装をまったく知らずに書いたものではない。
- 判定と重さは 1 つの AI が付けた。別の人が付けると、線引きが変わりうる。
