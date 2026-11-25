import './media/apotheosysLayouts.css';
import { $, addDisposableListener, append, EventType } from '../../../../base/browser/dom.js';
import { mainWindow } from '../../../../base/browser/window.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { Disposable, DisposableStore } from '../../../../base/common/lifecycle.js';
import { ThemeIcon } from '../../../../base/common/themables.js';
import { localize, localize2 } from '../../../../nls.js';
import { Action2, MenuId, registerAction2 } from '../../../../platform/actions/common/actions.js';
import { CommandsRegistry, ICommandService } from '../../../../platform/commands/common/commands.js';
import { IContextViewService } from '../../../../platform/contextview/browser/contextView.js';
import { ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { registerIcon } from '../../../../platform/theme/common/iconRegistry.js';
import { IsAuxiliaryWindowContext } from '../../../common/contextkeys.js';
import { IWorkbenchContribution, registerWorkbenchContribution2, WorkbenchPhase } from '../../../common/contributions.js';
import { IEditorGroupView } from '../../../browser/parts/editor/editor.js';
import { EditorGroupLayout, GroupDirection, GroupLayoutArgument, GroupOrientation, GroupsOrder, IEditorGroup, IEditorGroupsService } from '../../../services/editor/common/editorGroupsService.js';
import { IWorkbenchLayoutService, Parts } from '../../../services/layout/browser/layoutService.js';
import { ITerminalService } from '../../terminal/browser/terminal.js';
import { IOverlayWebview, IWebviewService } from '../../webview/browser/webview.js';

export type ApotheosysLayoutZone = 'editor' | 'chat' | 'terminal';

export interface IApotheosysLayoutParts {
	readonly sidebar?: boolean;
	readonly panel?: boolean;
	readonly auxiliarybar?: boolean;
}

export interface IApotheosysLayoutPreset {
	readonly id: string;
	readonly label: string;
	readonly description: string;
	readonly layout: EditorGroupLayout;
	readonly zones: readonly ApotheosysLayoutZone[];
	readonly parts: IApotheosysLayoutParts;
}

const OPEN_CHAT_TAB_COMMAND_ID = 'apotheosys.openChatTab';
const TERMINAL_EDITOR_TYPE_ID = 'workbench.editors.terminal';
const MAX_LAYOUT_DEPTH = 4;
const MAX_LAYOUT_GROUPS = 16;

export const APOTHEOSYS_LAYOUT_PRESETS: readonly IApotheosysLayoutPreset[] = [
	{
		id: 'editor-chat',
		label: localize('apotheosysLayout.editorChat', "Editor e chat"),
		description: localize('apotheosysLayout.editorChat.description', "Editor à esquerda e chat Apotheosys à direita"),
		layout: { orientation: GroupOrientation.HORIZONTAL, groups: [{ size: 0.62 }, { size: 0.38 }] },
		zones: ['editor', 'chat'],
		parts: { sidebar: true, auxiliarybar: false, panel: false }
	},
	{
		id: 'editor-chat-terminal',
		label: localize('apotheosysLayout.editorChatTerminal', "Editor, chat e terminal"),
		description: localize('apotheosysLayout.editorChatTerminal.description', "Editor à esquerda, chat e terminal empilhados à direita"),
		layout: { orientation: GroupOrientation.HORIZONTAL, groups: [{ size: 0.58 }, { size: 0.42, groups: [{ size: 0.6 }, { size: 0.4 }] }] },
		zones: ['editor', 'chat', 'terminal'],
		parts: { sidebar: true, auxiliarybar: false, panel: false }
	},
	{
		id: 'two-columns',
		label: localize('apotheosysLayout.twoColumns', "Duas colunas"),
		description: localize('apotheosysLayout.twoColumns.description', "Dois editores lado a lado"),
		layout: { orientation: GroupOrientation.HORIZONTAL, groups: [{ size: 0.5 }, { size: 0.5 }] },
		zones: ['editor', 'editor'],
		parts: {}
	},
	{
		id: 'three-columns',
		label: localize('apotheosysLayout.threeColumns', "Três colunas"),
		description: localize('apotheosysLayout.threeColumns.description', "Três editores lado a lado"),
		layout: { orientation: GroupOrientation.HORIZONTAL, groups: [{}, {}, {}] },
		zones: ['editor', 'editor', 'editor'],
		parts: { sidebar: false }
	},
	{
		id: 'grid-2x2',
		label: localize('apotheosysLayout.grid', "Grade 2x2"),
		description: localize('apotheosysLayout.grid.description', "Quatro editores em grade"),
		layout: { orientation: GroupOrientation.HORIZONTAL, groups: [{ groups: [{}, {}] }, { groups: [{}, {}] }] },
		zones: ['editor', 'editor', 'editor', 'editor'],
		parts: { sidebar: false }
	},
	{
		id: 'main-plus-two',
		label: localize('apotheosysLayout.mainPlusTwo', "Principal e dois menores"),
		description: localize('apotheosysLayout.mainPlusTwo.description', "Editor grande à esquerda e dois menores empilhados à direita"),
		layout: { orientation: GroupOrientation.HORIZONTAL, groups: [{ size: 0.6 }, { size: 0.4, groups: [{}, {}] }] },
		zones: ['editor', 'editor', 'editor'],
		parts: {}
	},
	{
		id: 'chat-focus',
		label: localize('apotheosysLayout.chatFocus', "Foco no chat"),
		description: localize('apotheosysLayout.chatFocus.description', "Chat Apotheosys ocupando toda a área"),
		layout: { orientation: GroupOrientation.HORIZONTAL, groups: [{}] },
		zones: ['chat'],
		parts: { sidebar: false, auxiliarybar: false, panel: false }
	}
];

function countLeaves(groups: readonly GroupLayoutArgument[]): number {
	let total = 0;
	for (const group of groups) {
		total += group.groups && group.groups.length > 0 ? countLeaves(group.groups) : 1;
	}
	return total;
}

function sanitizeGroups(raw: unknown, depth: number): GroupLayoutArgument[] {
	if (!Array.isArray(raw) || raw.length === 0) {
		throw new Error('groups precisa ser uma lista com ao menos um grupo');
	}
	if (depth > MAX_LAYOUT_DEPTH) {
		throw new Error(`Layout excede a profundidade maxima de ${MAX_LAYOUT_DEPTH}`);
	}
	return raw.map(item => {
		const entry = (item && typeof item === 'object') ? item as Record<string, unknown> : {};
		const size = typeof entry['size'] === 'number' && entry['size'] > 0 ? entry['size'] : undefined;
		const children = Array.isArray(entry['groups']) && entry['groups'].length > 0 ? sanitizeGroups(entry['groups'], depth + 1) : undefined;
		return { size, groups: children };
	});
}

function parseOrientation(value: unknown): GroupOrientation {
	if (value === GroupOrientation.VERTICAL || value === 'vertical') {
		return GroupOrientation.VERTICAL;
	}
	return GroupOrientation.HORIZONTAL;
}

function parseZones(value: unknown, leaves: number): ApotheosysLayoutZone[] {
	const zones: ApotheosysLayoutZone[] = [];
	const list = Array.isArray(value) ? value : [];
	for (let i = 0; i < leaves; i++) {
		const zone = list[i];
		zones.push(zone === 'chat' || zone === 'terminal' ? zone : 'editor');
	}
	return zones;
}

function parseParts(params: Record<string, unknown>): IApotheosysLayoutParts {
	return {
		sidebar: typeof params['sidebar'] === 'boolean' ? params['sidebar'] : undefined,
		panel: typeof params['panel'] === 'boolean' ? params['panel'] : undefined,
		auxiliarybar: typeof params['auxiliarybar'] === 'boolean' ? params['auxiliarybar'] : undefined
	};
}

export function parseCustomLayout(params: Record<string, unknown>): { layout: EditorGroupLayout; zones: ApotheosysLayoutZone[]; parts: IApotheosysLayoutParts } {
	const source = params['groups'];
	let orientationSource: unknown = params['orientation'];
	let groupsSource: unknown = source;
	if (source && typeof source === 'object' && !Array.isArray(source)) {
		const nested = source as Record<string, unknown>;
		orientationSource = nested['orientation'] ?? orientationSource;
		groupsSource = nested['groups'];
	}
	const groups = sanitizeGroups(groupsSource, 1);
	const leaves = countLeaves(groups);
	if (leaves > MAX_LAYOUT_GROUPS) {
		throw new Error(`Layout excede o limite de ${MAX_LAYOUT_GROUPS} grupos`);
	}
	return {
		layout: { orientation: parseOrientation(orientationSource), groups },
		zones: parseZones(params['zones'], leaves),
		parts: parseParts(params)
	};
}

function serializePreset(preset: IApotheosysLayoutPreset): Record<string, unknown> {
	return {
		id: preset.id,
		label: preset.label,
		description: preset.description,
		layout: preset.layout,
		zones: preset.zones,
		parts: preset.parts
	};
}

export async function applyApotheosysLayout(accessor: ServicesAccessor, layout: EditorGroupLayout, zones: readonly ApotheosysLayoutZone[], parts: IApotheosysLayoutParts, focusZone?: number): Promise<Record<string, unknown>> {
	const editorGroupsService = accessor.get(IEditorGroupsService);
	const layoutService = accessor.get(IWorkbenchLayoutService);
	const commandService = accessor.get(ICommandService);
	const terminalService = accessor.get(ITerminalService);

	const mainPart = editorGroupsService.mainPart;
	mainPart.applyLayout(layout);

	if (typeof parts.sidebar === 'boolean') {
		layoutService.setPartHidden(!parts.sidebar, Parts.SIDEBAR_PART);
	}
	if (typeof parts.auxiliarybar === 'boolean') {
		layoutService.setPartHidden(!parts.auxiliarybar, Parts.AUXILIARYBAR_PART);
	}
	if (typeof parts.panel === 'boolean') {
		layoutService.setPartHidden(!parts.panel, Parts.PANEL_PART);
	}

	const groups = mainPart.getGroups(GroupsOrder.GRID_APPEARANCE);
	const chatColumns: number[] = [];
	for (let index = 0; index < zones.length && index < groups.length; index++) {
		const zone = zones[index];
		const group = groups[index];
		if (zone === 'terminal' && !group.editors.some(editor => editor.typeId === TERMINAL_EDITOR_TYPE_ID)) {
			try {
				await terminalService.createTerminal({ location: { viewColumn: group.id, preserveFocus: true } });
			} catch {
			}
		} else if (zone === 'chat') {
			const viewColumn = index + 1;
			chatColumns.push(viewColumn);
			try {
				await commandService.executeCommand(OPEN_CHAT_TAB_COMMAND_ID, { viewColumn });
			} catch {
			}
		}
	}

	const target = typeof focusZone === 'number' ? groups[focusZone] : undefined;
	if (target) {
		mainPart.activateGroup(target);
		target.focus();
	}

	return {
		groupCount: groups.length,
		zones,
		chatColumns,
		layout: mainPart.getLayout()
	};
}

function applyPresetById(accessor: ServicesAccessor, id: unknown, focusZone?: number): Promise<Record<string, unknown>> {
	const preset = APOTHEOSYS_LAYOUT_PRESETS.find(candidate => candidate.id === id);
	if (!preset) {
		throw new Error(`Preset de layout desconhecido: ${String(id)}`);
	}
	return applyApotheosysLayout(accessor, preset.layout, preset.zones, preset.parts, focusZone).then(result => ({ preset: preset.id, ...result }));
}

CommandsRegistry.registerCommand('apotheosys.layout.listPresets', () => ({
	presets: APOTHEOSYS_LAYOUT_PRESETS.map(serializePreset)
}));

CommandsRegistry.registerCommand('apotheosys.layout.applyPreset', (accessor: ServicesAccessor, arg?: unknown) => {
	const args = (arg && typeof arg === 'object') ? arg as Record<string, unknown> : { id: arg };
	const focusZone = typeof args['zone'] === 'number' ? args['zone'] : undefined;
	return applyPresetById(accessor, args['id'], focusZone);
});

CommandsRegistry.registerCommand('apotheosys.layout.applyCustom', (accessor: ServicesAccessor, arg?: unknown) => {
	const args = (arg && typeof arg === 'object') ? arg as Record<string, unknown> : {};
	const parsed = parseCustomLayout(args);
	const focusZone = typeof args['focusZone'] === 'number' ? args['focusZone'] : undefined;
	return applyApotheosysLayout(accessor, parsed.layout, parsed.zones, parsed.parts, focusZone);
});

const layoutPickerIcon = registerIcon('apotheosys-layout-picker', Codicon.editorLayout, localize('apotheosysLayoutPickerIcon', "Ícone do seletor de layouts da Apotheosys."));

const ZONE_ICONS: Record<ApotheosysLayoutZone, ThemeIcon> = {
	editor: Codicon.file,
	chat: Codicon.commentDiscussion,
	terminal: Codicon.terminal
};

const ZONE_LABELS: Record<ApotheosysLayoutZone, string> = {
	editor: localize('apotheosysLayout.zone.editor', "Editor"),
	chat: localize('apotheosysLayout.zone.chat', "Chat"),
	terminal: localize('apotheosysLayout.zone.terminal', "Terminal")
};

class LayoutPickerPopup {

	private static open: { close: () => void } | undefined;
	private static lastClosedAt = 0;

	static toggle(accessor: ServicesAccessor): void {
		if (LayoutPickerPopup.open) {
			LayoutPickerPopup.open.close();
			return;
		}
		if (Date.now() - LayoutPickerPopup.lastClosedAt < 250) {
			return;
		}

		const contextViewService = accessor.get(IContextViewService);
		const layoutService = accessor.get(IWorkbenchLayoutService);
		const commandService = accessor.get(ICommandService);

		const anchorElement = LayoutPickerPopup.findAnchor();
		const fallbackAnchor = {
			x: Math.round(layoutService.mainContainerDimension.width / 2),
			y: layoutService.mainContainerOffset.top,
			width: 0,
			height: 0
		};

		let root: HTMLElement | undefined;
		const view = contextViewService.showContextView({
			getAnchor: () => anchorElement ?? fallbackAnchor,
			canRelayout: false,
			render: container => {
				const disposables = new DisposableStore();
				root = LayoutPickerPopup.render(container, disposables, (presetId, zone) => {
					contextViewService.hideContextView();
					void commandService.executeCommand('apotheosys.layout.applyPreset', { id: presetId, zone });
				}, (cmdId) => {
					contextViewService.hideContextView();
					void commandService.executeCommand(cmdId);
				});
				disposables.add(addDisposableListener(root, EventType.KEY_DOWN, (e: KeyboardEvent) => {
					if (e.key === 'Escape') {
						e.preventDefault();
						e.stopPropagation();
						contextViewService.hideContextView();
					}
				}));
				return disposables;
			},
			onDOMEvent: (e: Event) => {
				if (e.type === 'click' && root && e.target instanceof Node && !root.contains(e.target)) {
					contextViewService.hideContextView();
				}
			},
			focus: () => {
				root?.querySelector<HTMLElement>('.apotheosys-layout-preset')?.focus();
			},
			onHide: () => {
				LayoutPickerPopup.open = undefined;
				LayoutPickerPopup.lastClosedAt = Date.now();
			}
		});
		LayoutPickerPopup.open = view;
	}

	private static findAnchor(): HTMLElement | undefined {
		const element = mainWindow.document.querySelector<HTMLElement>(`.part.titlebar ${ThemeIcon.asCSSSelector(layoutPickerIcon)}`);
		if (!element || !element.isConnected || element.offsetParent === null) {
			return undefined;
		}
		return element.closest<HTMLElement>('.action-item') ?? element;
	}

	private static render(container: HTMLElement, disposables: DisposableStore, onPick: (presetId: string, zone: number | undefined) => void, onQuickCommand: (commandId: string) => void): HTMLElement {
		const root = append(container, $('.apotheosys-layouts'));
		root.setAttribute('role', 'dialog');
		root.setAttribute('aria-label', localize('apotheosysLayout.aria', "Escolher layout"));

		const title = append(root, $('.apotheosys-layouts-title'));
		title.textContent = localize('apotheosysLayout.title', "Layouts e janelas");

		const grid = append(root, $('.apotheosys-layouts-grid'));
		for (const preset of APOTHEOSYS_LAYOUT_PRESETS) {
			const tile = append(grid, $('.apotheosys-layout-preset'));
			tile.tabIndex = 0;
			tile.setAttribute('role', 'button');
			tile.setAttribute('aria-label', `${preset.label}. ${preset.description}`);

			const thumb = append(tile, $('.apotheosys-layout-thumb'));
			const counter = { value: 0 };
			LayoutPickerPopup.renderGroups(thumb, preset.layout.groups, preset.layout.orientation, preset, counter, disposables, onPick);

			const label = append(tile, $('.apotheosys-layout-label'));
			label.textContent = preset.label;

			disposables.add(addDisposableListener(tile, EventType.CLICK, () => onPick(preset.id, undefined)));
			disposables.add(addDisposableListener(tile, EventType.KEY_DOWN, (e: KeyboardEvent) => {
				if (e.key === 'Enter' || e.key === ' ') {
					e.preventDefault();
					onPick(preset.id, undefined);
				}
			}));
		}

		const actionsBar = append(root, $('.apotheosys-layouts-actions'));
		const quickActions: ReadonlyArray<{ label: string; icon: ThemeIcon; cmd: string }> = [
			{ label: localize('apotheosysLayout.quick.popout', "Destacar em janela"), icon: Codicon.emptyWindow, cmd: 'workbench.action.moveEditorToNewWindow' },
			{ label: localize('apotheosysLayout.quick.chatTab', "Chat arrastável"), icon: Codicon.commentDiscussion, cmd: OPEN_CHAT_TAB_COMMAND_ID },
			{ label: localize('apotheosysLayout.quick.maximize', "Maximizar grupo"), icon: Codicon.screenFull, cmd: 'workbench.action.toggleMaximizeEditorGroup' },
			{ label: localize('apotheosysLayout.quick.restore', "Unir janelas"), icon: Codicon.layout, cmd: 'workbench.action.restoreEditorsToMainWindow' }
		];
		for (const item of quickActions) {
			const btn = append(actionsBar, $('button.apotheosys-layout-action-btn'));
			btn.setAttribute('type', 'button');
			append(btn, $(`span${ThemeIcon.asCSSSelector(item.icon)}`));
			const txt = append(btn, $('span'));
			txt.textContent = item.label;
			disposables.add(addDisposableListener(btn, EventType.CLICK, () => onQuickCommand(item.cmd)));
		}

		const hint = append(root, $('.apotheosys-layouts-hint'));
		hint.textContent = localize('apotheosysLayout.hint', "Arraste qualquer aba até o topo da janela para soltar numa zona de snap, ou para fora para abrir janela livre.");

		return root;
	}

	private static renderGroups(parent: HTMLElement, groups: readonly GroupLayoutArgument[], orientation: GroupOrientation, preset: IApotheosysLayoutPreset, counter: { value: number }, disposables: DisposableStore, onPick: (presetId: string, zone: number | undefined) => void): void {
		parent.classList.add(orientation === GroupOrientation.HORIZONTAL ? 'row' : 'column');
		const childOrientation = orientation === GroupOrientation.HORIZONTAL ? GroupOrientation.VERTICAL : GroupOrientation.HORIZONTAL;
		for (const group of groups) {
			const weight = typeof group.size === 'number' ? group.size : 1 / groups.length;
			if (group.groups && group.groups.length > 0) {
				const branch = append(parent, $('.apotheosys-layout-branch'));
				branch.style.flexGrow = String(weight);
				LayoutPickerPopup.renderGroups(branch, group.groups, childOrientation, preset, counter, disposables, onPick);
				continue;
			}
			const zoneIndex = counter.value++;
			const kind = preset.zones[zoneIndex] ?? 'editor';
			const zone = append(parent, $(`.apotheosys-layout-zone.zone-${kind}`));
			zone.style.flexGrow = String(weight);
			zone.setAttribute('aria-label', ZONE_LABELS[kind]);
			append(zone, $(`span${ThemeIcon.asCSSSelector(ZONE_ICONS[kind])}`));
			disposables.add(addDisposableListener(zone, EventType.CLICK, (e: MouseEvent) => {
				e.stopPropagation();
				onPick(preset.id, zoneIndex);
			}));
		}
	}
}

registerAction2(class ApotheosysChooseLayoutAction extends Action2 {
	constructor() {
		super({
			id: 'apotheosys.layout.choose',
			title: localize2('apotheosysChooseLayout', "Escolher Layout"),
			category: localize2('apotheosysCategory', "Apotheosys"),
			icon: layoutPickerIcon,
			f1: true,
			menu: [{
				id: MenuId.LayoutControlMenu,
				group: 'navigation',
				order: 100,
				when: IsAuxiliaryWindowContext.negate()
			}]
		});
	}

	run(accessor: ServicesAccessor): void {
		LayoutPickerPopup.toggle(accessor);
	}
});

registerAction2(class ApotheosysPopOutEditorAction extends Action2 {
	constructor() {
		super({
			id: 'apotheosys.window.popOutEditor',
			title: localize2('apotheosysPopOutEditor', "Destacar aba em janela livre"),
			category: localize2('apotheosysCategory', "Apotheosys"),
			icon: Codicon.emptyWindow,
			f1: true,
			menu: [{
				id: MenuId.EditorTitle,
				group: 'navigation',
				order: 105,
				when: IsAuxiliaryWindowContext.negate()
			}]
		});
	}

	async run(accessor: ServicesAccessor): Promise<void> {
		const commandService = accessor.get(ICommandService);
		await commandService.executeCommand('workbench.action.moveEditorToNewWindow');
	}
});

registerAction2(class ApotheosysToggleMaximizeGroupAction extends Action2 {
	constructor() {
		super({
			id: 'apotheosys.window.toggleMaximizeGroup',
			title: localize2('apotheosysToggleMaximizeGroup', "Maximizar ou restaurar grupo"),
			category: localize2('apotheosysCategory', "Apotheosys"),
			icon: Codicon.screenFull,
			f1: true,
			menu: [{
				id: MenuId.EditorTitle,
				group: 'navigation',
				order: 106
			}]
		});
	}

	async run(accessor: ServicesAccessor): Promise<void> {
		const commandService = accessor.get(ICommandService);
		await commandService.executeCommand('workbench.action.toggleMaximizeEditorGroup');
	}
});

interface ISnapDropTarget {
	readonly id: string;
	readonly label: string;
	readonly icon: ThemeIcon;
	readonly run: (commandService: ICommandService) => Promise<unknown>;
}

const SNAP_DROP_TARGETS: readonly ISnapDropTarget[] = [
	{
		id: 'left',
		label: localize('apotheosysSnap.left', "Esquerda"),
		icon: Codicon.layoutSidebarLeft,
		run: cs => cs.executeCommand('workbench.action.moveEditorToLeftGroup')
	},
	{
		id: 'right',
		label: localize('apotheosysSnap.right', "Direita"),
		icon: Codicon.splitHorizontal,
		run: cs => cs.executeCommand('workbench.action.splitEditorRight')
	},
	{
		id: 'down',
		label: localize('apotheosysSnap.down', "Abaixo"),
		icon: Codicon.splitVertical,
		run: cs => cs.executeCommand('workbench.action.splitEditorDown')
	},
	{
		id: 'popout',
		label: localize('apotheosysSnap.popout', "Janela livre"),
		icon: Codicon.emptyWindow,
		run: cs => cs.executeCommand('workbench.action.moveEditorToNewWindow')
	},
	{
		id: 'maximize',
		label: localize('apotheosysSnap.maximize', "Maximizar"),
		icon: Codicon.screenFull,
		run: cs => cs.executeCommand('workbench.action.toggleMaximizeEditorGroup')
	},
	{
		id: 'editor-chat',
		label: localize('apotheosysSnap.editorChat', "Editor + Chat"),
		icon: Codicon.commentDiscussion,
		run: cs => cs.executeCommand('apotheosys.layout.applyPreset', { id: 'editor-chat' })
	},
	{
		id: 'grid-2x2',
		label: localize('apotheosysSnap.grid', "Grade 2x2"),
		icon: Codicon.layout,
		run: cs => cs.executeCommand('apotheosys.layout.applyPreset', { id: 'grid-2x2' })
	}
];

interface ITabPointerDragPayload {
	readonly phase?: string;
	readonly id?: string;
	readonly label?: string;
	readonly clientX?: number;
	readonly clientY?: number;
	readonly sourceView?: string;
}

type PointerDropResolution =
	| { readonly kind: 'snap'; readonly snap: ISnapDropTarget }
	| { readonly kind: 'popout' }
	| { readonly kind: 'editor'; readonly groupView: IEditorGroupView; readonly splitDirection: GroupDirection | undefined; readonly rect: { readonly left: number; readonly top: number; readonly width: number; readonly height: number } };

class ApotheosysDragSnapContribution extends Disposable implements IWorkbenchContribution {
	static readonly ID = 'workbench.contrib.apotheosysDragSnap';

	private dock: HTMLElement | undefined;
	private preview: HTMLElement | undefined;
	private ghost: HTMLElement | undefined;
	private ghostLabel: HTMLElement | undefined;
	private activeDrag = false;
	private pointerDragging = false;
	private hideTimer: ReturnType<typeof setTimeout> | undefined;

	constructor(
		@ICommandService private readonly commandService: ICommandService,
		@IEditorGroupsService private readonly editorGroupsService: IEditorGroupsService,
		@IWebviewService private readonly webviewService: IWebviewService
	) {
		super();
		this.installListeners();
		this._register(CommandsRegistry.registerCommand('_apotheosys.tabDrag', (_accessor, raw?: unknown) => {
			this.handleTabPointerDrag((raw && typeof raw === 'object' ? raw : {}) as ITabPointerDragPayload);
		}));
	}

	private isTabDragSource(target: EventTarget | null): boolean {
		if (!(target instanceof HTMLElement)) {
			return false;
		}
		return Boolean(target.closest('.tab, .tabs-container, .title.tabs, .editor-group-container > .title'));
	}

	private ensureDock(): HTMLElement {
		if (this.dock && this.dock.isConnected) {
			return this.dock;
		}
		const doc = mainWindow.document;
		const dock = append(doc.body, $('.apotheosys-snap-dock'));
		dock.setAttribute('role', 'region');
		dock.setAttribute('aria-label', localize('apotheosysSnap.dockAria', "Zonas rápidas de encaixe de janela"));

		const bar = append(dock, $('.apotheosys-snap-bar'));
		for (const item of SNAP_DROP_TARGETS) {
			const zone = append(bar, $('.apotheosys-snap-zone'));
			zone.setAttribute('data-snap-id', item.id);
			append(zone, $(`span${ThemeIcon.asCSSSelector(item.icon)}`));
			const lbl = append(zone, $('span.apotheosys-snap-label'));
			lbl.textContent = item.label;

			this._register(addDisposableListener(zone, EventType.DRAG_OVER, (e: DragEvent) => {
				e.preventDefault();
				e.stopPropagation();
				if (e.dataTransfer) {
					e.dataTransfer.dropEffect = 'move';
				}
				zone.classList.add('over');
			}));

			this._register(addDisposableListener(zone, EventType.DRAG_LEAVE, () => {
				zone.classList.remove('over');
			}));

			this._register(addDisposableListener(zone, EventType.DROP, (e: DragEvent) => {
				e.preventDefault();
				e.stopPropagation();
				zone.classList.remove('over');
				this.hideDock();
				const tabId = e.dataTransfer?.types.includes('application/vnd.apotheosys.tab') ? (e.dataTransfer.getData('application/vnd.apotheosys.tab') || '') : null;
				void (async () => {
					if (tabId !== null) {
						await this.commandService.executeCommand('apotheosys.openInEditor', tabId ? { channelId: tabId } : undefined);
					}
					await item.run(this.commandService);
				})().catch(() => {});
			}));
		}

		this.dock = dock;
		return dock;
	}

	private ensurePreview(): HTMLElement {
		if (this.preview && this.preview.isConnected) {
			return this.preview;
		}
		this.preview = append(mainWindow.document.body, $('.apotheosys-editor-drop-preview'));
		return this.preview;
	}

	private hidePreview(): void {
		if (this.preview) {
			this.preview.style.display = 'none';
		}
	}

	private showGhost(text: string, x: number, y: number): void {
		if (!this.ghost || !this.ghost.isConnected) {
			this.ghost = append(mainWindow.document.body, $('.apotheosys-drag-ghost'));
			append(this.ghost, $('span.apotheosys-drag-ghost-dot'));
			this.ghostLabel = append(this.ghost, $('span'));
		}
		if (this.ghostLabel) {
			this.ghostLabel.textContent = text;
		}
		this.ghost.style.display = 'inline-flex';
		const maxX = Math.max(8, mainWindow.innerWidth - 180);
		const maxY = Math.max(8, mainWindow.innerHeight - 36);
		this.ghost.style.left = `${Math.max(8, Math.min(maxX, Math.round(x + 12)))}px`;
		this.ghost.style.top = `${Math.max(8, Math.min(maxY, Math.round(y + 10)))}px`;
	}

	private hideGhost(): void {
		if (this.ghost) {
			this.ghost.style.display = 'none';
		}
	}

	private resolveSourceRect(sourceView: string): DOMRect | undefined {
		const doc = mainWindow.document;
		if (sourceView === 'apotheosys.chat') {
			const chatAnchor =
				doc.querySelector<HTMLElement>('.part.auxiliarybar[data-active-composite="workbench.view.extension.apotheosys"] .pane-body') ??
				doc.querySelector<HTMLElement>('.part.sidebar[data-active-composite="workbench.view.extension.apotheosys"] .pane-body') ??
				doc.querySelector<HTMLElement>('.part.auxiliarybar[data-active-composite="workbench.view.extension.apotheosys"]');
			if (chatAnchor) {
				const r = chatAnchor.getBoundingClientRect();
				if (r.width > 0 && r.height > 0) {
					return r;
				}
			}
		}
		const activeWv = this.webviewService.activeWebview;
		if (activeWv && 'container' in activeWv) {
			const c = (activeWv as IOverlayWebview).container;
			if (c && c.isConnected && c.style.visibility !== 'hidden') {
				const r = c.getBoundingClientRect();
				if (r.width > 0 && r.height > 0) {
					return r;
				}
			}
		}
		const fallback =
			doc.querySelector<HTMLElement>('.part.sidebar .pane.expanded .pane-body') ??
			doc.querySelector<HTMLElement>('.part.auxiliarybar .pane-body');
		if (fallback) {
			const r = fallback.getBoundingClientRect();
			if (r.width > 0 && r.height > 0) {
				return r;
			}
		}
		return undefined;
	}

	private resolvePointerDrop(winX: number, winY: number): PointerDropResolution | undefined {
		if (this.dock && this.dock.classList.contains('visible')) {
			const zones = Array.from(this.dock.querySelectorAll<HTMLElement>('.apotheosys-snap-zone'));
			let matchedSnap: ISnapDropTarget | undefined;
			for (const z of zones) {
				const zr = z.getBoundingClientRect();
				const hit = winX >= zr.left && winX <= zr.right && winY >= zr.top && winY <= zr.bottom;
				z.classList.toggle('over', hit);
				if (hit) {
					const id = z.getAttribute('data-snap-id') || '';
					matchedSnap = SNAP_DROP_TARGETS.find(s => s.id === id);
				}
			}
			if (matchedSnap) {
				return { kind: 'snap', snap: matchedSnap };
			}
		}

		if (winX < -24 || winX > mainWindow.innerWidth + 24 || winY < -24 || winY > mainWindow.innerHeight + 24) {
			return { kind: 'popout' };
		}

		const groups = this.editorGroupsService.groups as IEditorGroupView[];
		let groupView = groups.find(g => {
			if (!g.element || !g.element.isConnected) {
				return false;
			}
			const r = g.element.getBoundingClientRect();
			return r.width > 0 && r.height > 0 && winX >= r.left && winX <= r.right && winY >= r.top && winY <= r.bottom;
		});

		if (!groupView && groups.length > 0) {
			const edPart = mainWindow.document.querySelector<HTMLElement>('.part.editor');
			if (edPart) {
				const er = edPart.getBoundingClientRect();
				if (er.width > 0 && er.height > 0 && winX >= er.left && winX <= er.right && winY >= er.top && winY <= er.bottom) {
					groupView = groups[0];
				}
			}
		}

		if (!groupView || !groupView.element) {
			return undefined;
		}

		const gr = groupView.element.getBoundingClientRect();
		const headerOffset = !groupView.isEmpty ? (groupView.titleHeight?.offset || 0) : 0;
		const areaTop = gr.top + headerOffset;
		const areaHeight = Math.max(1, gr.height - headerOffset);

		if (groupView.isEmpty || winY < areaTop) {
			return {
				kind: 'editor',
				groupView,
				splitDirection: undefined,
				rect: { left: gr.left, top: areaTop, width: gr.width, height: areaHeight }
			};
		}

		const relX = (winX - gr.left) / Math.max(1, gr.width);
		const relY = (winY - areaTop) / areaHeight;
		if (relX < 0.22) {
			return {
				kind: 'editor',
				groupView,
				splitDirection: GroupDirection.LEFT,
				rect: { left: gr.left, top: areaTop, width: gr.width / 2, height: areaHeight }
			};
		}
		if (relX > 0.78) {
			return {
				kind: 'editor',
				groupView,
				splitDirection: GroupDirection.RIGHT,
				rect: { left: gr.left + gr.width / 2, top: areaTop, width: gr.width / 2, height: areaHeight }
			};
		}
		if (relY < 0.2) {
			return {
				kind: 'editor',
				groupView,
				splitDirection: GroupDirection.UP,
				rect: { left: gr.left, top: areaTop, width: gr.width, height: areaHeight / 2 }
			};
		}
		if (relY > 0.8) {
			return {
				kind: 'editor',
				groupView,
				splitDirection: GroupDirection.DOWN,
				rect: { left: gr.left, top: areaTop + areaHeight / 2, width: gr.width, height: areaHeight / 2 }
			};
		}
		return {
			kind: 'editor',
			groupView,
			splitDirection: undefined,
			rect: { left: gr.left, top: areaTop, width: gr.width, height: areaHeight }
		};
	}

	private handleTabPointerDrag(payload: ITabPointerDragPayload): void {
		const phase = String(payload.phase || '');
		if (phase === 'cancel') {
			this.pointerDragging = false;
			this.hidePreview();
			this.hideGhost();
			this.hideDock();
			return;
		}

		const srcRect = this.resolveSourceRect(String(payload.sourceView || 'apotheosys.chat'));
		if (!srcRect) {
			if (phase === 'end') {
				this.pointerDragging = false;
				this.hidePreview();
				this.hideGhost();
				this.hideDock();
			}
			return;
		}

		const winX = srcRect.left + (Number(payload.clientX) || 0);
		const winY = srcRect.top + (Number(payload.clientY) || 0);
		const label = String(payload.label || 'Apotheosys');
		const tabId = String(payload.id || '');

		if (phase === 'inStrip') {
			this.pointerDragging = true;
			this.showDock();
			if (this.dock) {
				this.dock.classList.remove('expanded');
				this.dock.querySelectorAll('.over').forEach(el => el.classList.remove('over'));
			}
			this.hidePreview();
			this.showGhost(label, winX, winY);
			return;
		}

		if (phase === 'move') {
			this.pointerDragging = true;
			this.showDock();
			if (this.dock) {
				this.dock.classList.toggle('expanded', winY <= 130);
			}
			const res = this.resolvePointerDrop(winX, winY);
			if (res && res.kind === 'editor') {
				const p = this.ensurePreview();
				p.style.display = 'block';
				p.style.left = `${Math.round(res.rect.left)}px`;
				p.style.top = `${Math.round(res.rect.top)}px`;
				p.style.width = `${Math.round(res.rect.width)}px`;
				p.style.height = `${Math.round(res.rect.height)}px`;
				this.showGhost(label, winX, winY);
			} else if (res && res.kind === 'popout') {
				this.hidePreview();
				this.showGhost(`${label} · Nova janela`, winX, winY);
			} else {
				this.hidePreview();
				this.showGhost(label, winX, winY);
			}
			return;
		}

		if (phase === 'end') {
			const res = this.resolvePointerDrop(winX, winY);
			this.pointerDragging = false;
			this.hidePreview();
			this.hideGhost();
			this.hideDock();
			if (!res) {
				return;
			}
			if (res.kind === 'snap') {
				void (async () => {
					await this.commandService.executeCommand('apotheosys.openInEditor', tabId ? { channelId: tabId } : undefined);
					await res.snap.run(this.commandService);
				})().catch(() => {});
				return;
			}
			if (res.kind === 'popout') {
				void this.commandService.executeCommand('apotheosys.popOutChat', tabId ? { channelId: tabId } : undefined);
				return;
			}
			if (res.kind === 'editor') {
				let destGroup: IEditorGroup = res.groupView;
				if (!res.groupView.isEmpty && typeof res.splitDirection === 'number') {
					destGroup = this.editorGroupsService.addGroup(res.groupView, res.splitDirection);
				}
				this.editorGroupsService.activateGroup(destGroup);
				void this.commandService.executeCommand('apotheosys.openInEditor', tabId ? { channelId: tabId } : undefined);
			}
		}
	}

	private showDock(): void {
		if (this.hideTimer) {
			clearTimeout(this.hideTimer);
			this.hideTimer = undefined;
		}
		const dock = this.ensureDock();
		dock.classList.add('visible');
	}

	private hideDock(): void {
		this.activeDrag = false;
		if (this.hideTimer) {
			clearTimeout(this.hideTimer);
			this.hideTimer = undefined;
		}
		if (this.dock) {
			this.dock.classList.remove('visible');
			this.dock.querySelectorAll('.over').forEach(el => el.classList.remove('over'));
		}
	}

	private installListeners(): void {
		const doc = mainWindow.document;

		this._register(addDisposableListener(doc, EventType.DRAG_START, (e: DragEvent) => {
			if (!this.isTabDragSource(e.target)) {
				return;
			}
			this.activeDrag = true;
			this.showDock();
		}, true));

		this._register(addDisposableListener(doc, EventType.DRAG_OVER, (e: DragEvent) => {
			if (!this.activeDrag && e.dataTransfer?.types.includes('application/vnd.apotheosys.tab')) {
				this.activeDrag = true;
				this.showDock();
			}
			if (!this.activeDrag) {
				return;
			}
			if (this.dock) {
				const nearTop = e.clientY <= 130;
				this.dock.classList.toggle('expanded', nearTop);
			}
		}, true));

		this._register(addDisposableListener(doc, EventType.MOUSE_MOVE, (e: MouseEvent) => {
			if (this.activeDrag && !this.pointerDragging && e.buttons === 0) {
				this.hideDock();
			}
		}, true));

		this._register(addDisposableListener(doc, EventType.DRAG_END, () => {
			this.hideDock();
		}, true));

		this._register(addDisposableListener(doc, EventType.DROP, () => {
			this.hideTimer = setTimeout(() => this.hideDock(), 60);
		}, true));

		this._register(addDisposableListener(mainWindow, EventType.BLUR, () => {
			if (!this.pointerDragging) {
				this.hideDock();
			}
		}));
	}

	override dispose(): void {
		this.pointerDragging = false;
		this.hidePreview();
		this.hideGhost();
		this.hideDock();
		if (this.preview && this.preview.parentElement) {
			this.preview.parentElement.removeChild(this.preview);
		}
		this.preview = undefined;
		if (this.ghost && this.ghost.parentElement) {
			this.ghost.parentElement.removeChild(this.ghost);
		}
		this.ghost = undefined;
		if (this.dock && this.dock.parentElement) {
			this.dock.parentElement.removeChild(this.dock);
		}
		this.dock = undefined;
		super.dispose();
	}
}

registerWorkbenchContribution2(ApotheosysDragSnapContribution.ID, ApotheosysDragSnapContribution, WorkbenchPhase.AfterRestored);
