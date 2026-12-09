/**
 * deskward workbench — local-only client.
 *
 * No framework, no CDN, no external fonts. It talks to the loopback daemon for
 * state, sends every write with the per-process CSRF token it was served with,
 * and renders with DOM APIs (never innerHTML) so a title can never inject markup.
 */
(() => {
  'use strict'

  const boot = window.__DESKWARD_BOOT__ ?? null
  const POLL_MS = 2500
  const $ = (id) => document.getElementById(id)

  const I18N = {
    en: {
      waiting: 'Waiting',
      toReview: 'To review',
      executing: 'Executing',
      sources: 'Sources',
      alerts: 'Anomalies',
      dismiss: 'Dismiss',
      ackedOngoing: 'Ongoing · Dismissed',
      stallLabel: 'Stall after (minutes)',
      stallHint: 'DSH open turns only. Approval waits and unreadable logs are suppressed.',
      stallInvalid: 'Use 1–120 minutes.',
      search: 'Search title, project, source…',
      filterAll: 'All',
      filterWaiting: 'Waiting',
      filterRunning: 'Running',
      filterReview: 'To review',
      filterDone: 'Done',
      filterSnoozed: 'Snoozed',
      seen: '✓ Seen',
      pin: 'Pin',
      unpin: 'Unpin',
      later: 'Later',
      unsnooze: 'Unsnooze',
      open: 'Open',
      markAll: 'Mark all seen',
      sourcesTitle: 'Sources',
      sourcesHint:
        'Every source is read-only and stays on this machine. Hiding only affects this workbench; nothing is disabled on disk.',
      hide: 'Hide',
      show: 'Show',
      available: 'available',
      unavailable: 'not found',
      error: 'error',
      items: 'items',
      waitingApproval: 'waiting approval',
      waitingQuestion: 'waiting answer',
      waitingInput: 'waiting input',
      waitingMixed: 'waiting',
      snoozedUntil: 'snoozed until',
      runningFor: 'running',
      justNow: 'just now',
      emptyTitle: 'Nothing is running locally',
      emptyHint: 'Sessions from your coding agents appear here as soon as they write local state.',
      emptyFilterTitle: 'Nothing matches',
      emptyFilterHint: 'Try another filter, or clear the search.',
      loading: 'Reading local sources…',
      offline: 'Not reachable',
      live: 'Local only',
      updated: 'updated',
      projectGroup: 'project',
      sourceGroup: 'source',
      pinLimit: 'Pin limit reached (3).',
      themeAuto: 'Theme: auto',
      themeLight: 'Theme: light',
      themeDark: 'Theme: dark',
      themeShortAuto: 'Auto',
      themeShortLight: 'Light',
      themeShortDark: 'Dark',
      subagent: 'subagent',
      offlineTitle: 'This page is not connected',
      offlineHint: 'Open the URL printed by `deskward start` instead of reloading a cached page.',
    },
    zh: {
      waiting: '等待中',
      toReview: '待查看',
      executing: '执行中',
      sources: '数据源',
      alerts: '异常',
      dismiss: '知道了',
      ackedOngoing: '异常持续 · 已知道',
      stallLabel: '无活动阈值（分钟）',
      stallHint: '仅针对 DSH 的开放回合；审批等待与不可读日志会被抑制。',
      stallInvalid: '请输入 1–120 分钟。',
      search: '搜索标题、项目或数据源…',
      filterAll: '全部',
      filterWaiting: '等待',
      filterRunning: '运行',
      filterReview: '待查看',
      filterDone: '完成',
      filterSnoozed: '稍后',
      seen: '✓ 已看',
      pin: '置顶',
      unpin: '取消置顶',
      later: '稍后',
      unsnooze: '取消稍后',
      open: '打开',
      markAll: '全部标记已看',
      sourcesTitle: '数据源',
      sourcesHint: '所有数据源均为只读，数据不离开本机。隐藏只影响本工作台展示，不会改动磁盘上的任何内容。',
      hide: '隐藏',
      show: '显示',
      available: '可用',
      unavailable: '未找到',
      error: '错误',
      items: '项',
      waitingApproval: '等待批准',
      waitingQuestion: '等待回答',
      waitingInput: '等待输入',
      waitingMixed: '等待处理',
      snoozedUntil: '稍后至',
      runningFor: '已运行',
      justNow: '刚刚',
      emptyTitle: '本机没有运行中的任务',
      emptyHint: '编码助手写入本地状态后，会话会自动出现在这里。',
      emptyFilterTitle: '没有匹配项',
      emptyFilterHint: '换个筛选条件，或清空搜索词。',
      loading: '正在读取本地数据源…',
      offline: '连接中断',
      live: '仅本机',
      updated: '更新于',
      projectGroup: '项目',
      sourceGroup: '来源',
      pinLimit: '置顶数量已达上限（3 个）。',
      themeAuto: '主题：跟随系统',
      themeLight: '主题：浅色',
      themeDark: '主题：深色',
      themeShortAuto: '自动',
      themeShortLight: '浅色',
      themeShortDark: '深色',
      subagent: '子代理',
      offlineTitle: '此页面未连接',
      offlineHint: '请打开 `deskward start` 打印的 URL，而不是刷新已缓存的旧页面。',
    },
  }

  const FILTERS = ['all', 'waiting', 'running', 'review', 'done', 'snoozed']

  const state = {
    data: null,
    filter: 'all',
    filterInitialized: false,
    query: '',
    lang: 'en',
    theme: 'auto',
    hiddenSources: [],
    stallMinutes: 8,
    menuFor: null,
    pending: false,
    lastError: null,
    timer: null,
    toastTimer: null,
    stopped: false,
  }

  function t(key) {
    return (I18N[state.lang] && I18N[state.lang][key]) || I18N.en[key] || key
  }

  function el(tag, className, text) {
    const node = document.createElement(tag)
    if (className) node.className = className
    if (text !== undefined && text !== null) node.textContent = String(text)
    return node
  }

  function sourceLabel(source) {
    const found = state.data?.sources?.find((entry) => entry.id === source)
    return found?.label ?? source
  }

  function setText(id, value) {
    const node = $(id)
    if (node) node.textContent = value
  }

  function applyStaticLabels() {
    setText('stat-waiting-label', t('waiting'))
    setText('stat-review-label', t('toReview'))
    setText('stat-executing-label', t('executing'))
    setText('stat-sources-label', t('sources'))
    setText('stat-alerts-label', t('alerts'))
    setText('stall-label', t('stallLabel'))
    setText('stall-hint', t('stallHint'))
    const search = $('search')
    if (search) search.placeholder = t('search')
    setText('mark-all', t('markAll'))
    setText('sources-toggle', t('sources'))
    setText('drawer-title', t('sourcesTitle'))
    setText('drawer-hint', t('sourcesHint'))
    const lang = $('lang')
    if (lang) lang.textContent = state.lang === 'zh' ? 'EN' : '中文'
    const theme = $('theme')
    if (theme) {
      theme.textContent =
        state.theme === 'auto' ? t('themeShortAuto') : state.theme === 'light' ? t('themeShortLight') : t('themeShortDark')
      theme.title =
        state.theme === 'auto' ? t('themeAuto') : state.theme === 'light' ? t('themeLight') : t('themeDark')
    }
  }

  function relTime(ts) {
    if (typeof ts !== 'number' || !ts) return ''
    const diff = Date.now() - ts
    if (diff < 45_000) return t('justNow')
    const minutes = Math.round(diff / 60_000)
    if (minutes < 60) return `${minutes}m`
    const hours = Math.round(diff / 3_600_000)
    if (hours < 24) return `${hours}h`
    const days = Math.round(diff / 86_400_000)
    if (days < 7) return `${days}d`
    const date = new Date(ts)
    return `${date.getMonth() + 1}/${date.getDate()}`
  }

  function duration(ms) {
    if (typeof ms !== 'number' || ms <= 0) return ''
    const minutes = Math.floor(ms / 60_000)
    if (minutes < 1) return '<1m'
    if (minutes < 60) return `${minutes}m`
    const hours = Math.floor(minutes / 60)
    const rest = minutes % 60
    return rest > 0 ? `${hours}h${rest}m` : `${hours}h`
  }

  function clockTime(ts) {
    if (typeof ts !== 'number') return ''
    const date = new Date(ts)
    return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
  }

  function shortPath(value) {
    if (typeof value !== 'string' || value.length === 0) return ''
    return value.length > 52 ? '…' + value.slice(-51) : value
  }

  function statusKind(item) {
    if (item.snoozed) return 'idle'
    if (item.status === 'waiting' || item.waitingOnMe) return 'waiting'
    if (item.status === 'running') return 'running'
    if (item.status === 'failed') return 'failed'
    if (item.status === 'done') return 'done'
    return 'idle'
  }

  function waitingLabel(item) {
    if (item.waitingKind === 'question') return t('waitingQuestion')
    if (item.waitingKind === 'approval') return t('waitingApproval')
    if (item.waitingKind === 'input') return t('waitingInput')
    if (item.waitingKind === 'mixed') return t('waitingMixed')
    return t('waitingMixed')
  }

  function matches(item, query) {
    if (!query) return true
    const haystack = [
      item.title,
      item.summary,
      item.subtitle,
      item.group?.label,
      sourceLabel(item.source),
      ...(Array.isArray(item.meta) ? item.meta : []),
    ]
      .filter((value) => typeof value === 'string')
      .join(' ')
      .toLowerCase()
    return haystack.includes(query)
  }

  function passesFilter(item, filter) {
    if (filter === 'waiting') return item.waitingOnMe === true || item.status === 'waiting'
    if (filter === 'running') return item.status === 'running'
    if (filter === 'review') return item.needsReview === true
    if (filter === 'done') return item.status === 'done'
    if (filter === 'snoozed') return item.snoozed === true
    return true
  }

  function visibleItems() {
    const items = state.data?.items ?? []
    const query = state.query.trim().toLowerCase()
    return items.filter((item) => passesFilter(item, state.filter) && matches(item, query))
  }

  function chipCount(filter) {
    const items = state.data?.items ?? []
    if (filter === 'all') return items.length
    return items.filter((item) => passesFilter(item, filter)).length
  }

  function renderStats() {
    const stats = state.data?.stats ?? {}
    setText('stat-waiting', stats.waiting ?? 0)
    setText('stat-alerts', stats.alerts ?? 0)
    setText('stat-review', stats.toReview ?? 0)
    setText('stat-executing', stats.executing ?? 0)
    setText('stat-sources', stats.sources ?? 0)
    const alertCard = $('stat-alerts-card')
    if (alertCard) alertCard.hidden = (stats.alerts ?? 0) === 0
    const sources = $('stat-sources')
    if (sources) {
      sources.title = `${stats.sources ?? 0}/${stats.sourcesTotal ?? 0} ${t('available')}`
    }
  }

  function renderChips() {
    const host = $('chips')
    if (!host) return
    host.textContent = ''
    for (const filter of FILTERS) {
      const button = el('button', 'chip')
      button.type = 'button'
      button.dataset.filter = filter
      button.setAttribute('role', 'tab')
      button.setAttribute('aria-selected', state.filter === filter ? 'true' : 'false')
      if (state.filter === filter) button.classList.add('is-active')
      button.append(el('span', 'chip-label', t(`filter${filter[0].toUpperCase()}${filter.slice(1)}`)))
      button.append(el('span', 'chip-count', chipCount(filter)))
      host.append(button)
    }
  }

  function alertTitle(alert) {
    if (!alert || typeof alert !== 'object') return ''
    if (alert.kind === 'stalled') {
      const minutes = Number.isFinite(alert.minutes) ? alert.minutes : 8
      return state.lang === 'zh' ? `${minutes} 分钟无新活动` : `No activity for ${minutes}m`
    }
    if (alert.kind === 'looping') {
      const count = Number.isFinite(alert.count) ? alert.count : 3
      return state.lang === 'zh' ? `同一命令连续失败 ${count} 次` : `Same command failed ${count} times`
    }
    return alert.title || ''
  }

  function alertDetail(alert) {
    if (!alert || typeof alert !== 'object') return ''
    const source = sourceLabel(alert.source)
    if (alert.kind === 'looping') {
      const command = typeof alert.signature === 'string' ? shortPath(alert.signature) : ''
      return [source, alert.tool, command].filter(Boolean).join(' · ')
    }
    const last = typeof alert.since === 'number' ? relTime(alert.since) : ''
    return [source, state.lang === 'zh' ? '上次活动' : 'last activity', last].filter(Boolean).join(' · ')
  }

  function renderAlerts() {
    const host = $('alerts')
    if (!host) return
    host.textContent = ''
    const alerts = Array.isArray(state.data?.alerts) ? state.data.alerts : []
    host.hidden = alerts.length === 0
    if (alerts.length === 0) return
    const head = el('div', 'alerts-head')
    head.append(el('span', '', t('alerts')))
    head.append(el('span', 'alerts-count', alerts.length))
    host.append(head)
    for (const alert of alerts) {
      const card = el('article', 'alert-card')
      card.dataset.alertId = alert.id
      card.append(el('span', 'alert-dot'))
      const body = el('div', 'alert-body')
      body.append(el('div', 'alert-title', alertTitle(alert)))
      body.append(el('div', 'alert-detail', alertDetail(alert)))
      card.append(body)
      const dismiss = el('button', 'alert-dismiss', t('dismiss'))
      dismiss.type = 'button'
      dismiss.dataset.alertId = alert.id
      card.append(dismiss)
      host.append(card)
    }
  }

  function badgeFor(item) {
    if (item.snoozed) {
      return el('span', 'badge', `${t('snoozedUntil')} ${clockTime(item.snoozedUntil)}`)
    }
    if (item.waitingOnMe || item.status === 'waiting') {
      return el('span', 'badge badge-waiting', waitingLabel(item))
    }
    if (item.needsReview) return el('span', 'badge badge-review', t('toReview'))
    return null
  }

  function actButton(label, action, options = {}) {
    const button = el('button', `act${options.primary ? ' act-primary' : ''}${options.on ? ' is-on' : ''}`, label)
    button.type = 'button'
    button.dataset.act = action
    if (options.title) button.title = options.title
    if (options.pressed !== undefined) button.setAttribute('aria-pressed', options.pressed ? 'true' : 'false')
    return button
  }

  function buildCard(item) {
    const card = el('article', 'card')
    card.dataset.id = item.id
    if (item.pinned) card.classList.add('is-pinned')
    if (item.snoozed) card.classList.add('is-snoozed')

    const dot = el('span', `dot dot-${statusKind(item)}`)
    dot.setAttribute('aria-hidden', 'true')
    card.append(dot)

    const main = el('div', 'card-main')
    const titleRow = el('div', 'card-title')
    titleRow.append(el('span', 'card-title-text', item.title || item.id))
    if (Array.isArray(item.tags) && item.tags.includes('subagent')) {
      titleRow.append(el('span', 'badge', t('subagent')))
    }
    const badge = badgeFor(item)
    if (badge) titleRow.append(badge)
    if (item.alert?.acked) titleRow.append(el('span', 'badge badge-alert-acked', t('ackedOngoing')))
    main.append(titleRow)

    const summary = el('div', `card-summary${item.summary ? '' : ' is-empty'}`, item.summary || '—')
    main.append(summary)

    const meta = el('div', 'card-meta')
    meta.append(el('span', 'meta-source', sourceLabel(item.source)))
    if (typeof item.changedAt === 'number') {
      meta.append(el('span', 'meta-sep'))
      meta.append(el('span', '', `${relTime(item.changedAt)}`))
    }
    if (item.status === 'running' && typeof item.startedAt === 'number') {
      meta.append(el('span', 'meta-sep'))
      meta.append(el('span', '', `${t('runningFor')} ${duration(Date.now() - item.startedAt)}`))
    }
    if (item.group && item.group.kind === 'project' && item.subtitle) {
      meta.append(el('span', 'meta-sep'))
      meta.append(el('span', 'meta-path', shortPath(item.subtitle)))
    }
    if (Array.isArray(item.meta) && item.meta.length > 0) {
      meta.append(el('span', 'meta-sep'))
      meta.append(el('span', '', item.meta[0]))
    }
    main.append(meta)
    card.append(main)

    const actions = el('div', 'card-actions')
    if (item.jump) actions.append(actButton(t('open'), 'open', { primary: true }))
    if (item.needsReview) actions.append(actButton(t('seen'), 'seen'))
    actions.append(actButton(item.pinned ? t('unpin') : t('pin'), item.pinned ? 'unpin' : 'pin', { on: item.pinned }))
    if (item.snoozed) {
      actions.append(actButton(t('unsnooze'), 'unsnooze'))
    } else if (item.needsReview || item.waitingOnMe || item.status === 'waiting') {
      actions.append(actButton(t('later'), 'later'))
    }

    if (state.menuFor === item.id) {
      const menu = el('div', 'later-menu')
      menu.setAttribute('role', 'menu')
      for (const [preset, label] of [
        ['30m', '30m'],
        ['2h', '2h'],
        ['tomorrow-9', state.lang === 'zh' ? '明早 9:00' : 'Tomorrow 9:00'],
      ]) {
        const option = el('button', 'later-item', label)
        option.type = 'button'
        option.dataset.act = 'snooze'
        option.dataset.preset = preset
        option.setAttribute('role', 'menuitem')
        menu.append(option)
      }
      actions.append(menu)
    }
    card.append(actions)
    return card
  }

  function renderList() {
    const host = $('list')
    if (!host) return
    host.textContent = ''
    if (!state.data) {
      const empty = el('div', 'empty')
      empty.append(el('div', 'empty-title', t('loading')))
      host.append(empty)
      return
    }
    const items = visibleItems()
    if (items.length === 0) {
      const hasItems = (state.data.items ?? []).length > 0
      const empty = el('div', 'empty')
      empty.append(el('div', 'empty-title', hasItems ? t('emptyFilterTitle') : t('emptyTitle')))
      empty.append(el('div', 'empty-hint', hasItems ? t('emptyFilterHint') : t('emptyHint')))
      host.append(empty)
      return
    }
    const groups = new Map()
    for (const item of items) {
      const key = item.group?.key ?? 'other'
      if (!groups.has(key)) groups.set(key, { label: item.group?.label ?? key, kind: item.group?.kind ?? 'source', items: [] })
      groups.get(key).items.push(item)
    }
    for (const group of groups.values()) {
      const section = el('section', 'group')
      const head = el('div', 'group-head')
      const name = el('span', 'group-name')
      name.append(el('span', '', group.label))
      name.append(el('span', 'group-kind', group.kind === 'project' ? t('projectGroup') : t('sourceGroup')))
      head.append(name)
      head.append(el('span', 'group-count', group.items.length))
      section.append(head)
      const cards = el('div', 'cards')
      for (const item of group.items) cards.append(buildCard(item))
      section.append(cards)
      host.append(section)
    }
  }

  function renderFooter() {
    const left = $('foot-status')
    const right = $('foot-updated')
    if (!left || !right) return
    left.textContent = ''
    if (state.lastError) {
      const dot = el('span', 'live-dot is-stale')
      left.append(dot)
      left.append(el('span', '', `${t('offline')} · ${state.lastError}`))
    } else if (!state.data) {
      left.append(el('span', '', t('loading')))
    } else {
      left.append(el('span', 'live-dot'))
      const seconds = Math.max(0, Math.round((Date.now() - (state.data.updatedAt ?? Date.now())) / 1000))
      left.append(el('span', '', `${t('live')} · 127.0.0.1 · ${seconds}s`))
    }
    right.textContent = state.data
      ? `${t('updated')} ${clockTime(state.data.updatedAt)} · v${boot?.version ?? ''}`
      : `v${boot?.version ?? ''}`
  }

  function renderDrawer() {
    const list = $('source-list')
    if (!list) return
    list.textContent = ''
    for (const source of state.data?.sources ?? []) {
      const row = el('li', `source-row${state.hiddenSources.includes(source.id) ? ' is-off' : ''}`)
      const dot = el(
        'span',
        `source-dot${source.ok ? (source.available ? ' is-available' : '') : ' is-error'}`,
      )
      row.append(dot)
      const body = el('div')
      body.append(el('div', 'source-name', source.label))
      const status = source.ok
        ? `${source.available ? t('available') : t('unavailable')} · ${source.count} ${t('items')}`
        : `${t('error')} · ${source.error ?? ''}`
      body.append(el('div', 'source-sub', status))
      row.append(body)
      const toggle = el('button', 'source-action', state.hiddenSources.includes(source.id) ? t('show') : t('hide'))
      toggle.type = 'button'
      toggle.dataset.source = source.id
      row.append(toggle)
      list.append(row)
    }
  }

  function render() {
    renderStats()
    renderChips()
    renderAlerts()
    renderList()
    renderDrawer()
    renderFooter()
    const markAll = $('mark-all')
    if (markAll) {
      const pending = state.data?.stats?.toReview ?? 0
      markAll.disabled = pending === 0
      markAll.classList.toggle('is-disabled', pending === 0)
    }
  }

  function schedule() {
    if (state.stopped) return
    if (state.timer) clearTimeout(state.timer)
    state.timer = setTimeout(refresh, POLL_MS)
  }

  function applySettings(settings) {
    if (!settings) return
    const systemZh = String(navigator.language ?? '').toLowerCase().startsWith('zh')
    const lang = settings.lang === 'auto' ? (systemZh ? 'zh' : 'en') : settings.lang
    state.theme = settings.theme ?? 'auto'
    document.documentElement.dataset.theme = state.theme
    state.hiddenSources = Array.isArray(settings.hiddenSources) ? settings.hiddenSources : []
    state.stallMinutes = Number.isInteger(settings.stallMinutes) ? settings.stallMinutes : 8
    const stallInput = $('stall-minutes')
    if (stallInput && document.activeElement !== stallInput) stallInput.value = String(state.stallMinutes)
    if (!state.filterInitialized) {
      state.filter = FILTERS.includes(settings.view) ? settings.view : 'all'
      state.filterInitialized = true
    }
    if (lang !== state.lang) {
      state.lang = lang
      document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en'
      applyStaticLabels()
    }
  }

  async function refresh() {
    if (state.stopped) return
    try {
      const response = await fetch('/api/state', { headers: { accept: 'application/json' }, cache: 'no-store' })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const data = await response.json()
      state.data = data
      state.lastError = null
      applySettings(data.settings)
      render()
    } catch (error) {
      state.lastError = String(error?.message ?? error)
      renderFooter()
    } finally {
      schedule()
    }
  }

  function toast(message) {
    const node = $('toast')
    if (!node) return
    node.textContent = message
    node.hidden = false
    if (state.toastTimer) clearTimeout(state.toastTimer)
    state.toastTimer = setTimeout(() => {
      node.hidden = true
    }, 2600)
  }

  async function post(path, body) {
    if (!boot?.token) throw new Error('missing session token')
    const response = await fetch(path, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-deskward-token': boot.token,
      },
      body: JSON.stringify(body ?? {}),
    })
    let data = {}
    try {
      data = await response.json()
    } catch {}
    if (!response.ok || data.ok === false) throw new Error(data.error || `HTTP ${response.status}`)
    return data
  }

  async function saveSettings(patch) {
    try {
      await post('/api/settings', patch)
    } catch (error) {
      toast(String(error?.message ?? error))
    }
    await refresh()
  }

  function findItem(id) {
    return (state.data?.items ?? []).find((item) => item.id === id)
  }

  async function handleAction(action, id, extra) {
    const item = findItem(id)
    if (!item) return
    try {
      if (action === 'open') {
        if (!item.jump) return
        await post('/api/open', item.jump)
        return
      }
      if (action === 'seen') {
        await post('/api/review', { id })
        await refresh()
        return
      }
      if (action === 'pin') {
        await post('/api/attention', { id, action: 'pin' })
        await refresh()
        return
      }
      if (action === 'unpin') {
        await post('/api/attention', { id, action: 'unpin' })
        await refresh()
        return
      }
      if (action === 'unsnooze') {
        await post('/api/attention', { id, action: 'unsnooze' })
        await refresh()
        return
      }
      if (action === 'snooze') {
        const preset = extra?.preset
        await post('/api/attention', { id, action: 'snooze', preset })
        await refresh()
      }
    } catch (error) {
      const message = String(error?.message ?? error)
      toast(message === 'pin-limit' ? t('pinLimit') : message)
    }
  }

  function bindList() {
    const list = $('list')
    if (!list) return
    list.addEventListener('click', (event) => {
      const target = event.target instanceof Element ? event.target : null
      if (!target) return
      const actionNode = target.closest('[data-act]')
      const card = target.closest('.card')
      if (actionNode && card) {
        event.preventDefault()
        const action = actionNode.dataset.act
        const id = card.dataset.id
        if (action === 'later') {
          state.menuFor = state.menuFor === id ? null : id
          renderList()
          return
        }
        state.menuFor = null
        void handleAction(action, id, { preset: actionNode.dataset.preset })
        return
      }
      if (!target.closest('.later-menu')) {
        if (state.menuFor) {
          state.menuFor = null
          renderList()
        }
      }
    })
  }

  async function dismissAlert(alertId, button) {
    if (button) {
      button.disabled = true
      button.closest('.alert-card')?.classList.add('is-acking')
    }
    try {
      await post('/api/alerts/ack', { alertId })
      await refresh()
    } catch (error) {
      toast(String(error?.message ?? error))
      if (button) button.disabled = false
    }
  }

  function bindAlerts() {
    const host = $('alerts')
    if (!host) return
    host.addEventListener('click', (event) => {
      const target = event.target instanceof Element ? event.target.closest('.alert-dismiss') : null
      if (!target) return
      event.preventDefault()
      void dismissAlert(target.dataset.alertId, target)
    })
  }

  function bindChrome() {
    const chips = $('chips')
    if (chips) {
      chips.addEventListener('click', (event) => {
        const target = event.target instanceof Element ? event.target.closest('[data-filter]') : null
        if (!target) return
        const filter = target.dataset.filter
        if (!FILTERS.includes(filter)) return
        state.filter = filter
        void saveSettings({ view: filter })
      })
    }

    const search = $('search')
    if (search) {
      search.addEventListener('input', () => {
        state.query = search.value
        renderList()
      })
      search.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') {
          search.value = ''
          state.query = ''
          renderList()
          search.blur()
        }
      })
    }

    const markAll = $('mark-all')
    if (markAll) {
      markAll.addEventListener('click', async () => {
        try {
          await post('/api/review', { all: true })
          await refresh()
        } catch (error) {
          toast(String(error?.message ?? error))
        }
      })
    }

    const lang = $('lang')
    if (lang) {
      lang.addEventListener('click', () => {
        const next = state.lang === 'zh' ? 'en' : 'zh'
        void saveSettings({ lang: next })
      })
    }

    const theme = $('theme')
    if (theme) {
      theme.addEventListener('click', () => {
        const next = state.theme === 'auto' ? 'light' : state.theme === 'light' ? 'dark' : 'auto'
        void saveSettings({ theme: next })
      })
    }

    const openDrawer = $('sources-toggle')
    const drawer = $('drawer')
    const scrim = $('scrim')
    const closeDrawer = $('drawer-close')
    const setDrawer = (open) => {
      if (!drawer || !scrim || !openDrawer) return
      drawer.hidden = !open
      scrim.hidden = !open
      openDrawer.setAttribute('aria-expanded', open ? 'true' : 'false')
    }
    if (openDrawer) openDrawer.addEventListener('click', () => setDrawer(drawer?.hidden !== false))
    if (closeDrawer) closeDrawer.addEventListener('click', () => setDrawer(false))
    if (scrim) scrim.addEventListener('click', () => setDrawer(false))

    const stallInput = $('stall-minutes')
    if (stallInput) {
      stallInput.addEventListener('change', () => {
        const minutes = Number(stallInput.value)
        if (!Number.isInteger(minutes) || minutes < 1 || minutes > 120) {
          toast(t('stallInvalid'))
          stallInput.value = String(state.stallMinutes)
          return
        }
        void saveSettings({ stallMinutes: minutes })
      })
    }

    const sourceList = $('source-list')
    if (sourceList) {
      sourceList.addEventListener('click', (event) => {
        const target = event.target instanceof Element ? event.target.closest('[data-source]') : null
        if (!target) return
        const source = target.dataset.source
        if (!source) return
        const hidden = new Set(state.hiddenSources)
        if (hidden.has(source)) hidden.delete(source)
        else hidden.add(source)
        void saveSettings({ hiddenSources: [...hidden] })
      })
    }

    document.addEventListener('keydown', (event) => {
      const target = event.target
      const typing =
        target instanceof HTMLElement &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
      if (event.key === '/' && !typing) {
        event.preventDefault()
        const searchNode = $('search')
        if (searchNode) searchNode.focus()
        return
      }
      if (event.key === 'Escape') {
        if (state.menuFor) {
          state.menuFor = null
          renderList()
        }
        if (drawer && !drawer.hidden) setDrawer(false)
      }
    })

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') void refresh()
    })
  }

  function init() {
    bindList()
    bindAlerts()
    bindChrome()
    if (!boot?.token) {
      state.lastError = t('offlineTitle')
      renderFooter()
      return
    }
    const version = $('version')
    if (version) version.textContent = `v${boot.version ?? '0.0.0'}`
    applyStaticLabels()
    void refresh()
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init)
  else init()
})()
