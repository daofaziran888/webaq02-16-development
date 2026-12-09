// @ts-nocheck
/**
 * 连续地物整段分派 — 领域规则测试
 * 覆盖：1600 笔压测数据、跨两幅图分派、共用交界点、回执协调、
 * 撤回挂起、独立第一段、整组留待、落笔门禁、确认留痕与回查。
 */
import { describe, it, expect, beforeEach } from 'vitest'

import { saveRows, listRows } from '../data/local-store'
import {
  buildSheetItems,
  buildStressDetails,
  canDrawSketch,
  confirmSketch,
  confirmationsForDetail,
  confirmationsForSheet,
  createAssignment,
  evaluateReceipts,
  extractSheetCodes,
  getAssignment,
  isDetailAdopted,
  listAssignments,
  loadStressDataset,
  pointCode,
  resetAssignmentStore,
  setHoldWhole,
  setReceipt,
  STRESS_BOUNDARY_INDEX,
  STRESS_FEATURE,
  STRESS_SHEET_NORTH,
  STRESS_SHEET_SOUTH,
  STRESS_TOTAL,
  traceDetail,
  unadoptedDetails,
} from '../domain/assignment'

beforeEach(() => {
  resetAssignmentStore()
  loadStressDataset()
})

describe('压测数据集：1600 笔跨图幅石墙', () => {
  it('构造 1600 个碎部点，编号连续且末尾点仍在集合内', () => {
    const rows = buildStressDetails()
    expect(rows).toHaveLength(STRESS_TOTAL)
    expect(Number(rows[0].id)).toBe(1)
    expect(Number(rows[STRESS_TOTAL - 1].id)).toBe(STRESS_TOTAL)
    expect(rows.every((row) => row['地物名称'] === STRESS_FEATURE)).toBe(true)
  })

  it('第 900 点是两幅图共用交界点，两侧各自专属点正确归属', () => {
    const rows = buildStressDetails()
    const boundary = rows[STRESS_BOUNDARY_INDEX - 1]
    expect(extractSheetCodes(String(boundary['连接关系']))).toEqual([
      STRESS_SHEET_NORTH,
      STRESS_SHEET_SOUTH,
    ])
    const northOnly = rows[0]
    expect(extractSheetCodes(String(northOnly['连接关系']))).toEqual([STRESS_SHEET_NORTH])
    const southOnly = rows[STRESS_TOTAL - 1]
    expect(extractSheetCodes(String(southOnly['连接关系']))).toEqual([STRESS_SHEET_SOUTH])
  })

  it('loadStressDataset 落盘 1600 笔碎部与 2 幅草图并清空分派', () => {
    const result = loadStressDataset()
    expect(result).toEqual({ details: STRESS_TOTAL, sketches: 2 })
    expect(listRows('detail')).toHaveLength(STRESS_TOTAL)
    expect(listRows('sketch')).toHaveLength(2)
    expect(listAssignments()).toHaveLength(0)
  })
})

describe('buildSheetItems：整段点按图幅拆分', () => {
  it('两幅各自能查到归本图处理的点与共用交界点', () => {
    const rows = listRows('detail')
    const ids = rows.map((row) => Number(row.id))
    const items = buildSheetItems(ids, rows)
    expect(items).toHaveLength(2)
    const north = items.find((item) => item.sheetCode === STRESS_SHEET_NORTH)
    const south = items.find((item) => item.sheetCode === STRESS_SHEET_SOUTH)
    expect(north.ownDetailIds).toHaveLength(STRESS_BOUNDARY_INDEX - 1)
    expect(north.boundaryDetailIds).toEqual([STRESS_BOUNDARY_INDEX])
    expect(south.ownDetailIds).toHaveLength(STRESS_TOTAL - STRESS_BOUNDARY_INDEX)
    expect(south.boundaryDetailIds).toEqual([STRESS_BOUNDARY_INDEX])
    // 交界点两幅都查得到
    expect([...north.ownDetailIds, ...north.boundaryDetailIds]).toContain(STRESS_BOUNDARY_INDEX)
    expect([...south.ownDetailIds, ...south.boundaryDetailIds]).toContain(STRESS_BOUNDARY_INDEX)
  })

  it('整段末尾点参与分派拆分', () => {
    const rows = listRows('detail')
    const items = buildSheetItems([STRESS_TOTAL], rows)
    const south = items.find((item) => item.sheetCode === STRESS_SHEET_SOUTH)
    expect(south.ownDetailIds).toEqual([STRESS_TOTAL])
    expect(pointCode(STRESS_TOTAL)).toBe(`D${String(STRESS_TOTAL).padStart(4, '0')}`)
  })
})

describe('evaluateReceipts：一次分派协调两个图幅出图', () => {
  it('初始待回执，单边回执不能当成整条确认', () => {
    const items = buildSheetItems(
      listRows('detail').map((row) => Number(row.id)),
      listRows('detail'),
    )
    expect(evaluateReceipts(items).status).toBe('待回执')
    items[0].receipt = '已核对'
    const oneSide = evaluateReceipts(items)
    expect(oneSide.status).toBe('可独立绘制第一段')
    expect(oneSide.blocked).toBe(false)
  })

  it('北坡已核对、下坡撤回原稿 → 北坡第一段仍可绘制，跨界段挂起', () => {
    const items = buildSheetItems(
      listRows('detail').map((row) => Number(row.id)),
      listRows('detail'),
    )
    items[0].receipt = '已核对'
    items[1].receipt = '已撤回'
    const decision = evaluateReceipts(items)
    expect(decision.blocked).toBe(false)
    expect(decision.status).toBe('可独立绘制第一段')
    expect(decision.message).toContain('撤回原稿')
  })

  it('没有任何图幅核对、又有撤回 → 整段挂起等回执', () => {
    const items = buildSheetItems(
      listRows('detail').map((row) => Number(row.id)),
      listRows('detail'),
    )
    items[0].receipt = '已撤回'
    items[1].receipt = '待回执'
    const decision = evaluateReceipts(items)
    expect(decision.blocked).toBe(true)
    expect(decision.message).toContain('撤回原稿')
  })

  it('两幅都核对 → 整段可绘制', () => {
    const items = buildSheetItems(
      listRows('detail').map((row) => Number(row.id)),
      listRows('detail'),
    )
    items.forEach((item) => (item.receipt = '已核对'))
    expect(evaluateReceipts(items).status).toBe('整段可绘制')
  })
})

describe('createAssignment + 回执 + 落笔门禁全链路', () => {
  function createFullWall() {
    const ids = listRows('detail').map((row) => Number(row.id))
    const result = createAssignment({
      featureName: STRESS_FEATURE,
      evidenceId: 'EVI-2026-WALL-01',
      detailIds: ids,
    })
    expect(result.ok).toBe(true)
    return result.assignment
  }

  it('建立分派：覆盖 1600 点、2 幅图，交界点共享', () => {
    const assignment = createFullWall()
    expect(assignment.detailIds).toHaveLength(STRESS_TOTAL)
    expect(assignment.sheets).toHaveLength(2)
    expect(assignment.status).toBe('待回执')
    expect(assignment.evidenceId).toBe('EVI-2026-WALL-01')
  })

  it('下坡撤回原稿：北坡仍可绘制独立第一段，下坡不能落笔，交界点继续等', () => {
    const assignment = createFullWall()
    setReceipt(assignment.id, STRESS_SHEET_NORTH, '已核对')
    setReceipt(assignment.id, STRESS_SHEET_SOUTH, '已撤回', '下坡原稿撤回')
    expect(getAssignment(assignment.id).status).toBe('可独立绘制第一段')
    const north = canDrawSketch(STRESS_SHEET_NORTH)
    expect(north.ok).toBe(true)
    // 第一段只含北坡专属点，不含共用交界点
    expect(north.detailIds).not.toContain(STRESS_BOUNDARY_INDEX)
    expect(north.detailIds).toHaveLength(STRESS_BOUNDARY_INDEX - 1)
    // 下坡刚撤回原稿，不能落笔
    expect(canDrawSketch(STRESS_SHEET_SOUTH).ok).toBe(false)
    expect(canDrawSketch(STRESS_SHEET_SOUTH).reason).toContain('撤回')
  })

  it('北坡核对完整且能单独绘制第一段，跨界剩余段仍须等下坡', () => {
    const assignment = createFullWall()
    setReceipt(assignment.id, STRESS_SHEET_NORTH, '已核对')
    const refreshed = getAssignment(assignment.id)
    expect(refreshed.status).toBe('可独立绘制第一段')
    const north = canDrawSketch(STRESS_SHEET_NORTH)
    expect(north.ok).toBe(true)
    // 独立第一段为 899 个专属点，交界点 D0900 随跨界剩余段等待
    expect(north.detailIds).not.toContain(STRESS_BOUNDARY_INDEX)
    expect(north.detailIds).toHaveLength(STRESS_BOUNDARY_INDEX - 1)
    // 下坡还没回执，不能落笔
    expect(canDrawSketch(STRESS_SHEET_SOUTH).ok).toBe(false)
  })

  it('整组留待复核时两幅都暂停落笔，释放后按回执继续', () => {
    const assignment = createFullWall()
    setReceipt(assignment.id, STRESS_SHEET_NORTH, '已核对')
    setHoldWhole(assignment.id, true)
    expect(getAssignment(assignment.id).status).toBe('整段留待复核')
    expect(canDrawSketch(STRESS_SHEET_NORTH).ok).toBe(false)
    setHoldWhole(assignment.id, false)
    expect(canDrawSketch(STRESS_SHEET_NORTH).ok).toBe(true)
  })

  it('下坡补回执后整段可绘制，两幅都能确认落笔', () => {
    const assignment = createFullWall()
    setReceipt(assignment.id, STRESS_SHEET_NORTH, '已核对')
    setReceipt(assignment.id, STRESS_SHEET_SOUTH, '已核对')
    expect(getAssignment(assignment.id).status).toBe('整段可绘制')
    const north = confirmSketch(STRESS_SHEET_NORTH, 1)
    const south = confirmSketch(STRESS_SHEET_SOUTH, 2)
    expect(north.ok).toBe(true)
    expect(south.ok).toBe(true)
    expect(confirmationsForSheet(STRESS_SHEET_NORTH)).toHaveLength(1)
    expect(confirmationsForSheet(STRESS_SHEET_SOUTH)).toHaveLength(1)
  })

  it('只有北坡回执时下坡落笔被拒，不能把单边回执当成整条确认', () => {
    const assignment = createFullWall()
    setReceipt(assignment.id, STRESS_SHEET_NORTH, '已核对')
    const rejected = confirmSketch(STRESS_SHEET_SOUTH, 2)
    expect(rejected.ok).toBe(false)
    expect(confirmationsForSheet(STRESS_SHEET_SOUTH)).toHaveLength(0)
  })

  it('分阶段落笔：先画北坡第一段，下坡回执后北坡仅补交界点、下坡画完整剩余段', () => {
    const assignment = createFullWall()
    setReceipt(assignment.id, STRESS_SHEET_NORTH, '已核对')
    // 第一步：北坡独立第一段，不含交界点
    const first = confirmSketch(STRESS_SHEET_NORTH, 1)
    expect(first.ok).toBe(true)
    expect(first.confirmation.detailIds).toHaveLength(STRESS_BOUNDARY_INDEX - 1)
    expect(first.confirmation.detailIds).not.toContain(STRESS_BOUNDARY_INDEX)
    // 第二步：下坡补回执，整段可绘制
    setReceipt(assignment.id, STRESS_SHEET_SOUTH, '已核对')
    expect(getAssignment(assignment.id).status).toBe('整段可绘制')
    const northAgain = canDrawSketch(STRESS_SHEET_NORTH)
    expect(northAgain.ok).toBe(true)
    // 北坡只剩共用交界点待落笔，专属点不再重复
    expect(northAgain.detailIds).toEqual([STRESS_BOUNDARY_INDEX])
    const northSecond = confirmSketch(STRESS_SHEET_NORTH, 1)
    expect(northSecond.ok).toBe(true)
    expect(northSecond.confirmation.detailIds).toEqual([STRESS_BOUNDARY_INDEX])
    // 北坡第三次无新增可落笔
    expect(canDrawSketch(STRESS_SHEET_NORTH).ok).toBe(false)
    // 下坡画自己的完整剩余段（专属 700 + 交界 1 中，交界已由北坡采用，仅 700 专属点）
    const south = confirmSketch(STRESS_SHEET_SOUTH, 2)
    expect(south.ok).toBe(true)
    expect(south.confirmation.detailIds).toHaveLength(STRESS_TOTAL - STRESS_BOUNDARY_INDEX)
    expect(south.confirmation.detailIds).not.toContain(STRESS_BOUNDARY_INDEX)
    // 留痕：北坡两笔、下坡一笔，全程可回查
    expect(confirmationsForSheet(STRESS_SHEET_NORTH)).toHaveLength(2)
    expect(confirmationsForSheet(STRESS_SHEET_SOUTH)).toHaveLength(1)
  })
})

describe('确认留痕、回查与后续分派', () => {
  it('已用于图幅确认的点可回查，且不能重复分派', () => {
    const ids = listRows('detail').map((row) => Number(row.id))
    const created = createAssignment({
      featureName: STRESS_FEATURE,
      evidenceId: 'EVI-1',
      detailIds: ids,
    })
    setReceipt(created.assignment.id, STRESS_SHEET_NORTH, '已核对')
    setReceipt(created.assignment.id, STRESS_SHEET_SOUTH, '已核对')
    confirmSketch(STRESS_SHEET_NORTH, 1)
    expect(isDetailAdopted(1)).toBe(true)
    expect(isDetailAdopted(STRESS_TOTAL)).toBe(false)
    const traced = traceDetail(1)
    expect(traced.assignments).toHaveLength(1)
    expect(traced.confirmations).toHaveLength(1)
    expect(confirmationsForDetail(1)[0].detailIds).toContain(1)
    // 已采用点再次分派被拦截
    const again = createAssignment({
      featureName: STRESS_FEATURE,
      evidenceId: 'EVI-2',
      detailIds: [1, 2],
    })
    expect(again.ok).toBe(false)
    expect(again.message).toContain('已用于图幅确认')
  })

  it('尚未采用的点重核实际图幅后可继续分派', () => {
    const first = createAssignment({
      featureName: STRESS_FEATURE,
      evidenceId: 'EVI-1',
      detailIds: [1, STRESS_BOUNDARY_INDEX],
    })
    expect(first.ok).toBe(true)
    setReceipt(first.assignment.id, STRESS_SHEET_NORTH, '已核对')
    setReceipt(first.assignment.id, STRESS_SHEET_SOUTH, '已核对')
    confirmSketch(STRESS_SHEET_NORTH, 1)
    const remaining = unadoptedDetails().map((row) => Number(row.id))
    expect(remaining).not.toContain(1)
    expect(remaining).toContain(STRESS_TOTAL)
    const second = createAssignment({
      featureName: STRESS_FEATURE,
      evidenceId: 'EVI-2',
      detailIds: [STRESS_BOUNDARY_INDEX + 1, STRESS_TOTAL],
    })
    expect(second.ok).toBe(true)
    expect(second.assignment.detailIds).toContain(STRESS_TOTAL)
  })

  it('重开整段办理：同一证据可核对各图点与未处理原因', () => {
    const created = createAssignment({
      featureName: STRESS_FEATURE,
      evidenceId: 'EVI-TRACE',
      detailIds: listRows('detail').map((row) => Number(row.id)),
    })
    setReceipt(created.assignment.id, STRESS_SHEET_NORTH, '已核对')
    setReceipt(created.assignment.id, STRESS_SHEET_SOUTH, '已撤回', '下坡原稿撤回待重提')
    const traced = traceDetail(STRESS_BOUNDARY_INDEX)
    expect(traced.assignments).toHaveLength(1)
    const assignment = traced.assignments[0]
    expect(assignment.evidenceId).toBe('EVI-TRACE')
    const south = assignment.sheets.find((item) => item.sheetCode === STRESS_SHEET_SOUTH)
    expect(south.receipt).toBe('已撤回')
    expect(south.reason).toContain('撤回')
    const north = assignment.sheets.find((item) => item.sheetCode === STRESS_SHEET_NORTH)
    expect(north.receipt).toBe('已核对')
  })

  it('没有图幅编号的点无法分派', () => {
    saveRows('detail', [
      {
        id: 9999,
        status: '已确认',
        pending: false,
        abnormal: false,
        点号: 'DX1',
        地物名称: '无图幅地物',
        连接关系: '未标注图幅',
      },
    ])
    const result = createAssignment({
      featureName: '无图幅地物',
      evidenceId: 'EVI-X',
      detailIds: [9999],
    })
    expect(result.ok).toBe(false)
    expect(result.message).toContain('图幅编号')
  })
})
