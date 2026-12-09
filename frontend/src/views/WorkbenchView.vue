<template>
  <section class="page" :data-module="meta.key">
    <header class="page-head">
      <div>
        <h2>{{ meta.name }}</h2>
        <p class="page-desc">{{ meta.desc }}</p>
      </div>
      <div class="page-actions">
        <button class="btn primary" data-testid="open-create" type="button" @click="openCreate">
          登记{{ meta.entity }}
        </button>
        <button class="btn" data-testid="export" type="button" @click="exportRows">
          导出{{ meta.name }}清单
        </button>
      </div>
    </header>

    <div class="stat-row">
      <article v-for="item in stats" :key="item.label" class="stat-card">
        <span class="stat-label">{{ item.label }}</span>
        <strong class="stat-value">{{ item.value }}</strong>
      </article>
    </div>

    <p class="status-legend">
      <span v-for="item in statusSummary" :key="item.status" class="legend-item">
        {{ item.status }}：{{ item.count }}
      </span>
    </p>

    <form class="filter-bar" @submit.prevent="reload">
      <label v-for="field in filterFields" :key="field" class="filter-item">
        <span>{{ field }}</span>
        <input v-model="filters[field]" :data-testid="`filter-${field}`" :placeholder="`按${field}检索`" />
      </label>
      <button class="btn" data-testid="query" type="submit">查询</button>
      <button class="btn ghost" data-testid="reset" type="button" @click="resetFilters">重置条件</button>
    </form>

    <div class="table-scroll"><table class="data-table">
      <thead>
        <tr>
          <th v-for="column in meta.fields" :key="column">{{ column }}</th>
          <th v-if="meta.key === 'detail'">整段分派</th>
          <th>当前状态</th>
          <th>可执行动作</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="row in pagedRows" :key="String(row.id)" :data-testid="`row-${row.id}`" :data-status="String(row.status)">
          <td v-for="column in meta.fields" :key="column">{{ row[column] ?? '—' }}</td>
          <td v-if="meta.key === 'detail'" :data-testid="`assign-state-${row.id}`">
            <span v-if="adoptedMap.has(Number(row.id))" class="tag tag-done">已确认落笔</span>
            <span v-else-if="assignmentMap.has(Number(row.id))" class="tag tag-pending">已分派待回执</span>
            <span v-else class="tag tag-idle">未分派</span>
          </td>
          <td>{{ row.status }}</td>
          <td class="row-actions">
            <button
              v-for="action in meta.actions"
              :key="action"
              class="link"
              type="button"
              :data-testid="`action-${row.id}-${action}`"
              @click="runAction(action, row)"
            >
              {{ action }}
            </button>
            <button
              v-if="meta.key === 'sketch'"
              class="link"
              type="button"
              :data-testid="`sketch-confirm-${row.id}`"
              @click="confirmSketchRow(row)"
            >
              发起图幅确认
            </button>
          </td>
        </tr>
        <tr v-if="!rows.length">
          <td :colspan="meta.fields.length + (meta.key === 'detail' ? 1 : 0) + 2" class="empty-state">
            暂无{{ meta.name }}数据，可先登记{{ meta.entity }}
          </td>
        </tr>
      </tbody>
    </table></div>

    <nav v-if="totalPages > 1" class="pager" data-testid="pager">
      <button class="btn" type="button" data-testid="page-prev" :disabled="page === 1" @click="goPage(page - 1)">
        上一页
      </button>
      <span class="pager-info" data-testid="page-info">第 {{ page }} / {{ totalPages }} 页，每页 {{ pageSize }} 行</span>
      <button class="btn" type="button" data-testid="page-next" :disabled="page === totalPages" @click="goPage(page + 1)">
        下一页
      </button>
      <button class="btn ghost" type="button" data-testid="page-last" @click="goPage(totalPages)">
        末页（尾点可直接选中）
      </button>
    </nav>
    <p v-else class="pager-info">本页渲染 {{ pagedRows.length }} 个数据行节点</p>

    <!-- 碎部点记：连续地物整段分派 -->
    <AssignmentPanel v-if="meta.key === 'detail'" @data-changed="reload" />

    <!-- 外业草图：依据本次实际分派决定能否落笔 -->
    <section v-if="meta.key === 'sketch'" class="assignment-panel" data-testid="sketch-gate-panel">
      <header class="assignment-head">
        <div>
          <h3>图幅确认（落笔依据）</h3>
          <p class="page-desc">下一个草图确认依据本次实际分派的回执决定能否落笔；只有一边回执不代表整条地物已确认。</p>
        </div>
      </header>
      <table class="data-table sheet-table">
        <thead>
          <tr>
            <th>图幅编号</th><th>来源分派 / 证据</th><th>本图回执</th><th>归本图点 / 交界点</th>
            <th>未处理原因</th><th>协调状态</th><th>落笔结论</th><th>已确认留痕</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="row in rows" :key="`gate-${row.id}`" :data-testid="`gate-row-${row.id}`">
            <td>{{ row['图幅编号'] }}</td>
            <td>
              <template v-if="gateDecisions.get(Number(row.id))?.assignmentId">
                {{ gateDecisions.get(Number(row.id))?.assignmentId }}
                <div class="page-desc">证据 {{ gateDecisions.get(Number(row.id))?.evidenceId }}</div>
              </template>
              <span v-else>—</span>
            </td>
            <td :data-testid="`gate-receipt-${row.id}`">{{ gateDecisions.get(Number(row.id))?.receipt || '—' }}</td>
            <td>{{ gateDecisions.get(Number(row.id))?.pointSummary || '—' }}</td>
            <td :data-testid="`gate-reason-detail-${row.id}`">{{ gateDecisions.get(Number(row.id))?.sheetReason || '—' }}</td>
            <td>{{ gateDecisions.get(Number(row.id))?.status || '未参与分派' }}</td>
            <td :data-testid="`gate-reason-${row.id}`">{{ gateDecisions.get(Number(row.id))?.reason || '—' }}</td>
            <td>{{ sheetConfirmationCount(row) }}</td>
          </tr>
        </tbody>
      </table>
    </section>

    <div v-if="showCreate" class="modal-backdrop" data-testid="create-modal">
      <form class="modal" @submit.prevent="submitCreate">
        <h3>登记{{ meta.entity }}</h3>
        <label v-for="field in meta.fields" :key="field" class="create-field">
          <span>{{ field }}</span>
          <input v-model="createValues[field]" :data-testid="`create-${field}`" :required="meta.fields.slice(0, 3).includes(field)" />
        </label>
        <div class="page-actions">
          <button class="btn" type="button" @click="showCreate = false">取消</button>
          <button class="btn primary" data-testid="submit-create" type="submit" :disabled="creating">
            {{ creating ? '提交中…' : '确认登记' }}
          </button>
        </div>
      </form>
    </div>

    <details class="cross-module-panel" data-testid="cross-module-panel" :open="showCrossModule">
      <summary class="cross-module-toggle" @click.prevent="toggleCrossModule">
        跨模块数据流分析（{{ relevantFlows.length }} 组关联）
        <span class="toggle-indicator">{{ showCrossModule ? '收起' : '展开' }}</span>
      </summary>
      <div v-if="showCrossModule" class="cross-module-body">
        <div v-if="relevantFlows.length === 0" class="empty-state">
          当前模块暂无跨模块数据流关联
        </div>
        <div v-for="flow in relevantFlows" :key="flow.id" class="flow-card">
          <div class="flow-card-header">
            <h4>{{ flow.name }}</h4>
            <span class="flow-badge" :class="flow.statusClass">{{ flow.outputCount }} 条输出</span>
          </div>
          <p class="flow-desc">{{ flow.description }}</p>
          <ul class="flow-output-list">
            <li
              v-for="(output, oi) in flow.outputs.slice(0, 5)"
              :key="oi"
              class="flow-output-item"
              :class="`status-${output.status}`"
            >
              <span class="output-dot"></span>
              <span class="output-summary">{{ output.summary }}</span>
              <span class="output-meta">({{ output.sourceModule }}#{{ output.sourceId }} → {{ output.targetModule }}#{{ output.targetId }})</span>
            </li>
          </ul>
          <p v-if="flow.outputs.length > 5" class="flow-more">… 还有 {{ flow.outputs.length - 5 }} 条输出</p>
        </div>
        <button class="btn ghost" data-testid="refresh-cross-module" @click="refreshCrossModule">
          刷新跨模块分析
        </button>
      </div>
    </details>

    <footer class="page-foot">
      <span>共 {{ total }} 条{{ meta.name }}记录</span>
      <span v-if="errorMessage" class="error-text" data-testid="page-error">{{ errorMessage }}</span>
    </footer>
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'

import {
  createEntry,
  downloadEntries,
  listEntries,
  moduleMeta,
  runAction as applyAction,
} from '@/api/local-service'
import type { EntryRow } from '@/data/types'
import { executeAllFlows } from '@/domain/cross-module'
import type { CrossModuleFlow } from '@/domain/cross-module'
import AssignmentPanel from '@/components/AssignmentPanel.vue'
import {
  PAGE_SIZE,
  canDrawSketch,
  confirmSketch,
  confirmationsForSheet,
  listAssignments,
} from '@/domain/assignment'

const props = defineProps<{ moduleKey: string }>()
const meta = moduleMeta(props.moduleKey)
const rows = ref<EntryRow[]>([])
const total = ref(0)
const errorMessage = ref('')
const filters = ref<Record<string, string>>({})
const filterFields = meta.fields.slice(0, 3)
const showCreate = ref(false)
const creating = ref(false)
const createValues = ref<Record<string, string>>({})
const showCrossModule = ref(false)

// ----- 列表窗口化：1600 笔记录也只渲染当前页的数据行节点 -----
const pageSize = PAGE_SIZE
const page = ref(1)
const totalPages = computed(() => Math.max(1, Math.ceil(rows.value.length / pageSize)))
const pagedRows = computed(() =>
  rows.value.slice((page.value - 1) * pageSize, page.value * pageSize),
)

function goPage(target: number) {
  page.value = Math.min(Math.max(1, target), totalPages.value)
}

// ----- 碎部点整段分派状态（仅 detail 模块使用） -----
const assignmentVersion = ref(0)
const assignmentMap = computed(() => {
  void assignmentVersion.value
  const map = new Map<number, string>()
  for (const assignment of listAssignments()) {
    for (const detailId of assignment.detailIds) map.set(detailId, assignment.id)
  }
  return map
})
const adoptedMap = computed(() => {
  void assignmentVersion.value
  const map = new Map<number, string>()
  for (const assignment of listAssignments()) {
    for (const item of assignment.sheets) {
      if (item.confirmedAt) {
        for (const detailId of [...item.ownDetailIds, ...item.boundaryDetailIds]) {
          map.set(detailId, assignment.id)
        }
      }
    }
  }
  return map
})

// ----- 草图落笔门禁（仅 sketch 模块使用） -----
const gateVersion = ref(0)
const gateDecisions = computed(() => {
  void gateVersion.value
  const map = new Map<
    number,
    {
      ok: boolean
      reason: string
      assignmentId: string
      status: string
      evidenceId: string
      receipt: string
      sheetReason: string
      pointSummary: string
    }
  >()
  if (meta.key !== 'sketch') return map
  const assignments = listAssignments()
  for (const row of rows.value) {
    const sheetCode = String(row['图幅编号'])
    const decision = canDrawSketch(sheetCode)
    const assignment = assignments
      .filter((item) => item.sheets.some((sheet) => sheet.sheetCode === sheetCode))
      .at(-1)
    const sheet = assignment?.sheets.find((item) => item.sheetCode === sheetCode)
    map.set(Number(row.id), {
      ok: decision.ok,
      reason: decision.reason,
      assignmentId: decision.assignmentId,
      status: assignment?.status ?? '未参与分派',
      evidenceId: assignment?.evidenceId ?? '',
      receipt: sheet?.receipt ?? '',
      sheetReason: sheet?.reason ?? '',
      pointSummary: sheet
        ? `专属 ${sheet.ownDetailIds.length} / 交界 ${sheet.boundaryDetailIds.length}`
        : '',
    })
  }
  return map
})

function sheetConfirmationCount(row: EntryRow): number {
  void gateVersion.value
  return confirmationsForSheet(String(row['图幅编号'])).length
}

function confirmSketchRow(row: EntryRow) {
  const result = confirmSketch(String(row['图幅编号']), Number(row.id))
  errorMessage.value = result.ok ? '' : result.message
  assignmentVersion.value += 1
  gateVersion.value += 1
}

const stats = computed(() => [
  { label: meta.metrics[0], value: total.value },
  { label: meta.metrics[1], value: rows.value.filter((row) => row.status === meta.statuses[1]).length },
  {
    label: meta.metrics[2],
    value: rows.value.filter((row) => row.status === (meta.statuses.includes('已确认') ? '已确认' : meta.statuses[meta.statuses.length - 1])).length,
  },
])
const statusSummary = computed(() =>
  meta.statuses.map((status) => ({
    status,
    count: rows.value.filter((row) => String(row.status) === status).length,
  })),
)

// ----- 跨模块数据流面板 -----
const allFlows = ref<CrossModuleFlow[]>([])

function refreshCrossModule() {
  allFlows.value = executeAllFlows()
}

const relevantFlows = computed(() => {
  return allFlows.value
    .filter(flow => flow.consumer === meta.key || flow.writer === meta.key)
    .map(flow => ({
      ...flow,
      outputCount: flow.outputs.length,
      statusClass:
        flow.outputs.every(o => o.status === 'linked') ? 'all-linked'
        : flow.outputs.some(o => o.status === 'linked') ? 'partial-linked'
        : 'none-linked',
    }))
})

function toggleCrossModule() {
  showCrossModule.value = !showCrossModule.value
  if (showCrossModule.value && allFlows.value.length === 0) {
    refreshCrossModule()
  }
}
// ---------------------------

function resetFilters() {
  filters.value = {}
  void reload()
}

async function exportRows() {
  errorMessage.value = ''
  try {
    await downloadEntries(meta.key, filters.value)
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : '导出失败'
  }
}

function openCreate() {
  createValues.value = Object.fromEntries(meta.fields.map((field) => [field, '']))
  errorMessage.value = ''
  showCreate.value = true
}

async function submitCreate() {
  creating.value = true
  errorMessage.value = ''
  try {
    const result = await createEntry(meta.key, createValues.value)
    if (!result.ok) throw new Error(result.message)
    showCreate.value = false
    await reload()
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : '登记失败'
  } finally {
    creating.value = false
  }
}

async function runAction(action: string, row: EntryRow) {
  errorMessage.value = ''
  try {
    const result = await applyAction(meta.key, Number(row.id), action)
    if (!result.ok) throw new Error(result.message)
    await reload()
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : '操作失败'
  }
}

let requestNumber = 0
async function reload() {
  const current = ++requestNumber
  errorMessage.value = ''
  try {
    const payload = await listEntries(meta.key, filters.value)
    if (current !== requestNumber) return
    rows.value = payload.items
    total.value = payload.total
    page.value = 1
    assignmentVersion.value += 1
    gateVersion.value += 1
  } catch (error) {
    if (current === requestNumber) errorMessage.value = error instanceof Error ? error.message : '业务列表读取失败'
  }
}

onMounted(reload)
</script>
