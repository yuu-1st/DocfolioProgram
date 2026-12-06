# Docfolio

Docfolio は、Markdown で書いた仕様書の版を保存・比較し、ブラウザーで閲覧できる HTML を生成するツールです。CLI の `docfolio` と、stdio MCP サーバーの `docfolio-mcp` を提供します。

## npm で導入する

Node.js、npm、Git、および GitHub と npm レジストリへのアクセスが必要です。動作確認に使用した Node.js は v26.13.1 です。最低対応バージョンは未確認です。

`package.json` がある利用先プロジェクトのルートで実行します。

```sh
npm install github:yuu-1st/DocfolioProgram#main
```

Git ソースに `dist/` は不要です。npm が導入時に `prepare` でビルドし、生成した `dist/` をパッケージに含めます。この導入方法には `prepare` の実行が必要です。`--ignore-scripts` などでライフサイクルスクリプトを無効にした設定では、ビルドされることを前提にできません。

npm 11.20.0 では、Git 依存の取得制限とスクリプトの承認は別の設定です。

- **Git 依存の取得:** `allow-git` の既定値は `all` です。利用先で `allow-git=none` などの制限により取得が拒否されている場合、スクリプトを承認しても取得できません。
- **スクリプトの承認:** 既定の `strict-allow-scripts=false` では、未承認のスクリプトに対する `allowScripts` の警告だけであれば、承認待ちや導入失敗を意味しません。既定設定での導入に、事前の一律承認は不要です。`strict-allow-scripts=true` の利用先では、未承認の `prepare` が検出されると `ESTRICTALLOWSCRIPTS` で導入が拒否されることがあります。

利用先で許可が必要な場合は、信頼できる取得元と対象コミット SHA を確認し、組織の手順に沿って管理者に、そのソースの取得やスクリプトの実行に必要な許可を個別に申請してください。組織の制限を解除したり、全スクリプトを一括で許可したりしないでください。スクリプトの承認検査は、すべての取得経路で `prepare` の実行前に行われるとは限りません。

`main` は更新されるため、同じソースを再現したい場合は `#main` を確認済みのコミット SHA に置き換え、利用先の `package-lock.json` も管理してください。

## CLI と HTML 閲覧

利用先の `package.json` の `scripts` に `"docfolio": "docfolio"` を追加し、プロジェクトルートで実行します。Documents を扱うコマンドは、起動時の作業ディレクトリ直下の `docfolio.json` から対象を決めます。このファイルがなければ、`init` を除き `notes/Documents/` が既定の対象です。`export-skill` は Documents の設定を使わず、指定された出力先を使います。

```sh
# 新規プロジェクトを初期化する（初回のみ）
npm run docfolio -- init --documents-path notes/Documents
npm run docfolio -- status
npm run docfolio -- check
npm run docfolio -- html
```

`html` は保存版を作らずに閲覧用 HTML を生成します。ブラウザーで Documents 配下の `Html/index.html`（上の例では `notes/Documents/Html/index.html`）を開くと、現在の編集内容や、公開済みの版があればその閲覧・比較ができます。

## stdio MCP

MCP クライアントでトランスポートを stdio にし、コマンドにインストール済みの `docfolio-mcp`（例: 利用先の `node_modules/.bin/docfolio-mcp` の絶対パス）を指定します。起動引数は渡しません。作業ディレクトリは対象プロジェクトのルートに設定してください。対象は起動時に決まり、ツール引数では切り替えられません。たとえば `doc_status` で状態を確認できます。

## 開発

製品リポジトリのルート（`package.json` があるディレクトリ）で実行します。

```sh
npm ci
npm run build
npm test
```
