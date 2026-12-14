# 分岐台帳の全行

[結果と決定](README.md)の元になった台帳です。対象は 0.3.0(421bbc4)で、「行」はその版の README.md の行番号、「観測」は修正前の動きです。今の動きではありません。

- 176 行のうち、F01 から C11 までの 173 行は、README だけを読んで書き、照合の前に固定した。I01 から I03 は、実装を読んで足した。
- 判定: 「食い違い」「文書内の食い違い」「未決」が当たり。「実装だけ」は、文書にはないが実装が意図して決めている行。「検査なし」は、書き間違いが黙って通るが、広い側にも止まる側にも倒れない行。
- 確かめ方: 動かした 126 行、既存のテスト 27 行、読んだだけ 23 行。

| ID | 出どころ | 行 | 条項 | 崩れる条件 | 判定 | 項目 | 観測 | 確かめ方 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| F01 | 自由 | 178,210 | identify(userId, attrs?) で本人を切り替える | userId が空文字なら? | 食い違い | L1 | async なので同期では投げず、Promise が reject する | 動かした |
| F02 | 自由 | 178 | identify(userId, attrs?) | userId が文字列でない(null、数値)なら? | 未決 | L8 | 数値やオブジェクトの userId が、そのまま Flagsmith に届く | 動かした |
| F03 | 自由 | 178 | identify(userId, attrs?) | 直前と同じ userId と attrs でもう一度呼んだら? | 実装だけ |  | 購読を張り直して評価し直す | 読んだ |
| F04 | 自由 | 190,210 | identify の失敗は error に出る | 先の identify の返事を待つ間に次の identify を呼び、先のほうが後から失敗したら? | 文書どおり |  | 捨てる | 既存のテスト |
| F05 | 自由 | 190 | identify の成功で flags が入る | 先の identify の成功が、後の identify の成功より後に届いたら? | 実装だけ |  | 後の identify が残る | 動かした |
| F06 | 自由 | 178,190 | identify で本人を替える | 新しい本人の評価を待つ間、前の本人の flags は見え続けるか? | 未決 | L5 | 前の本人の flags が見え続ける | 動かした |
| F07 | 自由 | 8,190 | identified は本人確認ずみを表す | 2 回目の identify を待つ間、identified は true のままか? | 未決 | L5 | true のまま。flags は前の本人のもの | 動かした |
| F08 | 自由 | 165,174 | userContext の sub を userId にする | sub がない、空なら? | 未決 | L8 | userId が undefined のまま provider に渡り、identified は true になる | 動かした |
| F09 | 自由 | 125,165 | userContext を渡すと自動で identify する | userContext を渡さなければ? | 実装だけ |  | 何もしない | 既存のテスト |
| F10 | 自由 | 139,165 | トークン更新のたびに updateUserContext(user) を呼ぶ | 中身が前と同じ user なら、評価をやり直すか? | 実装だけ |  | やり直さない | 動かした |
| F11 | 自由 | 139,190 | updateUserContext(user) で本人を更新する | そのときの評価が一時的に失敗したら、flags は消えるか残るか? | 実装だけ |  | {} に消え、identified は false になる | 動かした |
| F12 | 自由 | 178 | ブラウザーから identify(userId, attrs) を呼べば上書きできる | 上書きを許したくない場合、サーバーで止める手段はあるか? | 未決 | H3 | 止める設定はない | 読んだ |
| F13 | 自由 | 7 | reload() は flags を取り直す | identify の前に呼んだら? | 実装だけ |  | userContext がなければ、何もせず resolve する | 既存のテスト |
| F14 | 自由 | 190 | reload の失敗では最後の flags を残す | 残したとき、identified はどうなるか? | 実装だけ |  | true のまま | 動かした |
| F15 | 自由 | 7,190 | reload() は flags を取り直す | identify の途中で reload を呼んだら? | 未決 | L5 | 初回は identify が 2 回走る。切り替え中は、確定前の本人の flags が出て loading が先に false になる | 動かした |
| F16 | 自由 | 190 | identify に続けて変更の購読(subscribe)をする | identify は成功し、購読だけが失敗したら、flags と identified は? | 実装だけ |  | どちらも残り、error だけが出る | 動かした |
| F17 | 自由 | 209 | error は次の identify / reload の始まりで消える | identify も reload も呼ばれず、定期取得だけが回復したら、error は消えるか? | 未決 | L2 | 消えない | 動かした |
| F18 | 自由 | 190 | identify / subscribe / reload の失敗を error に出す | 裏の定期取得が失敗したら、どこかに出るか? | 実装だけ |  | どこにも出ない(コメントとテストあり。一時的な失敗だけを想定) | 動かした |
| F19 | 自由 | 121 | onChange は差分があるときだけ | 評価結果が前と同じなら flags-changed を出すか(Unleash、LaunchDarkly)? | 実装だけ |  | 出さない。InMemory だけは毎回出す | 既存のテスト |
| F20 | 自由 | 121 | onChange は差分があるときだけ | 中身が同じでキーの順序だけ違ったら? | 実装だけ |  | 鍵を並べ替えて比べるので、差分にならない | 読んだ |
| F21 | 自由 | 169-173 | UserContext から trait を作る | email や orgId がない user なら、trait は無いのか空か? | 実装だけ |  | 無い | 既存のテスト |
| F22 | 自由 | 172,176,196 | permissions と roles は配列のまま Flagsmith に渡す | Flagsmith に渡る時点で、配列のままか文字列か? | 食い違い | M4 | "admin,editor" のような 1 つの文字列になる | 動かした |
| F23 | 自由 | 180 | attrs は省略できる | null を渡したら? | 実装だけ |  | 省略と同じ | 既存のテスト |
| F24 | 自由 | 180 | attrs は JSON の値 | 一番外側が配列や文字列なら? | 未決 | L8 | 文字列や配列が {0:…,1:…} という trait になって届く | 動かした |
| F25 | 自由 | 180 | 入れ子の undefined や Date は Promise を reject する | Core に直接(サーバー側で)渡したら? | 実装だけ |  | reject しない。扱いは provider ごとに違う | 読んだ |
| F26 | 自由 | 33-36,193 | target で session を指す | target 属性を書かなければ? | 実装だけ |  | 見つからないときと同じ error | 動かした |
| F27 | 自由 | 193 | target で session を指す | 途中で target を別の id に変えたら、前の購読と flags は? | 未決 | L9 | flags も identified: true も前の session のまま | 動かした |
| F28 | 自由 | 193 | target で session を指す | target 属性を外したら? | 未決 | L9 | 同上。error は出る | 動かした |
| F29 | 自由 | 57-58,193 | target の要素の proxy を購読する | その要素が DOM から消えて、同じ id の別の要素に置き換わったら? | 未決 | M5 | 古い要素を見続け、新しい session に気付かない。error も出ない | 動かした |
| F30 | 自由 | 57 | feature-flags は session を購読する | feature-flags 自身が DOM から外れたら、購読と flags は? | 未決 | L9 | 購読はほどくが、identified と loading は最後の値のまま | 読んだ |
| F31 | 自由 | 57 | feature-flags は session を購読する | 外した後で、また DOM に戻したら? | 実装だけ |  | つなぎ直す | 動かした |
| F32 | 自由 | 193 | target の要素を探す | 見つかった要素が auth0-session でなければ(proxy がずっと無い)? | 実装だけ |  | 見つからないときと同じ扱い | 既存のテスト |
| F33 | 自由 | 191 | 切断しても最後の flags を残す | identified と loading はどうなるか? | 実装だけ |  | どちらも false になる | 動かした |
| F34 | 自由 | 191 | 切断しても最後の flags を残す | error には何か出るか? | 実装だけ |  | 何も出ない。前の error は残る | 動かした |
| F35 | 自由 | 191 | 切断したら購読をほどく | 切断中に identify() / reload() を呼んだら? | 実装だけ |  | reject する(理由が分かる文) | 動かした |
| F36 | 自由 | 192 | session の proxy が付く前の identify() は同期で throw | 接続後に identify("") を呼んだら、同期の throw か、reject か? | 食い違い | L1 | reject。接続前の identify() と reload() も同じ | 動かした |
| F37 | 自由 | 193 | 見つからなければ did not resolve の error | その後 30 秒以内に見つかったら、error は消えるか? | 実装だけ |  | 消える | 動かした |
| F38 | 自由 | 193 | 30 秒で探すのをやめる | その後で target が現れたら? | 文書どおり |  | やめる | 既存のテスト |
| F39 | 自由 | 193 | 30 秒で探すのをやめる | やめた後、もう一度探させる手段は? | 実装だけ |  | error の文に書いてある(target を別の値にして戻す、要素を入れ直す) | 読んだ |
| F40 | 自由 | 156,161 | bootstrapFlags() で登録する | 2 回呼んだら? | 実装だけ |  | 何も起きない | 動かした |
| F41 | 自由 | 161 | bootstrapFlags(config) でタグ名を変える | すでに登録ずみの後に別のタグ名で呼んだら? | 未決 | L11 | ブラウザーの NotSupportedError になる | 動かした |
| F42 | 自由 | 192 | tagNames.flags が空なら throw | タグ名がカスタム要素の規則に合わない(大文字、ハイフンなし)なら? | 実装だけ |  | ブラウザーの例外がそのまま出る | 動かした |
| F43 | 自由 | 76,78 | flags は凍結した写し | 入れ子の値まで凍結されるか? | 実装だけ |  | 入れ子まで凍結する | 既存のテスト |
| F44 | 自由 | 79 | undefined や関数の値は捨てて、warn を出す | 捨てられた flag は、利用者から見てどうなるか? | 文書どおり |  | なくなる。ただし log に出るのは、読めない値と深すぎる値だけ | 動かした |
| F45 | 自由 | 79 | NaN は null、Date は {} になる | その変換は log に出るか? | 実装だけ |  | 出ない | 動かした |
| F46 | 自由 | 76 | flags は毎回まるごと置き換わる | サーバーで flag が消えたら? | 文書どおり |  | 消える | 動かした |
| F47 | 自由 | 192 | provider がなければ throw | provider はあるが identify などの関数がなければ? | 実装だけ |  | error に TypeError の文が出る | 動かした |
| F48 | 自由 | 192 | dispose の後の呼び出しは throw | dispose を 2 回呼んだら? | 実装だけ |  | 何もしない | 既存のテスト |
| F49 | 自由 | 192 | dispose の後の呼び出しは throw | dispose した時点で、flags と identified はどうなるか? | 実装だけ |  | 最後の値を残す | 読んだ |
| F50 | 自由 | 115,129 | createCores が接続ごとに Core を作る | 接続が切れたとき、誰が Core を dispose するか? | 未決 | H2 | 誰もしない。本人ごとの購読と定期取得が残る | 動かした |
| F51 | 自由 | 115 | provider はプロセスに 1 つ | サーバーを止めるとき、provider を片付ける手段は? | 未決 | H2 | provider.dispose() はあるが、README に書いていない | 読んだ |
| F52 | 自由 | 87 | SDK は optional peer | 入れ忘れたら、いつ、どう失敗するか? | 実装だけ |  | 最初の identify で、入れ方を書いた error になる | 動かした |
| F53 | 自由 | 116 | environmentKey を渡す | 環境変数がなくて undefined なら? | 実装だけ |  | 生成時に例外 | 動かした |
| F54 | 自由 | 221,263 | Unleash の url / clientKey、LD の sdkKey を渡す | undefined なら? | 実装だけ |  | url と sdkKey は生成時に例外。clientKey は検査しない | 動かした |
| F55 | 自由 | 195 | 間隔の設定は NaN、Infinity、負の数を拒む | Flagsmith と Unleash でも同じか? | 文書どおり |  | 同じ | 既存のテスト |
| F56 | 自由 | 196 | BigInt の trait は文字列にする | LaunchDarkly では? | 未決 | M10 | S21 と同じ | 動かした |
| F57 | 自由 | 250 | contextBuilder で差し替える(Unleash) | 差し替えると environment はどうなるか? | 実装だけ |  | 返したものがそのまま使われる | 読んだ |
| F58 | 自由 | 252 | variant があれば payload か名前を value に | 有効だが variant が設定されていなければ、value は? | 文書どおり |  | null | 動かした |
| F59 | 自由 | 252 | value は toggle が有効なときの payload | toggle が無効なら value は? | 文書どおり |  | null | 動かした |
| F60 | 自由 | 252 | payload.value を value に | payload が json や number 型でも、文字列のままか? | 食い違い | L11 | json はオブジェクトに直して渡す。number は文字列のまま | 動かした |
| F61 | 自由 | 258-276 | flagFilter と clientSideOnly で絞る | 両方を指定したら? | 実装だけ |  | 両方を通ったものだけ | 動かした |
| F62 | 自由 | 295 | contextKind の既定は user | contextKind が multi なら? | 文書どおり |  | 例外 | 動かした |
| F63 | 自由 | 297 | attrs はそのまま LDContext に入る | attrs に key や kind があったら、本人や種類は上書きされるか? | 実装だけ |  | 上書きされない | 動かした |
| F64 | 自由 | 312 | contextBuilder が {kind:"multi", key} を返しても止めない | その後どうなるか? | 文書どおり |  | valid=false になり、error に出る | 動かした |
| F65 | 自由 | 331-337 | wrapped は値を {enabled,value} に包む | 0 や空文字なら enabled は? | 文書どおり |  | true | 動かした |
| F66 | 自由 | 331-337 | null / undefined は {enabled:false, value:null} | raw で null なら? | 文書どおり |  | null | 動かした |
| F67 | 自由 | 370-376 | rules の predicate が真なら value を返す | 複数の rule が当たったら? | 実装だけ |  | 先に書いたほう | 動かした |
| F68 | 自由 | 370-376 | rule にも key がある | flag の key と違う key を書いたら? | 実装だけ |  | rule の key は見ていない | 動かした |
| F69 | 自由 | 381 | setFlag() / setFlags() で変更を流す | まだ定義していない key に setFlag したら? | 実装だけ |  | 足される | 動かした |
| F70 | 自由 | 381 | setFlags() で変更を流す | 渡さなかった flag は残るか消えるか? | 実装だけ |  | 消える | 動かした |
| F71 | 自由 | 381 | setFlag() は同期で全購読者に流す | reload を呼ばずに flags は変わるか? | 文書どおり |  | 変わる。ただし当たっている rule が勝つ | 動かした |
| F72 | 自由 | 186 | realtime: true は warn を出して polling に落ちる | realtime を指定したら? | 文書どおり |  | warn を出して polling | 既存のテスト |
| F73 | 自由 | 184 | pollingIntervalMs を 0 にすると裏の取得を止める | 0 のとき、Flagsmith 側の環境の取り直し(60 秒)も止まるか? | 未決 | L11 | 止まらない。逆に、ローカル評価では reload() しても 60 秒ごとの取り直しまで新しくならない | 動かした |
| F74 | 自由 | 211 | originalError は wire に出ない | クライアントから読もうとしたら? | 文書どおり |  | 拒否 | 既存のテスト |
| F75 | 自由 | 208 | Error でない throw は {name:"Error", message:String(thrown)} | String() も失敗したら? | 文書どおり |  | そのとおり | 既存のテスト |
| F76 | 自由 | 194 | code は provider の error が文字列の code を持つときだけ | code が数値(HTTP の status)なら? | 文書どおり |  | 付かない | 既存のテスト |
| F77 | 自由 | 191,61 | 切断後、新しい session で flags が戻る | 新しい Core の flags がまだ {} のとき、残していた flags は {} に戻るか? | 未決 | M11 | {} を挟んでから新しい flags になる | 動かした |
| F78 | 自由 | 103 | synced の前に付いた値を bind で読み直す | feature-flags が後から DOM に入ったら、今の flags を受け取れるか? | 文書どおり |  | 受け取れる | 既存のテスト |
| W01 | 待ち | 193 | target の要素が現れるのを待つ | 何も起きなければ? | 文書どおり |  | そのとおり | 既存のテスト |
| W02 | 待ち | 57,192 | session の proxy(ready)を待つ | 要素はあるが、ready にならないままなら? | 未決 | L11 | error も出ず、{} のまま待つ | 動かした |
| W03 | 待ち | 191 | 次の session を待つ | 再接続しないままなら、古い flags をいつまで見せるか? | 実装だけ |  | いつまでも。identified: false で見分ける | 動かした |
| W04 | 待ち | 178,190 | Shell の identify() の Promise を待つ | 途中で接続が切れたら? | 実装だけ |  | reject する(WC_BINDABLE_TERMINAL_FAILURE) | 動かした |
| W05 | 待ち | 190 | Shell の reload() の Promise を待つ | 途中で接続が切れたら、loading は true のまま残るか? | 実装だけ |  | false に戻る | 読んだ |
| W06 | 待ち | 190 | Core が provider.identify の答えを待つ | 答えが来なければ、期限はあるか? | 未決 | M3 | Core に期限はない。Flagsmith は 43 秒、LaunchDarkly は設定値であきらめ、Unleash は待ち続ける | 動かした |
| W07 | 待ち | 190 | Core が provider.identify の答えを待つ | 待っている間に、もう一度 identify すれば出られるか? | 実装だけ |  | 出られる(独自の provider で確認) | 動かした |
| W08 | 待ち | 190 | Core が provider.reload の答えを待つ | 答えが来なければ、期限はあるか? | 未決 | M3 | 同上 | 動かした |
| W09 | 待ち | 184 | Flagsmith の定期取得の答えを待つ | 間隔より長くかかったら、重ねて送るか? | 未決 | L4 | 重ねて送る。応答 1 秒、間隔 150 ms で、1.5 秒に 9 件 | 動かした |
| W10 | 待ち | 184 | Flagsmith の定期取得の答えを待つ | 答えが来なければ、次の取得は始まるか? | 未決 | L4 | 始まる。止めるのは SDK の期限だけ | 動かした |
| W11 | 待ち | 184 | Flagsmith の定期取得の答えを待つ | 古い取得の答えが、reload() の答えより後に届いたら? | 未決 | L4 | 古い値に戻り、次の取得で直る(v2 → v1 → v2) | 動かした |
| W12 | 待ち | 117 | Flagsmith の環境の初回取得を待つ(local evaluation) | 取れないままなら identify はどうなるか? | 未決 | H4 | API が回復しても、全員が失敗し続ける | 動かした |
| W13 | 待ち | 225 | Unleash SDK の初回取得(ready)を待つ | サーバーに届かないままなら、identify はどうなるか? | 未決 | M3 | 404、429、500、無応答では loading のまま 25 秒以上。401 だけ error になる | 動かした |
| W14 | 待ち | 225 | Unleash SDK の初回取得を待つ | 待ちをあきらめて失敗した後、届くようになったら回復するか? | 実装だけ |  | 500 なら、回復後に続きから終わる | 動かした |
| W15 | 待ち | 195 | LD SDK の初期化を待つ(initializationTimeoutMs) | 期限を過ぎたら? | 実装だけ |  | error になる | 動かした |
| W16 | 待ち | 195 | LD SDK の初期化を待つ | 期限を過ぎた後で初期化が終わったら、回復するか? | 未決 | M7 | しない。client は閉じてある | 動かした |
| W17 | 待ち | 190 | identify が失敗した後 | identify をもう一度呼ぶ以外に、自動で戻る道はあるか? | 未決 | M7 | ない | 動かした |
| W18 | 待ち | 190,7 | identify が失敗した後(identified: false) | reload() で戻れるか? | 実装だけ |  | 戻れる | 動かした |
| W19 | 待ち | 190,184 | 購読だけ失敗した後 | 変更の知らせが来ない状態から出る道は? | 未決 | L6 | reload() では張り直さず、error だけが消える | 動かした |
| W20 | 待ち | 87 | SDK の動的な読み込みを待つ | 1 回目の読み込みが失敗したら、2 回目の identify で試し直すか? | 実装だけ |  | 試し直す | 既存のテスト |
| W21 | 待ち | 192 | identify の途中で dispose する | provider の答えが後から届いたら、購読が始まって残らないか? | 未決 | L7 | 残らない。ただし答えが来ないと dispose() が終わらず、今ある購読も解除されない | 動かした |
| W22 | 待ち | 57 | reload / identify の途中で feature-flags が DOM から外れる | 返した Promise と loading は? | 未決 | L9 | loading: true のまま | 動かした |
| W23 | 待ち | 225,256 | 変更の知らせが短い間に続けて届く | 間引くか、毎回評価するか? | 実装だけ |  | LaunchDarkly はまとめる。Unleash は毎回、全員を評価する | 動かした |
| W24 | 待ち | 256 | LD のストリームが切れる | 切れている間の古さは、利用者に見えるか? | 未決 | M8 | 見えない。SDK の log だけ | 動かした |
| V01 | 値 | 115,178 | provider の本人ごとの入れ物 × identify の attrs | userId が同じで attrs が違う 2 つの接続は、互いの結果を受け取らないか? | 実装だけ |  | 受け取らない | 既存のテスト |
| V02 | 値 | 115,178 | provider の本人ごとの入れ物 × Core の dispose | 同じ本人の 2 接続のうち 1 つが切れても、残りの定期取得は続くか? | 実装だけ |  | 続く(Core.dispose() を使わない場合) | 既存のテスト |
| V03 | 値 | 139,178 | Core の本人 × updateUserContext | ブラウザーが identify で上書きした後にトークンが更新されたら、本人は元に戻るか? | 未決 | H3 | 別人を名乗ったときは戻る。同じ userId で roles だけ偽ると、戻らない | 動かした |
| V04 | 値 | 125,178 | Core の本人 × 自動の identify | 自動の identify が終わる前にブラウザーが identify を呼んだら、どちらが残るか? | 実装だけ |  | 後の identify | 既存のテスト |
| V05 | 値 | 190,121 | flags × reload と push | reload の答えを待つ間に push が届いたら、どちらが残るか? | 実装だけ |  | 後に届いたほう(意図したとコメントにある) | 読んだ |
| V06 | 値 | 121,184 | 前回の結果 × reload | reload で得た結果は、定期取得の「前回」にも反映されるか(二重に流れないか、流し漏れないか)? | 未決 | M1 | 反映されるが、同じ本人のほかの接続には流れない | 動かした |
| V07 | 値 | 190 | error × push | error が出ている状態で正しい push が来たら、error は残るか? | 未決 | L2 | 残る | 動かした |
| V08 | 値 | 190 | loading × push | loading 中に push が来たら loading は? | 実装だけ |  | true のまま、取得が終わると false | 読んだ |
| V09 | 値 | 190 | flags × 壊れた push | 壊れた push の後も flags は前のまま? | 文書どおり |  | 前のまま | 動かした |
| V10 | 値 | 191,193 | Shell の error × session の error | target の error が出た後で接続できたら、error はどちらの値か? | 実装だけ |  | 消えてから session の値になる | 動かした |
| V11 | 値 | 115,215 | SDK のインスタンス × 複数の Core | Core が全部 dispose された後、SDK の接続や取得は止まるか? | 未決 | H2 | 1 つ目の Core を dispose した時点で、全員の provider が止まる | 動かした |
| V12 | 値 | 178,139 | Core の本人 × attrs のオブジェクト | サーバーで渡した attrs を後から書き換えたら、以後の評価に効くか? | 未決 | L12 | 入れ子の配列は効く | 動かした |
| V13 | 値 | 79 | warn の記録 × 長く動くプロセス | 捨てた flag のパスの記録は、際限なく増えないか? | ほかの文書だけ |  | CLAUDE.md: 100 件まで | 読んだ |
| V14 | 値 | 76,79 | flags の大きさ × wire の上限 | map が wire の 1 フレームの上限を超えたら、利用者に見える形で失敗するか? | 未決 | L10 | しない。更新が捨てられ、後から来た人は同期もできない | 動かした |
| S01 | 構造(数値) | 195 | pollingIntervalMs | 負、NaN、Infinity なら? | 文書どおり |  | 例外 | 動かした |
| S02 | 構造(数値) | 184 | pollingIntervalMs | 2^31 以上なら? | 未決 | M6 | 1 ms とみなされ、毎秒約 300 件を送る | 動かした |
| S03 | 構造(数値) | 184 | pollingIntervalMs | 1 や 0.5 のような極端に小さい値なら? | 未決 | M6 | 0.5 で毎秒約 350 件 | 動かした |
| S04 | 構造(書式) | 184 | pollingIntervalMs | 環境変数から来た文字列 "30000" なら? | 実装だけ |  | 例外 | 動かした |
| S05 | 構造(数値) | 118 | environmentRefreshIntervalSeconds | 0 なら? | 実装だけ |  | SDK の既定(60 秒)になる | 動かした |
| S06 | 構造(書式) | 118 | environmentRefreshIntervalSeconds(秒) | ミリ秒のつもりで 60000 と書いたら? | 検査なし |  | そのまま通る(名前に単位がある) | 動かした |
| S07 | 構造(数値) | 225 | refreshInterval(Unleash) | 0 なら? | 未決 | M3 | 1 度も取得せず、identify が終わらない | 動かした |
| S08 | 構造(数値) | 225 | refreshInterval(Unleash) | 2^31 以上なら? | 未決 | M6 | 毎秒 75 件 | 動かした |
| S09 | 構造(書式) | 268 | pollInterval(LD、秒) | ミリ秒のつもりで 30000 と書いたら? | 未決 | L11 | 約 8 時間おきになる。README の例に単位がない | 読んだ |
| S10 | 構造(数値) | 195 | initializationTimeoutMs | 0 なら? | 実装だけ |  | 例外 | 動かした |
| S11 | 構造(数値) | 195 | initializationTimeoutMs | 2^31 以上なら? | 未決 | M6 | 1 ms で「2147484 秒の期限切れ」になる | 動かした |
| S12 | 構造(書式) | 331 | valueShape | "Raw" のような綴り違いなら? | 検査なし |  | raw として動き、flags.X.enabled が undefined になる | 動かした |
| S13 | 構造(書式) | 295 | contextKind | 空文字や "kind" なら? | 実装だけ |  | error になる | 動かした |
| S14 | 構造(書式) | 33 | target 属性 | "#auth-session" のように # を付けたら? | 実装だけ |  | 見つからないという error | 動かした |
| S15 | 構造(書式) | 33 | target 属性 | 空文字なら? | 実装だけ |  | 同上 | 動かした |
| S16 | 構造(名前) | 70 | flag を dotted path で読む | flag の名前にドットがあったら? | 未決 | L11 | dotted path では指せない | 読んだ |
| S17 | 構造(名前) | 79 | flag の名前 | "__proto__" なら? | 検査なし |  | その flag だけ消える | 読んだ |
| S18 | 構造(名前) | 248 | attrs が properties に入る | attrs に userId や environment という名前があったら? | 実装だけ |  | properties の中に入るだけで、本人は変わらない | 読んだ |
| S19 | 構造(参照) | 79 | flag の値の循環参照は null | 値が自分を含んでいたら? | 文書どおり |  | null | 既存のテスト |
| S20 | 構造(参照) | 180 | attrs(サーバー側で直接) | 循環参照なら? | 実装だけ |  | 落ちない | 既存のテスト |
| S21 | 構造(参照) | 180 | attrs(サーバー側で直接) | BigInt や Date なら、本人ごとの入れ物の区別は付くか? | 食い違い | M10 | 購読の登録で例外になり、更新が届かなくなる。3 つの provider とも同じ | 動かした |
| S22 | 構造(個数) | 79 | flags の map | 256 段を超える flag があったら? | 文書どおり |  | そのとおり | 既存のテスト |
| S23 | 構造(型) | 248 | attrs の入れ子 | Flagsmith の trait に入れ子のオブジェクトを渡したら? | 実装だけ |  | 捨てる | 既存のテスト |
| S24 | 構造(個数) | 184 | 本人ごとに定期取得する | 接続が 1,000 あるとき、取得は同時に 1,000 走るか? | 実装だけ |  | 本人ごとに 1 件ずつ走る | 読んだ |
| N01 | 言い切り | 25 | 「評価はすべてサーバー。ブラウザーは結果を見るだけ」× identify の上書き | ブラウザーが roles を自分で名乗ったら、その規則で評価されるか? | 文書内の食い違い | H3 | される。CLAUDE.md は「Shell に変更のコマンドはない」と書く | 動かした |
| N02 | 言い切り | 22,23 | 「規則も本人情報も漏らさない」× error.message | SDK の例外の文に URL や鍵が入っていたら、ブラウザーに届くか? | 未決 | L3 | 接続先の URL やサーバーのファイルパスが届く | 動かした |
| N03 | 言い切り | 22 | 「規則は漏れない」× flags の中身 | Flagsmith / Unleash で、見せたくない flag の名前と値を絞る手段はあるか? | 未決 | M9 | Flagsmith にはない。Unleash には toggleFilter があるが、README に書いていない | 読んだ |
| N04 | 言い切り | 79 | 「壊れた値 1 つで map の残りは落ちない」× 大きすぎる値 | 1 つの値が巨大なら? | 未決 | L10 | 1 MiB を超えると map ごと届かない | 動かした |
| N05 | 言い切り | 79 | 「壊れた値 1 つで map の残りは落ちない」× toJSON を持つ値 | toJSON を持つ値は JSON.stringify と同じ結果か? | 文書どおり |  | 自分の鍵だけの写しになる | 動かした |
| N06 | 言い切り | 190 | 「provider の失敗では Shell は reject しない」× provider の同期 throw | provider が同期で例外を投げたら? | 文書どおり |  | そのとおり | 既存のテスト |
| N07 | 言い切り | 190 | 「reload と push の失敗は最後の map を残す」× 本人の切り替え | identify が失敗した直後の reload の失敗では、何が残るか? | 実装だけ |  | {} のまま(reload が identify をやり直す) | 既存のテスト |
| N08 | 言い切り | 194 | 「stack と cause は送らない」× 事前条件の違反 | identify("") の reject に、サーバーの stack が付いて届かないか? | 実装だけ |  | 付かない | 動かした |
| N09 | 言い切り | 191 | 「次の session まで最後の flags を残す」× 利用者の交代 | ログアウトして別の人がログインしたら、前の人の flags が見え続けるか? | 文書どおり |  | 見え続ける。identified は false | 動かした |
| N10 | 言い切り | 215 | 「本人ごとのタイマーはない。1 回だけ購読する」(Unleash)× SDK の例外 | SDK が error を出したら、プロセスは落ちないか? | 実装だけ |  | 落ちない(SDK の側に受け手がある) | 動かした |
| N11 | 言い切り | 312 | 「既定の builder は壊れた single-kind を作らない」× attrs の kind | attrs に kind:"multi" を入れたら? | 文書どおり |  | 無視される | 動かした |
| N12 | 言い切り | 159 | 「ブラウザーの bundle に /server を入れても安全」× tree-shaking | package.json に sideEffects の指定はあるか? | 実装だけ |  | ある。Vite で 9.7 kB、SDK は入らない | 動かした |
| N13 | 言い切り | 109 | 「/server は DOM なしで読み込める」× peer SDK が未導入 | SDK を 1 つも入れずに読み込めるか? | 文書どおり |  | 読み込める | 動かした |
| N14 | 言い切り | 184 | 「0 で裏の取得を止め、reload だけにする」× realtime: true | realtime: true と 0 を両方書いたら、更新は一切来ないか? | 実装だけ |  | 来ない | 動かした |
| N15 | 言い切り | 121 | 「差分があるときだけ onChange」× 正規化 | 正規化すると同じになる値の違い(NaN→null など)なら、flags-changed は出るか? | 実装だけ |  | 出ない(正規化した後で比べる) | 読んだ |
| N16 | 言い切り | 180 | 「undefined の 2 つは面倒を見る」× サーバー側の Core | core.identify("a", {plan: undefined}) と core.identify("a", {}) は同じ本人か? | 未決 | L12 | 別の本人として扱い、定期取得が 2 本になる | 動かした |
| P01 | 相手側 | 178 | identify をサーバーに送った | 要求が届く前に切れた場合、再接続後に送り直されるか? | 実装だけ |  | 送り直さず、reject する | 動かした |
| P02 | 相手側 | 178 | identify をサーバーに送った | サーバーが評価している途中で切れた場合、上書きした本人は次の接続に引き継がれるか? | 未決 | L11 | 引き継がれない。userContext の本人に戻る | 読んだ |
| P03 | 相手側 | 178 | identify をサーバーに送った | 評価が終わり、応答だけが失われた場合、利用者は成功したかを知れるか? | 実装だけ |  | 知れない。新しい接続は新しい Core になる | 読んだ |
| P04 | 相手側 | 184 | Flagsmith に取得を送った | Flagsmith が 429(回数制限)を返したら、間隔を広げるか? | 未決 | L4 | 広げない | 読んだ |
| P05 | 相手側 | 184 | Flagsmith に取得を送った | 鍵が失効(401/403)したら、取得を続けるか? | 未決 | M8 | 続ける。error にも log にも出ない | 動かした |
| P06 | 相手側 | 190 | Core が dispose された後、provider 側はまだ評価している | 答えが届いたとき、捨てるか? | 実装だけ |  | 捨てる | 動かした |
| C01 | コールバック | 250 | contextBuilder(Unleash)が例外を投げる | identify の中で投げたら error に出るか? | 実装だけ |  | 出る | 動かした |
| C02 | コールバック | 215,250 | contextBuilder が 1 人分だけ例外を投げる | changed の配信で、ほかの本人への配信は続くか? | 未決 | M2 | 後ろの人への配信が止まる。LaunchDarkly では止まらない | 動かした |
| C03 | コールバック | 271 | flagFilter(LD)が例外を投げる | ほかの本人への配信は続くか? | 未決 | M2 | 誰にも届かず、Node のプロセスが終了する | 動かした |
| C04 | コールバック | 374 | predicate(InMemory)が例外を投げる | setFlag の呼び出し元と、ほかの購読者はどうなるか? | 実装だけ |  | その rule を飛ばし、warn を出す | 動かした |
| C05 | コールバック | 144 | Core の error の listener が例外を投げる | Core の状態は壊れないか? | 未決 | L11 | 状態は壊れない。ただし Node では uncaughtException になる | 動かした |
| C06 | コールバック(再入) | 178 | flags-changed の listener の中で identify / reload を呼ぶ | 状態は食い違わないか? | 未決 | L5 | 待っているのに loading: false になり、前の購読が dispose 後も残る | 動かした |
| C07 | コールバック(再入) | 192 | flags-changed の listener の中で dispose を呼ぶ | その後の状態の書き込みは止まるか? | 実装だけ |  | 購読は解除される | 動かした |
| C08 | コールバック(再入) | 381 | InMemory の購読者の中で setFlag を呼ぶ | 古い値が後から上書きしないか? | 実装だけ |  | 後の値が残る | 動かした |
| C09 | コールバック | 190 | 独自の provider の subscribe が、関数でない値を返す | 次の identify や dispose は動くか? | 実装だけ |  | 動く | 動かした |
| C10 | コールバック | 190 | 独自の provider が、購読の解除後に onChange を呼ぶ | 捨てるか? | 実装だけ |  | 捨てる | 動かした |
| C11 | コールバック | 190 | 独自の provider の解除の関数が例外を投げる | 次の identify や dispose は止まらないか? | 実装だけ |  | 止まらない | 動かした |
| I01 | 実装から | 125 | userContext を渡すと自動で identify する | そのきっかけを誰が起こすか。誰も起こさなければ? | 食い違い | H1 | 最初のコマンドか ensureIdentified() が来るまで始まらない。README の構成では、誰も呼ばない | 動かした |
| I02 | 実装から | 184 | 同じ本人の接続は、定期取得を共有する | 次の取得までの間に値が変わって戻り、その間に来た人は? | 未決 | M1 | 一時的な値のまま残る | 動かした |
| I03 | 実装から | 217 | UnleashProvider を作る | 設定の違うものを 1 プロセスに 2 つ作ったら? | 未決 | L11 | 2 つ目は error になる(SDK が 1 つしか許さない) | 動かした |
