<template>
  <section class="assignment-panel" data-testid="assignment-panel">
    <header class="assignment-head">
      <div>
        <h3>连续地物整段分派</h3>
        <p class="page-desc">从一段连续地物批量选择作业点，按连接关系分派给各图幅草图接收；共用交界点两幅均可回查。</p>
      </div>
      <button class="btn" type="button" data-testid="load-stress" @click="loadStress">
        载入 1600 笔石墙压测数据
      </button>
    </header>

    <!-- 作业点选择 -->
    <form class="assignment-form" @submit.prevent="submitCreate">
      <label class="create-field">
        <span>连续地物名称</span>
        <select v-model="featureName" data-testid="select-feature">
          <option value="" disabled>请选择地物</option>
          <option v-for="feature in featureOptions" :key="feature" :value="feature">{{ feature }}</option>
        </select>
      </label>
      <label class="create-field">
        <span>起点点号</span>
        <input v-model="rangeStart" data-testid="range-start" placeholder="如 D0001" />
      </label>
      <label class="create-field">
        <span>终点点号</span>
        <input v-model="rangeEnd" data-testid="range-end" placeholder="如 D1600" />
      </label>
      <label class="create-field">
        <span>有效证据编号</span>
        <input v-model="evidenceId" data-testid="evidence-id" placeholder="如 EVI-2026-石墙-01" />
      </label>
      <div class="assignment-form-actions">
        <button class="btn ghost" type="button" data-testid="select-whole" @click="selectWholeFeature">全选本段未采用点</button>
        <button class="btn primary" type="submit" data-testid="submit-assignment">
          分派给外业草图（{{ selectedIds.length }} 点）
        </button>
      </div>
    </form>

    <p class="assignment-preview" data-testid="selection-preview">
      已选 {{ selectedIds.length }} 个作业点
      <template v-for="item in selectionPreview" :key="item.sheetCode">
        ；{{ item.sheetCode }} 专属 {{ item.ownDetailIds.length }} 点、交界 {{ item.boundaryDetailIds.length }} 点
      </template>
      <template v-if="adoptedInSelection.length">；已采用将被拦截 {{ adoptedInSelection.length }} 点</template>
    </p>
    <p v-if="formMessage" class="error-text" data-testid="assignment-form-message">{{ formMessage }}</p>

    <!-- 分派单列表 -->
    <div class="assignment-list">
      <article v-for="assignment in assignments" :key="assignment.id" class="assignment-card" :data-testid="`assignment-card-${assignment.id}`">
        <div class="assignment-card-head">
          <div>
            <strong>{{ assignment.id }} · {{ assignment.featureName }}</strong>
            <p class="page-desc">证据 {{ assignment.evidenceId }} ｜ {{ assignment.detailIds.length }} 点 ｜ 建立 {{ formatTime(assignment.createdAt) }}</p>
          </div>
          <div class="assignment-card-tools">
            <span class="flow-badge" :class="statusClass(assignment.status)">{{ assignment.status }}</span>
            <button v-if="!assignment.holdWhole" class="btn" type="button" :data-testid="`hold-${assignment.id}`" @click="toggleHold(assignment.id, true)">
              整组留待复核
            </button>
            <button v-else class="btn primary" type="button" :data-testid="`release-${assignment.id}`" @click="toggleHold(assignment.id, false)">
              释放继续办理
            </button>
          </div>
        </div>

        <table class="data-table sheet-table">
          <thead>
            <tr>
              <th>图幅编号</th>
              <th>归本图专属点</th>
              <th>共用交界点</th>
              <th>回执状态</th>
              <th>未处理原因 / 说明</th>
              <th>回执办理</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="item in assignment.sheets" :key="item.sheetCode" :data-testid="`sheet-row-${assignment.id}-${item.sheetCode}`">
              <td>{{ item.sheetCode }}</td>
              <td>{{ item.ownDetailIds.length }} 点</td>
              <td>
                <template v-if="item.boundaryDetailIds.length">
                  {{ item.boundaryDetailIds.map(pointCode).join('、') }}
                </template>
                <span v-else>—</span>
              </td>
              <td :data-testid="`receipt-${item.sheetCode}`">{{ item.receipt }}</td>
              <td>{{ item.reason || '—' }}</td>
              <td class="row-actions">
                <button
                  class="link"
                  type="button"
                  :data-testid="`receipt-confirm-${assignment.id}-${item.sheetCode}`"
                  @click="markReceipt(assignment.id, item.sheetCode, '已核对')"
                >
                  回执核对
                </button>
                <button
                  class="link"
                  type="button"
                  :data-testid="`receipt-withdraw-${assignment.id}-${item.sheetCode}`"
                  @click="markReceipt(assignment.id, item.sheetCode, '已撤回')"
                >
                  撤回原稿
                </button>
              </td>
            </tr>
          </tbody>
        </table>
        <p class="assignment-hint" :data-testid="`decision-${assignment.id}`">{{ decisionText(assignment.id) }}</p>
      </article>
      <p v-if="!assignments.length" class="empty-state">尚未建立整段分派</p>
    </div>

    <!-- 回查 -->
    <div class="trace-box" data-testid="trace-box">
      <h4>图幅确认回查</h4>
      <form class="filter-bar trace-form" @submit.prevent="runTrace">
        <label class="filter-item">
          <span>按碎部点 ID 或点号回查</span>
          <input v-model="traceQuery" data-testid="trace-query" placeholder="如 900 或 D0900" />
        </label>
        <button class="btn" type="submit" data-testid="trace-run">回查</button>
      </form>
      <div v-if="traceResult" class="trace-result" data-testid="trace-result">
        <p>点号 {{ traceResult.pointCode }}（ID {{ traceResult.detailId }}）参与分派 {{ traceResult.assignments.length }} 次、图幅确认 {{ traceResult.confirmations.length }} 次</p>
        <ul class="flow-output-list">
          <li v-for="assignment in traceResult.assignments" :key="assignment.id" class="flow-output-item">
            <span class="output-dot status-linked"></span>
            <span class="output-summary">
              {{ assignment.id }}（证据 {{ assignment.evidenceId }}）：
              <template v-for="item in assignment.sheets" :key="item.sheetCode">
                [{{ item.sheetCode }} {{ item.receipt }}<template v-if="item.reason">：{{ item.reason }}</template>]
              </template>
            </span>
          </li>
          <li v-for="record in traceResult.confirmations" :key="record.id" class="flow-output-item">
            <span class="output-dot status-pending"></span>
            <span class="output-summary">
              确认单 {{ record.id }}：图幅 {{ record.sheetCode }} 已落笔，采用 {{ record.detailIds.length }} 点（{{ formatTime(record.confirmedAt) }}）
            </span>
          </li>
        </ul>
      </div>
      <h4>已用于图幅确认的留痕</h4>
      <table class="data-table sheet-table">
        <thead>
          <tr><th>确认单</th><th>来源分派</th><th>图幅</th><th>采用碎部点</th><th>确认时间</th></tr>
        </thead>
        <tbody>
          <tr v-for="record in confirmations" :key="record.id" :data-testid="`confirmation-row-${record.id}`">
            <td>{{ record.id }}</td>
            <td>{{ record.assignmentId }}</td>
            <td>{{ record.sheetCode }}</td>
            <td>{{ record.detailIds.length }} 点</td>
            <td>{{ formatTime(record.confirmedAt) }}</td>
          </tr>
          <tr v-if="!confirmations.length">
            <td colspan="5" class="empty-state">还没有图幅确认记录</td>
          </tr>
        </tbody>
      </table>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'

import { listRows } from '@/data/local-store'
import type { EntryRow } from '@/data/types'
import {
  buildSheetItems,
  confirmationsForDetail,
  createAssignment,
  evaluateReceipts,
  getAssignment,
  isDetailAdopted,
  listAssignments,
  listConfirmations,
  loadStressDataset,
  pointCode as resolvePointCode,
  setHoldWhole,
  setReceipt,
  traceDetail,
} from '@/domain/assignment'
import type { Assignment, AssignmentStatus } from '@/domain/assignment'

const emit = defineEmits<{ (event: 'data-changed'): void }>()

const refreshKey = ref(0)
const featureName = ref('')
const rangeStart = ref('')
const rangeEnd = ref('')
const evidenceId = ref('')
const formMessage = ref('')
const traceQuery = ref('')
const traceResult = ref<{
  detailId: number
  pointCode: string
  assignments: Assignment[]
  confirmations: ReturnType<typeof confirmationsForDetail>
} | null>(null)

const detailRows = computed<EntryRow[]>(() => {
  void refreshKey.value
  return listRows('detail')
})

const featureOptions = computed(() => {
  void refreshKey.value
  return [...new Set(detailRows.value.map((row) => String(row['地物名称'])))]
})

const assignments = computed(() => {
  void refreshKey.value
  return listAssignments()
})

const confirmations = computed(() => {
  void refreshKey.value
  return listConfirmations()
})

function pointCode(detailId: number): string {
  return resolvePointCode(detailId, detailRows.value)
}

/** 选中的连续作业点：同一地物、点号落在起止区间内（按 ID 顺序即连续顺序） */
const selectedIds = computed(() => {
  void refreshKey.value
  if (!featureName.value) return []
  const start = rangeStart.value.trim()
  const end = rangeEnd.value.trim()
  let rows = detailRows.value.filter((row) => String(row['地物名称']) === featureName.value)
  if (start) rows = rows.filter((row) => String(row['点号']) >= start)
  if (end) rows = rows.filter((row) => String(row['点号']) <= end)
  return rows.map((row) => Number(row.id)).sort((a, b) => a - b)
})

const selectionPreview = computed(() => buildSheetItems(selectedIds.value, detailRows.value))

const adoptedInSelection = computed(() => selectedIds.value.filter((id) => isDetailAdopted(id)))

function selectWholeFeature() {
  if (!featureName.value) {
    formMessage.value = '请先选择连续地物'
    return
  }
  const codes = detailRows.value
    .filter((row) => String(row['地物名称']) === featureName.value)
    .map((row) => String(row['点号']))
    .sort()
  rangeStart.value = codes[0] ?? ''
  rangeEnd.value = codes[codes.length - 1] ?? ''
  formMessage.value = ''
}

function loadStress() {
  const result = loadStressDataset()
  refreshKey.value += 1
  featureName.value = ''
  rangeStart.value = ''
  rangeEnd.value = ''
  evidenceId.value = ''
  traceResult.value = null
  formMessage.value = `已载入 ${result.details} 笔碎部点与 ${result.sketches} 幅接图草图，历史分派已清空`
  emit('data-changed')
}

function submitCreate() {
  formMessage.value = ''
  const result = createAssignment({
    featureName: featureName.value,
    evidenceId: evidenceId.value,
    detailIds: selectedIds.value,
  })
  if (!result.ok) {
    formMessage.value = result.message
    return
  }
  refreshKey.value += 1
  formMessage.value = result.message
}

function markReceipt(assignmentId: string, sheetCode: string, receipt: '已核对' | '已撤回') {
  const reason = receipt === '已撤回' ? `${sheetCode} 原稿撤回，跨界段待其重新提交` : ''
  const result = setReceipt(assignmentId, sheetCode, receipt, reason)
  formMessage.value = result.message
  refreshKey.value += 1
}

function toggleHold(assignmentId: string, hold: boolean) {
  const result = setHoldWhole(assignmentId, hold)
  formMessage.value = result.message
  refreshKey.value += 1
}

function decisionText(assignmentId: string): string {
  const assignment = getAssignment(assignmentId)
  if (!assignment) return ''
  if (assignment.holdWhole) return '两幅整组留待复核中，释放后按实际回执继续办理'
  return evaluateReceipts(assignment.sheets).message
}

function statusClass(status: AssignmentStatus): string {
  if (status === '整段可绘制') return 'all-linked'
  if (status === '可独立绘制第一段') return 'partial-linked'
  if (status === '整段留待复核') return 'none-linked'
  return 'none-linked'
}

function runTrace() {
  const query = traceQuery.value.trim()
  if (!query) {
    traceResult.value = null
    return
  }
  const row = detailRows.value.find(
    (item) => String(item.id) === query || String(item['点号']) === query,
  )
  if (!row) {
    formMessage.value = `没有找到碎部点 ${query}`
    traceResult.value = null
    return
  }
  const detailId = Number(row.id)
  const traced = traceDetail(detailId)
  traceResult.value = {
    detailId,
    pointCode: String(row['点号']),
    assignments: traced.assignments,
    confirmations: traced.confirmations,
  }
  formMessage.value = ''
}

function formatTime(iso: string): string {
  if (!iso) return '—'
  return iso.replace('T', ' ').slice(0, 19)
}
</script>
