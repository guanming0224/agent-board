# 發布檔簽章：啟用步驟（CONTRACTS §21.13）

目的：GitHub 帳號或 repo 被入侵時，攻擊者可以發一個假版本、連 `SHA256SUMS` 一起換掉，hub 只驗 SHA-256 擋不住。
啟用後，hub 下載新版時還要用**釘在 hub 程式裡的公鑰**驗 `SHA256SUMS.sig`；私鑰只在你的電腦與 GitHub Actions secret，
攻擊者沒有私鑰就簽不出 hub 會收的版本。

程式已經做好，**還沒啟用**：`release-signing/public-keys.json` 的 `keys` 是空的，所以現在 hub 照舊只驗 SHA-256，
Release workflow 沒有 secret 時印警告、照常發版。

## 步驟（GM 做）

1. **產生金鑰對**（在自己的 Mac 上、repo 根目錄；私鑰路徑放 repo 外面，腳本會拒絕 repo 裡的路徑、拒絕覆蓋已存在的檔）：

   ```sh
   node scripts/release-signing-keygen.mjs --out <repo 外的私人資料夾>/agent-board-release-signing.pem
   ```

   私鑰寫到 `--out`（權限 600，不會印出來）；公鑰（一筆 `{ "id", "publicKey" }` 的 JSON）印在畫面上，先存起來，步驟 4 用
   （id 預設 `release-<今天日期>`，可用 `--id` 指定；加 `--add` 會直接寫進 `release-signing/public-keys.json`）。
   私鑰另外備份一份到安全的地方（例如密碼管理器）；弄丟就要換鑰（見下）。

2. **把私鑰加到 GitHub secret**（用網頁）：repo → Settings → Secrets and variables → Actions → New repository secret，
   名稱 `AGENT_BOARD_RELEASE_SIGNING_KEY`，值貼上 `.pem` 檔的**完整內容**（含 `-----BEGIN PRIVATE KEY-----` 那兩行）。

3. **（建議）先發一版有 `.sig`、但還沒釘公鑰的**（確認 secret 設對）：公鑰檔先不動，照平常打 tag 發版。publish 步驟會印 `已產生 SHA256SUMS.sig，但公鑰檔還是空的…這把私鑰的公鑰：<base64>`；
   核對那串和步驟 1 印出的公鑰相同，Release 頁面多一個 `SHA256SUMS.sig`。這版 hub 還不檢查。
   （想省一版也可以跳過這步直接做 4：publish 步驟在公鑰已釘時會先自己驗一次，secret 設錯就不發布。）

4. **commit 公鑰、發下一版**：把步驟 1 印出的那筆貼進 `release-signing/public-keys.json` 的 `keys`、commit、照平常發版。
   publish 步驟這時會先用公鑰檔驗剛簽好的 `.sig`，對不上或沒有 secret 就失敗、不發布。

5. **之後的版本才強制**：等各機（至少 hub 那台）升到步驟 4 那一版，hub 從此下載新版時：沒有 `SHA256SUMS.sig`、
   不是釘住的公鑰簽的、`SHA256SUMS` 被換過，一律拒絕。面板「發版」的上次檢查錯誤會顯示
   `SHA256SUMS.sig missing (release signing is required by this hub)` 或 `SHA256SUMS.sig invalid (not signed by a pinned release key)`，
   audit 有 `release.fetch_failed`。

## 換鑰

`keys` 可以放多把，hub 接受任一把簽的。換鑰：產生新的一把（`--add` 加進去，不刪舊的）→ 發一版（還是用舊私鑰簽）→
各機升上去之後，把 secret 換成新私鑰、從 `keys` 拿掉舊的那把 → 再發一版。私鑰外洩時同樣做，但外洩期間攻擊者能簽出 hub 會收的版本，
要盡快完成並檢查這段時間的 Release。

## 限制（要知道的）

- **第一個帶公鑰的 hub 怎麼被信任**：步驟 4 那一版本身只經過「gh 下載＋SHA-256」——和現在一樣的信任（GitHub 帳號沒被入侵）。
  如果剛好在那之前帳號已被入侵，攻擊者可以發一個釘了**他自己**公鑰的 hub。簽章保護的是「之後」的版本。
  想更保險：啟用前確認 GitHub 帳號的 2FA、Actions 的 secret／權限沒有異狀，並在步驟 4 那版裝好後到機器上看
  `release-signing` 的公鑰是你產生的那把（hub 是打包檔，可在發布檔裡搜尋步驟 1 的 base64 公鑰字串）。
- **簽章只保護 hub 下載新版這一段**。`install.sh`／`install.ps1` 第一次安裝、`install.sh --from` 手動安裝不驗簽章
  （仍只驗 `.sha256`）；daemon 向 hub 下載時驗的是 hub 給的 SHA-256（hub 和 daemon 之間本來就靠機器 token 與 tailnet）。
- 啟用前已經在 hub `release-cache` 裡的舊版本（沒有簽章）照樣可以當 stable／回滾目標，不會被重新檢查。
- secret 能被有 repo 寫入權限、能改 workflow 的人用到；GitHub 帳號整個被接管時，攻擊者可以改 workflow 讓它簽假版本。
  簽章擋的是「只拿到發 Release 的權限、或只換了 Release 檔案」的情況，以及讓入侵者必須改 workflow（留下 commit 紀錄）才能簽。
  要擋整個帳號被接管，私鑰就不能放在 GitHub（改成在自己的電腦上簽，流程較麻煩，目前不做）。
- 舊的 Release（沒有 `.sig`）不受影響：hub 只在下載**比 canary 新**的版本時驗。
