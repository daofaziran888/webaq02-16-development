/**
 * 整段连续地物 → 图幅分派
 *
 * 旧流程只能逐条登记碎部点，本模块新增「一次给一段连续地物分派图幅」的能力：
 * - 一段连续地物的作业点按「连接关系」里的图幅编号拆分给各图幅；
 * - 同时落在两幅图上的点登记为共用交界点，两幅都能回查到；
 * - 同一次分派协调多个图幅的回执与出图：任一图幅撤回原稿则跨界段挂起，
 *   只有一幅回执时仅允许绘制可独立成段的第一段，不能把单边回执当成整条地物已确认；
 * - 图幅确认（落笔）必须依据本次实际分派的回执状态，已用于确认的碎部点全程可回查。
 *
 * 数据独立持久化在 localStorage（survey-field-desk:assignments），
 * 与碎部点记 / 外业草图的条目存储分开，Node 环境下退化为内存存储。
 */
import { listRows, saveRows } from '@/data/local-store'
import type { ActionResult, EntryRow } from '@/data/types'

/* ------------------------------------------------------------------ */
/* 类型定义                                                           */
/* ------------------------------------------------------------------ */

export type AssignmentStatus =
  | '待回执'
  | '整段留待复核'
  | '可独立绘制第一段'
  | '整段可绘制'

export type ReceiptState = '待回执' | '已核对' | '已撤回'

/** 一次分派里某个图幅分到的作业内容 */
export interface SheetAssignmentItem {
  sheetCode: string
  /** 归本图处理的专属点 */
  ownDetailIds: number[]
  /** 与相邻图幅共用的交界点 */
  boundaryDetailIds: number[]
  receipt: ReceiptState
  /** 未处理 / 撤回等原因，重开整段办理时据此向草图说明 */
  reason: string
  /** 已据此发起图幅确认（落笔）的时间，未确认为空 */
  confirmedAt: string
}

/** 整段地物分派单 */
export interface Assignment {
  id: string
  featureName: string
  createdAt: string
  /** 同一份有效证据编号，重开整段办理时草图据此核对各自的点 */
  evidenceId: string
  /** 本次分派覆盖的碎部点（按连续顺序） */
  detailIds: number[]
  sheets: SheetAssignmentItem[]
  status: AssignmentStatus
  /** 整组留待复核开关：打开后两幅都不能落笔，可再释放继续办理 */
  holdWhole: boolean
}

/** 图幅确认留痕：哪些碎部点已经被用于落笔，必须可回查 */
export interface ConfirmationRecord {
  id: string
  assignmentId: string
  sheetCode: string
  sketchId: number
  detailIds: number[]
  confirmedAt: string
}

interface AssignmentStore {
  seq: number
  assignments: Assignment[]
  confirmations: ConfirmationRecord[]
}

/* ------------------------------------------------------------------ */
/* 压测场景常量：一段跨两幅图的石墙，共 1600 个碎部点                 */
/* ------------------------------------------------------------------ */

export const STRESS_TOTAL = 1600
/** 第 900 点是北坡 / 下坡共用交界点 */
export const STRESS_BOUNDARY_INDEX = 900
export const STRESS_SHEET_NORTH = 'SKET-BP01'
export const STRESS_SHEET_SOUTH = 'SKET-XP01'
export const STRESS_FEATURE = '北坡石墙'
/** 列表窗口化后每页最多渲染的数据行节点数（要求首屏 ≤ 80） */
export const PAGE_SIZE = 60

const ASSIGNMENT_STORAGE_KEY = 'survey-field-desk:assignments'
const SHEET_CODE_PATTERN = /SKET-[A-Z0-9]+/g

/* ------------------------------------------------------------------ */
/* 纯函数：图幅编号解析与分派内容构建                                */
/* ------------------------------------------------------------------ */

/** 从「连接关系」文本里解析图幅编号，去重并保持出现顺序 */
export function extractSheetCodes(link: string): string[] {
  const codes = link.match(SHEET_CODE_PATTERN) ?? []
  return [...new Set(codes)]
}

/**
 * 把选中的连续作业点按图幅拆成分派项。
 * 只命中一幅图的点归该图专属；同时命中多幅图的点在每幅里都记为共用交界点。
 */
export function buildSheetItems(
  detailIds: number[],
  detailRows: EntryRow[],
): SheetAssignmentItem[] {
  const index = new Map<string, SheetAssignmentItem>()
  for (const detailId of detailIds) {
    const row = detailRows.find((item) => Number(item.id) === detailId)
    if (!row) continue
    const codes = extractSheetCodes(String(row['连接关系'] ?? ''))
    for (const code of codes) {
      let item = index.get(code)
      if (!item) {
        item = {
          sheetCode: code,
          ownDetailIds: [],
          boundaryDetailIds: [],
          receipt: '待回执',
          reason: '',
          confirmedAt: '',
        }
        index.set(code, item)
      }
      if (codes.length > 1) {
        item.boundaryDetailIds.push(detailId)
      } else {
        item.ownDetailIds.push(detailId)
      }
    }
  }
  return [...index.values()]
}

export function itemAllDetailIds(item: SheetAssignmentItem): number[] {
  return [...item.ownDetailIds, ...item.boundaryDetailIds]
}

/** 按碎部点 ID 回查点号，便于界面展示交界点 */
export function pointCode(detailId: number, rows: EntryRow[] = listRows('detail')): string {
  const row = rows.find((item) => Number(item.id) === Number(detailId))
  return row ? String(row['点号']) : `#${detailId}`
}

/* ------------------------------------------------------------------ */
/* 纯函数：回执协调 —— 决定两个图幅能不能出图                        */
/* ------------------------------------------------------------------ */

export interface ReceiptDecision {
  status: AssignmentStatus
  blocked: boolean
  message: string
}

/**
 * 依据同一次分派里各图幅的实际回执给出协调结论：
 * - 全部已核对 → 整段可绘制（含共用交界点）；
 * - 已有图幅核对完整且持有专属点 → 可先独立绘制其第一段；
 *   相邻图幅若已撤回原稿或尚未回执，跨界剩余段（含交界点）继续等，
 *   撤回本身不阻止已核对图幅绘制自己的独立第一段；
 * - 没有任何已核对图幅 → 继续等回执，单边回执不代表整条地物确认。
 */
export function evaluateReceipts(items: SheetAssignmentItem[]): ReceiptDecision {
  const withdrawn = items.filter((item) => item.receipt === '已撤回')
  const confirmed = items.filter((item) => item.receipt === '已核对')
  const drawableFirst = confirmed.filter((item) => item.ownDetailIds.length > 0)

  if (confirmed.length === items.length && items.length > 0) {
    return { status: '整段可绘制', blocked: false, message: '各图幅均已核对，整段地物可绘制' }
  }
  if (drawableFirst.length > 0) {
    const wait =
      withdrawn.length > 0
        ? `图幅 ${withdrawn.map((item) => item.sheetCode).join('、')} 已撤回原稿`
        : '相邻图幅尚未回执核对'
    return {
      status: '可独立绘制第一段',
      blocked: false,
      message: `可先绘制 ${drawableFirst
        .map((item) => item.sheetCode)
        .join('、')} 的独立第一段；${wait}，跨界剩余段（含共用交界点）须等其回执核对后办理`,
    }
  }
  if (withdrawn.length > 0) {
    return {
      status: '待回执',
      blocked: true,
      message: `图幅 ${withdrawn.map((item) => item.sheetCode).join('、')} 已撤回原稿，跨界段须等其重新提交回执后办理`,
    }
  }
  return {
    status: '待回执',
    blocked: true,
    message: '尚有图幅未回执核对，不能把单边回执当成整条地物已确认',
  }
}

export interface DrawDecision {
  ok: boolean
  reason: string
  assignmentId: string
  detailIds: number[]
}

function isDetailAdoptedInStore(detailId: number, store: AssignmentStore): boolean {
  const id = Number(detailId)
  return store.confirmations.some((record) => record.detailIds.includes(id))
}

/**
 * 下一个草图确认（落笔）依据本次实际分派决定能否落笔。
 * 只认最新一张覆盖该图幅的有效分派单；已确认采用的点不会再次进入本次落笔清单。
 */
export function canDrawSketch(sheetCode: string, store?: AssignmentStore): DrawDecision {
  const state = store ?? readStore()
  const assignment = latestAssignmentForSheet(sheetCode, state)
  if (!assignment) {
    return { ok: false, reason: `图幅 ${sheetCode} 还没有参与任何整段分派`, assignmentId: '', detailIds: [] }
  }
  const item = assignment.sheets.find((entry) => entry.sheetCode === sheetCode)
  if (!item) {
    return { ok: false, reason: `分派 ${assignment.id} 不包含图幅 ${sheetCode}`, assignmentId: assignment.id, detailIds: [] }
  }
  if (assignment.holdWhole) {
    return {
      ok: false,
      reason: `分派 ${assignment.id} 已整组留待复核，两幅均暂停落笔，释放后才能继续办理`,
      assignmentId: assignment.id,
      detailIds: [],
    }
  }
  if (item.receipt === '已撤回') {
    return {
      ok: false,
      reason: `${sheetCode} 原稿刚撤回，须重新提交并回执核对后才能确认`,
      assignmentId: assignment.id,
      detailIds: [],
    }
  }
  if (item.receipt !== '已核对') {
    return {
      ok: false,
      reason: `${sheetCode} 尚未回执核对，不能把只有一边的回执当成整条地物都已确认`,
      assignmentId: assignment.id,
      detailIds: [],
    }
  }
  if (assignment.status === '整段可绘制') {
    const pending = itemAllDetailIds(item).filter((id) => !isDetailAdoptedInStore(id, state))
    if (pending.length === 0) {
      return { ok: false, reason: `${sheetCode} 本次分派的点已全部确认落笔，无新增可落笔画笔`, assignmentId: assignment.id, detailIds: [] }
    }
    return {
      ok: true,
      reason: `各图幅均已核对，整段可落笔（含共用交界点）；本次新增 ${pending.length} 点，其余已在前序确认中采用`,
      assignmentId: assignment.id,
      detailIds: pending,
    }
  }
  if (assignment.status === '可独立绘制第一段' && item.ownDetailIds.length > 0) {
    const pending = item.ownDetailIds.filter((id) => !isDetailAdoptedInStore(id, state))
    if (pending.length === 0) {
      return { ok: false, reason: `${sheetCode} 独立第一段已确认落笔，跨界剩余段须等相邻图幅回执`, assignmentId: assignment.id, detailIds: [] }
    }
    return {
      ok: true,
      reason: `可独立绘制 ${sheetCode} 第一段（本次专属点 ${pending.length} 个）；共用交界点与跨界剩余段须等相邻图幅回执核对`,
      assignmentId: assignment.id,
      detailIds: pending,
    }
  }
  return {
    ok: false,
    reason: '相邻图幅回执未齐，跨界段不能落笔，不能把只有一边的回执当成整条地物已确认',
    assignmentId: assignment.id,
    detailIds: [],
  }
}

/* ------------------------------------------------------------------ */
/* 持久化                                                             */
/* ------------------------------------------------------------------ */

let memoryStore: AssignmentStore | null = null

function emptyStore(): AssignmentStore {
  return { seq: 0, assignments: [], confirmations: [] }
}

export function readStore(): AssignmentStore {
  if (typeof window === 'undefined' || !window.localStorage) {
    if (!memoryStore) memoryStore = emptyStore()
    return memoryStore
  }
  const raw = window.localStorage.getItem(ASSIGNMENT_STORAGE_KEY)
  if (!raw) return emptyStore()
  try {
    const parsed = JSON.parse(raw) as AssignmentStore
    return {
      seq: Number(parsed.seq) || 0,
      assignments: Array.isArray(parsed.assignments) ? parsed.assignments : [],
      confirmations: Array.isArray(parsed.confirmations) ? parsed.confirmations : [],
    }
  } catch {
    return emptyStore()
  }
}

function writeStore(store: AssignmentStore): void {
  memoryStore = store
  if (typeof window !== 'undefined' && window.localStorage) {
    window.localStorage.setItem(ASSIGNMENT_STORAGE_KEY, JSON.stringify(store))
  }
}

export function resetAssignmentStore(): AssignmentStore {
  const fresh = emptyStore()
  writeStore(fresh)
  return fresh
}

export function listAssignments(): Assignment[] {
  return readStore().assignments
}

export function getAssignment(id: string): Assignment | undefined {
  return readStore().assignments.find((item) => item.id === id)
}

function latestAssignmentForSheet(sheetCode: string, store: AssignmentStore): Assignment | undefined {
  for (let i = store.assignments.length - 1; i >= 0; i -= 1) {
    const assignment = store.assignments[i]
    if (assignment.sheets.some((item) => item.sheetCode === sheetCode)) return assignment
  }
  return undefined
}

/* ------------------------------------------------------------------ */
/* 动作：创建分派、登记回执、整组留待 / 释放、图幅确认               */
/* ------------------------------------------------------------------ */

export interface CreateAssignmentInput {
  featureName: string
  evidenceId: string
  detailIds: number[]
}

/** 从一段连续地物选择作业点，交给外业草图接收 */
export function createAssignment(input: CreateAssignmentInput): ActionResult & { assignment?: Assignment } {
  const evidenceId = input.evidenceId.trim()
  if (!evidenceId) {
    return { ok: false, message: '请填写本次整段办理依据的有效证据编号' }
  }
  const detailIds = [...new Set(input.detailIds.map(Number))].sort((a, b) => a - b)
  if (detailIds.length === 0) {
    return { ok: false, message: '请先从连续地物中选择至少一个作业点' }
  }
  const detailRows = listRows('detail')
  const selectedRows = detailRows.filter((row) => detailIds.includes(Number(row.id)))
  if (selectedRows.length !== detailIds.length) {
    return { ok: false, message: '部分所选碎部点不存在，请刷新后重选' }
  }
  const missingSheet = selectedRows.filter(
    (row) => extractSheetCodes(String(row['连接关系'] ?? '')).length === 0,
  )
  if (missingSheet.length > 0) {
    return {
      ok: false,
      message: `点 ${missingSheet.slice(0, 5).map((row) => row['点号']).join('、')} 等的连接关系没有图幅编号，无法分派`,
    }
  }
  const alreadyAdopted = detailIds.filter((id) => isDetailAdopted(id))
  if (alreadyAdopted.length > 0) {
    return {
      ok: false,
      message: `点号 ${alreadyAdopted.slice(0, 5).join('、')} 等已用于图幅确认，请只选择尚未采用的点`,
    }
  }

  const sheets = buildSheetItems(detailIds, detailRows)
  const store = readStore()
  store.seq += 1
  const assignment: Assignment = {
    id: `ASG-${String(store.seq).padStart(4, '0')}`,
    featureName: input.featureName.trim() || String(selectedRows[0]['地物名称']),
    createdAt: new Date().toISOString(),
    evidenceId,
    detailIds,
    sheets,
    status: '待回执',
    holdWhole: false,
  }
  store.assignments.push(assignment)
  writeStore(store)
  return {
    ok: true,
    message: `分派 ${assignment.id} 已建立，覆盖 ${detailIds.length} 个作业点、${sheets.length} 幅图，等待草图回执`,
    assignment,
  }
}

/** 外业草图回执某幅图的核对结果，并记录未处理原因 */
export function setReceipt(
  assignmentId: string,
  sheetCode: string,
  receipt: ReceiptState,
  reason = '',
): ActionResult {
  const store = readStore()
  const assignment = store.assignments.find((item) => item.id === assignmentId)
  if (!assignment) return { ok: false, message: `没有找到分派单 ${assignmentId}` }
  const item = assignment.sheets.find((entry) => entry.sheetCode === sheetCode)
  if (!item) return { ok: false, message: `分派 ${assignmentId} 不包含图幅 ${sheetCode}` }
  item.receipt = receipt
  item.reason = reason.trim()
  if (receipt !== '已核对') item.confirmedAt = ''
  if (!assignment.holdWhole) {
    assignment.status = evaluateReceipts(assignment.sheets).status
  }
  writeStore(store)
  return {
    ok: true,
    message: `分派 ${assignmentId} 的 ${sheetCode} 回执已登记为「${receipt}」，当前协调状态「${assignment.status}」`,
  }
}

/** 两幅整组留待复核；释放后按实际回执继续办理 */
export function setHoldWhole(assignmentId: string, hold: boolean): ActionResult {
  const store = readStore()
  const assignment = store.assignments.find((item) => item.id === assignmentId)
  if (!assignment) return { ok: false, message: `没有找到分派单 ${assignmentId}` }
  assignment.holdWhole = hold
  if (hold) {
    assignment.status = '整段留待复核'
  } else {
    assignment.status = evaluateReceipts(assignment.sheets).status
  }
  writeStore(store)
  return {
    ok: true,
    message: hold
      ? `分派 ${assignmentId} 已整组留待复核，两幅均暂停落笔`
      : `分派 ${assignmentId} 已释放继续办理，协调状态「${assignment.status}」`,
  }
}

/**
 * 绘图员发起图幅确认：依据本次实际分派决定能否落笔。
 * 通过后留痕，覆盖的碎部点标记为已采用，后续可回查、不可重复分派。
 */
export function confirmSketch(sheetCode: string, sketchId: number): ActionResult & { confirmation?: ConfirmationRecord } {
  const store = readStore()
  const decision = canDrawSketch(sheetCode, store)
  if (!decision.ok) {
    return { ok: false, message: decision.reason }
  }
  const confirmation: ConfirmationRecord = {
    id: `CNF-${String(store.confirmations.length + 1).padStart(4, '0')}`,
    assignmentId: decision.assignmentId,
    sheetCode,
    sketchId: Number(sketchId),
    detailIds: decision.detailIds,
    confirmedAt: new Date().toISOString(),
  }
  store.confirmations.push(confirmation)
  const assignment = store.assignments.find((item) => item.id === decision.assignmentId)
  const item = assignment?.sheets.find((entry) => entry.sheetCode === sheetCode)
  if (item) item.confirmedAt = confirmation.confirmedAt
  writeStore(store)
  return {
    ok: true,
    message: `图幅 ${sheetCode} 已依据分派 ${decision.assignmentId} 确认落笔，采用碎部点 ${confirmation.detailIds.length} 个（确认单 ${confirmation.id}）`,
    confirmation,
  }
}

/* ------------------------------------------------------------------ */
/* 回查                                                               */
/* ------------------------------------------------------------------ */

export function listConfirmations(): ConfirmationRecord[] {
  return readStore().confirmations
}

export function confirmationsForSheet(sheetCode: string): ConfirmationRecord[] {
  return readStore().confirmations.filter((item) => item.sheetCode === sheetCode)
}

/** 已经用于图幅确认的记录必须能够回查 */
export function confirmationsForDetail(detailId: number): ConfirmationRecord[] {
  const id = Number(detailId)
  return readStore().confirmations.filter((item) => item.detailIds.includes(id))
}

export function isDetailAdopted(detailId: number): boolean {
  return isDetailAdoptedInStore(Number(detailId), readStore())
}

/** 后续尚未采用的点，重核实际图幅后仍可继续分派 */
export function unadoptedDetails(rows: EntryRow[] = listRows('detail')): EntryRow[] {
  return rows.filter((row) => !isDetailAdopted(Number(row.id)))
}

/** 回查某碎部点参与过的全部分派单（含每幅图的回执与未处理原因） */
export function traceDetail(detailId: number): {
  assignments: Assignment[]
  confirmations: ConfirmationRecord[]
} {
  const id = Number(detailId)
  const store = readStore()
  return {
    assignments: store.assignments.filter((assignment) => assignment.detailIds.includes(id)),
    confirmations: store.confirmations.filter((record) => record.detailIds.includes(id)),
  }
}

/* ------------------------------------------------------------------ */
/* 压测数据：1600 笔碎部点的跨图幅石墙                                */
/* ------------------------------------------------------------------ */

function stressPointCode(ordinal: number): string {
  return `D${String(ordinal).padStart(4, '0')}`
}

/** 北坡图幅（含交界点）覆盖的点序号：1..900 */
export function stressNorthRange(): { start: number; end: number } {
  return { start: 1, end: STRESS_BOUNDARY_INDEX }
}

/** 下坡图幅（含交界点）覆盖的点序号：900..1600 */
export function stressSouthRange(): { start: number; end: number } {
  return { start: STRESS_BOUNDARY_INDEX, end: STRESS_TOTAL }
}

export function buildStressDetails(): EntryRow[] {
  const rows: EntryRow[] = []
  for (let ordinal = 1; ordinal <= STRESS_TOTAL; ordinal += 1) {
    const link =
      ordinal < STRESS_BOUNDARY_INDEX
        ? STRESS_SHEET_NORTH
        : ordinal === STRESS_BOUNDARY_INDEX
          ? `${STRESS_SHEET_NORTH},${STRESS_SHEET_SOUTH}`
          : STRESS_SHEET_SOUTH
    rows.push({
      id: ordinal,
      status: '已确认',
      pending: false,
      abnormal: false,
      点号: stressPointCode(ordinal),
      地物名称: STRESS_FEATURE,
      连接关系: link,
      登记编号: `DETA-${String(ordinal).padStart(4, '0')}`,
      负责人: '外业一组',
      生效版本: 'V2026',
      附注:
        ordinal === STRESS_BOUNDARY_INDEX
          ? '北坡/下坡共用交界点'
          : ordinal < STRESS_BOUNDARY_INDEX
            ? '北坡图幅专属点'
            : '下坡图幅专属点',
    })
  }
  return rows
}

export function buildStressSketches(): EntryRow[] {
  const base = (id: number, code: string, name: string): EntryRow => ({
    id,
    status: '待确认',
    pending: true,
    abnormal: false,
    图幅编号: code,
    草图名称: name,
    绘制人员: '绘图员甲',
    登记编号: code,
    负责人: '绘图员甲',
    生效版本: 'V2026',
    附注: name,
  })
  return [
    base(1, STRESS_SHEET_NORTH, '北坡图幅石墙草图'),
    base(2, STRESS_SHEET_SOUTH, '下坡图幅石墙草图'),
  ]
}

/** 载入 1600 笔碎部记录与两幅接图草图，并清空历史分派，保证场景可重复 */
export function loadStressDataset(): { details: number; sketches: number } {
  saveRows('detail', buildStressDetails())
  saveRows('sketch', buildStressSketches())
  resetAssignmentStore()
  return { details: STRESS_TOTAL, sketches: 2 }
}
