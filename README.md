# 多益隨身練 PWA v4（免密碼唯讀共享 ＋ 選填擁有者同步版）

本壓縮包已**分成兩個資料夾**，避免誤將腳本或後端檔案上傳到公開網站：

- **`web_upload/`** 👉 **只上傳這個資料夾裡面的內容** 到 GitHub Pages / Cloudflare Pages 根目錄：
  - `index.html`（v4 雙模式前端：預設**免密碼唯讀共享模式**，展開設定內的「擁有者雲端同步」後才切回雙向同步）
  - `manifest.json`、`sw.js`（v4，新增 `DATA_CACHE` 獨立快取字庫並保留既有 `AUDIO_CACHE` 音檔快取）
  - `icon-192.png`、`icon-512.png`
  - `data/library.json`（已去除所有個人「熟悉度」欄與密碼，純單字 312 筆＋文法 45 條）
  - *(請一併保留你原本上傳的 `audio/` 資料夾，放進同一個根目錄)*

- **`local_tools/`** 👉 **留在自己電腦，請勿上傳到 GitHub Pages**：
  - `generate_pwa_audio.py`（v4：產出 `audio/` 並預設**自動同步更新 `data/library.json`**；也支援 `--library-only` 只更新字庫不碰音檔、`--with-zh` 補轉中文）
  - `build_shared_library.py`（獨立純標準庫腳本，只從 CSV 輸出不含個人進度的 `data/library.json`）
  - `Code.gs`（既有 Apps Script v5 備份，含佔位密碼，若已部署過 `PwaApi.gs` 不需要更新）

## 唯讀共享模式運作方式
- **任何訪客打開網址就能直接用**：免密碼自動載入 `data/library.json` 與 `audio/manifest.json`，可直接聽 `edge-tts` MP3、使用自動連播、閃卡、文法速查與測驗。
- **各自存進度在自己手機**：紅／黃／綠熟悉度與錯題只存在訪客自己瀏覽器的 `localStorage`（`toeic_pwa_guest_status_v1`），不會發送任何請求到你的 Google 試算表，也不會影響你或其他人。
- **擁有者你自己**：若你的手機／電腦瀏覽器先前已存有 `/exec` 網址與 `SYNC_TOKEN`，更新後會自動維持「擁有者同步模式」；也可隨時到「⚙️ 設定 → 🔐 擁有者雲端同步設定」展開填入或登出切換。

## 日後有新單字／文法怎麼同步給大家？
1. 從 Google Sheets 匯出最新的 `多益單字表_Vocabulary.csv` 與 `多益單字表_Grammar.csv` 覆蓋本機轉檔資料夾。
2. 執行 `python generate_pwa_audio.py`（若有開中文連播加 `--with-zh`；若這次只想先更新文字不轉音檔，改執行 `python generate_pwa_audio.py --library-only` 或 `python build_shared_library.py`）。
3. 把更新後的 **`data/`**（與 **`audio/`**）資料夾複製進你的 GitHub Desktop 本機儲存庫資料夾，Commit 並 Push 即可（所有訪客重新開啟時會保留自己的熟悉度進度，並自動看到新單字與新文法）。
