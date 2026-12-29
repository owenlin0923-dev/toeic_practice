# 多益隨身練 PWA v2（edge-tts 獨立小 MP3 版）— 快速部署指南

本資料夾已升級為「方法三：edge-tts 獨立小 MP3 按需載入 ＋ 瀏覽器系統語音備援」：
- **不需要修改 Google Sheets 或 Apps Script（`PwaApi.gs` v5 完全沿用即可）**
- `generate_pwa_audio.py`：純 `edge-tts`（免 `pandas` / 免 `ffmpeg` / 免 `pydub`），直接讀取 `多益單字表_Vocabulary.csv` 與 `多益單字表_Grammar.csv` 產出獨立小 MP3 至 `audio/` 與索引 `audio/manifest.json`
- `index.html`（v2）：優先播放 `./audio/*.mp3`（有 `🎧` 圖示），支援 `0.75x～1.15x` 原音高調速、離線整批預載，新增單字尚未轉檔時自動無縫退回系統語音
- `sw.js`（v2）：`SHELL_CACHE` 與 `AUDIO_CACHE` 分離（更新介面不清掉已快取 MP3），並支援 iOS Safari 所需的 HTTP `206 Range` 回應切片

## 步驟 1：在 Windows 產生 `audio/` 音檔資料夾
1. 將 `generate_pwa_audio.py` 放到 `C:\Users\owenl\Downloads\voc\`（與 `多益單字表_Vocabulary.csv`、`多益單字表_Grammar.csv`、`_tts_cache` 同資料夾）。
2. 在 `cmd` 確認 `edge-tts` 已安裝：
   ```cmd
   python -m pip install edge-tts
   ```
3. （選用）查看可用美式語音與輸出試聽檔：
   ```cmd
   python generate_pwa_audio.py --list-voices
   python generate_pwa_audio.py --preview
   ```
4. 執行全量增量轉檔（首次約需數分鐘，之後只會重轉新增或修改過的句子；舊 `_tts_cache` 會自動秒讀）：
   ```cmd
   python generate_pwa_audio.py
   ```
   執行完會產生 `audio/`（目前約 669 支 MP3：312 單字＋312 例句＋45 文法例句，及 `audio/manifest.json`）。

## 步驟 2：更新部署到 HTTPS 網站（勿上傳 `Code.gs`、`README.md`、`generate_pwa_audio.py`）
將以下項目放在同一個上傳資料夾內部署：
- `index.html`
- `manifest.json`
- `sw.js`
- `icon-192.png`
- `icon-512.png`
- `audio/`（含全部 `*.mp3` 與 `manifest.json`）

> - **Cloudflare Pages**：Direct Upload 直接拖拉整個資料夾覆蓋部署。
> - **GitHub Pages**：因網頁介面單次上傳檔數有限，建議使用 Git 或 GitHub Desktop 推送整個 `audio/` 資料夾。

## 步驟 3：iPhone 14 Pro 與電腦驗收
1. 連網重新開啟「多益隨身練」（可把背景 App 滑掉重開一次讓新版 `sw.js` 生效）。
2. 切到「⚙️ 設定」→「🔊 語音朗讀設定」，確認顯示 **`✅ 已啟用 edge-tts MP3 音檔庫`**。
3. （推薦）連著 Wi-Fi 按 **`📥 預載全部 MP3 供離線`**，下載完成後搭車／飛航模式都能直接聽自然美式發音。
4. 單字卡與文法卡出現 **`🎧`** 代表已走 edge-tts MP3；日後在試算表新增批次時，在電腦重跑一次 `python generate_pwa_audio.py` 並推送更新的 `audio/` 即可。
