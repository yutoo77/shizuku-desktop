# Shizuku Desktopの使い方・Core接続

Desktop単独の表示と定型会話にAIキーやCoreは不要です。[起動手順](usage.md#起動する)でVRMを選んでください。Adaptive側で承認した記憶や接し方を使いたいときだけ、共通Coreを設定します。

## 日常の操作

| 操作 | 通知領域の月アイコン、またはキー |
| --- | --- |
| 呼ぶ | **呼ぶ** ／ `Ctrl + Alt + Shift + C` |
| 動きを休める・戻す | **動きを休める** ／ `Ctrl + Alt + Shift + Z` |
| 隠す・戻す | **隠す／表示する** ／ `Ctrl + Alt + Shift + S` |
| 画面端へ戻す | **画面端に戻す** ／ `Ctrl + Alt + Shift + R` |
| 終了 | **終了** ／ `Ctrl + Alt + Shift + Q` |

しずくの表示はふだんクリックを背後へ通します。位置を動かす、窓に座る、試験設定で直接触れる操作は[起動・操作ガイド](usage.md)を参照してください。

会話窓をクリックして話しかけます。**会話を開く** で同じ会話の履歴を展開できます。会話窓を閉じても常駐は続き、呼び直すと空の定型対話になります。

## 共通Coreをキーなしで試す

[Adaptive Character Lab](https://github.com/yutoo77/adaptive-vrm-dialogue-agent)の依存関係を準備します。発話協調や会話後の提案には、対応した版の両アプリが必要です。すでに起動中の旧版や普段用のCoreは、そのアプリの終了操作で閉じてから試してください。

同じPCの二つのPowerShellを使い、Web用とDesktop用に異なる32〜128文字のランダムなトークンを用意します（英数字と `-`・`_`）。秘密はコマンドに直接貼らず、伏せ字の入力欄へ入力します。以下はWindows PowerShell 5.1とPowerShell 7で使えます。

Adaptiveのフォルダーで実行します。

```powershell
$env:DIALOGUE_PROVIDER = 'mock'
$env:MEMORY_DB_PATH = ':memory:'
$env:ADAPTIVE_CORE_WEB_TOKEN = [Net.NetworkCredential]::new('', (Read-Host 'Web専用トークン' -AsSecureString)).Password
$env:ADAPTIVE_CORE_DESKTOP_TOKEN = [Net.NetworkCredential]::new('', (Read-Host 'Desktop専用トークン' -AsSecureString)).Password
.\start_demo.ps1
```

試用用の記憶はCoreを終了すると消えます。Webは `http://127.0.0.1:5173/`。通常利用のSQLiteへ戻すには試用Coreを終了し、`:memory:` を設定していない新しい端末で起動します。

Desktopのフォルダーを開いた別のPowerShellでは、先にビルドを済ませてからDesktop用トークンだけを設定します。DesktopにOpenAIキーは不要です。

```powershell
npm run build
if ($LASTEXITCODE -ne 0) { throw 'ビルドに失敗しました。エラーを確認してください。' }
$env:ADAPTIVE_CORE_URL = 'http://127.0.0.1:8000'
$env:ADAPTIVE_CORE_WEB_URL = 'http://127.0.0.1:5173' # 任意。自分で起動した同じAdaptiveのWeb
$env:ADAPTIVE_CORE_DESKTOP_TOKEN = [Net.NetworkCredential]::new('', (Read-Host '同じDesktop専用トークン' -AsSecureString)).Password
try { & .\node_modules\.bin\electron.cmd . }
finally { Remove-Item Env:\ADAPTIVE_CORE_DESKTOP_TOKEN -ErrorAction SilentlyContinue }
```

会話窓の **… → 返答 → Adaptiveと共有** を選び、`Adaptive・定型文` の表示を確認します。Mockは用意された返答のため、自由な想起の精度は評価できません。任意のローカルモデルや個人OpenAIへの切替はAdaptive側で行います。Desktopの **つなぎ直す** で、送信先を確認してから送ってください。OpenAIを選んだCoreでは、会話と関連する共有記憶を送る場合があり、従量課金の表示が出ます。

### 二つの画面で同じ経験を確かめる

1. Adaptiveの記憶設定で、架空の経験（例：「展示の栞は青にした。理由は暗い机でも見つけやすかったから」）を承認します。Desktopの **… → 共有する記憶 → 記憶を読み込む** で表示されることを確かめます。
2. 実モデルが用意できた場合だけ、Desktopで選んだ栞と理由を尋ねます。覚えているかの検査では、質問に答えを含めないでください。定型対話の場合は記憶一覧の反映だけを確かめます。
3. Desktopで説明を訂正して **承認して保存**、Webで一覧を読み直します。実モデルで訂正を検査する場合は、Webで会話を新しく始めてから理由をもう一度尋ねます。別の場所で先に修正されていれば、古い版を上書きしません。
4. **利用を止める** で以後の対話の対象から外します。削除・振り返り・接し方の管理は **記憶・接し方をWebで確認** から開きます。同じCoreか確かめてから移動し、Desktop用トークン・会話・下書きをブラウザーに渡しません。

Coreが止まったり再起動したりしたら、**つなぎ直す** か **お試し（定型文）** に戻せます。確定できなかった送信を自動では繰り返しません。残った下書きは **前の入力を戻す** で確認できます。終了後は起動用PowerShellも閉じます。

## 声と会話後の提案

利用条件を確認し、標準VOICEVOX Engineを自分で `http://127.0.0.1:50021` に起動します。小型会話の **声**、または展開した会話の **… → 声で話す** をオンにして文章を送ります。声は **VOICEVOX:冥鳴ひまり**（ノーマル、スタイル14）。[音声の設定と停止](voice-dialogue.md)

一つの認証付きCoreに接続した対応版WebとDesktopの間でだけ発話を協調します。先に他方が再生していると、競合した返答は文字で残り、音声は自動再試行しません。Coreを設定しているのに認証できない、対応版でない、または切断した場合は、無断で単独音声に戻しません。旧クライアント、単独起動、別Coreや他アプリの音声は対象外です。

次の設定は会話後だけ働く**実験機能**で、毎回すべてオフから始まります。

- **会話後の提案を見る**：関連する承認済みの目標・作業と会話の区切りがある場合に、提案を履歴の外に表示します。
- **会話後の提案を声で聞く**：通常の音声もオンで、現在の会話で本人が声を明示的に求めた場合に限ります。再生直前に根拠の記憶と発話権を確認します。
- **提案にもOpenAIを使う（従量課金）**：対応する個人OpenAI Coreでのみ表示されます。直近の会話と関連する承認済み記憶を候補判断のために送ります。表示や音声とは別の同意です。

入力開始・フォーカス喪失・非表示・Quiet・夜間（22:00〜翌8:00）なら提案を見送ります。新しい窓や通知は開きません。表示・再生制御の検証と、外部モデルが日常の役に立つ提案を安定して作るかは別です。後者は未確認です。

Windows実機とCore連携の確認範囲は[検証](verification.md)を参照してください。

| 状態 | 次に確認すること |
| --- | --- |
| 「Adaptiveと共有」が選択肢にない | Desktop起動時に正しいループバックURLとDesktop用トークンを渡したか。この機能には対応版のAdaptiveが必要 |
| 「再接続が必要」または送信できない | Coreが起動しているか。再起動やモデル切替の後は **つなぎ直す** で現在の送信先を確認 |
| 文字だけ返り、声が出ない | **声で話す**、使用しているVOICEVOX、もう一方のアプリの発話を順に確認。対応Coreが確認できないときは文字だけに戻る |
| 位置や操作が見つからない | 通知領域の月アイコンを確認。ショートカットが他のアプリと重なる場合もトレイから操作できる |

実装の仕組み、試験の条件、結果の使い分けは[設計と検証](DESKTOP_ARCHITECTURE.md)へ。
