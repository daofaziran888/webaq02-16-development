#!/usr/bin/env node
/**
 * Chromium 端到端验收（无第三方依赖，仅用 Node 内置 WebSocket/fetch 走 CDP）。
 *
 * 验收点对应需求：
 *  1. 载入 1600 笔碎部记录，首次可操作时数据行节点 ≤ 80；
 *  2. 整段末尾点（D1600）翻到末页仍可选中并参与整段分派；
 *  3. 一次分派按图幅拆分：北坡/下坡各自查到专属点、共用交界点 D0900 与分派结果；
 *  4. 下坡撤回原稿：北坡可独立绘制第一段，跨界段等下坡，单边回执不等于整条确认；
 *  5. 整组留待复核 → 两幅暂停落笔；释放后继续；
 *  6. 下坡补回执后整段可绘制，分阶段落笔与留痕回查；
 *  7. 已确认点可回查，未采用点可再次分派；刷新后状态仍在。
 */
import { spawn } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import process from 'node:process'

const FRONTEND_DIR = join(dirname(fileURLToPath(import.meta.url)), '..')
const PREVIEW_PORT = Number(process.env.PREVIEW_PORT || 4173)
const BASE_URL = process.env.PREVIEW_URL || `http://127.0.0.1:${PREVIEW_PORT}`
const CHROMIUM = process.env.CHROMIUM_BIN || '/usr/bin/chromium'
const PORT = 9222
const profileDir = join(tmpdir(), `cdp-profile-${process.pid}`)
const timeoutMs = 30000

mkdirSync(profileDir, { recursive: true })

let failures = 0
function check(name, condition, detail = '') {
  if (condition) {
    console.log(`  ✓ ${name}`)
  } else {
    failures += 1
    console.error(`  ✗ ${name}${detail ? ` —— ${detail}` : ''}`)
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function getJson(url) {
  const response = await fetch(url)
  if (!response.ok) throw new Error(`GET ${url} → ${response.status}`)
  return response.json()
}

/* ---------------- CDP 客户端 ---------------- */

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl)
    this.seq = 0
    this.pending = new Map()
    this.eventWaiters = []
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', () => resolve())
      this.ws.addEventListener('error', (event) => reject(event.error || new Error('WebSocket error')))
    })
    this.ws.addEventListener('message', (event) => {
      const message = JSON.parse(event.data)
      if (message.id && this.pending.has(message.id)) {
        const { resolve, reject } = this.pending.get(message.id)
        this.pending.delete(message.id)
        if (message.error) reject(new Error(`${message.error.message}`))
        else resolve(message.result)
      } else if (message.method) {
        this.eventWaiters = this.eventWaiters.filter((waiter) => {
          if (waiter.method === message.method) {
            waiter.resolve(message.params)
            return false
          }
          return true
        })
      }
    })
  }

  async send(method, params = {}) {
    await this.ready
    const id = ++this.seq
    const payload = JSON.stringify({ id, method, params })
    const result = new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }))
    this.ws.send(payload)
    return result
  }

  waitFor(method) {
    return new Promise((resolve) => this.eventWaiters.push({ method, resolve }))
  }

  close() {
    this.ws.close()
  }
}

async function launchBrowser() {
  const args = [
    '--headless=new',
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${profileDir}`,
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--no-first-run',
    '--no-default-browser-check',
    'about:blank',
  ]
  const child = spawn(CHROMIUM, args, { stdio: ['ignore', 'ignore', 'ignore'], detached: true })
  const deadline = Date.now() + timeoutMs
  let version
  while (Date.now() < deadline) {
    try {
      version = await getJson(`http://127.0.0.1:${PORT}/json/version`)
      break
    } catch {
      await sleep(250)
    }
  }
  if (!version) throw new Error('Chromium 远程调试端口未就绪')
  // 直接连接浏览器启动时自带的页面目标（其 WebSocket 支持 Page/Runtime 域）
  const targets = await getJson(`http://127.0.0.1:${PORT}/json`)
  const target = targets.find((item) => item.type === 'page' && item.webSocketDebuggerUrl)
  if (!target) throw new Error('未取得页面目标的 WebSocket 地址')
  const client = new CdpClient(target.webSocketDebuggerUrl)
  await client.ready
  await client.send('Page.enable')
  await client.send('Runtime.enable')
  return { client, child }
}

async function navigate(client, path) {
  await client.send('Page.navigate', { url: `${BASE_URL}${path}` })
  // 等到工作台渲染出数据行或空表
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const ready = await evalInPage(client, () =>
      Boolean(document.querySelector('.data-table tbody tr, .empty-state, .assignment-panel')),
    )
    if (ready) return
    await sleep(100)
  }
  throw new Error(`页面 ${path} 渲染超时`)
}

async function evalInPage(client, fn, ...args) {
  const expression = `(${fn.toString()})(${args.map((arg) => JSON.stringify(arg)).join(',')})`
  const result = await client.send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
  })
  if (result.exceptionDetails) {
    const description = result.exceptionDetails.exception?.description || result.exceptionDetails.text
    throw new Error(`页面脚本异常: ${description}`)
  }
  return result.result.value
}

async function setNativeValue(client, selector, value) {
  return evalInPage(
    client,
    (sel, val) => {
      const el = document.querySelector(sel)
      if (!el) return false
      const proto = el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype
      const setter = Object.getOwnPropertyDescriptor(proto, 'value').set
      setter.call(el, val)
      el.dispatchEvent(new Event('input', { bubbles: true }))
      el.dispatchEvent(new Event('change', { bubbles: true }))
      return true
    },
    selector,
    value,
  )
}

async function click(client, selector) {
  return evalInPage(client, (sel) => {
    const el = document.querySelector(sel)
    if (!el) return false
    el.click()
    return true
  }, selector)
}

async function waitUntil(client, fn, description, ...args) {
  const deadline = Date.now() + timeoutMs
  let last
  while (Date.now() < deadline) {
    last = await evalInPage(client, fn, ...args)
    if (last) return last
    await sleep(150)
  }
  throw new Error(`等待超时: ${description}（末次结果 ${JSON.stringify(last)}）`)
}

/* ---------------- 验收脚本 ---------------- */

async function ensurePreviewServer() {
  // 已有服务在跑就直接复用
  try {
    const probe = await fetch(BASE_URL, { method: 'HEAD' })
    if (probe.ok) {
      console.log(`复用现有预览服务: ${BASE_URL}`)
      return null
    }
  } catch {
    /* 未启动，继续自建 */
  }
  console.log(`启动预览服务: ${BASE_URL}`)
  const server = spawn(
    'npx',
    ['vite', 'preview', '--port', String(PREVIEW_PORT), '--host', '127.0.0.1'],
    { cwd: FRONTEND_DIR, stdio: ['ignore', 'ignore', 'ignore'], detached: true },
  )
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const probe = await fetch(BASE_URL)
      if (probe.ok) return server
    } catch {
      await sleep(250)
    }
  }
  killProcessGroup(server)
  throw new Error('预览服务启动超时（请先执行 npm run build 生成 dist）')
}

function killProcessGroup(child) {
  if (!child || child.killed || typeof child.pid !== 'number') return
  try {
    // 负号表示杀掉整个进程组，避免 npx 派生的 vite 残留
    process.kill(-child.pid, 'SIGTERM')
  } catch {
    try {
      child.kill('SIGTERM')
    } catch {
      /* 已退出 */
    }
  }
}

async function main() {
  console.log(`\n目标站点: ${BASE_URL}`)
  const previewServer = await ensurePreviewServer()
  const launched = await launchBrowser()
  const client = launched.client
  const child = launched.child
  try {
    console.log('\n[1] 载入 1600 笔碎部压测数据')
    await navigate(client, '/detail')
    await waitUntil(client, () => Boolean(document.querySelector('[data-testid="load-stress"]')), '分派面板出现')
    await click(client, '[data-testid="load-stress"]')
    await waitUntil(client, () => document.querySelectorAll('.data-table tbody tr[data-testid^="row-"]').length > 0, '碎部行渲染')

    const renderedRows = await evalInPage(
      client,
      () => document.querySelectorAll('.data-table tbody tr[data-testid^="row-"]').length,
    )
    check('首次可操作时数据行节点不超过 80 个', renderedRows <= 80, `实际 ${renderedRows} 个`)
    const totalText = await evalInPage(client, () => document.querySelector('.page-foot span')?.textContent || '')
    check('页脚仍展示 1600 笔总量', totalText.includes('1600'), totalText)
    const pageInfo = await evalInPage(client, () => document.querySelector('[data-testid="page-info"]')?.textContent || '')
    check('分页器显示每页 60 行', pageInfo.includes('每页 60 行'), pageInfo)

    console.log('\n[2] 末页尾点 D1600 仍可选中并参与分派')
    await click(client, '[data-testid="page-last"]')
    await waitUntil(client, () => Boolean(document.querySelector('[data-testid="row-1600"]')), '末页出现 row-1600')
    const lastPageRows = await evalInPage(
      client,
      () => document.querySelectorAll('.data-table tbody tr[data-testid^="row-"]').length,
    )
    check('末页渲染行数仍不超过 80', lastPageRows <= 80, `实际 ${lastPageRows} 个`)
    const tailPoint = await evalInPage(client, () => document.querySelector('[data-testid="row-1600"] td')?.textContent || '')
    check('整段末尾点 D1600 可见', tailPoint === 'D1600', tailPoint)

    console.log('\n[3] 选择整段石墙并分派给两幅草图')
    await setNativeValue(client, '[data-testid="select-feature"]', '北坡石墙')
    await click(client, '[data-testid="select-whole"]')
    await setNativeValue(client, '[data-testid="evidence-id"]', 'EVI-2026-WALL-01')
    const preview = await evalInPage(client, () => document.querySelector('[data-testid="selection-preview"]')?.textContent || '')
    check('选择预览覆盖 1600 点且两幅各有专属/交界点', preview.includes('已选 1600 个作业点') && preview.includes('交界 1 点'), preview)
    await click(client, '[data-testid="submit-assignment"]')
    const card = await waitUntil(
      client,
      () => document.querySelector('[data-testid^="assignment-card-ASG-"]')?.getAttribute('data-testid') || null,
      '分派单建立',
    )
    const assignmentId = card.replace('assignment-card-', '')
    check('分派单建立', assignmentId.startsWith('ASG-'), assignmentId)
    const sheetRowCount = await evalInPage(
      client,
      () => document.querySelectorAll('[data-testid^="sheet-row-"]').length,
    )
    check('分派覆盖两幅图', sheetRowCount === 2, `实际 ${sheetRowCount} 幅`)
    const boundaryCell = await evalInPage(
      client,
      () => document.querySelector('[data-testid^="sheet-row-"] td:nth-child(3)')?.textContent || '',
    )
    check('共用交界点 D0900 两幅均可回查', boundaryCell.includes('D0900'), boundaryCell)

    console.log('\n[4] 北坡回执核对、下坡撤回原稿')
    await click(client, `[data-testid="receipt-confirm-${assignmentId}-SKET-BP01"]`)
    await click(client, `[data-testid="receipt-withdraw-${assignmentId}-SKET-XP01"]`)
    await sleep(300)
    const statusBadge = await evalInPage(
      client,
      (testId) => document.querySelector(`[data-testid="${testId}"] .flow-badge`)?.textContent || '',
      card,
    )
    check('协调状态为「可独立绘制第一段」', statusBadge === '可独立绘制第一段', statusBadge)
    const northReceipt = await evalInPage(client, () => document.querySelector('[data-testid="receipt-SKET-BP01"]')?.textContent || '')
    const southReceipt = await evalInPage(client, () => document.querySelector('[data-testid="receipt-SKET-XP01"]')?.textContent || '')
    check('北坡已核对、下坡已撤回', northReceipt === '已核对' && southReceipt === '已撤回', `${northReceipt}/${southReceipt}`)

    await navigate(client, '/sketch')
    const gateNorth = await waitUntil(
      client,
      () => document.querySelector('[data-testid="gate-reason-1"]')?.textContent || null,
      '北坡落笔门禁结论',
    )
    check('北坡门禁允许独立第一段落笔', gateNorth.includes('可独立绘制'), gateNorth)
    const gateSouth = await evalInPage(client, () => document.querySelector('[data-testid="gate-reason-2"]')?.textContent || '')
    check('下坡门禁因撤回拒绝落笔', gateSouth.includes('撤回'), gateSouth)
    // 草图上凭同一份证据核对各自的点与未处理原因
    const gateRowText = await evalInPage(
      client,
      () => document.querySelector('[data-testid="gate-row-2"]')?.textContent || '',
    )
    check('草图标注同一证据编号', gateRowText.includes('EVI-2026-WALL-01'), gateRowText)
    const gateSouthReceipt = await evalInPage(client, () => document.querySelector('[data-testid="gate-receipt-2"]')?.textContent || '')
    check('草图显示下坡回执为已撤回', gateSouthReceipt === '已撤回', gateSouthReceipt)
    const gateSouthReason = await evalInPage(client, () => document.querySelector('[data-testid="gate-reason-detail-2"]')?.textContent || '')
    check('草图显示下坡未处理原因', gateSouthReason.includes('撤回'), gateSouthReason)
    const gatePoints = await evalInPage(client, () => document.querySelector('[data-testid="gate-row-1"]')?.textContent || '')
    check('草图显示北坡专属/交界点计数', gatePoints.includes('专属 899 / 交界 1'), gatePoints)

    console.log('\n[5] 整组留待复核 → 两幅暂停落笔；释放后恢复')
    await navigate(client, '/detail')
    await waitUntil(
      client,
      (id) => Boolean(document.querySelector(`[data-testid="hold-${id}"]`)),
      '留待按钮出现',
      assignmentId,
    )
    await click(client, `[data-testid="hold-${assignmentId}"]`)
    await sleep(200)
    await navigate(client, '/sketch')
    const heldNorth = await waitUntil(
      client,
      () => document.querySelector('[data-testid="gate-reason-1"]')?.textContent || null,
      '留待后北坡门禁',
    )
    check('留待复核期间北坡也不能落笔', heldNorth.includes('留待复核'), heldNorth)
    await navigate(client, '/detail')
    await click(client, `[data-testid="release-${assignmentId}"]`)
    await sleep(200)
    await navigate(client, '/sketch')
    const releasedNorth = await waitUntil(
      client,
      () => document.querySelector('[data-testid="gate-reason-1"]')?.textContent || null,
      '释放后北坡门禁',
    )
    check('释放后北坡恢复可绘制第一段', releasedNorth.includes('可独立绘制'), releasedNorth)

    console.log('\n[6] 北坡先确认第一段（不含交界点）')
    await click(client, '[data-testid="sketch-confirm-1"]')
    await waitUntil(client, () => (document.querySelector('[data-testid="gate-reason-1"]')?.textContent || '').includes('独立第一段已确认落笔'), '北坡第一段确认完成')
    const northGateAfter = await evalInPage(client, () => document.querySelector('[data-testid="gate-reason-1"]')?.textContent || '')
    check('北坡第一段已落笔、跨界剩余段继续等', northGateAfter.includes('独立第一段已确认落笔'), northGateAfter)
    const southStillBlocked = await evalInPage(client, () => document.querySelector('[data-testid="gate-reason-2"]')?.textContent || '')
    check('下坡仍被拒绝，单边回执不等于整条确认', southStillBlocked.includes('撤回'), southStillBlocked)

    console.log('\n[7] 下坡重新回执核对 → 整段可绘制、分阶段补齐')
    await navigate(client, '/detail')
    await click(client, `[data-testid="receipt-confirm-${assignmentId}-SKET-XP01"]`)
    await sleep(300)
    const fullStatus = await evalInPage(
      client,
      (testId) => document.querySelector(`[data-testid="${testId}"] .flow-badge`)?.textContent || '',
      card,
    )
    check('两幅回执齐全后整段可绘制', fullStatus === '整段可绘制', fullStatus)
    await navigate(client, '/sketch')
    const northBoundaryOnly = await waitUntil(
      client,
      () => document.querySelector('[data-testid="gate-reason-1"]')?.textContent || null,
      '北坡补交界点门禁',
    )
    check('北坡仅剩交界点可补画', northBoundaryOnly.includes('新增 1 点'), northBoundaryOnly)
    await click(client, '[data-testid="sketch-confirm-1"]')
    await sleep(200)
    await click(client, '[data-testid="sketch-confirm-2"]')
    await waitUntil(client, () => (document.querySelector('[data-testid="gate-reason-2"]')?.textContent || '').includes('已全部确认落笔'), '下坡确认完成')

    console.log('\n[8] 留痕回查与持久化')
    await navigate(client, '/detail')
    await waitUntil(client, () => Boolean(document.querySelector('[data-testid="trace-run"]')), '回查面板出现')
    await setNativeValue(client, '[data-testid="trace-query"]', 'D0900')
    await click(client, '[data-testid="trace-run"]')
    const traceText = await waitUntil(
      client,
      () => document.querySelector('[data-testid="trace-result"]')?.textContent || null,
      'D0900 回查结果',
    )
    check('交界点 D0900 可回查分派与确认', traceText.includes('参与分派 1 次') && traceText.includes('图幅确认 1 次'), traceText)
    const confirmationRows = await evalInPage(
      client,
      () => document.querySelectorAll('[data-testid^="confirmation-row-CNF-"]').length,
    )
    check('图幅确认留痕共 3 笔（北坡2、下坡1）', confirmationRows === 3, `实际 ${confirmationRows} 笔`)
    const adoptedTag = await evalInPage(
      client,
      () => document.querySelector('[data-testid="assign-state-1"]')?.textContent || '',
    )
    check('已采用点标记为「已确认落笔」', adoptedTag === '已确认落笔', adoptedTag)
    // 尾点 D1600 不在首屏，用回查面板核对它同样已确认（且随下坡剩余段落笔）
    await setNativeValue(client, '[data-testid="trace-query"]', 'D1600')
    await click(client, '[data-testid="trace-run"]')
    const tailTrace = await waitUntil(
      client,
      () => document.querySelector('[data-testid="trace-result"]')?.textContent || null,
      'D1600 回查结果',
    )
    check('尾点 D1600 可回查且已图幅确认', tailTrace.includes('参与分派 1 次') && tailTrace.includes('图幅确认 1 次'), tailTrace)

    // 刷新后 localStorage 持久化仍在
    await navigate(client, '/detail')
    await waitUntil(client, () => Boolean(document.querySelector('[data-testid^="assignment-card-ASG-"]')), '刷新后分派单仍在')
    const persistedCards = await evalInPage(
      client,
      () => document.querySelectorAll('[data-testid^="assignment-card-ASG-"]').length,
    )
    check('刷新后分派单仍可重开核对', persistedCards >= 1, `实际 ${persistedCards} 张`)
    const persistedTrace = await evalInPage(
      client,
      () => window.localStorage.getItem('survey-field-desk:assignments') !== null,
    )
    check('分派证据持久化在浏览器存储', persistedTrace === true)

    console.log('\n[9] 未采用点重核图幅后可继续分派（清空后二次分派）')
    await click(client, '[data-testid="load-stress"]')
    await sleep(300)
    await setNativeValue(client, '[data-testid="select-feature"]', '北坡石墙')
    await setNativeValue(client, '[data-testid="range-start"]', 'D1500')
    await setNativeValue(client, '[data-testid="range-end"]', 'D1600')
    await setNativeValue(client, '[data-testid="evidence-id"]', 'EVI-2026-WALL-02')
    await click(client, '[data-testid="submit-assignment"]')
    const secondCard = await waitUntil(
      client,
      () => document.querySelector('[data-testid^="assignment-card-ASG-"]')?.getAttribute('data-testid') || null,
      '二次分派建立',
    )
    check('重核后未采用点可再次分派', secondCard.includes('ASG-0001'), secondCard)

    console.log('\n[10] 首屏节点数复核（二次载入仍 ≤ 80）')
    const recheckRows = await evalInPage(
      client,
      () => document.querySelectorAll('.data-table tbody tr[data-testid^="row-"]').length,
    )
    check('窗口化后首屏数据行节点稳定 ≤ 80', recheckRows <= 80, `实际 ${recheckRows} 个`)
  } catch (error) {
    failures += 1
    console.error(`\n验收脚本异常: ${error.stack || error.message}`)
    try {
      const { data } = await client.send('Page.captureScreenshot', { format: 'png' })
      const shot = join(tmpdir(), `cdp-failure-${process.pid}.png`)
      writeFileSync(shot, Buffer.from(data, 'base64'))
      console.error(`失败截图: ${shot}`)
    } catch {
      /* 截图失败忽略 */
    }
  } finally {
    client.close()
    killProcessGroup(child)
    if (previewServer) killProcessGroup(previewServer)
    // 等浏览器释放 profile 文件后再清理，避免 ENOTEMPTY
    for (let i = 0; i < 10; i += 1) {
      await sleep(200)
      try {
        rmSync(profileDir, { recursive: true, force: true })
        break
      } catch {
        /* 重试 */
      }
    }
  }

  if (failures > 0) {
    console.error(`\n验收失败 ${failures} 项`)
    process.exit(1)
  }
  console.log('\n全部验收通过 ✅')
}

main()
