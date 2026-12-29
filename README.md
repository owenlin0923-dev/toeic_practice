# 多益隨身練 PWA — 快速部署指南

本資料夾包含完整的「路線 1：靜態 PWA 前端 ＋ Google Apps Script API」檔案：
- `index.html`：單一輕量前端網頁（含單字清單／閃卡、文法速查、混合刷題、網頁內直接新增／編輯單字與文法、離線佇列與衝突處理）
- `manifest.json`、`sw.js`、`icon-192.png`、`icon-512.png`：PWA 離線快取與 iPhone「加入主畫面」設定
- `Code.gs`：升級版 Google Apps Script（v5），支援 `ping` / `meta` / `all` / `vocab` / `grammar` / `status` / `sync` / `upsert_vocab` / `upsert_grammar`

## 步驟 1：更新 Google Apps Script（《多益單字表》）
1. 開啟《多益單字表》Google Sheets → 上方選單「擴充功能」→「Apps Script」。
2. 清空原有 `Code.gs`，貼上本壓縮檔內的 `Code.gs` 內容。
3. **設定通關密碼（推薦用指令碼屬性）**：
   - 點左側齒輪「專案設定」→ 拉到最下方「指令碼屬性」→ 新增屬性 `SYNC_TOKEN`，值填入你的密碼（例如一組不易猜測的英數組合）。
   - 或直接修改 `Code.gs` 的 `FALLBACK_SYNC_TOKEN`。
4. 更新部署：
   - 已有部署：點右上角「部署」→「管理部署作業」→ 鉛筆圖示「編輯」→ 版本選「**新版本**」→「部署」（網址 `/exec` 不變）。
   - 全新部署：「部署」→「新增部署作業」→ 類型選「網頁應用程式」→ 執行身分「**我**」、誰可以存取「**所有人**」→「部署」並複製 `/exec` 網址。

## 步驟 2：部署 PWA 到免費 HTTPS 空間（二選一）
> 部署前請**不要**上傳包含密碼的檔案；本 `index.html` 不含任何硬編碼密碼或網址。

- **Cloudflare Pages（最快，可拖拉上傳）**：
  1. 登入 Cloudflare Dashboard → Workers & Pages → Create → Pages → Direct Upload（或連接私有 GitHub Repo）。
  2. 上傳 `index.html`、`manifest.json`、`sw.js`、`icon-192.png`、`icon-512.png`（不需上傳 `Code.gs`）。
  3. 取得專屬 `https://*.pages.dev` 網址。
- **GitHub Pages**：
  1. 建立 GitHub Repository，上傳上述 5 個前端檔案至根目錄。
  2. Settings → Pages → Source 選 `Deploy from a branch` → `main` / `(root)`。
  3. 取得 `https://<帳號>.github.io/<repo>/` 網址。

## 步驟 3：在 iPhone 14 Pro 與電腦開始使用
1. 用 **Safari**（iPhone）開啟你的 `https://...` 網址 → 點「分享」→「加入主畫面」。
2. 開啟桌面上的「多益隨身練」圖示 → 切到「⚙️ 設定」→ 貼上 `/exec` 網址與 `SYNC_TOKEN` → 按「儲存設定」→「測試連線」→「立即雙向同步」。
3. 之後無論直接改 Google Sheets、匯入 PDF 批次，或在網頁內按「＋ 新增 / ✏️ 編輯」，兩邊都會透過 `小寫單字||主要詞性` 與 `規則ID`（如 `G01-01`）自動對齊同步。

## 向下相容說明
- 原有 `toeic_commute_edge_tts_v4.py` 的 `?action=status` 與 `POST action=sync` 介面完全相容，不需要更換網址或重改 Python 腳本。
