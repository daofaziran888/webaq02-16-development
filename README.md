# 测绘外业记录

登记测区控制点与观测手簿，管理仪器台账与坐标转换，生成测绘成果报告。

界面使用 Vue 3 + Vite + TypeScript。业务数据由
`frontend/src/data/` 下的本地数据层提供：首次打开用示例数据播种，之后的登记、筛选与状态流转
结果都持久化在浏览器 `localStorage` 里，刷新或重开浏览器都还在。dev server 已关掉自动打开页面，
启动后按终端打印的地址手工打开。

## 目录结构

```text
.
├── frontend/                 Vue 3 + Vite + TypeScript 前端（唯一运行单元）
│   ├── src/views/WorkbenchView.vue|tsx  全部模块共享工作台
│   ├── src/domain/           每个模块独立数据计算与状态逻辑
│   ├── src/api/local-service.ts   本地数据服务：列表、筛选、动作流转、导出
│   ├── src/data/             模块元数据 / 示例数据 / localStorage 持久化
│   └── vite.config.ts        dev server 配置（open: false，无 /api 代理）
├── .gitignore
└── docker-compose.yml
```

## 启动

```bash
cd frontend
npm ci
npm run dev
```

前端默认监听 `http://127.0.0.1:5173/`，dev server 不会自动打开浏览器，需要自己访问。

生产构建：

```bash
cd frontend
npm run build
```

## 业务模块

| 模块 | 目录 | 业务对象 | 主要字段 |
| --- | --- | --- | --- |
| 测区登记 | `zone` | 测区登记 | 测区名称、坐标范围、作业日期 |
| 控制点记 | `control` | 控制点记 | 点号、X坐标、Y坐标 |
| 水准观测 | `leveling` | 水准观测 | 起点号、终点号、高差值 |
| 导线记录 | `traverse` | 导线记录 | 测站编号、前视点、水平角 |
| 碎部点记 | `detail` | 碎部点记 | 点号、地物名称、连接关系 |
| 外业草图 | `sketch` | 外业草图 | 图幅编号、草图名称、绘制人员 |
| 卫星定位 | `gnss` | 卫星定位 | 点号、卫星数量、定位精度 |
| 实地拍照 | `photo` | 实地拍照 | 照片编号、拍摄对象、拍摄方位 |
| 仪器台账 | `instrument` | 仪器台账 | 仪器编号、检定日期、精度等级 |
| 标石记录 | `monument` | 标石记录 | 点号、标石类型、埋设日期 |
| 坐标转换 | `transform` | 坐标转换 | 源坐标系、目标系、转换参数 |
| 界址记录 | `boundary` | 界址记录 | 界址点号、相邻宗地、边长距离 |
| 内业审查 | `review` | 内业审查 | 图幅编号、审查结论、审查人员 |
| 测绘报告 | `report` | 测绘报告 | 项目名称、完成日期、提交单位 |
| 成果归档 | `archive` | 成果归档 | 档案编号、归档日期、保管期限 |
| 平差计算 | `calc` | 平差计算 | 项目编号、平差方法、闭合精度 |
| 元数据录 | `metadata` | 元数据录 | 项目编号、采用基准、比例尺 |
| 外业交接 | `handover` | 外业交接 | 交出人员、接手人员、交接区域 |

## 约定

- 所有模块共享 `frontend/src/views/WorkbenchView.vue|tsx`，读写统一走
  `frontend/src/api/local-service.ts`。
- 字段、状态、动作与流转目标集中在 `frontend/src/data/modules.ts`；示例数据在
  `frontend/src/data/seed.ts`。
- 状态流转由 `local-service.ts` 统一落盘，模块级字段校验和动作规则在
  `frontend/src/domain/<模块>.ts`，共享页面不写业务判断。
- 想回到初始数据：清掉浏览器里 `survey-field-desk:entries` 这一项，或调用 `resetModule(模块)`。

## 连续地物整段分派（碎部点记 → 外业草图）

旧流程只能逐条登记碎部点；`src/domain/assignment.ts` 新增「一次给一段连续地物分派图幅」的能力，
分派单独立持久化在 `survey-field-desk:assignments`：

- **窗口化列表**：1600 笔碎部记录只渲染当前页（每页 60 行），首屏数据行节点不超过 80 个；
  末页「末页」按钮直达，整段末尾点仍可选中并参与分派。
- **按图幅拆分**：按「连接关系」里的图幅编号把作业点拆给各图幅，单图命中的点归本图专属，
  同时命中多幅图的点登记为共用交界点，两幅都能回查到。
- **回执协调**：同一分派协调多幅图出图。任一图幅撤回原稿不阻塞已核对图幅绘制独立第一段，
  但跨界剩余段（含交界点）必须等其重新回执；只有一幅回执不能当成整条地物已确认；
  也可把两幅整组留待复核，释放后按实际回执继续。
- **落笔门禁**：外业草图页的「发起图幅确认」依据本次实际分派决定能否落笔，并对已采用点去重，
  支持「先画独立第一段 → 相邻图幅回执后补齐交界/剩余段」的分阶段出图。
- **留痕与回查**：每次图幅确认都留痕，已采用点全程可回查且不能重复分派；
  尚未采用的点重核实际图幅后可继续分派，重开整段办理时凭同一证据编号核对各图点与未处理原因。
- **压测场景**：碎部点记页「载入 1600 笔石墙压测数据」生成跨北坡（`SKET-BP01`）与
  下坡（`SKET-XP01`）两幅图、共 1600 点（D0900 为共用交界点）的石墙。

### 验收

```bash
cd frontend
npm test          # 单元测试：领域规则 + 既有 10 组跨模块数据流
npm run build     # 类型检查 + 生产构建
npm run acceptance # 构建并用 Chromium（CDP，无第三方依赖）跑端到端验收
```

`e2e/chromium-acceptance.mjs` 用 Node 内置 WebSocket/fetch 直连 Chrome DevTools Protocol，
断言首屏节点数 ≤ 80、末点可选、两图幅回执协调、分阶段落笔与回查持久化等 27 项。
可用 `CHROMIUM_BIN` / `PREVIEW_URL` 覆盖浏览器路径与站点地址。
