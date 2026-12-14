# ProfitGuard 演示视频稿（≤3 分钟）

状态：中文版待用户确认（2026-12-12 拟）；确认后录英文配音 + 英文字幕版提交。
数字出处：BUILD_NOTES.md / README.md 已验证项（WIF 180 天真实数据回测：规则 +20.1% vs 死拿 -32.8%）。
安全拦截例子（流动性约三千多美元、前十持有人占 67%）来自 2026-12-12 凌晨实时验证汇报，录制前需在演示环境复现一次再用；复现不了就换当时真实拦截的币，不编数字。

## 分镜与台词

### 0:00–0:25 问题（中文确认版）
画面：看板全景，守盈线/已锁定 vs 浮盈区域。
中文：我做交易最大的问题不是买错，是浮盈拿不住。涨上去的时候没想好什么时候卖，最后又全还回去。ProfitGuard 就是替我盯住退出点的哨兵：冷静的时候先定好规则，它每 15 分钟替我执行检查。
EN: My biggest trading problem isn't buying wrong — it's that floating profit evaporates. No exit planned, so the gain round-trips to zero. ProfitGuard is the sentinel that watches the exit for me: I set the rules while calm, it checks every 15 minutes.

### 0:25–1:05 规则引擎
画面：退出规则面板，逐条高亮：翻倍卖一半、4 倍清仓、从高点回撤 20% 清仓（保利润）、跌破买入价 25% 止损（保本金）、仓位上限。
中文：规则很简单：翻倍卖一半，4 倍清仓，从最高点回撤 20% 全部退出，这是保利润；跌破买入价 25% 止损，这是保本金。还有单币和总仓位上限。全部可改，顺序固定，不临场改主意。
EN: The rules are simple: sell half at 2x, exit at 4x, exit everything on a 20% pullback from the peak — that protects profit — and stop out 25% below entry — that protects principal. Plus position caps. All configurable, fixed evaluation order — no improvising mid-trade.

### 1:05–1:45 回测（真实数据）
画面：回测器，WIF 180 天，权益曲线两条线分叉，手续费/滑点假设同屏。
中文：这不是拍脑袋。用 CoinGecko 的真实历史数据回测 WIF 180 天：按规则走是正 20.1%，死拿是负 32.8%。手续费和滑点假设就写在结果旁边，不藏。
EN: This isn't guesswork. Backtested on real CoinGecko history — WIF, 180 days: the rules return plus 20.1 percent, buy-and-hold loses 32.8 percent. Fee and slippage assumptions sit right next to the result.

### 1:45–2:20 安全检查 + 决策日志
画面：添加一个低流动性币被 BLOCK 拦截；切决策日志，拦截记录在列。
中文：加仓之前先过安全检查：流动性、持有人集中度不合格，直接拦截。所有决定——触发、退出、拦截、甚至没动作——都记进决策日志，可以导出复盘。
EN: Before any add, a safety check runs: thin liquidity or concentrated holders get blocked outright. Every decision — triggers, exits, blocks, even holds — lands in an exportable decision log.

### 2:20–2:50 数据与收尾
画面：实时价格刷新、页脚 Data by CoinGecko、手机竖排一闪。
中文：所有价格、池子、历史数据都来自 CoinGecko，钱包只读连接，默认模拟盘，不碰真钱。浮盈不用再靠意志力守，交给规则。
EN: All prices, pools and history come from CoinGecko. Wallet connect is read-only, paper trading by default — no real money at risk. Stop guarding floating profit with willpower. Give it rules.

总时长约 2:50，留 10 秒余量。

## 录制前清单
- [ ] UI 方向确认后界面切英文版再录（中文版只给用户确认稿子）
- [ ] 安全拦截例子在演示环境复现，数字与画面一致
- [ ] 演示链接部署好，视频里出现的就是公开链接那个版本
- [ ] 英文字幕与配音逐句对齐，时长 ≤3:00
