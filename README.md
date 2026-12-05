# Antigravity Quota Monitor Plugin (`agy-monitor-plugin`)

一個掛載於 Google Antigravity（AGY）左側欄與右側輔助面板的**零額度消耗**額度監控儀表板。

## 特色

- **監控完全不耗模型額度（0 Tokens）**：透過本地官方 CLI `agy usage --json` 讀取即時額度，並以 MCP App `visibility: ["app"]` 專用工具刷新，不觸發任何 LLM 對話。
- **即裝即用、免 `npm install`**：已將 MCP Server（`dist/server.mjs`）與前端介面（`dist/app.html`）預先打包為零依賴單檔，支援 Windows / macOS / Linux。
- **即時狀態與趨勢**：
  - 顯示各模型群組（Gemini Models、Claude and GPT models 等）的 **5 小時滾動額度** 與 **每週總額度**。
  - 前端每秒本地倒數重置時間。
  - 自動將歷史快照存於 `${PLUGIN_DATA}`，繪製 SVG 趨勢圖並計算近期消耗速率（`%/hr`）。
  - 視窗切換到背景時自動暫停輪詢，回到前台再恢復。
  - 自動跟隨 Antigravity 亮 / 暗色主題，可自訂低額度與危急警示門檻。

## 跨裝置快速安裝（免 `npm install`）

### 前置需求
- 已安裝 **Node.js**（v18+）
- 已安裝並登入 **Antigravity CLI（`agy`）**（終端機執行 `agy usage` 有輸出即可）

### Windows (PowerShell)
```powershell
git clone https://github.com/tony50228/agy-monitor-plugin.git "$env:USERPROFILE\.gemini\config\plugins\quota-monitor"
```

### macOS / Linux
```bash
git clone https://github.com/tony50228/agy-monitor-plugin.git ~/.gemini/config/plugins/quota-monitor
```

安裝完成後，Antigravity 會自動偵測並載入 Plugin，不需重啟即可在左側欄 Plugins 下方看到 **「額度監控」**（或在右側輔助面板 `+` 選單開啟）。

## 更新方式

```bash
# Windows (PowerShell)
git -C "$env:USERPROFILE\.gemini\config\plugins\quota-monitor" pull

# macOS / Linux
git -C ~/.gemini/config/plugins/quota-monitor pull
```

## 本地開發與重新打包

如果你修改了 `src/server.mjs` 或 `ui/*`，只需重新安裝開發依賴並打包：

```bash
npm install
npm run build
```

這會重新生成 `dist/server.mjs` 與 `dist/app.html`，推送後其他裝置 `git pull` 即可生效。
