/**
 * Locale-owned copy for the interactive multi-resolution code canvas panel across all 8 shipped languages.
 *
 * @module @deepseek-ai/dsh-client-ui-canvas/client/locales
 */

import type {} from '@deepseek-ai/dsh-client-ui-slots'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** Code canvas panel controls, badges, and status messages. */
    canvasPanel: CanvasPanelKey
  }
}

/** Locale namespace registered on `ctx.locale`. */
export const NS = 'canvasPanel'

/** Chinese copy; its keys define {@link CanvasPanelKey}. */
export const zh = {
  'tab.title': '代码画布',
  'header.version': '索引 v{version}',
  'header.budget': '预算 {used}/{budget} tok',
  'header.refresh': '刷新索引',
  'header.fullscreen': '全屏切换',
  'header.exitFullscreen': '退出全屏',
  'state.loading': '正在加载代码画布…',
  'state.error': '无法加载代码画布：{message}',
  'state.retry': '重试',
  'state.empty': '当前工作区暂无已索引的代码区块。',
  'section.blocks': 'L0/L1 区块拓扑',
  'section.workingSet': '当前展开工作集（{count}）',
  'section.workingSetEmpty': '暂无展开节点',
  'section.detail': '节点详情',
  'section.notes': '调查笔记（{count}）',
  'section.trajectory': '轨迹统计：展开 {unfold} · 折叠 {fold} · 淘汰 {evict}',
  'badge.pinned': '已钉住',
  'badge.stale': '待刷新',
  'badge.focused': '焦点',
  'action.unfold': '展开',
  'action.fold': '折叠',
  'action.pin': '钉住',
  'action.unpin': '取消钉住',
  'action.inspect': '查看',
  'note.placeholder': '添加一条持久批注…',
  'note.submit': '添加笔记',
} as const

/** Every copy key owned by the canvas panel namespace. */
export type CanvasPanelKey = keyof typeof zh

/** English copy. */
export const en: Record<CanvasPanelKey, string> = {
  'tab.title': 'Code canvas',
  'header.version': 'Index v{version}',
  'header.budget': 'Budget {used}/{budget} tok',
  'header.refresh': 'Refresh index',
  'header.fullscreen': 'Fullscreen',
  'header.exitFullscreen': 'Exit fullscreen',
  'state.loading': 'Loading code canvas…',
  'state.error': 'Failed to load code canvas: {message}',
  'state.retry': 'Retry',
  'state.empty': 'No indexed code blocks in this workspace yet.',
  'section.blocks': 'L0/L1 block topology',
  'section.workingSet': 'Opened working set ({count})',
  'section.workingSetEmpty': 'No opened nodes',
  'section.detail': 'Node details',
  'section.notes': 'Investigation notes ({count})',
  'section.trajectory': 'Trajectory: {unfold} unfolds · {fold} folds · {evict} evictions',
  'badge.pinned': 'Pinned',
  'badge.stale': 'Stale',
  'badge.focused': 'Focus',
  'action.unfold': 'Unfold',
  'action.fold': 'Fold',
  'action.pin': 'Pin',
  'action.unpin': 'Unpin',
  'action.inspect': 'Inspect',
  'note.placeholder': 'Add a durable note…',
  'note.submit': 'Add note',
}

/** Japanese copy. */
export const ja: Record<CanvasPanelKey, string> = {
  'tab.title': 'コードキャンバス',
  'header.version': 'インデックス v{version}',
  'header.budget': '予算 {used}/{budget} tok',
  'header.refresh': '再インデックス',
  'header.fullscreen': '全画面',
  'header.exitFullscreen': '全画面終了',
  'state.loading': 'コードキャンバスを読み込み中…',
  'state.error': 'コードキャンバスの読み込みに失敗しました：{message}',
  'state.retry': '再試行',
  'state.empty': 'このワークスペースにはまだインデックス済みブロックがありません。',
  'section.blocks': 'L0/L1 ブロック構成',
  'section.workingSet': '展開中の作業セット（{count}）',
  'section.workingSetEmpty': '展開中のノードはありません',
  'section.detail': 'ノード詳細',
  'section.notes': '調査メモ（{count}）',
  'section.trajectory': '軌跡：展開 {unfold} · 折りたたみ {fold} · 退避 {evict}',
  'badge.pinned': '固定済み',
  'badge.stale': '要更新',
  'badge.focused': 'フォーカス',
  'action.unfold': '展開',
  'action.fold': '折りたたむ',
  'action.pin': '固定',
  'action.unpin': '固定解除',
  'action.inspect': '表示',
  'note.placeholder': '永続メモを追加…',
  'note.submit': 'メモ追加',
}

/** Spanish copy. */
export const es: Record<CanvasPanelKey, string> = {
  'tab.title': 'Lienzo de código',
  'header.version': 'Índice v{version}',
  'header.budget': 'Presupuesto {used}/{budget} tok',
  'header.refresh': 'Actualizar índice',
  'header.fullscreen': 'Pantalla completa',
  'header.exitFullscreen': 'Salir de pantalla completa',
  'state.loading': 'Cargando lienzo de código…',
  'state.error': 'No se pudo cargar el lienzo: {message}',
  'state.retry': 'Reintentar',
  'state.empty': 'Todavía no hay bloques indexados en este espacio de trabajo.',
  'section.blocks': 'Topología de bloques L0/L1',
  'section.workingSet': 'Conjunto abierto ({count})',
  'section.workingSetEmpty': 'Sin nodos abiertos',
  'section.detail': 'Detalles del nodo',
  'section.notes': 'Notas de investigación ({count})',
  'section.trajectory': 'Trayectoria: {unfold} despliegues · {fold} pliegues · {evict} expulsiones',
  'badge.pinned': 'Fijado',
  'badge.stale': 'Desactualizado',
  'badge.focused': 'Foco',
  'action.unfold': 'Desplegar',
  'action.fold': 'Plegar',
  'action.pin': 'Fijar',
  'action.unpin': 'Desfijar',
  'action.inspect': 'Inspeccionar',
  'note.placeholder': 'Añadir una nota persistente…',
  'note.submit': 'Añadir nota',
}

/** French copy. */
export const fr: Record<CanvasPanelKey, string> = {
  'tab.title': 'Canevas de code',
  'header.version': 'Index v{version}',
  'header.budget': 'Budget {used}/{budget} tok',
  'header.refresh': 'Actualiser l’index',
  'header.fullscreen': 'Plein écran',
  'header.exitFullscreen': 'Quitter le plein écran',
  'state.loading': 'Chargement du canevas de code…',
  'state.error': 'Échec du chargement du canevas : {message}',
  'state.retry': 'Réessayer',
  'state.empty': 'Aucun bloc indexé dans cet espace de travail.',
  'section.blocks': 'Topologie des blocs L0/L1',
  'section.workingSet': 'Ensemble ouvert ({count})',
  'section.workingSetEmpty': 'Aucun nœud ouvert',
  'section.detail': 'Détails du nœud',
  'section.notes': 'Notes d’enquête ({count})',
  'section.trajectory': 'Trajectoire : {unfold} dépliages · {fold} pliages · {evict} évictions',
  'badge.pinned': 'Épinglé',
  'badge.stale': 'Obsolète',
  'badge.focused': 'Focus',
  'action.unfold': 'Déplier',
  'action.fold': 'Plier',
  'action.pin': 'Épingler',
  'action.unpin': 'Désépingler',
  'action.inspect': 'Inspecter',
  'note.placeholder': 'Ajouter une note durable…',
  'note.submit': 'Ajouter',
}

/** German copy. */
export const de: Record<CanvasPanelKey, string> = {
  'tab.title': 'Code-Canvas',
  'header.version': 'Index v{version}',
  'header.budget': 'Budget {used}/{budget} tok',
  'header.refresh': 'Index aktualisieren',
  'header.fullscreen': 'Vollbild',
  'header.exitFullscreen': 'Vollbild beenden',
  'state.loading': 'Code-Canvas wird geladen…',
  'state.error': 'Code-Canvas konnte nicht geladen werden: {message}',
  'state.retry': 'Erneut versuchen',
  'state.empty': 'Noch keine indizierten Blöcke in diesem Arbeitsbereich.',
  'section.blocks': 'L0/L1-Blocktopologie',
  'section.workingSet': 'Geöffneter Arbeitssatz ({count})',
  'section.workingSetEmpty': 'Keine geöffneten Knoten',
  'section.detail': 'Knotendetails',
  'section.notes': 'Untersuchungsnotizen ({count})',
  'section.trajectory': 'Verlauf: {unfold} geöffnet · {fold} gefaltet · {evict} verdrängt',
  'badge.pinned': 'Angeheftet',
  'badge.stale': 'Veraltet',
  'badge.focused': 'Fokus',
  'action.unfold': 'Öffnen',
  'action.fold': 'Falten',
  'action.pin': 'Anheften',
  'action.unpin': 'Lösen',
  'action.inspect': 'Prüfen',
  'note.placeholder': 'Dauerhafte Notiz hinzufügen…',
  'note.submit': 'Hinzufügen',
}

/** Russian copy. */
export const ru: Record<CanvasPanelKey, string> = {
  'tab.title': 'Холст кода',
  'header.version': 'Индекс v{version}',
  'header.budget': 'Бюджет {used}/{budget} tok',
  'header.refresh': 'Обновить индекс',
  'header.fullscreen': 'На весь экран',
  'header.exitFullscreen': 'Выйти из полноэкранного режима',
  'state.loading': 'Загрузка холста кода…',
  'state.error': 'Не удалось загрузить холст кода: {message}',
  'state.retry': 'Повторить',
  'state.empty': 'В этой рабочей области ещё нет проиндексированных блоков.',
  'section.blocks': 'Топология блоков L0/L1',
  'section.workingSet': 'Открытый рабочий набор ({count})',
  'section.workingSetEmpty': 'Нет открытых узлов',
  'section.detail': 'Детали узла',
  'section.notes': 'Заметки анализа ({count})',
  'section.trajectory': 'Траектория: {unfold} раскрытий · {fold} сворачиваний · {evict} вытеснений',
  'badge.pinned': 'Закреплено',
  'badge.stale': 'Устарело',
  'badge.focused': 'Фокус',
  'action.unfold': 'Раскрыть',
  'action.fold': 'Свернуть',
  'action.pin': 'Закрепить',
  'action.unpin': 'Открепить',
  'action.inspect': 'Просмотр',
  'note.placeholder': 'Добавить заметку…',
  'note.submit': 'Добавить',
}

/** Portuguese copy. */
export const pt: Record<CanvasPanelKey, string> = {
  'tab.title': 'Canvas de código',
  'header.version': 'Índice v{version}',
  'header.budget': 'Orçamento {used}/{budget} tok',
  'header.refresh': 'Atualizar índice',
  'header.fullscreen': 'Tela cheia',
  'header.exitFullscreen': 'Sair da tela cheia',
  'state.loading': 'Carregando canvas de código…',
  'state.error': 'Falha ao carregar o canvas de código: {message}',
  'state.retry': 'Tentar novamente',
  'state.empty': 'Ainda não há blocos indexados neste espaço de trabalho.',
  'section.blocks': 'Topologia de blocos L0/L1',
  'section.workingSet': 'Conjunto aberto ({count})',
  'section.workingSetEmpty': 'Nenhum nó aberto',
  'section.detail': 'Detalhes do nó',
  'section.notes': 'Notas de investigação ({count})',
  'section.trajectory': 'Trajetória: {unfold} expansões · {fold} recolhimentos · {evict} remoções',
  'badge.pinned': 'Fixado',
  'badge.stale': 'Desatualizado',
  'badge.focused': 'Foco',
  'action.unfold': 'Expandir',
  'action.fold': 'Recolher',
  'action.pin': 'Fixar',
  'action.unpin': 'Desafixar',
  'action.inspect': 'Inspecionar',
  'note.placeholder': 'Adicionar uma nota persistente…',
  'note.submit': 'Adicionar',
}
